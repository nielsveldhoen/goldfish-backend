#!/usr/bin/env node
// Vogeldecks per streek (WIKIDATA_DECKS_PLAN.md, Deel B/C).
//
//   node scripts/decks/birds.mjs [regio…]      # standaard: nl europe
//
// Welke vogels: de meest waargenomen soorten in het gebied volgens
// iNaturalist (onderzoekswaardige waarnemingen) — Wikidata weet niet welke
// vogels ergens algemeen zijn. Per soort via het iNaturalist-taxon-id (P3151)
// naar Wikidata: foto (P18), geluid (P51) en namen in de vijf app-talen.
// Foto's en geluid komen van Wikimedia Commons, met licentiecontrole per
// bestand (alleen PD/CC0/CC BY/CC BY-SA) en naamsvermelding op de kaart.
//
// Uitvoer: out/birds-<regio>-<taal>.json (de decks, nog niet in de database —
// dat doet publish.mjs), de mediabestanden in MEDIA_DIR, en een
// reviewpagina out/birds-<regio>.html.
import fs from "node:fs/promises";
import path from "node:path";
import {
  OUT_DIR, getJson, sparql, commonsName, commonsInfo, licenseOk, makeImage, makePreview, makeAudio,
  stableId, sortKey, capFirst,
} from "./lib.mjs";

// Namen in al deze talen (antwoordvarianten, reviewpagina); per regio één
// deck in zijn eigen taal (`lang`) — andere talen komen als vertaling van het
// deck (TRANSLATIONS_PLAN.md, besluit Niels 2026-12-11; Europa in het Engels).
const LANGS = ["nl", "en", "de", "fr", "es"];

const REGIONS = {
  nl: {
    lang: "nl", place: 7506, count: 150, blockSize: 50,
    title: { nl: "Vogels van Nederland", en: "Birds of the Netherlands", de: "Vögel der Niederlande", fr: "Oiseaux des Pays-Bas", es: "Aves de los Países Bajos" },
  },
  europe: {
    lang: "en", place: 97391, count: 200, blockSize: 50,
    title: { nl: "Vogels van Europa", en: "Birds of Europe", de: "Vögel Europas", fr: "Oiseaux d'Europe", es: "Aves de Europa" },
  },
};

const T = {
  photoQ: { nl: "Welke vogel is dit?", en: "Which bird is this?", de: "Welcher Vogel ist das?", fr: "Quel est cet oiseau ?", es: "¿Qué ave es esta?" },
  soundQ: { nl: "Welke vogel hoor je?", en: "Which bird do you hear?", de: "Welchen Vogel hörst du?", fr: "Quel oiseau entends-tu ?", es: "¿Qué ave oyes?" },
  block: {
    nl: (a, b) => a === 1 ? `De ${b} meest geziene` : `Nummer ${a}–${b}`,
    en: (a, b) => a === 1 ? `The ${b} most seen` : `Number ${a}–${b}`,
    de: (a, b) => a === 1 ? `Die ${b} häufigsten` : `Nummer ${a}–${b}`,
    fr: (a, b) => a === 1 ? `Les ${b} plus observés` : `Numéros ${a} à ${b}`,
    es: (a, b) => a === 1 ? `Las ${b} más vistas` : `Número ${a}–${b}`,
  },
  tags: { nl: ["vogels", "natuur"], en: ["birds", "nature"], de: ["Vögel", "Natur"], fr: ["oiseaux", "nature"], es: ["aves", "naturaleza"] },
  // Foto's en geluiden zijn aparte decks (besluit Niels 2026-12-10).
  suffix: {
    photo: { nl: "foto's", en: "photos", de: "Fotos", fr: "photos", es: "fotos" },
    sound: { nl: "geluiden", en: "sounds", de: "Stimmen", fr: "chants", es: "cantos" },
  },
  kindTag: {
    photo: { nl: "foto's", en: "photos", de: "Fotos", fr: "photos", es: "fotos" },
    sound: { nl: "vogelgeluiden", en: "bird sounds", de: "Vogelstimmen", fr: "chants d'oiseaux", es: "cantos de aves" },
  },
  descPhoto: {
    nl: (n) => `De ${n} vogels die het vaakst worden waargenomen (iNaturalist): herken ze op een foto. Foto's: Wikimedia Commons — tik op ⓘ voor maker en licentie.`,
    en: (n) => `The ${n} most frequently observed birds (iNaturalist): recognise them from a photo. Photos: Wikimedia Commons — tap ⓘ for author and license.`,
    de: (n) => `Die ${n} am häufigsten beobachteten Vögel (iNaturalist): erkenne sie auf einem Foto. Fotos: Wikimedia Commons — tippe auf ⓘ für Urheber und Lizenz.`,
    fr: (n) => `Les ${n} oiseaux les plus observés (iNaturalist) : reconnais-les en photo. Photos : Wikimedia Commons — touchez ⓘ pour l'auteur et la licence.`,
    es: (n) => `Las ${n} aves más observadas (iNaturalist): reconócelas por una foto. Fotos: Wikimedia Commons — toca ⓘ para autor y licencia.`,
  },
  descSound: {
    nl: (n) => `${n} van de vaakst waargenomen vogels (iNaturalist): herken ze aan hun zang of roep. Geluiden en foto's: Wikimedia Commons — tik op ⓘ voor maker en licentie.`,
    en: (n) => `${n} of the most frequently observed birds (iNaturalist): recognise them by their song or call. Sounds and photos: Wikimedia Commons — tap ⓘ for author and license.`,
    de: (n) => `${n} der am häufigsten beobachteten Vögel (iNaturalist): erkenne sie an Gesang oder Ruf. Töne und Fotos: Wikimedia Commons — tippe auf ⓘ für Urheber und Lizenz.`,
    fr: (n) => `${n} des oiseaux les plus observés (iNaturalist) : reconnais-les à leur chant ou leur cri. Sons et photos : Wikimedia Commons — touchez ⓘ pour l'auteur et la licence.`,
    es: (n) => `${n} de las aves más observadas (iNaturalist): reconócelas por su canto o llamada. Sonidos y fotos: Wikimedia Commons — toca ⓘ para autor y licencia.`,
  },
};

