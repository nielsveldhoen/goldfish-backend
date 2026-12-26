// Vaste volgorde van vergrendelen: eerst het deck, dan de kaarten, dan de
// afhankelijkhedengraaf (lockDependencyGraph). Wie kaarten verplaatst,
// verwijdert, splitst of afhankelijk maakt raakt ze vaak alle drie. Begint de één
// bij de kaarten en de ander bij het deck, dan wachten ze op elkaar en breekt
// Postgres er een af (40P01, een 500 voor de app). Roep dit dus aan vóór de
// eerste kaart op slot gaat, meteen na BEGIN.
//
// NO KEY UPDATE: schrijvers van hetzelfde deck wachten op elkaar, maar een nieuwe
// kaart toevoegen hoeft niet te wachten. Dat moet ook: een nieuwe rij krijgt zijn
// updated_at vóór dat wachten en zou dan de sync van een ander kunnen missen.
import { canEditDeckSql } from "../utils/deckAccess.js";

/** De decks van [cardIds] die [userId] mag bewerken. */
export async function lockDecksOfCards(client, cardIds, userId) {
  await client.query(
    `SELECT d.id FROM decks d
     WHERE d.id IN (SELECT deck_id FROM cards WHERE id = ANY($1::uuid[]))
       AND ${canEditDeckSql("d", "$2")}
     ORDER BY d.id FOR NO KEY UPDATE OF d`,
    [cardIds, userId]
  );
}

/** Eén deck, als de rechten al nagekeken zijn. */
export async function lockDeck(client, deckId) {
  await client.query(`SELECT id FROM decks WHERE id = $1 FOR NO KEY UPDATE`, [deckId]);
}
