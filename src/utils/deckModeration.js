// Moderatie op deckniveau (migratie 066, besluiten Niels 2026-12-17).
//
// Blokkeren is een 4e deckstatus die alleen een moderator zet: iedereen houdt
// het deck met zijn scores, maar het is grijs, due en nieuw staan op 0 en
// oefenen kan niet. Sinds 067 is ook de inhoud dicht: alleen de eigenaar en
// moderators zien de kaarten nog (utils/deckAccess.js). Het is niet meer
// openbaar te vinden of te volgen en kan niet verder gedeeld worden (een
// deelrij die toch ontstaat blijft geparkeerd, zie de trigger in 066, en komt
// bij vrijgeven alsnog tot leven). De eigenaar past het aan en vraagt
// vrijgave aan; een moderator geeft vrij of wijst af.
//
// Verzegelen (067): "mogelijk kindermisbruik". Ook geblokkeerd, en de inhoud is
// dicht voor iedereen, ook voor de eigenaar en de moderators. Alleen de
// beheerder maakt dat ongedaan of rondt het af (routes/adminModeration.js).
//
// Verwijderen door een moderator: het deck verdwijnt voor iedereen, inclusief
// ieders voortgang en scores.
import { broadcast, broadcastDeck } from "../ws.js";
import { invalidateMediaLock } from "./mediaLock.js";
import { acceptFixes } from "./flagFixes.js";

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
  invalidateMediaLock();
  await client.query(
    `INSERT INTO deck_blocks (deck_id, owner_id, moderator_id, flag_id, reason, message)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [deckId, deck.user_id, moderatorId, flagId, reason, message]
  );
  await markDecided(client, deckId);
  return { deckId, ownerId: deck.user_id };
}

// De blokkade tikt decks.updated_at. Meldingen die in dezelfde transactie
// beslist zijn komen daar net na te staan: anders lijkt het deck sindsdien
// aangepast (edited_since in routes/flags.js).
async function markDecided(client, deckId) {
  await client.query(
    `UPDATE content_flags SET updated_at = clock_timestamp()
      WHERE deck_id = $1 AND updated_at = now()`,
    [deckId]
  );
}

// Geef een blokkade vrij binnen een lopende transactie. Null als hij al weg
// was, of als het deck verzegeld is (dat kan alleen de beheerder: `sealed`).
export async function liftBlock(client, { blockId, moderatorId, note = null, sealed = false }) {
  const { rows: [block] } = await client.query(
    `UPDATE deck_blocks
        SET lifted_at = now(), lifted_by = $2, lift_note = $3,
            requested_at = NULL, owner_seen_at = NULL
      WHERE id = $1 AND lifted_at IS NULL
        AND ($4 OR NOT EXISTS (SELECT 1 FROM decks d
                                WHERE d.id = deck_blocks.deck_id AND d.sealed_at IS NOT NULL))
      RETURNING deck_id, owner_id`,
    [blockId, moderatorId, note, sealed]
  );
  if (!block) return null;
  // Vrijgeven = de aanpassingen zijn goed (069).
  await acceptFixes(client, block.deck_id, moderatorId);
  await client.query(`UPDATE decks SET blocked_at = NULL, sealed_at = NULL WHERE id = $1`, [block.deck_id]);
  // Bestaande ontvangers: een aangeraakte deelrij levert bij hun volgende sync
  // alle kaarten opnieuw (routes/sync.js); hun app had ze gewist.
  await client.query(
    `UPDATE deck_shares SET updated_at = now() WHERE deck_id = $1 AND revoked_at IS NULL`,
    [block.deck_id]
  );
  invalidateMediaLock();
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

// Verzegel een deck binnen een lopende transactie (en blokkeer het, als dat
// nog niet zo was). Null als het weg of al verzegeld is.
export async function sealDeck(client, { deckId, moderatorId, flagId = null, reason, message }) {
  const { rows: [deck] } = await client.query(
    `UPDATE decks SET sealed_at = now() WHERE id = $1 AND sealed_at IS NULL AND deleted_at IS NULL
      RETURNING user_id`,
    [deckId]
  );
  if (!deck) return null;
  await blockDeck(client, { deckId, moderatorId, flagId, reason, message });
  // Een lopend vrijgaveverzoek vervalt: hier beslist alleen de beheerder over.
  await client.query(
    `UPDATE deck_blocks SET requested_at = NULL WHERE deck_id = $1 AND lifted_at IS NULL`, [deckId]);
  invalidateMediaLock();
  await markDecided(client, deckId);
  return { deckId, ownerId: deck.user_id };
}
