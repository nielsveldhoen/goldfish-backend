// Losse wijzigingen aan de blokken van een deck (`block_changes`), in plaats
// van de hele lijst. De client stuurt alleen wat hij veranderde; wij passen dat
// toe op de lijst zoals die NU is, met het deck op slot. Zo blijft staan wat een
// ander intussen toevoegde, verplaatste of hernoemde.
//
//   { added?:   [blok, …],                     // volledige blokken
//     removed?: [blockId, …],
//     changed?: [{ id, name?, parent_id?, sort_key?,
//                  depends_on?:       { add?: [id], remove?: [id] },
//                  depends_on_cards?: { add?: [id], remove?: [id] } }, …],
//     order?:   [[blockId, …], …] }            // per plek de broers en zussen
//
// De client is misschien uren achter (offline). Wat naar iets wijst dat er niet
// meer is, is daarom geen fout maar vervalt:
//   - een wijziging aan een verwijderd blok (het blok blijft weg);
//   - een blok waarvan de ouder weg is komt in de wortel, zoals zijn kaarten;
//   - een voorwaarde naar een verdwenen blok.
// Een toegevoegd blok dat er al is blijft zoals het is: dat is een herhaald
// verzoek waarvan het antwoord verloren ging.
import { parseBlocks, validSortKey, MAX_BLOCKS_PER_DECK, MAX_BLOCK_NAME } from "./deckBlocks.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_IDS = 1000;

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const has = (o, key) => o[key] !== undefined;
const bad = (error, code = "blocks_invalid") => ({ error, code });

function ids(raw) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_IDS
      || raw.some((d) => typeof d !== "string" || !UUID_RE.test(d))) return null;
  return [...new Set(raw.map((d) => d.toLowerCase()))];
}

/** Controleert de vorm. Geeft { changes } of { error, code }. */
export function parseBlockChanges(raw) {
  if (!isObject(raw)) return bad("block_changes must be an object");
  for (const key of ["added", "changed", "order"]) {
    if (has(raw, key) && (!Array.isArray(raw[key]) || raw[key].length > MAX_BLOCKS_PER_DECK)) {
      return bad(`block_changes.${key} must be an array`);
    }
  }
  const removed = ids(raw.removed);
  if (removed === null) return bad("block_changes.removed must be an array of block ids");

  // De blokken zelf keurt parseBlocks na het samenvoegen; hier alleen wat nodig
  // is om te kunnen samenvoegen.
  const added = [];
  for (const b of raw.added ?? []) {
    if (!isObject(b) || typeof b.id !== "string" || !UUID_RE.test(b.id)) {
      return bad("Block id must be a uuid");
    }
    const deps = ids(b.depends_on ?? []);
    if (deps === null) return bad("depends_on must be an array of block ids");
    if (has(b, "parent_id") && b.parent_id !== null && typeof b.parent_id !== "string") {
      return bad("parent_id must be a block id or null", "block_parent_invalid");
    }
    added.push({
      ...b, id: b.id.toLowerCase(), depends_on: deps, parent_id: b.parent_id?.toLowerCase() ?? null,
    });
  }

  const changed = [];
  for (const c of raw.changed ?? []) {
    if (!isObject(c) || typeof c.id !== "string" || !UUID_RE.test(c.id)) {
      return bad("Block id must be a uuid");
    }
    const out = { id: c.id.toLowerCase() };
    if (has(c, "name")) {
      const name = typeof c.name === "string" ? c.name.trim() : "";
      if (name === "" || name.length > MAX_BLOCK_NAME) {
        return bad(`Block name must be 1-${MAX_BLOCK_NAME} characters`);
      }
      out.name = name;
    }
    if (has(c, "parent_id")) {
      if (c.parent_id !== null && (typeof c.parent_id !== "string" || !UUID_RE.test(c.parent_id))) {
        return bad("parent_id must be a block id or null", "block_parent_invalid");
      }
      out.parent_id = c.parent_id?.toLowerCase() ?? null;
    }
    if (has(c, "sort_key")) {
      if (!validSortKey(c.sort_key)) return bad("Invalid sort_key", "sort_key_invalid");
      out.sort_key = c.sort_key;
    }
    for (const key of ["depends_on", "depends_on_cards"]) {
      if (!has(c, key)) continue;
      const add = isObject(c[key]) ? ids(c[key].add) : null;
      const remove = isObject(c[key]) ? ids(c[key].remove) : null;
      if (add === null || remove === null) return bad(`${key} must be { add, remove } with ids`);
      out[key] = { add, remove };
    }
    changed.push(out);
  }

  const order = (raw.order ?? []).map(ids);
  if (order.includes(null)) return bad("block_changes.order must be arrays of block ids");
  return { changes: { added, removed, changed, order } };
}

/**
 * Past [changes] (uit parseBlockChanges) toe op [current], de opgeslagen lijst.
 * Geeft { blocks } of { error, code }, net als parseBlocks: samen kunnen twee
 * wijzigingen iets opleveren wat niet mag (een cirkel, te diep).
 */
export function applyBlockChanges(current, { added, removed, changed, order }) {
  const gone = new Set(removed);
  let list = current.filter((b) => !gone.has(b.id)).map((b) => ({ ...b }));
  const byId = new Map(list.map((b) => [b.id, b]));
  for (const b of added) {
    if (byId.has(b.id)) continue;
    const block = { ...b };
    list.push(block);
    byId.set(b.id, block);
  }

  for (const { id, ...fields } of changed) {
    const block = byId.get(id);
    if (!block) continue;
    for (const key of ["name", "parent_id", "sort_key"]) {
      if (has(fields, key)) block[key] = fields[key];
    }
    for (const key of ["depends_on", "depends_on_cards"]) {
      if (!has(fields, key)) continue;
      const { add, remove } = fields[key];
      block[key] = [...new Set([...(block[key] ?? []), ...add])].filter((d) => !remove.includes(d));
    }
  }

  for (const b of list) {
    if (b.parent_id && !byId.has(b.parent_id)) {
      b.parent_id = null;
      b.sort_key = null; // hoorde bij de oude plek
    }
    b.depends_on = (b.depends_on ?? []).filter((d) => byId.has(d));
  }

  // De genoemde blokken komen in de gevraagde volgorde op de plekken die ze
  // samen al innamen; wat de client niet kende blijft staan waar het stond.
  for (const wanted of order) {
    const known = wanted.filter((id) => byId.has(id));
    const set = new Set(known);
    let next = 0;
    list = list.map((b) => (set.has(b.id) ? byId.get(known[next++]) : b));
  }
  return parseBlocks(list);
}
