// Blokken binnen een deck (AI_PLAN.md §1b, migratie 038). De definitie staat
// als JSON-lijst op decks.blocks; het lidmaatschap als cards.block_id.
//
//   decks.blocks = [{ id, name, depends_on: [blockId, …] }, …]
//
// Een blok hangt alleen af van blokken uit hetzelfde deck en de graaf heeft
// geen cycli. De poort (wanneer de nieuwe kaarten van een blok in een sessie
// komen) zit in de client.

export const MAX_BLOCKS_PER_DECK = 200;
export const MAX_BLOCK_NAME = 100;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Controleert en normaliseert een blokkenlijst uit een request. Geeft
// { blocks } (genormaliseerd: ids in kleine letters, namen getrimd,
// depends_on ontdubbeld) of { error, code }.
export function parseBlocks(raw) {
  if (!Array.isArray(raw)) return { error: "blocks must be an array", code: "blocks_invalid" };
  if (raw.length > MAX_BLOCKS_PER_DECK) {
    return { error: `Too many blocks (max ${MAX_BLOCKS_PER_DECK})`, code: "blocks_invalid" };
  }
  const blocks = [];
  const ids = new Set();
  for (const b of raw) {
    if (b === null || typeof b !== "object" || Array.isArray(b)) {
      return { error: "Each block must be an object", code: "blocks_invalid" };
    }
    if (typeof b.id !== "string" || !UUID_RE.test(b.id)) {
      return { error: "Block id must be a uuid", code: "blocks_invalid" };
    }
    const id = b.id.toLowerCase();
    if (ids.has(id)) return { error: "Duplicate block id", code: "blocks_invalid" };
    ids.add(id);
    const name = typeof b.name === "string" ? b.name.trim() : "";
    if (name === "" || name.length > MAX_BLOCK_NAME) {
      return { error: `Block name must be 1-${MAX_BLOCK_NAME} characters`, code: "blocks_invalid" };
    }
    const deps = b.depends_on ?? [];
    if (!Array.isArray(deps) || deps.some((d) => typeof d !== "string" || !UUID_RE.test(d))) {
      return { error: "depends_on must be an array of block ids", code: "blocks_invalid" };
    }
    blocks.push({ id, name, depends_on: [...new Set(deps.map((d) => d.toLowerCase()))] });
  }
  for (const b of blocks) {
    if (b.depends_on.includes(b.id)) {
      return { error: "A block cannot depend on itself", code: "block_cycle" };
    }
    if (b.depends_on.some((d) => !ids.has(d))) {
      return { error: "depends_on must name blocks of the same deck", code: "block_unknown" };
    }
  }
  if (hasCycle(blocks)) return { error: "Block dependency cycle", code: "block_cycle" };
  return { blocks };
}

// Diepte-eerst met drie kleuren over de blokgraaf.
export function hasCycle(blocks) {
  const deps = new Map(blocks.map((b) => [b.id, b.depends_on]));
  const state = new Map(); // 1 = bezig, 2 = klaar
  const visit = (id) => {
    const s = state.get(id);
    if (s === 1) return true;
    if (s === 2) return false;
    state.set(id, 1);
    for (const d of deps.get(id) ?? []) if (visit(d)) return true;
    state.set(id, 2);
    return false;
  };
  return blocks.some((b) => visit(b.id));
}

// De blok-ids van een deck (uit de JSON op de deckrij).
export function blockIdsOf(deckRow) {
  return new Set((Array.isArray(deckRow?.blocks) ? deckRow.blocks : []).map((b) => b.id));
}

// Verwijdert de kaartafhankelijkheden van/naar `cardIds` die na een
// blokwissel niet meer binnen één blok liggen (over een blokgrens, of de
// kaart staat nu los). Geeft de ids van de kaarten waarvan depends_on
// veranderde.
export async function removeCrossBlockEdges(client, cardIds) {
  if (cardIds.length === 0) return [];
  const { rows } = await client.query(
    `DELETE FROM card_dependencies cd
     USING cards a, cards b
     WHERE a.id = cd.card_id AND b.id = cd.depends_on_card_id
       AND (cd.card_id = ANY($1::uuid[]) OR cd.depends_on_card_id = ANY($1::uuid[]))
       AND (a.block_id IS NULL OR a.block_id IS DISTINCT FROM b.block_id)
     RETURNING cd.card_id`,
    [cardIds]
  );
  return [...new Set(rows.map((r) => r.card_id))];
}
