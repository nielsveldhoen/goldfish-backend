// Uitnodigingslinks (migratie 063): iemand uitnodigen voor Goldfish en daarbij
// meteen decks meegeven. De uitnodiger verstuurt de link zelf (mail, chat).
// Registreren met een code: POST /auth/register { invite }.
import express from "express";
import { pool } from "../db.js";
import { authMiddleware } from "../middleware/auth.js";
import { inviteLimiter, invitePreviewLimiter } from "../middleware/limiters.js";
import { requestContact } from "./contacts.js";
import { GOLDFISH_USER_ID } from "./admin.js";
import {
  INVITE_DAYS, INVITE_MAX_DECKS, INVITE_MAX_USES,
  announceRedeemed, findInvite, hashInviteCode, isInviteCode, newInviteCode,
  redeemInvite, shapeRedeemed, shareableDeckSql,
} from "../utils/invites.js";

const router = express.Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const serverError = (res, err) => {
  console.error(err);
  res.status(500).json({ error: "Server error" });
};

// ========================
// POST /invites { deck_ids } — nieuwe link
// ========================
// Eigen decks en publieke decks mogen mee, een besloten deck van een ander niet
// (zie shareableDeckSql). Een lege lijst = alleen uitnodigen. De code komt alleen in dit
// antwoord terug.
router.post("/", authMiddleware, inviteLimiter, async (req, res) => {
  const ids = req.body?.deck_ids ?? [];
  if (!Array.isArray(ids) || ids.length > INVITE_MAX_DECKS
      || !ids.every((id) => typeof id === "string" && UUID_RE.test(id))) {
    return res.status(400).json({ error: `deck_ids must be at most ${INVITE_MAX_DECKS} deck ids` });
  }
  const deckIds = [...new Set(ids.map((id) => id.toLowerCase()))];

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const { rows: decks } = await client.query(
      `SELECT d.id, d.user_id FROM decks d
        WHERE d.id = ANY($1::uuid[]) AND ${shareableDeckSql("$2::uuid")}`,
      [deckIds, req.user.id]
    );
    if (decks.length !== deckIds.length) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Deck not found", code: "deck_not_found" });
    }
    // De decks van goldfish zelf zijn nog niet voor iedereen (routes/admin.js):
    // de ontvanger zou ze niet krijgen.
    if (decks.some((d) => d.user_id === GOLDFISH_USER_ID)) {
      await client.query("ROLLBACK");
      return res.status(403).json({ error: "Deck cannot be shared yet", code: "deck_not_shareable" });
    }
    const code = newInviteCode();
    const { rows: [invite] } = await client.query(
      `INSERT INTO invites (inviter_id, code_hash, max_uses, expires_at)
       VALUES ($1, $2, $3, NOW() + make_interval(days => $4))
       RETURNING id, expires_at, max_uses`,
      [req.user.id, hashInviteCode(code), INVITE_MAX_USES, INVITE_DAYS]
    );
    await client.query(
      `INSERT INTO invite_decks (invite_id, position, deck_id, title)
       SELECT $1, t.ord, d.id, d.title
         FROM unnest($2::uuid[]) WITH ORDINALITY AS t(id, ord) JOIN decks d ON d.id = t.id`,
      [invite.id, deckIds]
    );
    await client.query("COMMIT");
    res.status(201).json({ ...invite, code });
  } catch (err) {
    await client?.query("ROLLBACK").catch(() => {});
    serverError(res, err);
  } finally {
    client?.release();
  }
});

