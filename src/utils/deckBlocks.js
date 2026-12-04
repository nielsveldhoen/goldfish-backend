// Blokken binnen een deck (AI_PLAN.md §1b, ORDER_PLAN.md). De definitie staat
// als JSON-lijst op decks.blocks; het lidmaatschap als cards.block_id.
//
//   decks.blocks = [{ id, name, depends_on: [blockId, …],
//                     parent_id?, sort_key?, depends_on_cards?: [cardId, …] }, …]
//
// - parent_id: het blok waar dit blok in zit (weg = de wortel). Hooguit
//   MAX_DEPTH lagen.
// - sort_key: plek tussen de broers en zussen, in dezelfde sleutelruimte als
//   cards.sort_key van de kaarten met dezelfde plek (kaarten en blokken
//   wisselen elkaar af). Weg = staart: na de items mét sleutel, blokken in
//   arrayvolgorde, dan kaarten op aanmaakdatum.
// - depends_on / depends_on_cards: blokken resp. kaarten waar dit blok op
//   wacht. Het omgekeerde (kaart → blok) staat in card_block_dependencies,
//   kaart → kaart in card_dependencies.
//
// Eén regel voor elke afhankelijkheid: ze ligt tussen BROERS EN ZUSSEN, items
// met dezelfde plek (de wortel telt ook). Over alle vier de soorten samen
// geen cycli. Elke afhankelijkheid is een poort (besluit 2026-11-30); die zit
// in de client.

import { touchCards } from "./cardDeps.js";

export const MAX_BLOCKS_PER_DECK = 200;
export const MAX_BLOCK_NAME = 100;
export const MAX_DEPTH = 3;
export const MAX_DEPENDENCIES_PER_BLOCK = 50;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Zelfde vorm als de CHECK op cards.sort_key (migratie 045).
export const SORT_KEY_RE = /^[0-9A-Za-z]{0,63}[1-9A-Za-z]$/;

export function validSortKey(value) {
  return value === null || (typeof value === "string" && SORT_KEY_RE.test(value));
}

function uuidList(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.some((d) => typeof d !== "string" || !UUID_RE.test(d))) {
    return null;
  }
  return [...new Set(raw.map((d) => d.toLowerCase()))];
}

// Controleert en normaliseert een blokkenlijst uit een request. Geeft
// { blocks } of { error, code }. Genormaliseerd: ids in kleine letters,
// namen getrimd, lijsten ontdubbeld, lege velden weg, in pre-order (ouder,
// dan zijn kinderen; broers en zussen in hun onderlinge volgorde).
//
// Of een afhankelijkheid tussen broers en zussen ligt, controleert dit NIET:
// een bestaande rand die na een verhuizing niet meer klopt wordt opgeruimd
// (pruneDeck), alleen een NIEUWE rand wordt geweigerd (newEdgeErrors).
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
    const deps = uuidList(b.depends_on);
    if (deps === null) {
      return { error: "depends_on must be an array of block ids", code: "blocks_invalid" };
    }
    const cardDeps = uuidList(b.depends_on_cards);
    if (cardDeps === null) {
      return { error: "depends_on_cards must be an array of card ids", code: "blocks_invalid" };
    }
    if (deps.length + cardDeps.length > MAX_DEPENDENCIES_PER_BLOCK) {
      return { error: `Too many dependencies (max ${MAX_DEPENDENCIES_PER_BLOCK})`, code: "blocks_invalid" };
    }
    let parent = null;
    if (b.parent_id !== undefined && b.parent_id !== null) {
      if (typeof b.parent_id !== "string" || !UUID_RE.test(b.parent_id)) {
        return { error: "parent_id must be a block id or null", code: "block_parent_invalid" };
      }
      parent = b.parent_id.toLowerCase();
    }
    const sortKey = b.sort_key ?? null;
    if (!validSortKey(sortKey)) {
      return { error: "Invalid sort_key", code: "sort_key_invalid" };
    }
    blocks.push({ id, name, parent, sortKey, deps, cardDeps });
  }

  const byId = new Map(blocks.map((b) => [b.id, b]));
  for (const b of blocks) {
    if (b.parent !== null && (b.parent === b.id || !byId.has(b.parent))) {
      return { error: "parent_id must name another block of the same deck", code: "block_parent_invalid" };
    }
    if (b.deps.includes(b.id)) {
      return { error: "A block cannot depend on itself", code: "block_cycle" };
    }
    if (b.deps.some((d) => !byId.has(d))) {
      return { error: "depends_on must name blocks of the same deck", code: "block_unknown" };
    }
  }
  // Diepte (en meteen: geen cyclus in de ouderketen).
  for (const b of blocks) {
    let depth = 1;
    const seen = new Set([b.id]);
    for (let p = b.parent; p !== null; p = byId.get(p).parent) {
      if (seen.has(p)) {
        return { error: "Block parent cycle", code: "block_parent_invalid" };
      }
      seen.add(p);
      depth++;
    }
    if (depth > MAX_DEPTH) {
      return { error: `Blocks nest at most ${MAX_DEPTH} levels deep`, code: "block_too_deep" };
    }
  }
  if (hasCycle(blocks.map((b) => ({ id: b.id, depends_on: b.deps })))) {
    return { error: "Block dependency cycle", code: "block_cycle" };
  }

  // Pre-order: de wortel in arrayvolgorde, daaronder per ouder zijn kinderen
  // in hun onderlinge arrayvolgorde.
  const children = new Map();
  for (const b of blocks) {
    if (!children.has(b.parent)) children.set(b.parent, []);
    children.get(b.parent).push(b);
  }
  const ordered = [];
  const walk = (parent) => {
    for (const b of children.get(parent) ?? []) {
      ordered.push(shapeBlock(b));
      walk(b.id);
    }
  };
  walk(null);
  return { blocks: ordered };
}

