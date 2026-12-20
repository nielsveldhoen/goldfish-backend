// Mijn account is geblokkeerd door een moderator (migratie 067). Deze routes
// staan op de vaste lijst van een geblokkeerd account (utils/accountBlock.js);
// aanpassen van kaarten gaat via de gewone PUT/DELETE /cards/:id.
//
//   GET  /account/block            { block: null } of waarom + de decks die ik mag aanpassen
//   GET  /account/block/decks/:id  de kaarten van zo'n deck
//   POST /account/block/request    { note } — deblokkade aanvragen
//   GET  /account/media-key        sleutel voor foto's van geblokkeerde decks
import express from "express";
import { pool } from "../db.js";
import { authMiddleware } from "../middleware/auth.js";
import { flagLimiter } from "../middleware/limiters.js";
import { caseNumber, restrictedEditableSql, SUPPORT_EMAIL } from "../utils/accountBlock.js";
import { mediaKeyFor } from "../utils/mediaLock.js";
import { announceModerators } from "./flags.js";
import { fixStateSql, pendingFixSql, submitFixes } from "../utils/flagFixes.js";

const router = express.Router();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const serverError = (res, err) => {
  console.error(err);
  res.status(500).json({ error: "Server error" });
};

// Een onderzoek gaat voor een gewone blokkade: dan is er niets aan te vragen.
async function activeBlock(userId) {
  const { rows: [b] } = await pool.query(
    `SELECT * FROM account_blocks
      WHERE user_id = $1 AND lifted_at IS NULL AND kind IN ('blocked', 'investigation')
      ORDER BY (kind = 'investigation') DESC LIMIT 1`,
    [userId]);
  return b ?? null;
}

router.get("/block", authMiddleware, async (req, res) => {
  try {
    const b = await activeBlock(req.user.id);
    if (!b) return res.json({ block: null });
    const block = {
      id: b.id, case_number: caseNumber(b.case_no), created_at: b.created_at,
      investigation: b.kind === "investigation", support_email: SUPPORT_EMAIL,
    };
    if (block.investigation) return res.json({ block, decks: [] });
    const { rows: decks } = await pool.query(
      `SELECT d.id, d.title, d.description, d.blocked_at, d.updated_at,
              bl.id AS block_id, bl.message AS block_message,
              bl.requested_at AS block_requested_at, bl.refused_note AS block_refused_note,
              (SELECT count(*)::int FROM cards c WHERE c.deck_id = d.id AND c.deleted_at IS NULL) AS card_count,
              (SELECT count(*)::int FROM content_flags f LEFT JOIN cards c ON c.id = f.card_id
                WHERE f.deck_id = d.id AND f.status = 'open'
                  AND f.reason NOT IN ('illegal', 'inappropriate')
                  AND (f.card_id IS NULL OR c.deleted_at IS NULL)) AS flag_count
         FROM decks d
         LEFT JOIN deck_blocks bl ON bl.deck_id = d.id AND bl.lifted_at IS NULL
        WHERE ${restrictedEditableSql("$1")}
        ORDER BY d.blocked_at DESC NULLS LAST, d.title`,
      [req.user.id]);
    res.json({
      block: {
        ...block, reason: b.reason, message: b.message, requested_at: b.requested_at,
        request_note: b.request_note, refused_at: b.refused_at, refused_note: b.refused_note,
      },
      decks,
    });
  } catch (err) {
    serverError(res, err);
  }
});

router.get("/block/decks/:id", authMiddleware, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: "Deck not found" });
  try {
    const { rows: [deck] } = await pool.query(
      `SELECT d.id, d.title, d.description, d.blocked_at, d.updated_at FROM decks d
        WHERE d.id = $1 AND ${restrictedEditableSql("$2")}`,
      [req.params.id, req.user.id]);
    if (!deck) return res.status(404).json({ error: "Deck not found" });
    const { rows: cards } = await pool.query(
      `SELECT c.id, c.question, c.answer, c.media, c.updated_at,
              COALESCE((SELECT json_agg(json_build_object('reason', f.reason, 'note', f.note) ORDER BY f.created_at)
                          FROM content_flags f
                         WHERE f.card_id = c.id AND f.status = 'open'
                           AND f.reason NOT IN ('illegal', 'inappropriate')), '[]'::json) AS flags,
              (SELECT ${fixStateSql("f")} FROM content_flags f
                WHERE f.card_id = c.id AND ${pendingFixSql("f")} LIMIT 1) AS fix_state
         FROM cards c
        WHERE c.deck_id = $1 AND c.deleted_at IS NULL
        ORDER BY c.sort_key NULLS LAST, c.created_at
        LIMIT 5000`,
      [deck.id]);
    const { rows: flags } = await pool.query(
      `SELECT reason, note FROM content_flags
        WHERE deck_id = $1 AND card_id IS NULL AND status = 'open'
          AND reason NOT IN ('illegal', 'inappropriate')
        ORDER BY created_at`,
      [deck.id]);
    const { rows: [fix] } = await pool.query(
      `SELECT ${fixStateSql("f")} AS state FROM content_flags f
        WHERE f.deck_id = $1 AND f.card_id IS NULL AND ${pendingFixSql("f")} LIMIT 1`,
      [deck.id]);
    res.json({ deck: { ...deck, fix_state: fix?.state ?? null }, cards, flags });
  } catch (err) {
    serverError(res, err);
  }
});

router.post("/block/request", authMiddleware, flagLimiter, async (req, res) => {
  const note = typeof req.body?.note === "string" ? req.body.note.trim() : "";
  if (!note) return res.status(400).json({ error: "note is required", code: "note_required" });
  if (note.length > 1000) return res.status(400).json({ error: "note is at most 1000 characters" });
  try {
    const b = await activeBlock(req.user.id);
    if (!b || b.kind !== "blocked") return res.status(404).json({ error: "Block not found" });
    await pool.query(
      `UPDATE account_blocks SET requested_at = now(), request_note = $2
        WHERE id = $1 AND lifted_at IS NULL`,
      [b.id, note]);
    // Meteen ook vrijgave vragen voor zijn geblokkeerde decks: de gewone knop
    // daarvoor kan hij nu niet bereiken.
    const { rows: decks } = await pool.query(
      `UPDATE deck_blocks bl SET requested_at = now(), request_note = $2
         FROM decks d
        WHERE d.id = bl.deck_id AND d.user_id = $1 AND d.deleted_at IS NULL
          AND d.sealed_at IS NULL AND bl.lifted_at IS NULL
        RETURNING bl.deck_id`,
      [req.user.id, note]);
    for (const d of decks) await submitFixes(pool, d.deck_id);
    announceModerators(b.deck_id);
    res.json({ id: b.id, requested: true });
  } catch (err) {
    serverError(res, err);
  }
});

router.get("/media-key", authMiddleware, (req, res) => res.json(mediaKeyFor(req.user.id)));

export default router;
