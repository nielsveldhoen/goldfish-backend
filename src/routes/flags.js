// Meldingen "moet bewerkt worden" (migratie 065). Iedereen die een deck mag
// lezen meldt een kaart of het hele deck, met een reden.
//
// Gewone redenen: de eigenaar en alle editors hebben open meldingen op hun Te
// doen-lijst tot één van hen hem sluit: "markeer als afgehandeld" (resolved)
// of "wordt niet aangepast" (rejected). `edited_since` zegt of de kaart (of
// bij een deckmelding iets in het deck) sinds de melding is aangepast.
//
// Illegale en ongepaste inhoud gaat alléén naar de moderators
// (users.is_moderator + ADMIN_USERS), niet naar eigenaar of editors. Een
// moderator wijst af, stuurt de eigenaar een waarschuwing, blokkeert het deck
// (migratie 066: 4e deckstatus; sinds 067 ziet alleen de eigenaar de inhoud
// nog), verwijdert het deck voor iedereen, blokkeert of verwijdert het account
// van de eigenaar, of verzegelt het deck (mogelijk kindermisbruik, 067).
// Bij een melding "illegaal" wordt het deck meteen onvindbaar voor nieuwe
// mensen (listableDeckSql) en het bewijs vastgelegd (utils/evidence.js).
// Na een deckblokkade past de eigenaar het deck aan en vraagt vrijgave aan;
// een moderator geeft vrij of wijst af.
//
// Is een melding gesloten, dan krijgt de melder een Te doen-punt tot hij het
// gezien heeft.
//
//   POST   /flags                      { deck_id, card_ids?, reason, note? } → { flags }
//   GET    /flags/todo                 { flags, updates, warnings, is_moderator, moderation_count }
//   GET    /flags/moderation           open moderatiemeldingen (alleen moderators)
//   GET    /flags/deck/:id             open meldingen op één deck (editor: alle gewone, anders eigen)
//   POST   /flags/:id/handle           { status: 'resolved' | 'rejected', note? } (editor)
//   POST   /flags/:id/fix              { action: accept | refuse, message? } (moderator; 069)
//   POST   /flags/:id/fix/submit       eigenaar: kaart of deck is aangepast, naar de moderator
//   POST   /flags/:id/fix/seen         eigenaar zag het akkoord
//   POST   /flags/:id/moderate         { action, message?, confirm? } (moderator; zie DECK_ACTIONS)
//   POST   /flags/:id/seen             melder heeft de afhandeling gezien
//   POST   /flags/warnings/:id/seen    gewaarschuwde heeft de waarschuwing gezien
//   GET    /flags/moderation/decks/:id  deck bekijken: kaarten, meldingen, log eigenaar
//   POST   /flags/moderation/decks/:id/moderate  { action, message? } besluit op deckniveau
//   POST   /flags/blocks/:id/request   { note } eigenaar vraagt vrijgave aan
//   POST   /flags/blocks/:id/lift      { note? } moderator geeft vrij
//   POST   /flags/blocks/:id/refuse    { note } moderator wijst het verzoek af
//   POST   /flags/blocks/:id/seen      eigenaar zag afwijzing/vrijgave
//   DELETE /flags/:id                  eigen open melding intrekken
//
// Na elke wijziging krijgen de betrokkenen `flags_changed` met het deck-id;
// de app haalt dan opnieuw op.
import express from "express";
import { pool } from "../db.js";
import { authMiddleware } from "../middleware/auth.js";
import { flagLimiter } from "../middleware/limiters.js";
import { canReadDeckSql, canEditDeckSql } from "../utils/deckAccess.js";
import { securityEvent, clientIp } from "../utils/securityLog.js";
import {
  acceptFixes, fixChangedSql, fixStateSql, pendingFixSql, reopenFix, reopenFixes, requestFixes,
  FIX_SEEN, submitFixes, unresolvedFixSql,
} from "../utils/flagFixes.js";
import { adminNames } from "./admin.js";
import { broadcast, closeRestrictedSockets, closeUserSockets, onDeckContent } from "../ws.js";
import {
  blockDeck, liftBlock, deleteDeckForEveryone, notifyDeckStatus, notifyDeckDeleted, sealDeck,
} from "../utils/deckModeration.js";
import { blockAccount, caseNumber, liftAccountBlock, SUPPORT_EMAIL } from "../utils/accountBlock.js";
import {
  captureEvidence, decideEvidence, dropUndecidedEvidence, logEvidence,
} from "../utils/evidence.js";
import { mediaIds, releaseMedia } from "../utils/mediaCleanup.js";
import { mailer } from "../utils/sendVerificationEmail.js";

const router = express.Router();

export const FLAG_REASONS = [
  "incorrect", "incomplete", "wrong_media", "illegal", "inappropriate",
  "no_attribution", "unclear", "typo", "duplicate", "other",
];
// Redenen die alleen bij de moderators komen.
export const MODERATED_REASONS = ["illegal", "inappropriate"];
const MAX_NOTE = 1000;
const MAX_WARNING = 2000;
const MAX_CARDS = 200;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const serverError = (res, err) => {
  console.error(err);
  res.status(500).json({ error: "Server error" });
};

// SQL: of user `param` moderator is. `namesParam` = adminNames().
const isModeratorSql = (param, namesParam) =>
  `EXISTS (SELECT 1 FROM users _m WHERE _m.id = ${param}
            AND (_m.is_moderator OR lower(_m.username) = ANY(${namesParam}::text[])))`;
const moderatedSql = (alias) =>
  `${alias}.reason IN (${MODERATED_REASONS.map((r) => `'${r}'`).join(", ")})`;

export async function isModerator(userId, db = pool) {
  const { rows } = await db.query(`SELECT ${isModeratorSql("$1", "$2")} AS ok`, [userId, adminNames()]);
  return rows[0].ok === true;
}

// Kolommen voor één melding zoals de app hem krijgt. $1 = de vragende user.
// can_open: of ik het deck kan openen. edited_since: of de kaart (bij een
// deckmelding: het deck of een kaart erin) is aangepast na de (laatste)
// melding. Bij een moderatiebesluit blijft de moderator anoniem voor de melder.
// De kaart zelf alleen voor wie de inhoud mag zien: een melder zonder toegang
// (meer) krijgt hem niet via zijn eigen melding. $1 = de vragende user; de
// moderatielijsten gebruiken MODERATION_SELECT.
const flagSelect = (cardFor) => `
  f.id, f.deck_id, d.title AS deck_title, f.card_id,
  ${cardFor("question")}, ${cardFor("answer")}, ${cardFor("media")},
  f.reason, f.note, u.username AS reporter_username,
  (f.reporter_id = $1) AS mine, f.status, f.handled_note,
  CASE WHEN f.moderation_action IS NULL THEN h.username END AS handled_by_username,
  -- De melder ziet niet dat het om mogelijk kindermisbruik ging (067).
  CASE f.moderation_action WHEN 'seal_deck' THEN 'block_deck' ELSE f.moderation_action END AS moderation_action,
  f.handled_at, f.created_at, f.updated_at,
  ${canReadDeckSql("d", "$1")} AS can_open,
  CASE WHEN f.card_id IS NOT NULL THEN c.updated_at > f.updated_at
       ELSE d.updated_at > f.updated_at OR EXISTS (
         SELECT 1 FROM cards _c WHERE _c.deck_id = f.deck_id AND _c.updated_at > f.updated_at)
  END AS edited_since`;
const FLAG_SELECT = flagSelect((col) =>
  `CASE WHEN ${canReadDeckSql("d", "$1")} THEN c.${col} END AS card_${col}`);
const MODERATION_SELECT = flagSelect((col) =>
  // Van een verwijderde kaart zijn de foto's en het geluid al gewist.
  `CASE WHEN d.sealed_at IS NULL${col === "media" ? " AND c.deleted_at IS NULL AND d.deleted_at IS NULL" : ""}
        THEN c.${col} END AS card_${col}`);
const flagFrom = (deck) => `
  FROM content_flags f
  JOIN decks d ON d.id = f.deck_id${deck}
  LEFT JOIN cards c ON c.id = f.card_id
  LEFT JOIN users u ON u.id = f.reporter_id
  LEFT JOIN users h ON h.id = f.handled_by`;