function shapeBlock(b) {
  const out = { id: b.id, name: b.name, depends_on: b.deps };
  if (b.parent !== null) out.parent_id = b.parent;
  if (b.sortKey !== null) out.sort_key = b.sortKey;
  if (b.cardDeps.length > 0) out.depends_on_cards = b.cardDeps;
  return out;
}

// Diepte-eerst met drie kleuren over de blokgraaf.
export function hasCycle(blocks) {
  return graphHasCycle(new Map(blocks.map((b) => [b.id, b.depends_on ?? []])));
}

// Diepte-eerst met drie kleuren over een graaf (knoop → [knoop, …]).
export function graphHasCycle(edges) {
  const state = new Map(); // 1 = bezig, 2 = klaar
  const visit = (id) => {
    const s = state.get(id);
    if (s === 1) return true;
    if (s === 2) return false;
    state.set(id, 1);
    for (const d of edges.get(id) ?? []) if (visit(d)) return true;
    state.set(id, 2);
    return false;
  };
  return [...edges.keys()].some((id) => visit(id));
}

// De blok-ids van een deck (uit de JSON op de deckrij).
export function blockIdsOf(deckRow) {
  return new Set(blocksOf(deckRow).map((b) => b.id));
}

export function blocksOf(deckRow) {
  return Array.isArray(deckRow?.blocks) ? deckRow.blocks : [];
}

// blok-id → plek (parent_id of null).
export function parentMap(blocks) {
  return new Map(blocks.map((b) => [b.id, b.parent_id ?? null]));
}

// Alles wat de graaf van een deck vormt, binnen de transactie van de
// aanroeper: de blokken, de levende kaarten (id → block_id) en de randen
// kaart → kaart en kaart → blok.
export async function loadDeckGraph(client, deckId) {
  const deck = await client.query(`SELECT blocks FROM decks WHERE id = $1`, [deckId]);
  const blocks = blocksOf(deck.rows[0]);
  const cards = await client.query(
    `SELECT id, block_id FROM cards WHERE deck_id = $1 AND deleted_at IS NULL`,
    [deckId]
  );
  const cardDeps = await client.query(
    `SELECT cd.card_id, cd.depends_on_card_id FROM card_dependencies cd
     JOIN cards c ON c.id = cd.card_id WHERE c.deck_id = $1`,
    [deckId]
  );
  const cardBlockDeps = await client.query(
    `SELECT cbd.card_id, cbd.depends_on_block_id FROM card_block_dependencies cbd
     JOIN cards c ON c.id = cbd.card_id WHERE c.deck_id = $1`,
    [deckId]
  );
  return {
    blocks,
    cards: new Map(cards.rows.map((r) => [r.id, r.block_id])),
    cardDeps: cardDeps.rows.map((r) => [r.card_id, r.depends_on_card_id]),
    cardBlockDeps: cardBlockDeps.rows.map((r) => [r.card_id, r.depends_on_block_id]),
  };
}

// Heeft de gemengde graaf (alle vier de soorten) een cyclus?
export function deckGraphHasCycle(graph) {
  const edges = new Map();
  const add = (from, to) => {
    if (!edges.has(from)) edges.set(from, []);
    edges.get(from).push(to);
  };
  for (const [a, b] of graph.cardDeps) add(`c:${a}`, `c:${b}`);
  for (const [a, b] of graph.cardBlockDeps) add(`c:${a}`, `b:${b}`);
  for (const b of graph.blocks) {
    for (const d of b.depends_on ?? []) add(`b:${b.id}`, `b:${d}`);
    for (const d of b.depends_on_cards ?? []) add(`b:${b.id}`, `c:${d}`);
  }
  return graphHasCycle(edges);
}