// ── 1. Welke soorten (iNaturalist) ──────────────────────────────────────────

async function speciesList(region) {
  const byId = new Map();
  for (const lang of LANGS) {
    const url = `https://api.inaturalist.org/v1/observations/species_counts?place_id=${region.place}`
      + `&taxon_id=3&quality_grade=research&per_page=${Math.min(500, region.count + 30)}&locale=${lang}`;
    const json = await getJson(url, { gap: 1500 });
    json.results.forEach((r, i) => {
      const t = r.taxon;
      if (t.rank !== "species") return;
      const s = byId.get(t.id) ?? { inat: String(t.id), sci: t.name, count: r.count, rank: i, names: {} };
      if (t.preferred_common_name) s.names[lang] = t.preferred_common_name;
      byId.set(t.id, s);
    });
  }
  return [...byId.values()].sort((a, b) => b.count - a.count);
}

// ── 2. Wikidata: foto, geluid, namen ───────────────────────────────────────

async function wikidata(species) {
  const out = new Map();
  for (let i = 0; i < species.length; i += 100) {
    const ids = species.slice(i, i + 100).map((s) => `"${s.inat}"`).join(" ");
    const rows = await sparql(`
      SELECT ?inat ?item ?img ?snd WHERE {
        VALUES ?inat { ${ids} }
        ?item wdt:P3151 ?inat .
        OPTIONAL { ?item wdt:P18 ?img }
        OPTIONAL { ?item wdt:P51 ?snd }
      }`);
    // Namen apart: in dezelfde query vermenigvuldigen ze de rijen (foto × geluid × naam).
    const labels = await sparql(`
      SELECT ?inat ?l ?lang ?kind WHERE {
        VALUES ?inat { ${ids} }
        ?item wdt:P3151 ?inat .
        { ?item rdfs:label ?l BIND("label" AS ?kind) } UNION { ?item skos:altLabel ?l BIND("alt" AS ?kind) }
        BIND(LANG(?l) AS ?lang) FILTER(?lang IN ("nl","en","de","fr","es"))
      }`);
    for (const r of rows) {
      const w = out.get(r.inat) ?? { qid: r.item.split("/").pop(), img: new Set(), snd: new Set(), label: {}, alt: {} };
      if (r.img) w.img.add(commonsName(r.img));
      if (r.snd) w.snd.add(commonsName(r.snd));
      out.set(r.inat, w);
    }
    for (const r of labels) {
      const w = out.get(r.inat);
      if (!w) continue;
      if (r.kind === "label") w.label[r.lang] = r.l;
      else (w.alt[r.lang] ??= new Set()).add(r.l);
    }
  }
  // Niet gevonden via het iNaturalist-id: iNaturalist en Wikidata gebruiken
  // soms een andere wetenschappelijke naam (Nannus troglodytes ↔ Troglodytes
  // troglodytes, de winterkoning). Dan via de synoniemen van iNaturalist en
  // P225 (wetenschappelijke naam) van Wikidata.
  for (const s of species.filter((s) => !out.has(s.inat))) {
    const json = await getJson(`https://api.inaturalist.org/v1/taxa?q=${encodeURIComponent(s.sci)}&rank=species&all_names=true`, { gap: 1500 });
    const t = json.results.find((r) => String(r.id) === s.inat);
    const names = [...new Set((t?.names ?? []).filter((n) => n.lexicon === "scientific-names").map((n) => n.name))]
      .filter((n) => /^[A-Z][a-z]+ [a-z-]+$/.test(n));
    if (!names.length) continue;
    const rows = await sparql(`
      SELECT ?item ?img ?snd ?links WHERE {
        VALUES ?name { ${names.map((n) => `"${n}"`).join(" ")} }
        ?item wdt:P225 ?name ; wdt:P105 wd:Q7432 ; wikibase:sitelinks ?links .
        OPTIONAL { ?item wdt:P18 ?img } OPTIONAL { ?item wdt:P51 ?snd }
      }`);
    // Meerdere items (oude en nieuwe naam als aparte items): het item met de
    // meeste Wikipedia-artikelen is het echte.
    const best = rows.sort((a, b) => Number(b.links) - Number(a.links))[0]?.item;
    if (!best) continue;
    const w = { qid: best.split("/").pop(), img: new Set(), snd: new Set(), label: {}, alt: {} };
    for (const r of rows.filter((r) => r.item === best)) { if (r.img) w.img.add(commonsName(r.img)); if (r.snd) w.snd.add(commonsName(r.snd)); }
    const labels = await sparql(`
      SELECT ?l ?lang ?kind WHERE {
        { wd:${w.qid} rdfs:label ?l BIND("label" AS ?kind) } UNION { wd:${w.qid} skos:altLabel ?l BIND("alt" AS ?kind) }
        BIND(LANG(?l) AS ?lang) FILTER(?lang IN ("nl","en","de","fr","es"))
      }`);
    for (const r of labels) {
      if (r.kind === "label") w.label[r.lang] = r.l;
      else (w.alt[r.lang] ??= new Set()).add(r.l);
    }
    console.log(`  ${s.sci} → ${w.qid} via synoniem`);
    out.set(s.inat, w);
  }
  return out;
}