const FLAG_FROM = flagFrom(" AND d.deleted_at IS NULL");
// Voor moderators: ook als het deck intussen verwijderd is.
const MODERATION_FROM = flagFrom("");
// Een melding op een (zacht) verwijderde kaart telt niet meer als open werk.
const LIVE_CARD = `(f.card_id IS NULL OR c.deleted_at IS NULL)`;

// Eigenaar + editors van een deck: wie gewone meldingen op zijn lijst krijgt.
async function editorIds(db, deckId) {
  const { rows } = await db.query(
    `SELECT user_id AS id FROM decks WHERE id = $1 AND user_id IS NOT NULL
     UNION
     SELECT recipient_id FROM deck_shares
      WHERE deck_id = $1 AND revoked_at IS NULL AND accepted_at IS NOT NULL AND can_edit`,
    [deckId]
  );
  return rows.map((r) => r.id);
}

async function moderatorIds(db) {
  const { rows } = await db.query(
    `SELECT id FROM users WHERE is_moderator OR lower(username) = ANY($1::text[])`,
    [adminNames()]
  );
  return rows.map((r) => r.id);
}

// Moderatiemeldingen naar de moderators, gewone naar de editors; [extra]
// (melder, gewaarschuwde) altijd.
async function announce(deckId, { moderated, extra = [] }) {
  const ids = new Set([
    ...(moderated ? await moderatorIds(pool) : await editorIds(pool, deckId)),
    ...extra.filter(Boolean),
  ]);
  for (const id of ids) broadcast(id, "flags_changed", [{ deck_id: deckId }]);
}
const announceLater = (deckId, opts) =>
  announce(deckId, opts).catch((err) => console.error("[flags] broadcast failed:", err));

export const announceModerators = (deckId) => announceLater(deckId, { moderated: true });

// Kolommen voor een deckblokkade zoals de eigenaar en de moderator hem zien.
// Wie blokkeerde of vrijgaf blijft anoniem.
const BLOCK_SELECT = `
  b.id, b.deck_id, d.title AS deck_title, b.reason, b.message, b.created_at,
  b.requested_at, b.request_note, b.refused_at, b.refused_note,
  b.lifted_at, b.lift_note, b.owner_seen_at IS NOT NULL AS owner_seen`;

// Open aanpassingen na een melding "illegaal" (069): op de moderatiepagina tot
// een moderator akkoord geeft. Een verzegeld deck is aan de beheerder.
const OPEN_FIX = `(${pendingFixSql("f")} AND d.sealed_at IS NULL)`;
// Voor moderators hoort daar ook bij wat intussen verwijderd is, zelfs als er nog
// geen besluit was: dat blijft staan tot een moderator op "opgelost" drukt.
const GONE = `(d.deleted_at IS NOT NULL OR (f.card_id IS NOT NULL AND c.deleted_at IS NOT NULL))`;
const MODERATOR_FIX = `(d.sealed_at IS NULL
  AND (${unresolvedFixSql("f")} OR (f.status = 'open' AND ${moderatedSql("f")} AND ${GONE})))`;
const MODERATOR_STATE = `(CASE WHEN ${GONE} THEN 'deleted' ELSE ${fixStateSql("f")} END)`;
const FIX_SELECT = `${MODERATOR_STATE} AS fix_state, f.fix_requested_at,
  d.blocked_at IS NOT NULL AS deck_blocked, d.deleted_at IS NOT NULL AS deck_deleted`;

// Open vrijgaveverzoeken (moderators): voor het aantal en de lijst.
const OPEN_REQUESTS = `
  FROM deck_blocks b JOIN decks d ON d.id = b.deck_id AND d.deleted_at IS NULL
 WHERE b.lifted_at IS NULL AND b.requested_at IS NOT NULL AND d.sealed_at IS NULL`;

function readText(body, key, max) {
  const value = body?.[key];
  if (value != null && typeof value !== "string") return { error: `${key} must be a string` };
  const text = typeof value === "string" ? value.trim() : "";
  if (text.length > max) return { error: `${key} is at most ${max} characters` };
  return { text };
}

// ========================
// POST /flags — melden
// ========================
router.post("/", authMiddleware, flagLimiter, async (req, res) => {
  const { deck_id: deckId, card_ids: rawCardIds, reason } = req.body ?? {};
  if (typeof deckId !== "string" || !UUID_RE.test(deckId)) {
    return res.status(400).json({ error: "deck_id is required" });
  }
  if (!FLAG_REASONS.includes(reason)) {
    return res.status(400).json({ error: "reason is invalid", reasons: FLAG_REASONS });
  }
  const { text: note, error } = readText(req.body, "note", MAX_NOTE);
  if (error) return res.status(400).json({ error });
  // "Anders" zegt niets zonder uitleg.
  if (reason === "other" && !note) {
    return res.status(400).json({ error: "note is required for reason other", code: "note_required" });
  }
  if (rawCardIds != null && (!Array.isArray(rawCardIds) || rawCardIds.length > MAX_CARDS
      || !rawCardIds.every((id) => typeof id === "string" && UUID_RE.test(id)))) {
    return res.status(400).json({ error: `card_ids must be at most ${MAX_CARDS} card ids` });
  }
  const cardIds = [...new Set((rawCardIds ?? []).map((id) => id.toLowerCase()))];

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const { rows: [deck] } = await client.query(
      `SELECT d.id, ${canReadDeckSql("d", "$2")} AS can_read FROM decks d
        WHERE d.id = $1 AND d.deleted_at IS NULL
          -- Een openbaar deck kun je melden zonder het eerst te volgen.
          AND (${canReadDeckSql("d", "$2")}
               OR (d.is_public AND d.blocked_at IS NULL AND d.sealed_at IS NULL))`,
      [deckId, req.user.id]
    );
    // Losse kaarten alleen voor wie het deck heeft: een ander ziet ze niet.
    if (!deck || (cardIds.length && !deck.can_read)) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Deck not found" });
    }
    if (cardIds.length) {
      const { rows } = await client.query(
        `SELECT id FROM cards WHERE id = ANY($1::uuid[]) AND deck_id = $2 AND deleted_at IS NULL`,
        [cardIds, deckId]
      );
      if (rows.length !== cardIds.length) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "Card not found" });
      }
    }
    // Per doel: een open melding van mij bijwerken, anders een nieuwe.
    const targets = cardIds.length ? cardIds : [null];
    const ids = [];
    let changedFromModerated = false;
    for (const cardId of targets) {
      const { rows: [existing] } = await client.query(
        `SELECT id, ${moderatedSql("content_flags")} AS moderated FROM content_flags
          WHERE reporter_id = $1 AND deck_id = $2 AND card_id IS NOT DISTINCT FROM $3
            AND status = 'open'
          FOR UPDATE`,
        [req.user.id, deckId, cardId]
      );
      if (existing) {
        if (existing.moderated !== MODERATED_REASONS.includes(reason)) changedFromModerated = true;
        await client.query(
          `UPDATE content_flags SET reason = $2, note = $3, updated_at = now() WHERE id = $1`,
          [existing.id, reason, note || null]
        );
        ids.push(existing.id);
      } else {
        const { rows: [row] } = await client.query(
          `INSERT INTO content_flags (deck_id, card_id, reporter_id, reason, note)
           VALUES ($1, $2, $3, $4, $5) RETURNING id`,
          [deckId, cardId, req.user.id, reason, note || null]
        );
        ids.push(row.id);
      }
    }
    await client.query("COMMIT");
    const { rows: flags } = await pool.query(
      `SELECT ${FLAG_SELECT} ${FLAG_FROM} WHERE f.id = ANY($2::uuid[]) ORDER BY f.created_at`,
      [req.user.id, ids]
    );
    const moderated = MODERATED_REASONS.includes(reason);
    // Meteen vastleggen, vóór de eigenaar iets kan wijzigen (hij weet nog van
    // niets). Lukt het niet, dan gaat de melding gewoon door.
    if (reason === "illegal") await captureEvidence(deckId, { actorId: req.user.id });
    announceLater(deckId, { moderated, extra: [req.user.id] });
    // Wisselde een melding tussen gewoon en moderatie, dan moet de andere
    // groep hem ook van zijn lijst halen.
    if (changedFromModerated) announceLater(deckId, { moderated: !moderated });
    res.status(201).json({ flags });
  } catch (err) {
    await client?.query("ROLLBACK").catch(() => {});
    serverError(res, err);
  } finally {
    client?.release();
  }
});

