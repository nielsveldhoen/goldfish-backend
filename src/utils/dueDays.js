// Planning per dag voor de kalender (veld `due_days` van GET /sync/changes):
// per deck hoeveel kaarten er op welke lokale dag due zijn. Voor decks waarvan
// de kaarten niet op het toestel staan; de rest telt de app zelf. Een due-datum
// verandert alleen door oefenen of bewerken, dus na de eerste keer gaan alleen
// de decks mee waarin sinds `due_since` iets veranderde.
import { cardInChosenLanguageSql } from "./translations.js";
import { cardActiveSql } from "./cardInactive.js";
import { hasDeckSql } from "./deckAccess.js";

const MAX_TRANSITIONS = 12;
const MAX_OFFSET_MINUTES = 14 * 60;

/**
 * De tijdzone van de client: "60,1774746000:120,1792890000:60" — het verschil
 * met UTC in minuten, en per klokwissel het moment (epoch-seconden) met het
 * verschil vanaf dan. Geen zonenaam: die is in de app niet betrouwbaar te
 * krijgen. Geeft { starts, offsets } of null als het niet klopt.
 */
export function parseTz(raw) {
  if (typeof raw !== "string" || !/^-?\d{1,3}(,\d{1,11}:-?\d{1,3})*$/.test(raw)) return null;
  const [first, ...rest] = raw.split(",");
  if (rest.length > MAX_TRANSITIONS) return null;
  const starts = ["-infinity"];
  const offsets = [Number(first)];
  let previous = -1;
  for (const part of rest) {
    const [at, offset] = part.split(":").map(Number);
    if (at <= previous) return null;
    previous = at;
    starts.push(new Date(at * 1000).toISOString());
    offsets.push(offset);
  }
  return offsets.every((o) => Math.abs(o) <= MAX_OFFSET_MINUTES) ? { starts, offsets } : null;
}

// Lokale datum van een moment: width_bucket zoekt het verschil dat dan geldt.
const localDate = (expr) => `((${expr} AT TIME ZONE 'UTC')
  + make_interval(mins => ($3::int[])[width_bucket(${expr}, $2::timestamptz[])]))::date`;

/**
 * { day, full, decks: { <id>: { all: { "0": 14, "1": 9 }, core?: {…} } } }.
 * De sleutels zijn dagen na `day` (de lokale datum van nu); achterstand telt
 * op 0. [since] null = alle decks met een planning (`full`), anders alleen de
 * decks die sindsdien veranderden, ook als er niets meer gepland staat.
 */
export async function fetchDueDays(db, userId, { starts, offsets }, since) {
  const params = [userId, starts, offsets];
  let changed = "";
  if (since) {
    params.push(since);
    changed = `AND (
      EXISTS (SELECT 1 FROM cards c WHERE c.deck_id = d.id AND c.updated_at > $4)
      OR d.id IN (SELECT c.deck_id FROM user_card_progress p JOIN cards c ON c.id = p.card_id
                   WHERE p.user_id = $1 AND p.updated_at > $4)
      OR EXISTS (SELECT 1 FROM deck_language_choice ch
                  WHERE ch.deck_id = d.id AND ch.user_id = $1 AND ch.updated_at > $4)
      OR EXISTS (SELECT 1 FROM deck_shares s
                  WHERE s.deck_id = d.id AND s.recipient_id = $1 AND s.updated_at > $4))`;
  }
  const { rows } = await db.query(
    `WITH today AS (SELECT ${localDate("now()")} AS day),
     mine AS (
       SELECT d.* FROM decks d
        WHERE d.deleted_at IS NULL AND ${hasDeckSql("d", "$1")} ${changed}),
     planned AS (
       SELECT d.id AS deck_id,
              GREATEST(0, ${localDate("ucp.due_date")} - today.day) AS n,
              COUNT(*)::int AS total,
              (COUNT(*) FILTER (WHERE ucp.is_core))::int AS core
         FROM mine d
         CROSS JOIN today
         JOIN cards c ON c.deck_id = d.id AND c.deleted_at IS NULL
         JOIN user_card_progress ucp
           ON ucp.card_id = c.id AND ucp.user_id = $1 AND ucp.deleted_at IS NULL
        WHERE ucp.repetitions <> '' AND ucp.due_date IS NOT NULL
          AND ${cardInChosenLanguageSql("c", "d", "$1")} AND ${cardActiveSql("c", "$1")}
        GROUP BY 1, 2)
     SELECT today.day::text AS day, d.id AS deck_id, p.n, p.total, p.core
       FROM today
       LEFT JOIN mine d ON true
       LEFT JOIN planned p ON p.deck_id = d.id
      ORDER BY d.id, p.n`,
    params
  );
  const decks = {};
  for (const r of rows) {
    if (!r.deck_id || (r.n === null && !since)) continue;
    const deck = (decks[r.deck_id] ??= { all: {} });
    if (r.n === null) continue;
    deck.all[r.n] = r.total;
    if (r.core > 0) (deck.core ??= {})[r.n] = r.core;
  }
  return { day: rows[0].day, full: !since, decks };
}
