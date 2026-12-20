// Moderatiezaken die alleen de beheerder afhandelt (migratie 067):
// verwijderde accounts herstellen, verzegelde decks, en het bewijs.
//
//   GET    /admin/moderation                      { accounts, sealed, evidence }
//   POST   /admin/moderation/accounts/:id/confirm bevestigingslink naar het accountadres
//   POST   /admin/moderation/accounts/:id/restore { mode: 'full' | 'blocked', note }
//   POST   /admin/moderation/sealed/:deckId/undo      { note } — markering was onterecht
//   POST   /admin/moderation/sealed/:deckId/finalize  { note, confirm: true } — alles wissen
//   GET    /admin/moderation/evidence/:id/log
//   POST   /admin/moderation/evidence/:id/log     { event: 'opened' | 'transferred', note }
//   PUT    /admin/moderation/evidence/:id/hold    { hold, note }
//   DELETE /admin/moderation/evidence/:id         { note, confirm: true }
import crypto from "node:crypto";
import express from "express";
import { pool } from "../db.js";
import { authMiddleware } from "../middleware/auth.js";
import { requireAdmin } from "./admin.js";
import { announceModerators } from "./flags.js";
import {
  ACCOUNT_RESTORE_MONTHS, blockAccount, caseNumber, liftAccountBlock, SUPPORT_EMAIL,
} from "../utils/accountBlock.js";
import {
  deleteDeckForEveryone, liftBlock, notifyDeckDeleted, notifyDeckStatus,
} from "../utils/deckModeration.js";
import { EvidenceElsewhere, dropUndecidedEvidence, eraseEvidence, logEvidence } from "../utils/evidence.js";
import { mediaIds, releaseMedia } from "../utils/mediaCleanup.js";
import { invalidateMediaLock } from "../utils/mediaLock.js";
import { mailer } from "../utils/sendVerificationEmail.js";
import { securityEvent, clientIp } from "../utils/securityLog.js";

const router = express.Router();
router.use(authMiddleware, requireAdmin);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
router.param("id", (req, res, next, id) =>
  UUID_RE.test(id) ? next() : res.status(404).json({ error: "Not found" }));
router.param("deckId", (req, res, next, id) =>
  UUID_RE.test(id) ? next() : res.status(404).json({ error: "Not found" }));

// Elk besluit heeft een reden: die komt in het logboek.
function readNote(req, res) {
  const note = typeof req.body?.note === "string" ? req.body.note.trim() : "";
  if (note && note.length <= 1000) return note;
  res.status(400).json({ error: "note is required (max 1000 characters)", code: "note_required" });
  return null;
}
const confirmed = (req, res) => {
  if (req.body?.confirm === true) return true;
  res.status(400).json({ error: "confirm is required", code: "confirm_required" });
  return false;
};