// ========================
// GET /flags/todo — mijn Te doen-lijst
// ========================
// flags: open gewone meldingen op decks die ik mag bewerken (ook die ik zelf
// meldde). updates: mijn eigen gesloten meldingen die ik nog niet zag.
// warnings: waarschuwingen van een moderator aan mij. Voor moderators ook
// hoeveel moderatiemeldingen er open staan (de lijst zelf: /flags/moderation).
router.get("/todo", authMiddleware, async (req, res) => {
  try {
    const { rows: flags } = await pool.query(
      `SELECT ${FLAG_SELECT}, true AS can_handle
         ${FLAG_FROM}
        WHERE f.status = 'open' AND ${LIVE_CARD} AND NOT ${moderatedSql("f")}
          AND ${canEditDeckSql("d", "$1")}
        ORDER BY f.updated_at DESC
        LIMIT 500`,
      [req.user.id]
    );
    const { rows: updates } = await pool.query(
      `SELECT ${FLAG_SELECT}, false AS can_handle
         ${FLAG_FROM}
        WHERE f.reporter_id = $1 AND f.status <> 'open' AND f.reporter_seen_at IS NULL
        ORDER BY f.handled_at DESC
        LIMIT 200`,
      [req.user.id]
    );
    const { rows: warnings } = await pool.query(
      // Een waarschuwing vervalt als er niets meer te doen is: de kaart of het
      // deck is weg, of een moderator gaf daarna akkoord op de aanpassing. In
      // het logboek van de moderators blijft hij staan. deck_id en card_id
      // alleen als de eigenaar ze nog kan openen.
      `SELECT w.id, w.reason, w.message, w.deck_title, w.card_question, w.created_at,
              CASE WHEN d.sealed_at IS NULL THEN d.id END AS deck_id,
              CASE WHEN d.sealed_at IS NULL THEN c.id END AS card_id
         FROM user_warnings w
         JOIN decks d ON d.id = w.deck_id AND d.user_id = w.user_id AND d.deleted_at IS NULL
         LEFT JOIN cards c ON c.id = w.card_id AND c.deck_id = d.id AND c.deleted_at IS NULL
        WHERE w.user_id = $1 AND w.seen_at IS NULL
          AND (w.card_question IS NULL OR c.id IS NOT NULL)
          AND NOT EXISTS (
            SELECT 1 FROM content_flags f
             WHERE f.deck_id = w.deck_id AND f.card_id IS NOT DISTINCT FROM w.card_id
               AND f.reason = w.reason AND f.fix_accepted_at > w.created_at)
        ORDER BY w.created_at DESC`,
      [req.user.id]
    );
    // Mijn geblokkeerde decks, en afwijzingen/vrijgaven die ik nog niet zag.
    const { rows: blocks } = await pool.query(
      `SELECT ${BLOCK_SELECT}
         FROM deck_blocks b JOIN decks d ON d.id = b.deck_id AND d.deleted_at IS NULL
        WHERE d.user_id = $1
          -- Actief blijft staan tot vrijgave; een vrijgave tot ik hem zag.
          AND (b.lifted_at IS NULL OR b.owner_seen_at IS NULL)
        ORDER BY b.created_at DESC
        LIMIT 200`,
      [req.user.id]
    );
    // Wat ik in mijn decks nog moet aanpassen (rood) of heb aangepast (oranje).
    const { rows: fixes } = await pool.query(
      `SELECT f.id, f.deck_id, f.card_id, ${fixStateSql("f")} AS state
         FROM content_flags f JOIN decks d ON d.id = f.deck_id AND d.deleted_at IS NULL
        WHERE d.user_id = $1 AND ${OPEN_FIX}
        LIMIT 500`,
      [req.user.id]
    );
    // Goedgekeurd, en ik zag dat bericht nog niet.
    const { rows: approvals } = await pool.query(
      `SELECT f.id, f.deck_id, d.title AS deck_title, c.question AS card_question,
              CASE WHEN c.deleted_at IS NULL THEN f.card_id END AS card_id, f.fix_accepted_at AS accepted_at
         FROM content_flags f
         JOIN decks d ON d.id = f.deck_id AND d.deleted_at IS NULL AND d.sealed_at IS NULL
         LEFT JOIN cards c ON c.id = f.card_id
        WHERE d.user_id = $1 AND f.fix_requested_at IS NOT NULL
          AND f.fix_accepted_at IS NOT NULL AND f.fix_hash IS NULL
        ORDER BY f.fix_accepted_at DESC
        LIMIT 200`,
      [req.user.id]
    );
    const moderator = await isModerator(req.user.id);
    let moderationCount = 0;
    if (moderator) {
      const { rows: [r] } = await pool.query(
        `SELECT (SELECT count(*)::int ${FLAG_FROM}
                  WHERE f.status = 'open' AND ${LIVE_CARD} AND ${moderatedSql("f")})
              + (SELECT count(*)::int ${OPEN_REQUESTS})
              -- Aangepast of verwijderd, en te beoordelen; rood wacht op de
              -- eigenaar, een geblokkeerd deck op zijn vrijgaveverzoek.
              + (SELECT count(*)::int ${MODERATION_FROM}
                  WHERE ${MODERATOR_FIX} AND (${GONE} OR (d.blocked_at IS NULL AND ${MODERATOR_STATE} = 'edited')))
              + (SELECT count(*)::int FROM account_blocks ab
                  WHERE ab.lifted_at IS NULL AND ab.requested_at IS NOT NULL AND ab.kind = 'blocked') AS n`,
        []
      );
      moderationCount = r.n;
    }
    res.json({
      flags, updates, warnings, blocks, fixes, approvals, is_moderator: moderator, moderation_count: moderationCount,
    });
  } catch (err) {
    serverError(res, err);
  }
});

// ========================
// GET /flags/moderation — de moderatiepagina
// ========================
// Alle open meldingen over illegale of ongepaste inhoud, oudste eerst, met
// wie de eigenaar van het deck is (die krijgt een eventuele waarschuwing).
router.get("/moderation", authMiddleware, async (req, res) => {
  try {
    if (!(await isModerator(req.user.id))) return res.status(404).json({ error: "Not found" });
    const { rows } = await pool.query(
      `SELECT ${MODERATION_SELECT}, true AS can_handle,
              d.user_id AS owner_id, o.username AS owner_username, d.is_public,
              (o.id IS NOT NULL AND (o.is_moderator OR lower(o.username) = ANY($2::text[]))) AS owner_is_moderator,
              (o.id IS NOT NULL AND lower(o.username) = ANY($2::text[])) AS owner_is_admin,
              (SELECT count(*)::int FROM user_warnings w WHERE w.user_id = d.user_id) AS owner_warnings
         ${FLAG_FROM}
         LEFT JOIN users o ON o.id = d.user_id
        WHERE f.status = 'open' AND ${LIVE_CARD} AND ${moderatedSql("f")}
        ORDER BY f.created_at
        LIMIT 500`,
      [req.user.id, adminNames()]
    );
    // Beslist, maar nog niet opgelost: wacht op de aanpassing of op akkoord.
    const { rows: fixes } = await pool.query(
      `SELECT ${MODERATION_SELECT}, true AS can_handle, ${FIX_SELECT},
              d.user_id AS owner_id, o.username AS owner_username, d.is_public,
              (SELECT count(*)::int FROM user_warnings w WHERE w.user_id = d.user_id) AS owner_warnings
         ${MODERATION_FROM}
         LEFT JOIN users o ON o.id = d.user_id
        WHERE ${MODERATOR_FIX}
        ORDER BY COALESCE(f.fix_requested_at, f.created_at)
        LIMIT 500`,
      [req.user.id]
    );
    // Vrijgaveverzoeken van eigenaren van geblokkeerde decks.
    const { rows: requests } = await pool.query(
      `SELECT ${BLOCK_SELECT}, d.user_id AS owner_id, o.username AS owner_username,
              (SELECT count(*)::int FROM user_warnings w WHERE w.user_id = d.user_id) AS owner_warnings,
              (SELECT count(*)::int FROM deck_blocks b2 WHERE b2.owner_id = d.user_id) AS owner_blocks
         FROM deck_blocks b
         JOIN decks d ON d.id = b.deck_id AND d.deleted_at IS NULL
         LEFT JOIN users o ON o.id = d.user_id
        WHERE b.lifted_at IS NULL AND b.requested_at IS NOT NULL AND d.sealed_at IS NULL
        ORDER BY b.requested_at
        LIMIT 500`,
      []
    );
    // Deblokkadeverzoeken van geblokkeerde accounts.
    const { rows: accountRequests } = await pool.query(
      `SELECT b.id, b.case_no, b.deck_id, d.title AS deck_title, b.reason, b.message, b.created_at,
              b.requested_at, b.request_note, b.refused_at, b.refused_note,
              b.user_id AS owner_id, u.username AS owner_username,
              (SELECT count(*)::int FROM user_warnings w WHERE w.user_id = b.user_id) AS owner_warnings,
              (SELECT count(*)::int FROM deck_blocks b2 WHERE b2.owner_id = b.user_id) AS owner_blocks
         FROM account_blocks b JOIN users u ON u.id = b.user_id
         LEFT JOIN decks d ON d.id = b.deck_id
        WHERE b.lifted_at IS NULL AND b.requested_at IS NOT NULL AND b.kind = 'blocked'
        ORDER BY b.requested_at
        LIMIT 500`);
    res.json({
      flags: rows, fixes, requests,
      account_requests: accountRequests.map(({ case_no, ...b }) => ({ ...b, case_number: caseNumber(case_no) })),
    });
  } catch (err) {
    serverError(res, err);
  }
});

