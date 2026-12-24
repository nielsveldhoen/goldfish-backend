// Kaartrijen voor antwoorden en websocket-events na een wijziging die meer
// kaarten tegelijk raakt (AI-voorstellen, splitsen).
import { pool } from "../db.js";
import { dependsOnSql } from "../utils/cardDeps.js";

const PROGRESS_FIELDS = `ucp.remote_score, ucp.stable_score, ucp.recent_score, ucp.due_date,
  ucp.repetitions, ucp.is_core, ucp.inactive, ucp.longest_in_streak_hours,
  ucp.updated_at AS progress_updated_at`;

// Kaartrijen in de vorm van GET /review/deck/:id (kaart + eigen voortgang +
// depends_on), zodat de client ze direct kan opslaan.
export async function cardsForUser(cardIds, userId) {
  if (cardIds.length === 0) return [];
  const { rows } = await pool.query(
    `SELECT c.id, c.deck_id, c.question, c.answer, c.speech, c.answer_check, c.block_id,
            c.sort_key, c.geo, c.created_at, c.updated_at, c.media, c.translations,
            ucp.id AS progress_id, ${PROGRESS_FIELDS}, ${dependsOnSql("c")}
     FROM cards c
     LEFT JOIN user_card_progress ucp
       ON ucp.card_id = c.id AND ucp.user_id = $2 AND ucp.deleted_at IS NULL
     WHERE c.id = ANY($1::uuid[]) AND c.deleted_at IS NULL
     ORDER BY c.created_at, c.id`,
    [cardIds, userId]
  );
  return rows;
}

// Kale kaartrijen (zonder iemands voortgang) voor de WS-broadcast.
export async function plainCards(cardIds) {
  if (cardIds.length === 0) return [];
  const { rows } = await pool.query(
    `SELECT c.*, ${dependsOnSql("c")} FROM cards c
     WHERE c.id = ANY($1::uuid[]) AND c.deleted_at IS NULL`,
    [cardIds]
  );
  return rows;
}

// Ieders voortgang op [cardIds]: user-id → kaart-id → velden. Voor een
// card_created van een kaart die al met voortgang begint (splitsen).
export async function progressByUser(cardIds) {
  const { rows } = await pool.query(
    `SELECT ucp.user_id, ucp.card_id, ${PROGRESS_FIELDS} FROM user_card_progress ucp
     WHERE ucp.card_id = ANY($1::uuid[]) AND ucp.deleted_at IS NULL`,
    [cardIds]
  );
  const byUser = new Map();
  for (const { user_id, card_id, ...fields } of rows) {
    if (!byUser.has(user_id)) byUser.set(user_id, new Map());
    byUser.get(user_id).set(card_id, fields);
  }
  return byUser;
}
