// Geblokkeerde accounts (migratie 067, besluiten Niels 2026-12-19).
//
// Een account dat een moderator blokkeert kan nog inloggen, maar mag alleen:
//   - zien waarom, en deblokkade aanvragen (routes/account.js);
//   - in eigen gemelde of geblokkeerde decks tekst aanpassen en kaarten of
//     foto's weghalen (geen nieuwe kaarten of foto's);
//   - uitloggen en het eigen account verwijderen.
// De rest weigert authMiddleware: standaard alles dicht, alleen deze lijst
// open. Een nieuwe route is dus vanzelf ook dicht.
//
// kind: 'blocked' (hierboven), 'investigation' (hoort bij een verzegeld deck:
// niets aan te passen of aan te vragen), 'deleted' (users.banned_at: inloggen
// kan niet; 12 maanden te herstellen door de beheerder).
import { pool } from "../db.js";
import { mediaIds } from "./mediaIds.js";

export const ACCOUNT_RESTORE_MONTHS = 12;
export const SUPPORT_EMAIL = process.env.SUPPORT_EMAIL || "support@goldfishstudy.app";
export const caseNumber = (caseNo) => `GF-${caseNo}`;

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const ALWAYS = [
  ["GET", /^\/v2\/auth\/me$/],
  ["DELETE", /^\/v2\/auth\/me$/],
  ["POST", /^\/v2\/auth\/me\/restore$/],
  ["POST", /^\/v2\/auth\/logout-all$/],
  ["GET", /^\/v2\/account\/block$/],
  ["GET", new RegExp(`^/v2/account/block/decks/${UUID}$`, "i")],
  ["POST", /^\/v2\/account\/block\/request$/],
  ["GET", /^\/v2\/account\/media-key$/],
];
const CARD_RE = new RegExp(`^/v2/cards/(${UUID})$`, "i");
const DECK_RE = new RegExp(`^/v2/decks/(${UUID})$`, "i");
const CARD_FIELDS = new Set(["question", "answer", "media", "client_updated_at"]);
const DECK_FIELDS = new Set(["title", "description", "client_updated_at"]);

// Gewone (niet-geheime) open melding op deck `d`. Een melding over illegale of
// ongepaste inhoud staat hier bewust niet bij: de eigenaar mag niet weten dat
// er een oordeel aankomt.
const OPEN_ORDINARY_FLAG = `EXISTS (
  SELECT 1 FROM content_flags _f LEFT JOIN cards _fc ON _fc.id = _f.card_id
   WHERE _f.deck_id = d.id AND _f.status = 'open'
     AND _f.reason NOT IN ('illegal', 'inappropriate')
     AND (_f.card_id IS NULL OR _fc.deleted_at IS NULL))`;

// SQL: mag de geblokkeerde eigenaar `userParam` deck `d` aanpassen?
export const restrictedEditableSql = (userParam) =>
  `(d.user_id = ${userParam} AND d.deleted_at IS NULL AND d.sealed_at IS NULL
    AND (d.blocked_at IS NOT NULL OR ${OPEN_ORDINARY_FLAG})
    AND EXISTS (SELECT 1 FROM account_blocks _ab
                 WHERE _ab.user_id = ${userParam} AND _ab.lifted_at IS NULL AND _ab.kind = 'blocked')
    AND NOT EXISTS (SELECT 1 FROM account_blocks _ab
                 WHERE _ab.user_id = ${userParam} AND _ab.lifted_at IS NULL AND _ab.kind = 'investigation'))`;

const onlyFields = (body, allowed) =>
  body && typeof body === "object" && !Array.isArray(body)
  && Object.keys(body).every((k) => allowed.has(k));

// Mag een geblokkeerd account dit verzoek doen?
export async function restrictedRequestAllowed(req, userId, db = pool) {
  const path = req.originalUrl.split("?")[0].replace(/\/+$/, "");
  if (ALWAYS.some(([m, re]) => m === req.method && re.test(path))) return true;

  const card = CARD_RE.exec(path);
  if (card && (req.method === "PUT" || req.method === "DELETE")) {
    const { rows: [row] } = await db.query(
      `SELECT c.media FROM cards c JOIN decks d ON d.id = c.deck_id
        WHERE c.id = $1 AND c.deleted_at IS NULL AND ${restrictedEditableSql("$2")}`,
      [card[1], userId]
    );
    if (!row) return false;
    if (req.method === "DELETE") return true;
    if (!onlyFields(req.body, CARD_FIELDS)) return false;
    // Foto's weghalen mag, erbij zetten niet (ook niet een eerdere upload).
    const current = new Set(mediaIds(row.media));
    return mediaIds(req.body.media).every((id) => current.has(id));
  }

  const deck = DECK_RE.exec(path);
  if (deck && req.method === "PUT") {
    if (!onlyFields(req.body, DECK_FIELDS)) return false;
    const { rowCount } = await db.query(
      `SELECT 1 FROM decks d WHERE d.id = $1 AND ${restrictedEditableSql("$2")}`,
      [deck[1], userId]
    );
    return rowCount > 0;
  }
  return false;
}

// Blokkeer (of verwijder) een account binnen een lopende transactie. Bestond
// er al zo'n blokkade, dan blijft die staan. Geeft de rij terug.
export async function blockAccount(client, { userId, kind, moderatorId, deckId = null, reason, message }) {
  const { rows: [block] } = await client.query(
    `INSERT INTO account_blocks (user_id, kind, moderator_id, deck_id, reason, message)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (user_id, kind) WHERE lifted_at IS NULL DO NOTHING
     RETURNING *`,
    [userId, kind, moderatorId, deckId, reason, message]
  );
  if (kind === "deleted") {
    await client.query(
      `UPDATE users SET banned_at = COALESCE(banned_at, now()), tokens_valid_after = now() WHERE id = $1`,
      [userId]
    );
  } else {
    await client.query(`UPDATE users SET blocked_at = COALESCE(blocked_at, now()) WHERE id = $1`, [userId]);
  }
  return block ?? null;
}

// Hef een accountblokkade op binnen een lopende transactie; null als hij al
// weg was. users.blocked_at blijft staan zolang er nog een andere actief is.
export async function liftAccountBlock(client, { blockId, kinds, actorId, note = null }) {
  const { rows: [block] } = await client.query(
    `UPDATE account_blocks
        SET lifted_at = now(), lifted_by = $2, lift_note = $3, requested_at = NULL,
            confirm_token_hash = NULL, confirm_expires_at = NULL
      WHERE id = $1 AND lifted_at IS NULL AND kind = ANY($4::text[])
      RETURNING *`,
    [blockId, actorId, note, kinds]
  );
  if (!block) return null;
  await client.query(
    `UPDATE users u SET
       blocked_at = CASE WHEN EXISTS (SELECT 1 FROM account_blocks b WHERE b.user_id = u.id
                          AND b.lifted_at IS NULL AND b.kind IN ('blocked', 'investigation'))
                         THEN u.blocked_at END,
       banned_at = CASE WHEN EXISTS (SELECT 1 FROM account_blocks b WHERE b.user_id = u.id
                          AND b.lifted_at IS NULL AND b.kind = 'deleted')
                        THEN u.banned_at END
     WHERE u.id = $1`,
    [block.user_id]
  );
  return block;
}