// ========================
// GET /flags/deck/:id — open meldingen op één deck
// ========================
// Een editor ziet alle gewone meldingen (om ze in de deck-editor bij de kaart
// te tonen), een lezer alleen de zijne. Moderatiemeldingen ziet alleen de
// melder zelf.
router.get("/deck/:id", authMiddleware, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: "Deck not found" });
  try {
    const { rows: [deck] } = await pool.query(
      `SELECT ${canEditDeckSql("d", "$2")} AS can_edit FROM decks d
        WHERE d.id = $1 AND d.deleted_at IS NULL AND ${canReadDeckSql("d", "$2")}`,
      [req.params.id, req.user.id]
    );
    if (!deck) return res.status(404).json({ error: "Deck not found" });
    const { rows } = await pool.query(
      `SELECT ${FLAG_SELECT}, ($3::boolean AND NOT ${moderatedSql("f")}) AS can_handle ${FLAG_FROM}
        WHERE f.deck_id = $2 AND f.status = 'open' AND ${LIVE_CARD}
          AND (f.reporter_id = $1 OR ($3::boolean AND NOT ${moderatedSql("f")}))
        ORDER BY f.created_at`,
      [req.user.id, req.params.id, deck.can_edit]
    );
    // De eigenaar ziet een blokkade in zijn deck (anderen kunnen het dan niet
    // eens openen).
    const { rows: [block] } = await pool.query(
      `SELECT ${BLOCK_SELECT}
         FROM deck_blocks b JOIN decks d ON d.id = b.deck_id
        WHERE b.deck_id = $1 AND b.lifted_at IS NULL AND d.user_id = $2`,
      [req.params.id, req.user.id]
    );
    // De eigenaar ziet ook wat een moderator nog aangepast wil hebben.
    const { rows: fixes } = await pool.query(
      // message: wat de moderator er het laatst over schreef (aan deze kaart of
      // het hele deck), ook als de waarschuwing al gezien is.
      `SELECT f.id, f.deck_id, f.card_id, ${fixStateSql("f")} AS state,
              ${fixChangedSql("f")} AS changed,
              (SELECT w.message FROM user_warnings w
                WHERE w.user_id = d.user_id AND w.deck_id = d.id
                  AND (w.card_id IS NULL OR w.card_id = f.card_id)
                ORDER BY w.created_at DESC LIMIT 1) AS message
         FROM content_flags f JOIN decks d ON d.id = f.deck_id
        WHERE f.deck_id = $1 AND d.user_id = $2 AND ${OPEN_FIX}`,
      [req.params.id, req.user.id]
    );
    res.json({ can_edit: deck.can_edit, flags: rows, fixes, block: block ?? null });
  } catch (err) {
    serverError(res, err);
  }
});

// ========================
// POST /flags/:id/handle — sluiten door een editor
// ========================
// resolved = "markeer als afgehandeld", rejected = "wordt niet aangepast".
// `note` (optioneel) is voor de melder. Moderatiemeldingen: alleen via
// /moderate.
router.post("/:id/handle", authMiddleware, async (req, res) => {
  const status = req.body?.status;
  if (status !== "resolved" && status !== "rejected") {
    return res.status(400).json({ error: "status must be resolved or rejected" });
  }
  const { text: note, error } = readText(req.body, "note", MAX_NOTE);
  if (error) return res.status(400).json({ error });
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: "Flag not found" });
  try {
    const { rows: [flag] } = await pool.query(
      `SELECT f.deck_id, f.reporter_id, f.status, ${moderatedSql("f")} AS moderated,
              ${canEditDeckSql("d", "$2")} AS can_edit
         FROM content_flags f JOIN decks d ON d.id = f.deck_id
        WHERE f.id = $1 AND ${canReadDeckSql("d", "$2")}`,
      [req.params.id, req.user.id]
    );
    // Een moderatiemelding bestaat voor editors niet.
    if (!flag || (flag.moderated && flag.reporter_id !== req.user.id)) {
      return res.status(404).json({ error: "Flag not found" });
    }
    if (!flag.can_edit || flag.moderated) return res.status(403).json({ error: "Not allowed" });
    // Al door een ander gedaan: geen fout, de lijst klopt dan alleen niet.
    if (flag.status !== "open") return res.json({ id: req.params.id, status: flag.status });
    await pool.query(
      `UPDATE content_flags
          SET status = $2, handled_by = $3, handled_at = now(), handled_note = $4,
              updated_at = now(),
              -- Wie zijn eigen melding afhandelt hoeft er geen bericht over.
              reporter_seen_at = CASE WHEN reporter_id = $3 THEN now() END
        WHERE id = $1 AND status = 'open'`,
      [req.params.id, status, req.user.id, note || null]
    );
    announceLater(flag.deck_id, { moderated: false, extra: [flag.reporter_id] });
    res.json({ id: req.params.id, status });
  } catch (err) {
    serverError(res, err);
  }
});

// ========================
// Moderatiebesluiten
// ========================
// dismiss: geen overtreding (rejected), alleen die melding. De andere acties
// gaan over het hele deck of zijn eigenaar en sluiten alle open
// moderatiemeldingen op dat deck (resolved):
//   warn           de eigenaar krijgt `message` als waarschuwing (Te doen + log)
//   block_deck     4e deckstatus: grijs, niet te oefenen, niet te vinden of
//                  verder te delen (utils/deckModeration.js); `message` = waarom
//   delete_deck    het deck verdwijnt voor iedereen, met ieders voortgang
//   block_account  het account van de eigenaar en dit deck geblokkeerd: hij
//                  kan alleen gemelde decks aanpassen en deblokkade aanvragen
//   delete_account de eigenaar kan niet meer inloggen (mail met zaaknummer);
//                  12 maanden te herstellen door de beheerder, dan gewist. Dit
//                  deck wordt geblokkeerd; zijn andere decks blijven werken
//                  voor wie ze heeft, maar zijn niet meer te vinden
//   seal_deck      mogelijk kindermisbruik: meteen dicht voor iedereen, ook
//                  voor de eigenaar en de moderators; zijn account kan niets
//                  meer en de beheerder krijgt bericht. Vereist confirm: true
// Een beheerder kan niet geblokkeerd of verwijderd worden, een moderator
// alleen door een beheerder, en niemand doet dat met zichzelf.
const DECK_ACTIONS = ["warn", "block_deck", "delete_deck", "block_account", "delete_account", "seal_deck"];
const NEEDS_MESSAGE = ["warn", "block_deck", "block_account", "delete_account"];
const SEAL_MESSAGE = "In onderzoek.";

function readModeration(req, res, actions) {
  const action = req.body?.action;
  if (!actions.includes(action)) {
    res.status(400).json({ error: `action must be one of ${actions.join(", ")}` });
    return null;
  }
  const { text: message, error } = readText(req.body, "message", MAX_WARNING);
  if (error) {
    res.status(400).json({ error });
    return null;
  }
  if (NEEDS_MESSAGE.includes(action) && !message) {
    res.status(400).json({ error: `message is required for ${action}`, code: "message_required" });
    return null;
  }
  if (action === "seal_deck" && req.body?.confirm !== true) {
    res.status(400).json({ error: "confirm is required for seal_deck", code: "confirm_required" });
    return null;
  }
  return { action, message };
}

