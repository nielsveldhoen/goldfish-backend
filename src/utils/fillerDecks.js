// Opvuldecks (migraties 040–042): een eigen categorie decks waaruit de
// training opvulvragen haalt. Elke gebruiker houdt er minstens één, met samen
// minstens FILLER_MIN_CARDS kaarten. Gedeelde opvuldecks (het standaarddeck
// van "goldfish") tellen mee: ontvolgen mag pas als je eigen opvuldecks de
// regel overnemen. Routes die decks of kaarten weghalen of
// een opvuldeck weer gewoon maken, controleren dat ná hun wijziging binnen
// hun transactie en draaien terug als het niet meer klopt.
import { FILLER_MIN_CARDS } from "../content/fillerDeck.js";

export const FILLER_MIN_DECKS = 1;

// Eigenaren van [deckIds] (alleen opvuldecks tellen) die door de wijziging
// onder het minimum zakken. Leeg = alles in orde.
export async function fillerViolations(client, ownerIds) {
  const ids = [...new Set(ownerIds.filter(Boolean))];
  if (ids.length === 0) return [];
  const { rows } = await client.query(
    `SELECT u.id,
            COUNT(DISTINCT d.id)::int AS decks,
            COUNT(c.id)::int AS cards
     FROM unnest($1::uuid[]) AS u(id)
     LEFT JOIN decks d ON d.kind = 'filler' AND d.deleted_at IS NULL
       AND (d.user_id = u.id OR EXISTS (
         SELECT 1 FROM deck_shares s
         WHERE s.deck_id = d.id AND s.recipient_id = u.id
           AND s.revoked_at IS NULL AND s.accepted_at IS NOT NULL))
     LEFT JOIN cards c ON c.deck_id = d.id AND c.deleted_at IS NULL
     GROUP BY u.id`,
    [ids]
  );
  return rows.filter((r) => r.decks < FILLER_MIN_DECKS || r.cards < FILLER_MIN_CARDS);
}

// Eigenaren van de opvuldecks onder [deckIds].
export async function fillerOwners(client, deckIds) {
  if (deckIds.length === 0) return [];
  const { rows } = await client.query(
    `SELECT DISTINCT user_id FROM decks
     WHERE id = ANY($1::uuid[]) AND kind = 'filler'`,
    [deckIds]
  );
  return rows.map((r) => r.user_id);
}

export function fillerMinimumError(res) {
  return res.status(409).json({
    error: `Keep at least ${FILLER_MIN_DECKS} filler deck with ${FILLER_MIN_CARDS} cards in total`,
    code: "filler_minimum",
    min_decks: FILLER_MIN_DECKS,
    min_cards: FILLER_MIN_CARDS,
  });
}
