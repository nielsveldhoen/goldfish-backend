// Moderatie op deckniveau (migratie 066, besluiten Niels 2026-12-17).
//
// Blokkeren is een 4e deckstatus die alleen een moderator zet: iedereen houdt
// het deck (gebruikers verliezen nooit hun toegang), maar het is grijs, due en
// nieuw staan op 0 en oefenen kan niet; de scores blijven. Het is niet meer
// openbaar te vinden of te volgen en kan niet verder gedeeld worden (een
// deelrij die toch ontstaat blijft geparkeerd, zie de trigger in 066, en komt
// bij vrijgeven alsnog tot leven). De eigenaar past het aan en vraagt
// vrijgave aan; een moderator geeft vrij of wijst af.
//
// Verwijderen door een moderator: het deck verdwijnt voor iedereen, inclusief
// ieders voortgang en scores.
import { broadcast, broadcastDeck } from "../ws.js";

// Blokkeer een deck binnen een lopende transactie. Null als het al
// geblokkeerd (of weg) was.
export async function blockDeck(client, { deckId, moderatorId, flagId = null, reason, message }) {
  const { rows: [deck] } = await client.query(
    `UPDATE decks SET blocked_at = now()
      WHERE id = $1 AND blocked_at IS NULL AND deleted_at IS NULL
      RETURNING user_id`,
    [deckId]
  );
  if (!deck) return null;
  await client.query(
    `INSERT INTO deck_blocks (deck_id, owner_id, moderator_id, flag_id, reason, message)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [deckId, deck.user_id, moderatorId, flagId, reason, message]
  );
  return { deckId, ownerId: deck.user_id };
}

// Geef een blokkade vrij binnen een lopende transactie. Null als hij al weg
// was.
export async function liftBlock(client, { blockId, moderatorId, note = null }) {
  const { rows: [block] } = await client.query(
    `UPDATE deck_blocks
        SET lifted_at = now(), lifted_by = $2, lift_note = $3,
            requested_at = NULL, owner_seen_at = NULL
      WHERE id = $1 AND lifted_at IS NULL
      RETURNING deck_id, owner_id`,
    [blockId, moderatorId, note]
  );
  if (!block) return null;
  await client.query(`UPDATE decks SET blocked_at = NULL WHERE id = $1`, [block.deck_id]);
  // Deelrijen die tijdens de blokkade ontstonden, alsnog actief.
  await client.query(
    `UPDATE deck_shares SET revoked_at = NULL, blocked = false, updated_at = now()
      WHERE deck_id = $1 AND blocked`,
    [block.deck_id]
  );
  return { deckId: block.deck_id, ownerId: block.owner_id };
}

// Verwijder een deck voor iedereen (moderator), binnen een lopende transactie.
// Geeft de deck-rij ({ id, deleted_at }) voor deck_deleted, of null.
export async function deleteDeckForEveryone(client, deckId) {
  const { rows: [row] } = await client.query(
    `UPDATE decks SET deleted_at = now()
      WHERE id = $1 AND deleted_at IS NULL
      RETURNING id, deleted_at`,
    [deckId]
  );
  if (!row) return null;
  // Ieders voortgang en scores op dit deck gaan mee.
  await client.query(
    `UPDATE user_card_progress SET deleted_at = now()
      WHERE deleted_at IS NULL
        AND card_id IN (SELECT id FROM cards WHERE deck_id = $1)`,
    [deckId]
  );
  return row;
}

// Na de COMMIT: iedereen met het deck haalt het opnieuw op (de deck-rij is
// bijgewerkt: blocked_at), de eigenaar ook zijn meldingen.
export function notifyDeckStatus(result) {
  if (!result) return;
  broadcastDeck(result.deckId, "share_resolved", [{ deck_id: result.deckId }])
    .catch((err) => console.error("[moderation] broadcast failed:", err));
  if (result.ownerId) broadcast(result.ownerId, "flags_changed", [{ deck_id: result.deckId }]);
}

// Na de COMMIT van deleteDeckForEveryone. Vóór de COMMIT verzamelde
// ontvangers ([userIds]): het deck staat dan nog bij ze.
export function notifyDeckDeleted(row, userIds) {
  if (!row) return;
  for (const id of userIds) broadcast(id, "deck_deleted", [row]);
}