// ── 3. Namen kiezen ─────────────────────────────────────────────────────────

const fold = (s) => s.toLocaleLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

// Nederlandse vogelnamen: alleen de eerste letter groot ("Kleine mantelmeeuw"),
// behalve bijvoeglijke naamwoorden van plaatsen ("Grote Canadese gans",
// "Turkse tortel"); en "IJ" aan het begin van een woord ("IJsvogel").
function dutchCase(name) {
  return name.split(" ").map((w, i) => {
    if (i > 0 && /^\p{Lu}\p{Ll}/u.test(w) && !/(se|sche)$/.test(w)) w = w[0].toLowerCase() + w.slice(1);
    return w.replace(/^Ij/, "IJ").replace(/^ij(?=\p{Ll})/u, (m) => i === 0 ? "IJ" : m);
  }).join(" ");
}

function nameFor(s, w, lang) {
  const sciFold = fold(s.sci);
  const ok = (n) => n && fold(n) !== sciFold;
  const inat = ok(s.names[lang]) ? s.names[lang].trim() : null;
  const wd = ok(w.label[lang]) ? w.label[lang].trim() : null;
  let name = inat ?? wd;
  if (!name) return null;
  // iNaturalist schrijft Nederlandse/Franse/Spaanse namen vaak als Titel
  // Hoofdletters ("Zwarte Kraai"); Wikidata meestal zoals het hoort
  // ("zwarte kraai"). Zelfde naam → de spelling van Wikidata.
  if (wd && inat && fold(wd) === fold(inat) && lang !== "en" && lang !== "de") name = wd;
  name = capFirst(name);
  if (lang === "nl") name = dutchCase(name);
  const accepted = new Map();
  for (const n of [inat, wd, ...(w.alt[lang] ?? []), s.sci]) {
    if (n && n.length <= 80 && fold(n) !== fold(name)) accepted.set(fold(n), n.trim());
  }
  return { name, accepted: [...accepted.values()].slice(0, 20) };
}

// ── 4. Media ────────────────────────────────────────────────────────────────

function credit(info) {
  return { author: info.author ?? "onbekend", license: info.license, source: info.source };
}

