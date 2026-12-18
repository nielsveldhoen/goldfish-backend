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
// (migratie 066: 4e deckstatus, grijs en niet te oefenen), verwijdert het
// deck voor iedereen, of maakt het account van de eigenaar ontoegankelijk
// (dan worden ook al zijn decks geblokkeerd; gegevens blijven bestaan).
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
//   POST   /flags/:id/moderate         { action: 'dismiss' | 'warn' | 'delete_account', message? } (moderator)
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
import { adminNames } from "./admin.js";
import { broadcast, closeUserSockets } from "../ws.js";
import {
  blockDeck, liftBlock, deleteDeckForEveryone, notifyDeckStatus, notifyDeckDeleted,
} from "../utils/deckModeration.js";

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
const FLAG_SELECT = `
  f.id, f.deck_id, d.title AS deck_title, f.card_id,
  c.question AS card_question, c.answer AS card_answer, c.media AS card_media,
  f.reason, f.note, u.username AS reporter_username,
  (f.reporter_id = $1) AS mine, f.status, f.handled_note,
  CASE WHEN f.moderation_action IS NULL THEN h.username END AS handled_by_username,
  f.moderation_action, f.handled_at, f.created_at, f.updated_at,
  ${canReadDeckSql("d", "$1")} AS can_open,
  CASE WHEN f.card_id IS NOT NULL THEN c.updated_at > f.updated_at
       ELSE d.updated_at > f.updated_at OR EXISTS (
         SELECT 1 FROM cards _c WHERE _c.deck_id = f.deck_id AND _c.updated_at > f.updated_at)
  END AS edited_since`;
const FLAG_FROM = `
  FROM content_flags f
  JOIN decks d ON d.id = f.deck_id AND d.deleted_at IS NULL
  LEFT JOIN cards c ON c.id = f.card_id
  LEFT JOIN users u ON u.id = f.reporter_id
  LEFT JOIN users h ON h.id = f.handled_by`;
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

// Kolommen voor een deckblokkade zoals de eigenaar en de moderator hem zien.
// Wie blokkeerde of vrijgaf blijft anoniem.
const BLOCK_SELECT = `
  b.id, b.deck_id, d.title AS deck_title, b.reason, b.message, b.created_at,
  b.requested_at, b.request_note, b.refused_at, b.refused_note,
  b.lifted_at, b.lift_note`;