// Voert een deckbesluit uit binnen `client` (transactie loopt). `flag` mag
// null zijn (besluit vanuit de deckweergave). Geeft { status, after } of
// { error: [code, body] }. `after` draait na de COMMIT (meldingen).
async function moderateDeck(client, req, { deckId, flag, action, message }) {
  const { rows: [deck] } = await client.query(
    `SELECT d.id, d.title, d.user_id AS owner_id, o.email AS owner_email,
            lower(o.username) = ANY($2::text[]) AS owner_is_admin,
            (o.is_moderator OR lower(o.username) = ANY($2::text[])) AS owner_is_moderator,
            (SELECT f.reason FROM content_flags f
              WHERE f.deck_id = d.id AND f.status = 'open' AND ${moderatedSql("f")}
              ORDER BY f.created_at LIMIT 1) AS first_reason
       FROM decks d LEFT JOIN users o ON o.id = d.user_id
      WHERE d.id = $1 AND d.deleted_at IS NULL AND d.sealed_at IS NULL
      FOR UPDATE OF d`,
    [deckId, adminNames()]
  );
  if (!deck) return { error: [404, { error: "Deck not found" }] };
  const reason = flag?.reason ?? deck.first_reason ?? "illegal";
  if (["warn", "block_account", "delete_account"].includes(action) && !deck.owner_id) {
    return { error: [409, { error: "Deck has no owner", code: "no_owner" }] };
  }
  const protectedOwner = deck.owner_id === req.user.id || deck.owner_is_admin
    || (deck.owner_is_moderator && !(await isAdminId(client, req.user.id)));
  if (["block_account", "delete_account"].includes(action) && protectedOwner) {
    return { error: [403, { error: "Not allowed", code: "protected_account" }] };
  }

  // Alle open moderatiemeldingen op het deck zijn hiermee beslist.
  const { rows: closed } = await client.query(
    `UPDATE content_flags
        SET status = 'resolved', moderation_action = $2, handled_by = $3, handled_at = now(),
            handled_note = NULL, updated_at = now(),
            reporter_seen_at = CASE WHEN reporter_id = $3 THEN now() END
      WHERE deck_id = $1 AND status = 'open' AND ${moderatedSql("content_flags")}
      RETURNING id, reporter_id, card_id, reason`,
    [deckId, action, req.user.id]
  );
  // Illegale inhoud blijft open tot de aanpassing is goedgekeurd; is het account
  // weg, dan past niemand meer iets aan.
  if (["warn", "block_deck", "block_account"].includes(action)) {
    await requestFixes(client, { deckId, moderatorId: req.user.id, action, closed });
  } else {
    await acceptFixes(client, deckId, req.user.id);
  }
  const reporters = closed.map((r) => r.reporter_id);
  const afterSteps = [];

  if (action === "warn") {
    // De kaart waar het om gaat: die van de melding, of vanuit de deckweergave
    // de enige gemelde kaart. Anders gaat de waarschuwing over het hele deck.
    const flagged = [...new Set(closed.map((r) => r.card_id))];
    const cardId = flag ? flag.card_id : flagged.length === 1 ? flagged[0] : null;
    await client.query(
      `INSERT INTO user_warnings
         (user_id, moderator_id, flag_id, reason, message, deck_title, card_question, deck_id, card_id)
       VALUES ($1, $2, $3, $4, $5, $6, (SELECT question FROM cards WHERE id = $8), $7, $8)`,
      [deck.owner_id, req.user.id, flag?.id ?? null, reason, message, deck.title, deckId, cardId]
    );
  }
  if (action === "block_deck") {
    const r = await blockDeck(client, {
      deckId, moderatorId: req.user.id, flagId: flag?.id ?? null, reason, message,
    });
    afterSteps.push(() => notifyDeckStatus(r));
  }
  if (action === "delete_deck") {
    const { rows: users } = await client.query(
      `SELECT user_id AS id FROM decks WHERE id = $1 AND user_id IS NOT NULL
       UNION SELECT recipient_id FROM deck_shares WHERE deck_id = $1 AND revoked_at IS NULL`,
      [deckId]
    );
    const { rows: cards } = await client.query(
      `SELECT media FROM cards WHERE deck_id = $1 AND media IS NOT NULL`, [deckId]);
    const row = await deleteDeckForEveryone(client, deckId);
    afterSteps.push(() => {
      notifyDeckDeleted(row, users.map((u) => u.id));
      releaseMedia(cards.flatMap((c) => mediaIds(c.media)), deck.owner_id);
    });
  }
  if (action === "block_account") {
    await blockAccount(client, {
      userId: deck.owner_id, kind: "blocked", moderatorId: req.user.id, deckId, reason, message,
    });
    const r = await blockDeck(client, {
      deckId, moderatorId: req.user.id, flagId: flag?.id ?? null, reason, message,
    });
    afterSteps.push(() => {
      notifyDeckStatus(r);
      closeRestrictedSockets(deck.owner_id);
      securityEvent("account_blocked", {
        ip: clientIp(req), user_id: deck.owner_id, moderator_id: req.user.id, deck_id: deckId,
      });
    });
  }
  if (action === "delete_account") {
    // Geen deletion_requested_at: alles blijft bestaan maar is ontoegankelijk,
    // tot het einde van de hersteltermijn (jobs/purgeDeletedAccounts.js).
    const block = await blockAccount(client, {
      userId: deck.owner_id, kind: "deleted", moderatorId: req.user.id, deckId, reason, message,
    });
    const r = await blockDeck(client, {
      deckId, moderatorId: req.user.id, flagId: flag?.id ?? null, reason, message,
    });
    afterSteps.push(() => {
      notifyDeckStatus(r);
      closeUserSockets(deck.owner_id, "Account blocked");
      securityEvent("account_banned", {
        ip: clientIp(req), user_id: deck.owner_id, moderator_id: req.user.id, deck_id: deckId,
      });
      if (block) {
        mailer.sendAccountRemovedEmail(deck.owner_email, {
          caseNumber: caseNumber(block.case_no), message, supportEmail: SUPPORT_EMAIL,
        }).catch((err) => console.error("[flags] mail over verwijderd account mislukt:", err));
      }
    });
  }
  if (action === "seal_deck") {
    const note = message || SEAL_MESSAGE;
    const r = await sealDeck(client, {
      deckId, moderatorId: req.user.id, flagId: flag?.id ?? null, reason: "illegal", message: SEAL_MESSAGE,
    });
    if (deck.owner_id && !protectedOwner) {
      await blockAccount(client, {
        userId: deck.owner_id, kind: "investigation", moderatorId: req.user.id, deckId,
        reason: "illegal", message: SEAL_MESSAGE,
      });
    }
    await logEvidence(client, { deckId, actorId: req.user.id, event: "sealed", note });
    afterSteps.push(() => {
      notifyDeckStatus(r);
      if (deck.owner_id && !protectedOwner) closeRestrictedSockets(deck.owner_id);
      securityEvent("deck_sealed", {
        ip: clientIp(req), user_id: deck.owner_id, moderator_id: req.user.id, deck_id: deckId,
      });
      captureEvidence(deckId, { kind: "csam", actorId: req.user.id });
      notifyAdmins(deckId).catch((err) => console.error("[flags] beheerder waarschuwen mislukt:", err));
    });
  }
  // Wat er bij de melding is vastgelegd, krijgt nu een bewaartermijn.
  await decideEvidence(client, deckId, { decision: action, actorId: req.user.id });
  afterSteps.push(() => announceLater(deckId, {
    moderated: true,
    extra: [...reporters, ["warn", "block_deck", "block_account"].includes(action) ? deck.owner_id : null],
  }));
  return { status: "resolved", after: () => afterSteps.forEach((f) => f()) };
}

// Een verzegeld deck: de beheerder meteen laten weten dat er iets ligt. In de
// mail staat bewust niet waar het over gaat.
async function notifyAdmins(deckId) {
  const { rows } = await pool.query(
    `SELECT id, email FROM users WHERE lower(username) = ANY($1::text[])`, [adminNames()]);
  for (const a of rows) {
    broadcast(a.id, "flags_changed", [{ deck_id: deckId }]);
    if (a.email) await mailer.sendModerationUrgentEmail(a.email);
  }
}