async function pickMedia(list, wd) {
  const imgNames = [...new Set(list.flatMap((s) => [...(wd.get(s.inat)?.img ?? [])]))];
  const sndNames = [...new Set(list.flatMap((s) => [...(wd.get(s.inat)?.snd ?? [])]))];
  console.log(`  Commons: ${imgNames.length} foto's, ${sndNames.length} geluiden opvragen`);
  const imgInfo = await commonsInfo(imgNames, { width: 800 });
  const sndInfo = await commonsInfo(sndNames);
  const stats = { license: {}, rejected: [] };
  const choose = (names, infoMap) => {
    for (const n of [...names].sort()) {
      const info = infoMap.get(n);
      if (!info) continue;
      stats.license[info.license] = (stats.license[info.license] ?? 0) + 1;
      if (licenseOk(info.license) && info.author) return info;
      stats.rejected.push(`${n} (${info.license || "?"}, ${info.author ? "auteur" : "geen auteur"})`);
    }
    return null;
  };
  let done = 0;
  for (const s of list) {
    const w = wd.get(s.inat);
    if (!w) continue;
    const img = choose(w.img, imgInfo);
    if (img) {
      try {
        const m = await makeImage(img);
        const { bytes, ...preview } = await makePreview(m);
        s.image = { ...m, preview, credit: credit(img) };
      }
      catch (e) { console.warn(`  foto ${img.name}: ${e.message}`); }
    }
    const snd = choose(w.snd, sndInfo);
    if (snd) {
      try { s.sound = { ...(await makeAudio(snd)), credit: credit(snd) }; }
      catch (e) { console.warn(`  geluid ${snd.name}: ${e.message}`); }
    }
    if (++done % 25 === 0) console.log(`  media: ${done}/${list.length}`);
  }
  return stats;
}

// ── 5. Decks bouwen ─────────────────────────────────────────────────────────

const mediaItem = (m, extra = {}) => {
  const { bytes, ...rest } = m;
  return { ...rest, ...extra };
};

// kind "photo": foto → naam (alle soorten met een foto); kind "sound":
// zang/roep → naam, foto op de antwoordkant (alleen soorten met geluid).
// De fotokaarten houden de ids van toen foto en geluid nog één deck waren
// (deckKey birds-<regio>:<taal>), zodat hun voortgang blijft.
function buildDeck(key, region, list, wd, lang, kind) {
  const deckKey = kind === "photo" ? `birds-${key}:${lang}` : `birds-${key}-sounds:${lang}`;
  const deckId = stableId(`deck:${deckKey}`);
  const usable = [];
  const skipped = [];
  for (const s of list) {
    const w = wd.get(s.inat);
    const n = w && nameFor(s, w, lang);
    if (!w) skipped.push(`${s.sci}: niet in Wikidata`);
    else if (!s.image) skipped.push(`${s.sci}: geen bruikbare foto`);
    else if (!n) skipped.push(`${s.sci}: geen naam in het ${lang}`);
    else usable.push({ s, w, ...n });
    if (usable.length === region.count) break;
  }
  // Twee soorten met dezelfde naam in een taal: de tweede eruit.
  const seen = new Set();
  let species = usable.filter((u) => {
    const f = fold(u.name);
    if (seen.has(f)) { skipped.push(`${u.s.sci}: naam "${u.name}" dubbel`); return false; }
    seen.add(f); return true;
  });
  if (kind === "sound") species = species.filter((u) => u.s.sound);

  const blocks = [];
  for (let i = 0; i < species.length; i += region.blockSize) {
    const a = i + 1, b = Math.min(species.length, i + region.blockSize);
    const id = stableId(`block:${deckKey}:${blocks.length}`);
    blocks.push({ id, name: T.block[lang](a, b), depends_on: blocks.length ? [blocks.at(-1).id] : [], sort_key: sortKey(blocks.length) });
  }
  const cards = species.map((u, i) => {
    const block_id = blocks[Math.floor(i / region.blockSize)].id;
    const base = {
      block_id, sort_key: sortKey(i), answer: u.name, answer_check: { accepted: u.accepted },
      speech: { unsuitable: true }, depends_on: [],
      info: { sci: u.s.sci, qid: u.w.qid, inat: u.s.inat, count: u.s.count },
    };
    return kind === "photo"
      ? { ...base, id: stableId(`card:${deckKey}:${u.w.qid}:photo`), key: `${u.w.qid}:photo`,
          question: T.photoQ[lang],
          media: { question: [mediaItem(u.s.image)], answer: u.s.sound ? [mediaItem(u.s.sound, { autoplay: false })] : [] } }
      : { ...base, id: stableId(`card:${deckKey}:${u.w.qid}:sound`), key: `${u.w.qid}:sound`,
          question: T.soundQ[lang],
          media: { question: [mediaItem(u.s.sound, { autoplay: true })], answer: [mediaItem(u.s.image)] } };
  });
  return {
    key: deckKey, kind, generated_at: new Date().toISOString(),
    deck: {
      id: deckId, title: `${region.title[lang]}: ${T.suffix[kind][lang]}`,
      description: (kind === "photo" ? T.descPhoto : T.descSound)[lang](species.length),
      tags: [...T.tags[lang], T.kindTag[kind][lang]], language: lang, blocks,
    },
    cards, skipped,
  };
}