// Nieuwe randen in `blocks` (ten opzichte van `oldBlocks`) die niet tussen
// broers en zussen liggen of naar een onbekende/verwijderde kaart wijzen.
// Geeft { error, code } of null. `cards`: kaart-id → block_id (levend, na de
// wijziging).
export function newEdgeErrors(oldBlocks, blocks, cards) {
  const before = new Map(oldBlocks.map((b) => [b.id, b]));
  const parents = parentMap(blocks);
  for (const b of blocks) {
    const old = before.get(b.id);
    const place = b.parent_id ?? null;
    for (const d of b.depends_on ?? []) {
      if ((old?.depends_on ?? []).includes(d)) continue;
      if ((parents.get(d) ?? null) !== place) {
        return { error: "A dependency must be between items in the same block", code: "dependency_not_sibling" };
      }
    }
    for (const d of b.depends_on_cards ?? []) {
      if ((old?.depends_on_cards ?? []).includes(d)) continue;
      if (!cards.has(d)) {
        return { error: "depends_on_cards must name cards of the same deck", code: "dependency_unknown_card" };
      }
      if ((cards.get(d) ?? null) !== place) {
        return { error: "A dependency must be between items in the same block", code: "dependency_not_sibling" };
      }
    }
  }
  return null;
}

// Maakt een deck weer consistent na een wijziging aan blokken of kaarten
// (verhuizen, een blok weg, een kaart weg). Binnen de transactie van de
// aanroeper, ná lockDependencyGraph:
//
// - kaarten in een blok dat niet meer bestaat komen in de wortel (zonder
//   sort_key: die hoorde bij het oude blok);
// - elke rand die niet meer tussen broers en zussen ligt, of naar iets
//   wijst dat er niet meer is, verdwijnt — alle vier de soorten.
//
// Geeft { cards, deck }: de kaartrijen waarvan block_id of een
// afhankelijkheid veranderde (mét depends_on, voor de broadcast), en de
// nieuwe deckrij als de blok-JSON veranderde (anders null).
export async function pruneDeck(client, deckId) {
  const graph = await loadDeckGraph(client, deckId);
  const blocks = graph.blocks;
  const parents = parentMap(blocks);
  const touched = new Set();

  const loosened = await client.query(
    `UPDATE cards SET block_id = NULL, sort_key = NULL
     WHERE deck_id = $1 AND block_id IS NOT NULL
       AND block_id <> ALL($2::uuid[])
     RETURNING id`,
    [deckId, [...parents.keys()]]
  );
  for (const r of loosened.rows) {
    touched.add(r.id);
    if (graph.cards.has(r.id)) graph.cards.set(r.id, null);
  }

  // Kaart → kaart: over een plekgrens, of een kant is verwijderd.
  const gone = await client.query(
    `DELETE FROM card_dependencies cd
     USING cards a, cards b
     WHERE a.id = cd.card_id AND b.id = cd.depends_on_card_id
       AND (a.deck_id = $1 OR b.deck_id = $1)
       AND (a.block_id IS DISTINCT FROM b.block_id
            OR a.deleted_at IS NOT NULL OR b.deleted_at IS NOT NULL)
     RETURNING cd.card_id`,
    [deckId]
  );
  for (const r of gone.rows) touched.add(r.card_id);

  // Kaart → blok: het blok moet bestaan en dezelfde plek hebben als de kaart.
  const badCardBlock = graph.cardBlockDeps.filter(([card, block]) =>
    !graph.cards.has(card)
    || !parents.has(block)
    || (graph.cards.get(card) ?? null) !== parents.get(block));
  if (badCardBlock.length > 0) {
    await client.query(
      `DELETE FROM card_block_dependencies
       WHERE (card_id, depends_on_block_id) IN (
         SELECT * FROM unnest($1::uuid[], $2::uuid[]))`,
      [badCardBlock.map(([c]) => c), badCardBlock.map(([, b]) => b)]
    );
    for (const [card] of badCardBlock) touched.add(card);
  }
  // Rijen van kaarten die er niet meer zijn (soft-delete) hoeven niet weg:
  // ze reizen nergens mee. Ze gaan mee bij het opruimen van de kaart.

  // Blok → blok en blok → kaart, in de JSON.
  let changed = false;
  const fixed = blocks.map((b) => {
    const place = b.parent_id ?? null;
    const deps = (b.depends_on ?? []).filter((d) => parents.has(d) && parents.get(d) === place);
    const cardDeps = (b.depends_on_cards ?? []).filter((d) =>
      graph.cards.has(d) && (graph.cards.get(d) ?? null) === place);
    if (deps.length === (b.depends_on ?? []).length
        && cardDeps.length === (b.depends_on_cards ?? []).length) {
      return b;
    }
    changed = true;
    const out = { ...b, depends_on: deps };
    if (cardDeps.length > 0) out.depends_on_cards = cardDeps;
    else delete out.depends_on_cards;
    return out;
  });
  let deck = null;
  if (changed) {
    deck = (await client.query(
      `UPDATE decks SET blocks = $2::jsonb WHERE id = $1 RETURNING *`,
      [deckId, JSON.stringify(fixed)]
    )).rows[0];
  }

  const cards = await touchCards(client, [...touched]);
  return { cards, deck };
}