// POST /flags/:id/moderate — besluit over één melding (dismiss: alleen deze;
// anders: het hele deck, zie boven).
router.post("/:id/moderate", authMiddleware, async (req, res) => {
  const input = readModeration(req, res, ["dismiss", ...DECK_ACTIONS]);
  if (!input) return;
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: "Flag not found" });
  let client;
  try {
    if (!(await isModerator(req.user.id))) return res.status(404).json({ error: "Not found" });
    client = await pool.connect();
    await client.query("BEGIN");
    const { rows: [flag] } = await client.query(
      `SELECT f.id, f.deck_id, f.card_id, f.reporter_id, f.status, f.reason, ${moderatedSql("f")} AS moderated
         FROM content_flags f
        WHERE f.id = $1
        FOR UPDATE OF f`,
      [req.params.id]
    );
    if (!flag || !flag.moderated) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Flag not found" });
    }
    if (flag.status !== "open") {
      await client.query("ROLLBACK");
      return res.json({ id: flag.id, status: flag.status });
    }
    if (input.action === "dismiss") {
      await client.query(
        `UPDATE content_flags
            SET status = 'rejected', moderation_action = 'dismiss', handled_by = $2,
                handled_at = now(), handled_note = NULL, updated_at = now(),
                reporter_seen_at = CASE WHEN reporter_id = $2 THEN now() END
          WHERE id = $1`,
        [flag.id, req.user.id]
      );
      await client.query("COMMIT");
      dropUndecidedEvidence(flag.deck_id, { actorId: req.user.id })
        .catch((err) => console.error("[flags] bewijs wissen mislukt:", err));
      announceLater(flag.deck_id, { moderated: true, extra: [flag.reporter_id] });
      return res.json({ id: flag.id, status: "rejected", action: "dismiss" });
    }
    const r = await moderateDeck(client, req, { deckId: flag.deck_id, flag, ...input });
    if (r.error) {
      await client.query("ROLLBACK");
      return res.status(r.error[0]).json(r.error[1]);
    }
    await client.query("COMMIT");
    r.after();
    res.json({ id: flag.id, status: r.status, action: input.action });
  } catch (err) {
    await client?.query("ROLLBACK").catch(() => {});
    serverError(res, err);
  } finally {
    client?.release();
  }
});

