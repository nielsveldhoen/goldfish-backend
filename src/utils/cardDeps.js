// Afhankelijkheden tussen kaarten (AI_PLAN.md §1, migratie 027): gedeelde
// SQL en helpers voor de kaartroutes, de sync en het accepteren van
// AI-voorstellen.
//
// Alle schrijvende helpers draaien binnen de transactie van de aanroeper.

export const MAX_DEPENDENCIES_PER_CARD = 50;

// SELECT-kolom `depends_on` (uuid[]) voor kaart-alias `alias`. Stabiele
// volgorde, zodat dezelfde set altijd dezelfde array geeft.
export function dependsOnSql(alias) {
  return `COALESCE((SELECT array_agg(_cd.depends_on_card_id ORDER BY _cd.created_at, _cd.depends_on_card_id)
                    FROM card_dependencies _cd WHERE _cd.card_id = ${alias}.id), '{}') AS depends_on`;
}

// Serialiseert schrijfacties op de afhankelijkhedengraaf binnen de
// transactie: twee gelijktijdige inserts kunnen anders elk afzonderlijk
// cyclusvrij zijn en samen een cyclus vormen.
export async function lockDependencyGraph(client) {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('card_dependencies'))`);
}

// Zou `cardId → dependsOn[]` een cyclus maken? Dat is zo als cardId
// bereikbaar is vanuit één van de nieuwe voorwaarden langs bestaande randen
// (of er zelf tussen staat).
export async function wouldCreateCycle(client, cardId, dependsOn) {
  if (dependsOn.length === 0) return false;
  if (dependsOn.includes(cardId)) return true;
  const { rows } = await client.query(
    `WITH RECURSIVE reach(id) AS (
       SELECT unnest($2::uuid[])
       UNION
       SELECT cd.depends_on_card_id
       FROM card_dependencies cd JOIN reach r ON cd.card_id = r.id
     )
     SELECT 1 FROM reach WHERE id = $1 LIMIT 1`,
    [cardId, dependsOn]
  );
  return rows.length > 0;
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

// Bij het (soft-)verwijderen van kaarten verdwijnen hun randen mee. De
// kaarten die ervan afhingen krijgen een nieuwe updated_at; geeft die rijen
// terug zodat de aanroeper ze kan broadcasten.
export async function removeEdgesOfCards(client, cardIds) {
  if (cardIds.length === 0) return [];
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
  const affected = [...new Set(dependents.rows.map((r) => r.card_id))]
    .filter((id) => !cardIds.includes(id));
  return touchCards(client, affected);
}

// Alleen de ids uit `ids` die levende kaarten zijn in hetzelfde deck én
// hetzelfde blok als `cardId`, in de volgorde van `ids`. Een losse kaart
// (geen blok) heeft geen afhankelijkheden. Besluiten 2026-11-14 (deck) en
// 2026-11-18 (blok); de trigger uit 031/038/039 bewaakt het ook.
export async function sameDeckCards(client, cardId, ids) {
  if (ids.length === 0) return [];
  const { rows } = await client.query(
    `SELECT c.id FROM cards c
     JOIN cards me ON me.id = $1 AND me.deck_id = c.deck_id
                  AND me.block_id = c.block_id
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