// ========================
// GET /invites — mijn links die nog werken
// ========================
router.get("/", authMiddleware, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT * FROM (
         SELECT i.id, i.created_at, i.expires_at, i.max_uses,
                (SELECT COUNT(*)::int FROM invite_claims c
                  WHERE c.invite_id = i.id AND c.redeemed_at IS NOT NULL) AS uses,
                ARRAY(SELECT t.title FROM invite_decks t
                       WHERE t.invite_id = i.id ORDER BY t.position) AS deck_titles
           FROM invites i
          WHERE i.inviter_id = $1 AND i.revoked_at IS NULL AND i.expires_at > NOW()) x
        WHERE uses < max_uses
        ORDER BY created_at DESC LIMIT 100`,
      [req.user.id]
    );
    res.json(rows);
  } catch (err) {
    serverError(res, err);
  }
});

// ========================
// DELETE /invites/:id — link intrekken
// ========================
// Wie hem al gebruikte houdt zijn decks.
router.delete("/:id", authMiddleware, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: "Invite not found" });
  try {
    const { rowCount } = await pool.query(
      `UPDATE invites SET revoked_at = COALESCE(revoked_at, NOW())
        WHERE id = $1 AND inviter_id = $2`,
      [req.params.id, req.user.id]
    );
    if (rowCount === 0) return res.status(404).json({ error: "Invite not found" });
    res.status(204).end();
  } catch (err) {
    serverError(res, err);
  }
});

// ========================
// GET /invites/:code — wat zit er in deze link? Zonder login.
// ========================
router.get("/:code", invitePreviewLimiter, async (req, res) => {
  try {
    const invite = await findInvite(pool, req.params.code);
    if (!invite) return res.status(404).json({ error: "Invite not found", code: "invite_invalid" });
    const { rows } = await pool.query(
      `SELECT d.title,
              (SELECT COUNT(*)::int FROM cards c
                WHERE c.deck_id = d.id AND c.deleted_at IS NULL) AS card_count
         FROM invite_decks i JOIN decks d ON d.id = i.deck_id
        WHERE i.invite_id = $1 AND ${shareableDeckSql("$2::uuid")}
        ORDER BY i.position`,
      [invite.id, invite.inviter_id]
    );
    res.json({
      inviter_username: invite.inviter_username,
      expires_at: invite.expires_at,
      decks: rows,
    });
  } catch (err) {
    serverError(res, err);
  }
});

// ========================
// POST /invites/:code/claim — met een bestaand account
// ========================
router.post("/:code/claim", authMiddleware, inviteLimiter, async (req, res) => {
  if (!isInviteCode(req.params.code)) {
    return res.status(404).json({ error: "Invite not found", code: "invite_invalid" });
  }
  let client;
  try {
    const invite = await findInvite(pool, req.params.code);
    if (!invite) return res.status(404).json({ error: "Invite not found", code: "invite_invalid" });
    if (invite.inviter_id === req.user.id) {
      return res.status(400).json({ error: "This is your own invite", code: "own_invite" });
    }
    client = await pool.connect();
    await client.query("BEGIN");
    const result = await redeemInvite(client, invite.id, req.user.id);
    await client.query("COMMIT");
    if (!result?.valid) {
      return res.status(404).json({ error: "Invite not found", code: "invite_invalid" });
    }
    announceRedeemed(req.user.id, result);
    res.json(shapeRedeemed(result));
  } catch (err) {
    await client?.query("ROLLBACK").catch(() => {});
    serverError(res, err);
  } finally {
    client?.release();
  }
});

// ========================
// POST /invites/:id/contact — contactverzoek aan wie mij uitnodigde
// ========================
// Niet vanzelf: een link kan zijn doorgestuurd aan iemand die de uitnodiger
// niet kent. Een gewoon verzoek dus, dat de uitnodiger accepteert of niet.
router.post("/:id/contact", authMiddleware, inviteLimiter, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: "Invite not found" });
  try {
    const { rows } = await pool.query(
      `SELECT i.inviter_id FROM invites i
         JOIN invite_claims c ON c.invite_id = i.id
        WHERE i.id = $1 AND c.user_id = $2 AND c.redeemed_at IS NOT NULL
          AND i.inviter_id <> $2`,
      [req.params.id, req.user.id]
    );
    if (rows.length === 0) return res.status(404).json({ error: "Invite not found" });
    const contact = await requestContact(req.user.id, rows[0].inviter_id);
    if (!contact) return res.status(409).json({ error: "already_exists" });
    res.status(201).json(contact);
  } catch (err) {
    serverError(res, err);
  }
});

export default router;
