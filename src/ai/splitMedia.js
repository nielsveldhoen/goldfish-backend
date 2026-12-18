// Foto's en geluid bij splitsen (besluit Niels 2026-12-13): de AI ziet welke
// media er op een kaart staan (soort, kant, en de bestandsnaam als hint) en
// kiest per deel welke mee gaan — of geen enkel deel, als ze niet meer nodig
// zijn. Een item houdt zijn kant (vraag of antwoord) en wordt ongewijzigd
// overgenomen van de bronkaart: de AI en de client kiezen alleen, ze leveren
// nooit zelf media aan.

const SIDES = ["question", "answer"];

function sourceName(item) {
  const src = item?.credit?.source;
  if (typeof src !== "string") return null;
  let last = src.split("/").pop() ?? "";
  try { last = decodeURIComponent(last); } catch { /* laat staan */ }
  last = last.replace(/^File:/i, "").replace(/_/g, " ").trim();
  return last ? last.slice(0, 80) : null;
}

/**
 * De media van een kaart voor de AI: [{ ref, side, kind, name? }] plus de map
 * terug van ref naar { side, item }. Leeg als de kaart geen media heeft.
 */
export function mediaForAi(media) {
  const items = [];
  const byRef = new Map();
  for (const side of SIDES) {
    for (const item of Array.isArray(media?.[side]) ? media[side] : []) {
      if (!item || typeof item.id !== "string") continue;
      const ref = `m${items.length + 1}`;
      const name = sourceName(item);
      items.push({ ref, side, kind: item.kind === "audio" ? "audio" : "image", ...(name ? { name } : {}) });
      byRef.set(ref, { side, item });
    }
  }
  return { items, byRef };
}

function build(chosen) {
  const out = { question: [], answer: [] };
  for (const { side, item } of chosen) {
    if (!out[side].some((m) => m.id === item.id)) out[side].push(item);
  }
  return out.question.length + out.answer.length > 0 ? out : null;
}

/** De refs die de AI voor één deel koos → een cards.media-object of null. */
export function mediaFromRefs(refs, byRef) {
  const chosen = [];
  for (const ref of Array.isArray(refs) ? refs : []) {
    const hit = byRef.get(ref);
    if (hit) chosen.push(hit);
  }
  return build(chosen);
}

/**
 * Wat de bewerker bij "aanpassen" per deel aanvinkte: [{ side, id }] → een
 * cards.media-object of null. Elk item moet op die kant van de bronkaart
 * staan; anders `{ error }`.
 */
export function mediaFromChoice(choice, sourceMedia) {
  if (!Array.isArray(choice) || choice.length > 40) return { error: "media must be an array" };
  const chosen = [];
  for (const c of choice) {
    const side = c?.side;
    if (!SIDES.includes(side) || typeof c?.id !== "string") return { error: "media items need side and id" };
    const item = (Array.isArray(sourceMedia?.[side]) ? sourceMedia[side] : []).find((m) => m?.id === c.id);
    if (!item) return { error: "media must come from the original card" };
    chosen.push({ side, item });
  }
  return { media: build(chosen) };
}
