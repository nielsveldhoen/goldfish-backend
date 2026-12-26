// Websocket-events na een splitsing of een teruggezette kaart (na COMMIT). Ieder krijgt de nieuwe delen
// met zijn eigen gekopieerde voortgang erbij: zonder die velden stonden ze bij
// volgers als nieuw, en een volgend event kon de sync-cursor voorbij de
// voortgangsrijen schuiven, zodat ze nooit meer kwamen.
import { broadcastDeck } from "../ws.js";
import { plainCards, progressByUser } from "../queries/cardRows.js";

export async function broadcastSplit(deckId, { createdIds, updatedIds, touched }) {
  const progress = await progressByUser(createdIds);
  await broadcastDeck(deckId, "card_created", await plainCards(createdIds), {
    forUser: (userId, cards) => cards.map((c) => ({ ...c, ...progress.get(userId)?.get(c.id) })),
  });
  const updated = [...await plainCards(updatedIds), ...touched];
  if (updated.length) await broadcastDeck(deckId, "card_updated", updated);
}