// Open vrijgaveverzoeken (moderators): voor het aantal en de lijst.
const OPEN_REQUESTS = `
  FROM deck_blocks b JOIN decks d ON d.id = b.deck_id AND d.deleted_at IS NULL
 WHERE b.lifted_at IS NULL AND b.requested_at IS NOT NULL`;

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
      `SELECT d.id FROM decks d
        WHERE d.id = $1 AND d.deleted_at IS NULL AND ${canReadDeckSql("d", "$2")}`,
      [deckId, req.user.id]
    );
    if (!deck) {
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
      `SELECT id, reason, message, deck_title, card_question, created_at
         FROM user_warnings WHERE user_id = $1 AND seen_at IS NULL
        ORDER BY created_at DESC`,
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
    const moderator = await isModerator(req.user.id);
    let moderationCount = 0;
    if (moderator) {
      const { rows: [r] } = await pool.query(
        `SELECT (SELECT count(*)::int ${FLAG_FROM}
                  WHERE f.status = 'open' AND ${LIVE_CARD} AND ${moderatedSql("f")})
              + (SELECT count(*)::int ${OPEN_REQUESTS}) AS n`,
        []
      );
      moderationCount = r.n;
    }
    res.json({
      flags, updates, warnings, blocks, is_moderator: moderator, moderation_count: moderationCount,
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
      `SELECT ${FLAG_SELECT}, true AS can_handle,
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
    // Vrijgaveverzoeken van eigenaren van geblokkeerde decks.
    const { rows: requests } = await pool.query(
      `SELECT ${BLOCK_SELECT}, d.user_id AS owner_id, o.username AS owner_username,
              (SELECT count(*)::int FROM user_warnings w WHERE w.user_id = d.user_id) AS owner_warnings,
              (SELECT count(*)::int FROM deck_blocks b2 WHERE b2.owner_id = d.user_id) AS owner_blocks
         FROM deck_blocks b
         JOIN decks d ON d.id = b.deck_id AND d.deleted_at IS NULL
         LEFT JOIN users o ON o.id = d.user_id
        WHERE b.lifted_at IS NULL AND b.requested_at IS NOT NULL
        ORDER BY b.requested_at
        LIMIT 500`,
      []
    );
    res.json({ flags: rows, requests });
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
    res.json({ can_edit: deck.can_edit, flags: rows, block: block ?? null });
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
//   delete_account de eigenaar is meteen en voorgoed ontoegankelijk (uitgelogd,
//                  inloggen en herstellen kan niet); zijn gegevens blijven
//                  bestaan, al zijn decks worden geblokkeerd
// Een beheerder kan niet verwijderd worden, een moderator alleen door een
// beheerder, en niemand verwijdert zichzelf.
const DECK_ACTIONS = ["warn", "block_deck", "delete_deck", "delete_account"];
const DEFAULT_BAN_MESSAGE = "Account verwijderd door een moderator.";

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
  if ((action === "warn" || action === "block_deck") && !message) {
    res.status(400).json({ error: `message is required for ${action}`, code: "message_required" });
    return null;
  }
  return { action, message };
}

// Voert een deckbesluit uit binnen `client` (transactie loopt). `flag` mag
// null zijn (besluit vanuit de deckweergave). Geeft { status, after } of
// { error: [code, body] }. `after` draait na de COMMIT (meldingen).
async function moderateDeck(client, req, { deckId, flag, action, message }) {
  const { rows: [deck] } = await client.query(
    `SELECT d.id, d.title, d.user_id AS owner_id,
            lower(o.username) = ANY($2::text[]) AS owner_is_admin,
            (o.is_moderator OR lower(o.username) = ANY($2::text[])) AS owner_is_moderator,
            (SELECT f.reason FROM content_flags f
              WHERE f.deck_id = d.id AND f.status = 'open' AND ${moderatedSql("f")}
              ORDER BY f.created_at LIMIT 1) AS first_reason
       FROM decks d LEFT JOIN users o ON o.id = d.user_id
      WHERE d.id = $1 AND d.deleted_at IS NULL
      FOR UPDATE OF d`,
    [deckId, adminNames()]
  );
  if (!deck) return { error: [404, { error: "Deck not found" }] };
  const reason = flag?.reason ?? deck.first_reason ?? "illegal";
  if ((action === "warn" || action === "delete_account") && !deck.owner_id) {
    return { error: [409, { error: "Deck has no owner", code: "no_owner" }] };
  }
  if (action === "delete_account") {
    const iAmAdmin = await isAdminId(client, req.user.id);
    if (deck.owner_id === req.user.id || deck.owner_is_admin
        || (deck.owner_is_moderator && !iAmAdmin)) {
      return { error: [403, { error: "Not allowed", code: "protected_account" }] };
    }
  }

  // Alle open moderatiemeldingen op het deck zijn hiermee beslist.
  const { rows: closed } = await client.query(
    `UPDATE content_flags
        SET status = 'resolved', moderation_action = $2, handled_by = $3, handled_at = now(),
            handled_note = NULL, updated_at = now(),
            reporter_seen_at = CASE WHEN reporter_id = $3 THEN now() END
      WHERE deck_id = $1 AND status = 'open' AND ${moderatedSql("content_flags")}
      RETURNING reporter_id`,
    [deckId, action, req.user.id]
  );
  const reporters = closed.map((r) => r.reporter_id);
  const afterSteps = [];

  if (action === "warn") {
    await client.query(
      `INSERT INTO user_warnings
         (user_id, moderator_id, flag_id, reason, message, deck_title, card_question)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [deck.owner_id, req.user.id, flag?.id ?? null, reason, message, deck.title,
       flag?.card_question ?? null]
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
    const row = await deleteDeckForEveryone(client, deckId);
    afterSteps.push(() => notifyDeckDeleted(row, users.map((u) => u.id)));
  }
  if (action === "delete_account") {
    // Geen deletion_requested_at: de purge wist dan niets, alles blijft
    // bestaan maar is ontoegankelijk.
    await client.query(
      `UPDATE users SET banned_at = now(), tokens_valid_after = now() WHERE id = $1`,
      [deck.owner_id]
    );
    // Al zijn decks: geblokkeerd (volgers houden ze, grijs).
    const { rows: decks } = await client.query(
      `SELECT id FROM decks WHERE user_id = $1 AND deleted_at IS NULL AND blocked_at IS NULL`,
      [deck.owner_id]
    );
    for (const d of decks) {
      const r = await blockDeck(client, {
        deckId: d.id, moderatorId: req.user.id,
        flagId: d.id === deckId ? flag?.id ?? null : null,
        reason, message: message || DEFAULT_BAN_MESSAGE,
      });
      afterSteps.push(() => notifyDeckStatus(r));
    }
    const ownerId = deck.owner_id;
    afterSteps.push(() => {
      closeUserSockets(ownerId, "Account blocked");
      securityEvent("account_banned", {
        ip: clientIp(req), user_id: ownerId, moderator_id: req.user.id, deck_id: deckId,
      });
    });
  }
  afterSteps.push(() => announceLater(deckId, {
    moderated: true,
    extra: [...reporters, action === "warn" ? deck.owner_id : null],
  }));
  return { status: "resolved", after: () => afterSteps.forEach((f) => f()) };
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
      `SELECT f.id, f.deck_id, f.reporter_id, f.status, f.reason, ${moderatedSql("f")} AS moderated,
              c.question AS card_question
         FROM content_flags f LEFT JOIN cards c ON c.id = f.card_id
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
  const [{ rows: [u] }, { rows: warnings }, { rows: blocks }] = await Promise.all([
    db.query(`SELECT id, username, banned_at FROM users WHERE id = $1`, [userId]),
    db.query(
      `SELECT id, reason, message, deck_title, card_question, created_at
         FROM user_warnings WHERE user_id = $1 ORDER BY created_at DESC LIMIT 200`, [userId]),
    db.query(
      `SELECT b.id, b.deck_id, d.title AS deck_title, b.reason, b.message, b.created_at,
              b.requested_at, b.refused_at, b.refused_note, b.lifted_at
         FROM deck_blocks b LEFT JOIN decks d ON d.id = b.deck_id
        WHERE b.owner_id = $1 ORDER BY b.created_at DESC LIMIT 200`, [userId]),
  ]);
  if (!u) return null;
  return { user_id: u.id, username: u.username, banned_at: u.banned_at, warnings, blocks };
}

// ========================
// GET /flags/moderation/decks/:id — deck bekijken als moderator (view mode)
// ========================
// Een moderator heeft meestal geen toegang tot het deck en krijgt het ook
// niet in zijn decklijst: zo bekijkt hij het, met de open moderatiemeldingen,
// de eigenaar en diens log. Alleen lezen; besluiten via /moderate.
router.get("/moderation/decks/:id", authMiddleware, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: "Deck not found" });
  try {
    if (!(await isModerator(req.user.id))) return res.status(404).json({ error: "Not found" });
    const { rows: [deck] } = await pool.query(
      `SELECT d.id, d.title, d.description, d.is_public, d.blocked_at, d.user_id AS owner_id,
              o.username AS owner_username,
              (o.id IS NOT NULL AND (o.is_moderator OR lower(o.username) = ANY($2::text[]))) AS owner_is_moderator,
              (o.id IS NOT NULL AND lower(o.username) = ANY($2::text[])) AS owner_is_admin,
              (SELECT count(*)::int FROM deck_shares s
                WHERE s.deck_id = d.id AND s.revoked_at IS NULL AND s.accepted_at IS NOT NULL) AS followers
         FROM decks d LEFT JOIN users o ON o.id = d.user_id
        WHERE d.id = $1 AND d.deleted_at IS NULL`,
      [req.params.id, adminNames()]
    );
    if (!deck) return res.status(404).json({ error: "Deck not found" });
    const [{ rows: cards }, { rows: flags }, ownerLog] = await Promise.all([
      pool.query(
        `SELECT id, question, answer, media FROM cards
          WHERE deck_id = $1 AND deleted_at IS NULL
          ORDER BY sort_key NULLS LAST, created_at
          LIMIT 2000`,
        [req.params.id]),
      pool.query(
        `SELECT ${FLAG_SELECT}, true AS can_handle ${FLAG_FROM}
          WHERE f.deck_id = $2 AND f.status = 'open' AND ${LIVE_CARD} AND ${moderatedSql("f")}
          ORDER BY f.created_at`,
        [req.user.id, req.params.id]),
      userLog(pool, deck.owner_id),
    ]);
    res.json({ deck, cards, flags, owner_log: ownerLog });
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
          AND b.lifted_at IS NULL
        RETURNING b.deck_id`,
      [req.params.id, req.user.id, note]
    );
    if (!block) return res.status(404).json({ error: "Block not found" });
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
    announceLater(block.deck_id, { moderated: true, extra: [block.owner_id] });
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
