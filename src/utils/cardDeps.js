// Afhankelijkheden tussen kaarten (AI_PLAN.md §1, migratie 027): gedeelde
// SQL en helpers voor de kaartroutes, de sync en het accepteren van
// AI-voorstellen.
//
// Alle schrijvende helpers draaien binnen de transactie van de aanroeper.

import { loadDeckGraph, deckGraphHasCycle, pruneDeck } from "./deckBlocks.js";

export const MAX_DEPENDENCIES_PER_CARD = 50;

// SELECT-kolommen `depends_on` (uuid[], kaart → kaart) en `depends_on_blocks`
// (uuid[], kaart → blok, migratie 045) voor kaart-alias `alias`. Stabiele
// volgorde, zodat dezelfde set altijd dezelfde array geeft.
export function dependsOnSql(alias) {
  return `COALESCE((SELECT array_agg(_cd.depends_on_card_id ORDER BY _cd.created_at, _cd.depends_on_card_id)
                    FROM card_dependencies _cd WHERE _cd.card_id = ${alias}.id), '{}') AS depends_on,
          COALESCE((SELECT array_agg(_cbd.depends_on_block_id ORDER BY _cbd.created_at, _cbd.depends_on_block_id)
                    FROM card_block_dependencies _cbd WHERE _cbd.card_id = ${alias}.id), '{}') AS depends_on_blocks`;
}

// Serialiseert schrijfacties op de afhankelijkhedengraaf binnen de
// transactie: twee gelijktijdige inserts kunnen anders elk afzonderlijk
// cyclusvrij zijn en samen een cyclus vormen.
export async function lockDependencyGraph(client) {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('card_dependencies'))`);
}

// Zou `cardId → dependsOn[]` (kaarten) en `→ dependsOnBlocks[]` een cyclus
// maken in de gemengde graaf van het deck (kaarten én blokken, ORDER_PLAN
// §1.4)? De bestaande randen van cardId tellen mee; wie ze vervangt haalt ze
// eerst weg.
export async function wouldCreateCycle(client, cardId, dependsOn, dependsOnBlocks = []) {
  if (dependsOn.length === 0 && dependsOnBlocks.length === 0) return false;
  if (dependsOn.includes(cardId)) return true;
  const deck = await client.query(`SELECT deck_id FROM cards WHERE id = $1`, [cardId]);
  if (deck.rowCount === 0) return false;
  const graph = await loadDeckGraph(client, deck.rows[0].deck_id);
  for (const d of dependsOn) graph.cardDeps.push([cardId, d]);
  for (const d of dependsOnBlocks) graph.cardBlockDeps.push([cardId, d]);
  return deckGraphHasCycle(graph);
}

// Tikt cards.updated_at van de gegeven kaarten, zodat de sync-delta hun
// (gewijzigde) depends_on opnieuw levert. Geeft de bijgewerkte rijen terug
// (mét depends_on) voor de WS-broadcast.
export async function touchCards(client, cardIds) {
  if (cardIds.length === 0) return [];
  await client.query(
    `UPDATE cards SET updated_at = NOW()
     WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL`,
    [cardIds]
  );
  const { rows } = await client.query(
    `SELECT c.*, ${dependsOnSql("c")} FROM cards c
     WHERE c.id = ANY($1::uuid[]) AND c.deleted_at IS NULL`,
    [cardIds]
  );
  return rows;
}

// Bij het (soft-)verwijderen van kaarten verdwijnen hun randen mee: kaart →
// kaart, kaart → blok, en blok → kaart in de blok-JSON van hun decks. De
// kaarten die ervan afhingen krijgen een nieuwe updated_at; geeft die rijen
// terug zodat de aanroeper ze kan broadcasten, met als `.decks` de deckrijen
// waarvan de blok-JSON veranderde (voor een deck_updated).
export async function removeEdgesOfCards(client, cardIds) {
  if (cardIds.length === 0) return Object.assign([], { decks: [] });
  const dependents = await client.query(
    `DELETE FROM card_dependencies
     WHERE depends_on_card_id = ANY($1::uuid[])
     RETURNING card_id`,
    [cardIds]
  );
  await client.query(
    `DELETE FROM card_dependencies WHERE card_id = ANY($1::uuid[])`,
    [cardIds]
  );
  await client.query(
    `DELETE FROM card_block_dependencies WHERE card_id = ANY($1::uuid[])`,
    [cardIds]
  );
  const affected = [...new Set(dependents.rows.map((r) => r.card_id))]
    .filter((id) => !cardIds.includes(id));
  const touched = await touchCards(client, affected);

  // Blokken die op een van deze kaarten wachtten.
  const decks = [];
  const { rows } = await client.query(
    `SELECT DISTINCT d.id FROM decks d JOIN cards c ON c.deck_id = d.id
     WHERE c.id = ANY($1::uuid[])
       AND EXISTS (SELECT 1 FROM jsonb_array_elements(d.blocks) b
                   WHERE b ? 'depends_on_cards')`,
    [cardIds]
  );
  for (const { id } of rows) {
    const pruned = await pruneDeck(client, id);
    if (pruned.deck) decks.push(pruned.deck);
    for (const row of pruned.cards) {
      if (!touched.some((t) => t.id === row.id)) touched.push(row);
    }
  }
  return Object.assign(touched, { decks });
}

// Alleen de ids uit `ids` die levende kaarten zijn in hetzelfde deck én op
// dezelfde plek als `cardId` (hetzelfde blok, of allebei los: de wortel is
// ook een plek, besluit 2026-11-30), in de volgorde van `ids`. De trigger
// uit 031/038/045 bewaakt het ook.
export async function sameDeckCards(client, cardId, ids) {
  if (ids.length === 0) return [];
  const { rows } = await client.query(
    `SELECT c.id FROM cards c
     JOIN cards me ON me.id = $1 AND me.deck_id = c.deck_id
                  AND me.block_id IS NOT DISTINCT FROM c.block_id
     WHERE c.id = ANY($2::uuid[]) AND c.deleted_at IS NULL`,
    [cardId, ids]
  );
  const ok = new Set(rows.map((r) => r.id));
  return ids.filter((id) => ok.has(id));
}

// Voegt randen toe (bestaande blijven staan). Slaat randen over die een
// cyclus zouden maken of naar een ander deck wijzen; geeft terug welke
// voorwaarden zijn toegevoegd.
export async function addDependencies(client, cardId, dependsOn) {
  const added = [];
  for (const dep of await sameDeckCards(client, cardId, dependsOn)) {
    if (dep === cardId) continue;
    if (await wouldCreateCycle(client, cardId, [dep])) continue;
    // created_at oplopend binnen de transactie (NOW() is overal gelijk):
    // depends_on houdt zo de volgorde van het voorstel.
    const res = await client.query(
      `INSERT INTO card_dependencies (card_id, depends_on_card_id, created_at)
       VALUES ($1, $2, NOW() + ($3 * interval '1 microsecond')) ON CONFLICT DO NOTHING`,
      [cardId, dep, added.length + 1]
    );
    if (res.rowCount > 0) added.push(dep);
  }
  return added;
}