async function transaction(fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query(result ? "COMMIT" : "ROLLBACK");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

router.get("/", async (req, res) => {
  const [accounts, sealed, evidence] = await Promise.all([
    pool.query(
      `SELECT b.id, b.case_no, b.user_id, u.username, u.email, b.reason, b.message, b.created_at,
              b.confirm_expires_at, b.confirmed_at, d.title AS deck_title,
              b.created_at + ($1 || ' months')::interval AS erased_after
         FROM account_blocks b JOIN users u ON u.id = b.user_id
         LEFT JOIN decks d ON d.id = b.deck_id
        WHERE b.kind = 'deleted' AND b.lifted_at IS NULL
        ORDER BY b.created_at DESC`, [String(ACCOUNT_RESTORE_MONTHS)]),
    // Bewust geen inhoud of foto's, alleen wat nodig is om te beslissen.
    pool.query(
      `SELECT d.id AS deck_id, d.title, d.sealed_at, d.user_id AS owner_id, u.username AS owner_username,
              u.email AS owner_email, m.username AS moderator_username, l.note
         FROM decks d LEFT JOIN users u ON u.id = d.user_id
         LEFT JOIN LATERAL (SELECT actor_id, note FROM evidence_log
                             WHERE deck_id = d.id AND event = 'sealed' ORDER BY id DESC LIMIT 1) l ON true
         LEFT JOIN users m ON m.id = l.actor_id
        WHERE d.sealed_at IS NOT NULL AND d.deleted_at IS NULL
        ORDER BY d.sealed_at`),
    pool.query(
      `SELECT e.id, e.kind, e.deck_id, e.deck_title, e.owner_id, u.username AS owner_username,
              e.with_media, e.file_name, e.file_sha256, e.file_bytes::float8 AS file_bytes, e.host, e.key_id,
              e.created_at, e.decision, e.decided_at, e.expires_at, e.hold
         FROM evidence_cases e LEFT JOIN users u ON u.id = e.owner_id
        WHERE e.erased_at IS NULL ORDER BY e.created_at DESC LIMIT 500`),
  ]);
  res.json({
    accounts: accounts.rows.map(({ case_no, ...a }) => ({ ...a, case_number: caseNumber(case_no) })),
    sealed: sealed.rows,
    evidence: evidence.rows,
  });
});

// ── Verwijderde accounts ─────────────────────────────────────────────────
router.post("/accounts/:id/confirm", async (req, res) => {
  const token = crypto.randomBytes(32).toString("hex");
  const { rows: [b] } = await pool.query(
    `UPDATE account_blocks b
        SET confirm_token_hash = $2, confirm_expires_at = now() + interval '7 days', confirmed_at = NULL
       FROM users u
      WHERE b.id = $1 AND u.id = b.user_id AND b.kind = 'deleted' AND b.lifted_at IS NULL
      RETURNING b.case_no, u.email`,
    [req.params.id, crypto.createHash("sha256").update(token).digest("hex")]);
  if (!b) return res.status(404).json({ error: "Not found" });
  try {
    await mailer.sendConfirmRestoreEmail(b.email, {
      caseNumber: caseNumber(b.case_no), token, supportEmail: SUPPORT_EMAIL,
    });
  } catch (err) {
    console.error("[moderation] bevestigingsmail mislukt:", err);
    return res.status(502).json({ error: "Mail could not be sent", code: "mail_failed" });
  }
  res.json({ id: req.params.id, sent: true });
});

router.post("/accounts/:id/restore", async (req, res) => {
  const mode = req.body?.mode;
  if (mode !== "full" && mode !== "blocked") {
    return res.status(400).json({ error: "mode must be full or blocked" });
  }
  const note = readNote(req, res);
  if (!note) return;
  const block = await transaction(async (client) => {
    const b = await liftAccountBlock(client, {
      blockId: req.params.id, kinds: ["deleted"], actorId: req.user.id, note,
    });
    if (!b) return null;
    // Een oude eigen verwijderaanvraag zou het account anders meteen wissen.
    await client.query(`UPDATE users SET deletion_requested_at = NULL WHERE id = $1`, [b.user_id]);
    if (mode === "blocked") {
      await blockAccount(client, {
        userId: b.user_id, kind: "blocked", moderatorId: req.user.id,
        deckId: b.deck_id, reason: b.reason, message: b.message,
      });
    }
    return b;
  });
  if (!block) return res.status(404).json({ error: "Not found" });
  securityEvent("account_restored", {
    ip: clientIp(req), user_id: block.user_id, moderator_id: req.user.id, mode,
  });
  res.json({ id: req.params.id, restored: true, mode });
});

// ── Verzegelde decks ─────────────────────────────────────────────────────
router.post("/sealed/:deckId/undo", async (req, res) => {
  const note = readNote(req, res);
  if (!note) return;
  const { deckId } = req.params;
  const result = await transaction(async (client) => {
    const { rows: [bl] } = await client.query(
      `SELECT b.id FROM deck_blocks b JOIN decks d ON d.id = b.deck_id
        WHERE b.deck_id = $1 AND b.lifted_at IS NULL AND d.sealed_at IS NOT NULL AND d.deleted_at IS NULL
        FOR UPDATE OF b`, [deckId]);
    if (!bl) return null;
    const lifted = await liftBlock(client, { blockId: bl.id, moderatorId: req.user.id, note: null, sealed: true });
    const { rows: blocks } = await client.query(
      `SELECT id FROM account_blocks WHERE deck_id = $1 AND kind = 'investigation' AND lifted_at IS NULL`,
      [deckId]);
    for (const b of blocks) {
      await liftAccountBlock(client, { blockId: b.id, kinds: ["investigation"], actorId: req.user.id, note });
    }
    await logEvidence(client, { deckId, actorId: req.user.id, event: "seal_undone", note });
    return lifted;
  });
  if (!result) return res.status(404).json({ error: "Not found" });
  notifyDeckStatus(result);
  await dropUndecidedEvidence(deckId, { actorId: req.user.id, kind: "csam" });
  announceModerators(deckId);
  res.json({ deck_id: deckId, undone: true });
});

// Pas nadat de politie zei dat het weg mag: het deck met al zijn bestanden
// verdwijnt voor iedereen en het account van de eigenaar wordt verwijderd. Het
// bewijspakket blijft staan tot je het zelf wist.
router.post("/sealed/:deckId/finalize", async (req, res) => {
  if (!confirmed(req, res)) return;
  const note = readNote(req, res);
  if (!note) return;
  const { deckId } = req.params;
  const result = await transaction(async (client) => {
    const { rows: [deck] } = await client.query(
      `SELECT user_id FROM decks WHERE id = $1 AND sealed_at IS NOT NULL AND deleted_at IS NULL FOR UPDATE`,
      [deckId]);
    if (!deck) return null;
    const { rows: users } = await client.query(
      `SELECT $2::uuid AS id WHERE $2::uuid IS NOT NULL
       UNION SELECT recipient_id FROM deck_shares WHERE deck_id = $1 AND revoked_at IS NULL`,
      [deckId, deck.user_id]);
    const { rows: cards } = await client.query(
      `SELECT media FROM cards WHERE deck_id = $1 AND media IS NOT NULL`, [deckId]);
    const row = await deleteDeckForEveryone(client, deckId);
    const { rows: [inv] } = await client.query(
      `SELECT id FROM account_blocks WHERE deck_id = $1 AND kind = 'investigation' AND lifted_at IS NULL`,
      [deckId]);
    // Was het account beschermd (beheerder, moderator), dan had het geen
    // onderzoeksblokkade en blijft het bestaan.
    if (inv && deck.user_id) {
      await blockAccount(client, {
        userId: deck.user_id, kind: "deleted", moderatorId: req.user.id, deckId,
        reason: "illegal", message: "Account verwijderd na onderzoek.",
      });
      await liftAccountBlock(client, { blockId: inv.id, kinds: ["investigation"], actorId: req.user.id, note });
    }
    await logEvidence(client, { deckId, actorId: req.user.id, event: "seal_finalized", note });
    return { row, users: users.map((u) => u.id), media: cards.flatMap((c) => mediaIds(c.media)), owner: deck.user_id };
  });
  if (!result) return res.status(404).json({ error: "Not found" });
  invalidateMediaLock();
  notifyDeckDeleted(result.row, result.users);
  await releaseMedia(result.media, result.owner);
  res.json({ deck_id: deckId, deleted: true });
});

// ── Bewijs ───────────────────────────────────────────────────────────────
router.get("/evidence/:id/log", async (req, res) => {
  const { rows } = await pool.query(
    `SELECT l.event, l.note, l.created_at, u.username AS actor_username
       FROM evidence_log l LEFT JOIN users u ON u.id = l.actor_id
      WHERE l.case_id = $1
         OR (l.case_id IS NULL AND l.deck_id = (SELECT deck_id FROM evidence_cases WHERE id = $1))
      ORDER BY l.id`, [req.params.id]);
  res.json({ log: rows });
});

router.post("/evidence/:id/log", async (req, res) => {
  const event = req.body?.event;
  if (event !== "opened" && event !== "transferred") {
    return res.status(400).json({ error: "event must be opened or transferred" });
  }
  const note = readNote(req, res);
  if (!note) return;
  const { rows: [c] } = await pool.query(`SELECT deck_id FROM evidence_cases WHERE id = $1`, [req.params.id]);
  if (!c) return res.status(404).json({ error: "Not found" });
  await logEvidence(pool, { caseId: req.params.id, deckId: c.deck_id, actorId: req.user.id, event, note });
  res.status(201).json({ id: req.params.id, event });
});

router.put("/evidence/:id/hold", async (req, res) => {
  const hold = req.body?.hold;
  if (typeof hold !== "boolean") return res.status(400).json({ error: "hold must be a boolean" });
  const note = readNote(req, res);
  if (!note) return;
  const { rows: [c] } = await pool.query(
    `UPDATE evidence_cases SET hold = $2 WHERE id = $1 AND erased_at IS NULL RETURNING deck_id`,
    [req.params.id, hold]);
  if (!c) return res.status(404).json({ error: "Not found" });
  await logEvidence(pool, {
    caseId: req.params.id, deckId: c.deck_id, actorId: req.user.id, event: hold ? "hold_on" : "hold_off", note,
  });
  res.json({ id: req.params.id, hold });
});

router.delete("/evidence/:id", async (req, res) => {
  if (!confirmed(req, res)) return;
  const note = readNote(req, res);
  if (!note) return;
  try {
    if (!(await eraseEvidence(req.params.id, { actorId: req.user.id, note }))) {
      return res.status(404).json({ error: "Not found" });
    }
    res.json({ id: req.params.id, erased: true });
  } catch (err) {
    if (!(err instanceof EvidenceElsewhere)) throw err;
    res.status(409).json({ error: err.message, code: "evidence_elsewhere", host: err.host });
  }
});

export default router;