// ── 6. Reviewpagina ─────────────────────────────────────────────────────────

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

function reviewHtml(key, region, list, wd, decks, stats, mediaBase) {
  const rows = list.filter((s) => wd.get(s.inat)).map((s, i) => {
    const w = wd.get(s.inat);
    const names = LANGS.map((l) => {
      const n = nameFor(s, w, l);
      return `<div><b>${l}</b> ${esc(n?.name ?? "—")}${n?.accepted.length ? ` <small>(${esc(n.accepted.join(", "))})</small>` : ""}</div>`;
    }).join("");
    const img = s.image ? `<img loading="lazy" src="${mediaBase}/${s.image.id}.webp" width="200"><br><small>${esc(s.image.credit.author)} · ${esc(s.image.credit.license)}</small>` : "<i>geen foto</i>";
    const snd = s.sound ? `<audio controls preload="none" src="${mediaBase}/${s.sound.id}.m4a"></audio><br><small>${(s.sound.ms / 1000).toFixed(1)} s · ${esc(s.sound.credit.author)} · ${esc(s.sound.credit.license)}</small>` : "<i>geen geluid</i>";
    return `<tr><td>${i + 1}</td><td>${img}</td><td><i>${esc(s.sci)}</i><br><small>${s.count} waarn. · <a href="https://www.wikidata.org/wiki/${w.qid}">${w.qid}</a></small>${names}</td><td>${snd}</td></tr>`;
  }).join("\n");
  const lic = Object.entries(stats.license).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${esc(k)}: ${v}`).join(" · ");
  return `<!DOCTYPE html><html lang="nl"><meta charset="utf-8"><title>Review ${esc(region.title.nl)}</title>
<style>body{font:14px system-ui;margin:20px}td{vertical-align:top;padding:6px;border-bottom:1px solid #ddd}img{border-radius:6px}small{color:#666}</style>
<h1>${esc(region.title.nl)} — review</h1>
<p>${decks.map((d) => `${d.deck.language} — ${esc(d.deck.title)}: ${d.cards.length} kaarten, ${d.skipped.length} overgeslagen`).join("<br>")}</p>
<p><b>Licenties:</b> ${lic}</p>
<details><summary>Afgewezen bestanden (${stats.rejected.length})</summary><pre>${esc(stats.rejected.join("\n"))}</pre></details>
<details><summary>Overgeslagen soorten (nl)</summary><pre>${esc(decks.find((d) => d.deck.language === "nl")?.skipped.join("\n"))}</pre></details>
<table>${rows}</table></html>`;
}

// ── Hoofdprogramma ──────────────────────────────────────────────────────────

const keys = process.argv.slice(2).filter((a) => !a.startsWith("-"));
const mediaBase = process.env.REVIEW_MEDIA_BASE ?? "../../../media";
await fs.mkdir(OUT_DIR, { recursive: true });
for (const key of keys.length ? keys : Object.keys(REGIONS)) {
  const region = REGIONS[key];
  if (!region) { console.error(`Onbekende regio: ${key} (kies uit ${Object.keys(REGIONS).join(", ")})`); process.exit(2); }
  console.log(`${region.title.nl}:`);
  // Ruim genoeg kandidaten: soorten zonder foto of naam vallen af.
  const species = (await speciesList({ ...region, count: region.count + 30 })).slice(0, region.count + 30);
  console.log(`  iNaturalist: ${species.length} soorten`);
  const wd = await wikidata(species);
  console.log(`  Wikidata: ${wd.size} soorten gevonden`);
  const stats = await pickMedia(species, wd);
  const decks = ["photo", "sound"].map((kind) => buildDeck(key, region, species, wd, region.lang, kind));
  for (const d of decks) {
    await fs.writeFile(path.join(OUT_DIR, `birds-${key}-${d.kind === "photo" ? "photos" : "sounds"}-${d.deck.language}.json`), JSON.stringify(d, null, 1));
    console.log(`  ${d.deck.language} ${d.kind}: "${d.deck.title}", ${d.cards.length} kaarten, ${d.skipped.length} soorten overgeslagen`);
  }
  await fs.writeFile(path.join(OUT_DIR, `birds-${key}.html`), reviewHtml(key, region, species.slice(0, region.count + 30), wd, decks, stats, mediaBase));
}