// ========================
// POST /flags/:id/fix — de gevraagde aanpassing beoordelen (069)
// ========================
// accept: opgelost, weg van de moderatiepagina en de rand gaat weg. refuse: de
// eigenaar krijgt een nieuwe waarschuwing met wat er nog moet, en de kaart (of
// het deck) is weer rood. Een geblokkeerd deck gaat via vrijgeven (/blocks). Is de
// kaart of het deck verwijderd, dan is er alleen accept: dat sluit ook een
// melding waar nog geen besluit over was.
router.post("/:id/fix", authMiddleware, async (req, res) => {
  const action = req.body?.action;
  if (action !== "accept" && action !== "refuse") {
    return res.status(400).json({ error: "action must be accept or refuse" });
  }
  const { text: message, error } = readText(req.body, "message", MAX_WARNING);
  if (error) return res.status(400).json({ error });
  if (action === "refuse" && !message) {
    return res.status(400).json({ error: "message is required for refuse", code: "message_required" });
  }
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: "Flag not found" });
  let client;
  try {
    if (!(await isModerator(req.user.id))) return res.status(404).json({ error: "Not found" });
    client = await pool.connect();
    await client.query("BEGIN");
    const { rows: [flag] } = await client.query(
      `SELECT f.id, f.deck_id, f.card_id, f.reason, f.status, f.reporter_id, d.title,
              d.user_id AS owner_id, d.blocked_at, c.question, ${GONE} AS gone
         FROM content_flags f
         JOIN decks d ON d.id = f.deck_id
         LEFT JOIN cards c ON c.id = f.card_id
        WHERE f.id = $1 AND ${MODERATOR_FIX}
        FOR UPDATE OF f`,
      [req.params.id]
    );
    if (flag?.gone && action === "refuse") {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Card or deck is deleted", code: "deleted" });
    }
    if (!flag || (flag.blocked_at && !flag.gone)) {
      await client.query("ROLLBACK");
      return flag
        ? res.status(409).json({ error: "Deck is blocked", code: "deck_blocked" })
        : res.status(404).json({ error: "Flag not found" });
    }
    if (action === "accept") {
      await client.query(
        `UPDATE content_flags
            SET fix_accepted_at = now(), fix_accepted_by = $2, fix_hash = NULL,
                handled_by = CASE WHEN status = 'open' THEN $2 ELSE handled_by END,
                handled_at = CASE WHEN status = 'open' THEN now() ELSE handled_at END,
                reporter_seen_at = CASE WHEN status = 'open' AND reporter_id = $2 THEN now()
                                        ELSE reporter_seen_at END,
                status = CASE WHEN status = 'open' THEN 'resolved' ELSE status END
          WHERE id = $1`,
        [flag.id, req.user.id]);
    } else {
      await reopenFix(client, flag.id);
      if (flag.owner_id) {
        await client.query(
          `INSERT INTO user_warnings
             (user_id, moderator_id, flag_id, reason, message, deck_title, card_question, deck_id, card_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [flag.owner_id, req.user.id, flag.id, flag.reason, message, flag.title, flag.question,
            flag.deck_id, flag.card_id]);
      }
    }
    await client.query("COMMIT");
    // Was er nog geen besluit, dan wist de eigenaar van niets: dat blijft zo.
    announceLater(flag.deck_id, {
      moderated: true, extra: [flag.status === "open" ? flag.reporter_id : flag.owner_id],
    });
    res.json({ id: flag.id, action });
  } catch (err) {
    await client?.query("ROLLBACK").catch(() => {});
    serverError(res, err);
  } finally {
    client?.release();
  }
});

// ========================
// POST /flags/:id/fix/submit — eigenaar: de kaart of het deck is aangepast
// ========================
// Wijzigen alleen is niet genoeg. Een geblokkeerd deck gaat via het
// vrijgaveverzoek.
router.post("/:id/fix/submit", authMiddleware, flagLimiter, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: "Flag not found" });
  try {
    const { rows: [fix] } = await pool.query(
      `SELECT f.deck_id, d.blocked_at, ${fixStateSql("f")} AS state
         FROM content_flags f JOIN decks d ON d.id = f.deck_id AND d.deleted_at IS NULL
        WHERE f.id = $1 AND d.user_id = $2 AND ${OPEN_FIX}`,
      [req.params.id, req.user.id]
    );
    if (!fix) return res.status(404).json({ error: "Flag not found" });
    if (fix.blocked_at) return res.status(409).json({ error: "Deck is blocked", code: "deck_blocked" });
    if (fix.state === "todo") {
      if (!(await submitFixes(pool, fix.deck_id, req.params.id))) {
        return res.status(409).json({ error: "Content has not been changed", code: "not_changed" });
      }
      announceLater(fix.deck_id, { moderated: true, extra: [req.user.id] });
    }
    res.json({ id: req.params.id, state: "edited" });
  } catch (err) {
    serverError(res, err);
  }
});

// ========================
// POST /flags/:id/fix/seen — eigenaar zag het akkoord
// ========================
router.post("/:id/fix/seen", authMiddleware, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: "Flag not found" });
  try {
    const { rows: [f] } = await pool.query(
      `UPDATE content_flags f SET fix_hash = $3
         FROM decks d
        WHERE f.id = $1 AND d.id = f.deck_id AND d.user_id = $2
          AND f.fix_requested_at IS NOT NULL AND f.fix_accepted_at IS NOT NULL
        RETURNING f.deck_id`,
      [req.params.id, req.user.id, FIX_SEEN]
    );
    if (!f) return res.status(404).json({ error: "Flag not found" });
    broadcast(req.user.id, "flags_changed", [{ deck_id: f.deck_id }]);
    res.status(204).end();
  } catch (err) {
    serverError(res, err);
  }
});

// Elke wijziging in een deck met een open aanpassing: de eigenaar en de
// moderators zien meteen of hij rood of oranje is. Ligt er nog een geheime
// melding, dan horen alleen de moderators het (er kan iets verwijderd zijn).
onDeckContent((deckId) => {
  pool.query(
    `SELECT d.user_id, bool_or(${unresolvedFixSql("f")}) AS known
       FROM decks d JOIN content_flags f ON f.deck_id = d.id
      WHERE d.id = $1 AND (${unresolvedFixSql("f")} OR (f.status = 'open' AND ${moderatedSql("f")}))
      GROUP BY d.user_id`,
    [deckId]
  ).then(({ rows: [d] }) => d && announce(deckId, { moderated: true, extra: [d.known ? d.user_id : null] }))
    .catch((err) => console.error("[flags] aanpassing melden mislukt:", err));
});

// POST /flags/moderation/decks/:id/moderate — besluit vanuit de deckweergave
// (ook zonder melding). dismiss = alle open moderatiemeldingen afwijzen.
router.post("/moderation/decks/:id/moderate", authMiddleware, async (req, res) => {
  const input = readModeration(req, res, ["dismiss", ...DECK_ACTIONS]);
  if (!input) return;
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: "Deck not found" });
  let client;
  try {
    if (!(await isModerator(req.user.id))) return res.status(404).json({ error: "Not found" });
    client = await pool.connect();
    await client.query("BEGIN");
    if (input.action === "dismiss") {
      const { rows } = await client.query(
        `UPDATE content_flags
            SET status = 'rejected', moderation_action = 'dismiss', handled_by = $2,
                handled_at = now(), handled_note = NULL, updated_at = now(),
                reporter_seen_at = CASE WHEN reporter_id = $2 THEN now() END
          WHERE deck_id = $1 AND status = 'open' AND ${moderatedSql("content_flags")}
          RETURNING reporter_id`,
        [req.params.id, req.user.id]
      );
      await client.query("COMMIT");
      dropUndecidedEvidence(req.params.id, { actorId: req.user.id })
        .catch((err) => console.error("[flags] bewijs wissen mislukt:", err));
      announceLater(req.params.id, { moderated: true, extra: rows.map((r) => r.reporter_id) });
      return res.json({ id: req.params.id, action: "dismiss", closed: rows.length });
    }
    const r = await moderateDeck(client, req, { deckId: req.params.id, flag: null, ...input });
    if (r.error) {
      await client.query("ROLLBACK");
      return res.status(r.error[0]).json(r.error[1]);
    }
    await client.query("COMMIT");
    r.after();
    res.json({ id: req.params.id, action: input.action });
  } catch (err) {
    await client?.query("ROLLBACK").catch(() => {});
    serverError(res, err);
  } finally {
    client?.release();
  }
});

async function isAdminId(db, userId) {
  const { rows } = await db.query(`SELECT username FROM users WHERE id = $1`, [userId]);
  return adminNames().includes((rows[0]?.username || "").toLowerCase());
}

// Het moderatielog van één gebruiker: waarschuwingen, blokkades en of hij
// verwijderd is.
async function userLog(db, userId) {
  if (!userId) return null;
  const [{ rows: [u] }, { rows: warnings }, { rows: blocks }, { rows: accountBlocks }] = await Promise.all([
    db.query(`SELECT id, username, banned_at, blocked_at FROM users WHERE id = $1`, [userId]),
    db.query(
      `SELECT id, reason, message, deck_title, card_question, created_at
         FROM user_warnings WHERE user_id = $1 ORDER BY created_at DESC LIMIT 200`, [userId]),
    db.query(
      `SELECT b.id, b.deck_id, d.title AS deck_title, b.reason, b.message, b.created_at,
              b.requested_at, b.refused_at, b.refused_note, b.lifted_at
         FROM deck_blocks b LEFT JOIN decks d ON d.id = b.deck_id
        WHERE b.owner_id = $1 ORDER BY b.created_at DESC LIMIT 200`, [userId]),
    db.query(
      `SELECT id, kind, reason, message, created_at, lifted_at
         FROM account_blocks WHERE user_id = $1 ORDER BY created_at DESC LIMIT 200`, [userId]),
  ]);
  if (!u) return null;
  return { user_id: u.id, username: u.username, banned_at: u.banned_at,
    blocked_at: u.blocked_at, warnings, blocks, account_blocks: accountBlocks };
}

// ========================
// GET /flags/moderation/decks/:id — deck bekijken als moderator (view mode)
// ========================
// Een moderator heeft meestal geen toegang tot het deck en krijgt het ook
// niet in zijn decklijst: zo bekijkt hij het, met de open moderatiemeldingen,
// de eigenaar en diens log. Alleen lezen; besluiten via /moderate.
// Alleen een deck dat openbaar of geblokkeerd is, of waar de afgelopen 30
// dagen een moderatiemelding op kwam. Ieder ander deck is privé: dat opent
// alleen de beheerder, met een reden (?reason=) die in deck_inspections komt.
// Een verzegeld deck opent niemand.
router.get("/moderation/decks/:id", authMiddleware, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: "Deck not found" });
  try {
    if (!(await isModerator(req.user.id))) return res.status(404).json({ error: "Not found" });
    const { rows: [deck] } = await pool.query(
      `SELECT d.id, d.title, d.description, d.blocks, d.language, d.is_public, d.blocked_at, d.user_id AS owner_id,
              o.username AS owner_username,
              (o.id IS NOT NULL AND (o.is_moderator OR lower(o.username) = ANY($2::text[]))) AS owner_is_moderator,
              (o.id IS NOT NULL AND lower(o.username) = ANY($2::text[])) AS owner_is_admin,
              (d.is_public OR d.blocked_at IS NOT NULL OR EXISTS (
                SELECT 1 FROM content_flags f
                 WHERE f.deck_id = d.id AND ${moderatedSql("f")}
                   AND (f.status = 'open' OR f.handled_at > now() - interval '30 days'
                        OR ${unresolvedFixSql("f")}))) AS reviewable,
              (SELECT count(*)::int FROM deck_shares s
                WHERE s.deck_id = d.id AND s.revoked_at IS NULL AND s.accepted_at IS NOT NULL) AS followers
         FROM decks d LEFT JOIN users o ON o.id = d.user_id
        WHERE d.id = $1 AND d.deleted_at IS NULL AND d.sealed_at IS NULL`,
      [req.params.id, adminNames()]
    );
    if (!deck) return res.status(404).json({ error: "Deck not found" });
    const { reviewable, ...shown } = deck;
    if (!reviewable) {
      if (!(await isAdminId(pool, req.user.id))) return res.status(404).json({ error: "Deck not found" });
      const { text: reason, error } = readText(req.query, "reason", MAX_NOTE);
      if (error) return res.status(400).json({ error });
      if (!reason) return res.status(403).json({ error: "reason is required", code: "reason_required" });
      await pool.query(
        `INSERT INTO deck_inspections (deck_id, actor_id, reason) VALUES ($1, $2, $3)`,
        [deck.id, req.user.id, reason]);
    }
    const [{ rows: cards }, { rows: flags }, { rows: fixes }, ownerLog] = await Promise.all([
      pool.query(
        // Alles wat de app nodig heeft om het deck te tonen zoals de editor:
        // blokken, volgorde, controle en spraak.
        `SELECT id, deck_id, question, answer, media, block_id, sort_key, geo,
                answer_check, speech, created_at, updated_at
           FROM cards
          WHERE deck_id = $1 AND deleted_at IS NULL
          ORDER BY sort_key NULLS LAST, created_at
          LIMIT 10000`,
        [req.params.id]),
      pool.query(
        `SELECT ${MODERATION_SELECT}, true AS can_handle ${FLAG_FROM}
          WHERE f.deck_id = $2 AND f.status = 'open' AND ${LIVE_CARD} AND ${moderatedSql("f")}
          ORDER BY f.created_at`,
        [req.user.id, req.params.id]),
      pool.query(
        `SELECT ${MODERATION_SELECT}, true AS can_handle, ${FIX_SELECT} ${FLAG_FROM}
          WHERE f.deck_id = $2 AND ${MODERATOR_FIX}
          ORDER BY COALESCE(f.fix_requested_at, f.created_at)`,
        [req.user.id, req.params.id]),
      userLog(pool, deck.owner_id),
    ]);
    res.json({ deck: shown, cards, flags, fixes, owner_log: ownerLog });
  } catch (err) {
    serverError(res, err);
  }
});

// ========================
// POST /flags/blocks/:id/request — eigenaar vraagt vrijgave aan
// ========================
router.post("/blocks/:id/request", authMiddleware, flagLimiter, async (req, res) => {
  const { text: note, error } = readText(req.body, "note", MAX_NOTE);
  if (error) return res.status(400).json({ error });
  if (!note) return res.status(400).json({ error: "note is required", code: "note_required" });
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: "Block not found" });
  try {
    const { rows: [block] } = await pool.query(
      `UPDATE deck_blocks b
          SET requested_at = now(), request_note = $3, owner_seen_at = now()
         FROM decks d
        WHERE b.id = $1 AND d.id = b.deck_id AND d.user_id = $2 AND d.deleted_at IS NULL
          AND d.sealed_at IS NULL AND b.lifted_at IS NULL
        RETURNING b.deck_id`,
      [req.params.id, req.user.id, note]
    );
    if (!block) return res.status(404).json({ error: "Block not found" });
    await submitFixes(pool, block.deck_id); // het verzoek is hier "ik ben klaar"
    announceLater(block.deck_id, { moderated: true, extra: [req.user.id] });
    res.json({ id: req.params.id, requested: true });
  } catch (err) {
    serverError(res, err);
  }
});

// ========================
// POST /flags/blocks/:id/lift — moderator geeft het deck vrij
// ========================
router.post("/blocks/:id/lift", authMiddleware, async (req, res) => {
  const { text: note, error } = readText(req.body, "note", MAX_NOTE);
  if (error) return res.status(400).json({ error });
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: "Block not found" });
  let client;
  try {
    if (!(await isModerator(req.user.id))) return res.status(404).json({ error: "Not found" });
    client = await pool.connect();
    await client.query("BEGIN");
    const result = await liftBlock(client, { blockId: req.params.id, moderatorId: req.user.id, note: note || null });
    if (!result) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Block not found" });
    }
    await client.query("COMMIT");
    notifyDeckStatus(result);
    announceLater(result.deckId, { moderated: true });
    res.json({ id: req.params.id, lifted: true });
  } catch (err) {
    await client?.query("ROLLBACK").catch(() => {});
    serverError(res, err);
  } finally {
    client?.release();
  }
});

// ========================
// POST /flags/blocks/:id/refuse — moderator wijst het verzoek af
// ========================
// Het deck blijft geblokkeerd; de eigenaar ziet waarom en kan na een nieuwe
// aanpassing opnieuw aanvragen.
router.post("/blocks/:id/refuse", authMiddleware, async (req, res) => {
  const { text: note, error } = readText(req.body, "note", MAX_NOTE);
  if (error) return res.status(400).json({ error });
  if (!note) return res.status(400).json({ error: "note is required", code: "note_required" });
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: "Block not found" });
  try {
    if (!(await isModerator(req.user.id))) return res.status(404).json({ error: "Not found" });
    const { rows: [block] } = await pool.query(
      `UPDATE deck_blocks
          SET requested_at = NULL, refused_at = now(), refused_note = $2, owner_seen_at = NULL
        WHERE id = $1 AND lifted_at IS NULL AND requested_at IS NOT NULL
        RETURNING deck_id, owner_id`,
      [req.params.id, note]
    );
    if (!block) return res.status(404).json({ error: "Block not found" });
    await reopenFixes(pool, block.deck_id);
    announceLater(block.deck_id, { moderated: true, extra: [block.owner_id] });
    res.json({ id: req.params.id, refused: true });
  } catch (err) {
    serverError(res, err);
  }
});

// ========================
// POST /flags/accounts/:id/lift | refuse — deblokkadeverzoek van een account
// ========================
// Alleen een gewone blokkade; een account in onderzoek of een verwijderd
// account is aan de beheerder (routes/adminModeration.js). Het geblokkeerde
// deck zelf blijft dicht tot het apart is vrijgegeven.
router.post("/accounts/:id/lift", authMiddleware, async (req, res) => {
  const { text: note, error } = readText(req.body, "note", MAX_NOTE);
  if (error) return res.status(400).json({ error });
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: "Block not found" });
  let client;
  try {
    if (!(await isModerator(req.user.id))) return res.status(404).json({ error: "Not found" });
    client = await pool.connect();
    await client.query("BEGIN");
    const block = await liftAccountBlock(client, {
      blockId: req.params.id, kinds: ["blocked"], actorId: req.user.id, note: note || null,
    });
    await client.query(block ? "COMMIT" : "ROLLBACK");
    if (!block) return res.status(404).json({ error: "Block not found" });
    securityEvent("account_unblocked", {
      ip: clientIp(req), user_id: block.user_id, moderator_id: req.user.id,
    });
    announceLater(block.deck_id, { moderated: true });
    res.json({ id: req.params.id, lifted: true });
  } catch (err) {
    await client?.query("ROLLBACK").catch(() => {});
    serverError(res, err);
  } finally {
    client?.release();
  }
});

router.post("/accounts/:id/refuse", authMiddleware, async (req, res) => {
  const { text: note, error } = readText(req.body, "note", MAX_NOTE);
  if (error) return res.status(400).json({ error });
  if (!note) return res.status(400).json({ error: "note is required", code: "note_required" });
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: "Block not found" });
  try {
    if (!(await isModerator(req.user.id))) return res.status(404).json({ error: "Not found" });
    const { rows: [block] } = await pool.query(
      `UPDATE account_blocks
          SET requested_at = NULL, refused_at = now(), refused_note = $2
        WHERE id = $1 AND lifted_at IS NULL AND requested_at IS NOT NULL AND kind = 'blocked'
        RETURNING deck_id`,
      [req.params.id, note]
    );
    if (!block) return res.status(404).json({ error: "Block not found" });
    announceLater(block.deck_id, { moderated: true });
    res.json({ id: req.params.id, refused: true });
  } catch (err) {
    serverError(res, err);
  }
});

// ========================
// POST /flags/blocks/:id/seen — eigenaar zag de afwijzing of vrijgave
// ========================
router.post("/blocks/:id/seen", authMiddleware, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: "Block not found" });
  try {
    const { rows: [block] } = await pool.query(
      `UPDATE deck_blocks b SET owner_seen_at = now()
         FROM decks d
        WHERE b.id = $1 AND d.id = b.deck_id AND d.user_id = $2
        RETURNING b.deck_id`,
      [req.params.id, req.user.id]
    );
    if (!block) return res.status(404).json({ error: "Block not found" });
    broadcast(req.user.id, "flags_changed", [{ deck_id: block.deck_id }]);
    res.status(204).end();
  } catch (err) {
    serverError(res, err);
  }
});

// ========================
// POST /flags/warnings/:id/seen — waarschuwing gezien
// ========================
router.post("/warnings/:id/seen", authMiddleware, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: "Warning not found" });
  try {
    const { rowCount } = await pool.query(
      `UPDATE user_warnings SET seen_at = now() WHERE id = $1 AND user_id = $2`,
      [req.params.id, req.user.id]
    );
    if (!rowCount) return res.status(404).json({ error: "Warning not found" });
    res.status(204).end();
  } catch (err) {
    serverError(res, err);
  }
});

// ========================
// POST /flags/:id/seen — melder heeft de afhandeling gezien
// ========================
router.post("/:id/seen", authMiddleware, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: "Flag not found" });
  try {
    const { rows: [flag] } = await pool.query(
      `UPDATE content_flags SET reporter_seen_at = now()
        WHERE id = $1 AND reporter_id = $2 AND status <> 'open'
        RETURNING deck_id`,
      [req.params.id, req.user.id]
    );
    if (!flag) return res.status(404).json({ error: "Flag not found" });
    // Alleen mijn andere apparaten.
    broadcast(req.user.id, "flags_changed", [{ deck_id: flag.deck_id }]);
    res.status(204).end();
  } catch (err) {
    serverError(res, err);
  }
});

// ========================
// DELETE /flags/:id — eigen open melding intrekken
// ========================
router.delete("/:id", authMiddleware, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: "Flag not found" });
  try {
    const { rows: [flag] } = await pool.query(
      `DELETE FROM content_flags
        WHERE id = $1 AND reporter_id = $2 AND status = 'open'
        RETURNING deck_id, ${moderatedSql("content_flags")} AS moderated`,
      [req.params.id, req.user.id]
    );
    if (!flag) return res.status(404).json({ error: "Flag not found" });
    announceLater(flag.deck_id, { moderated: flag.moderated, extra: [req.user.id] });
    res.status(204).end();
  } catch (err) {
    serverError(res, err);
  }
});

export default router;
