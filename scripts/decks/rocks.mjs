#!/usr/bin/env node
// Gesteentendeck "Gesteenten herkennen" (ROCKS_DECK_PLAN.md).
//
//   node scripts/decks/rocks.mjs --candidates [naam…]   # kandidaat-foto's + contactvellen
//   node scripts/decks/rocks.mjs                         # deck bouwen uit rocks.json
//
// Anders dan bij vogels kiezen we de foto's met de hand: de P18 van een
// gesteente is vaak een gebouw, rotswand of slijpplaatje. --candidates haalt
// per gesteente kandidaten van Commons (de uploads van geoloog James St. John,
// de categorie "<X> samples", ontsluitingen/zwerfkeien, de hoofdcategorie en
// P18), met licentiecontrole, en maakt per gesteente een genummerd
// contactvel (out/rocks-candidates/<naam>.jpg). De gekozen bestanden gaan
// in rocks.json (`photos`). Geen gebouwen of slijpplaatjes.
//
// Uitvoer van de bouwstap: out/rocks-nl.json (publish.mjs zet het in de
// database), de foto's in MEDIA_DIR, en een reviewpagina out/rocks.html.
import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  HERE, OUT_DIR, getJson, getFile, sparql, commonsName, commonsInfo, licenseOk, makeImage, makePreview,
  stableId, sortKey, capFirst,
} from "./lib.mjs";

const run = promisify(execFile);
const LIST = JSON.parse(await fs.readFile(path.join(HERE, "rocks.json"), "utf8"));
const PHOTOS_PER_ROCK = 3;
const MAX_CANDIDATES = 20;
const DECK_KEY = "rocks:nl";

// Gebouwen, bouwwerken, slijpplaatjes, kaarten en dergelijke: niet als kandidaat.
const BAD = /thin[ _-]?section|micrograph|photomicrograph|polari[sz]|\bxpl\b|\bppl\b|nicols|microscop|\bmap\b|diagram|chart|logo|drawing|illustration|building|church|chapel|cathedral|castle|house|facade|façade|wall\b|bridge|statue|sculpture|monument|memorial|tomb|grave|cemetery|floor|countertop|kitchen|tile|column|pillar|stair|pavement|paving|fountain|temple|palace|tower|museum label|quarry worker|\.svg$|\.gif$|\.tif+$|\.pdf$|\.djvu$|\.webm$|\.ogv$/i;
const BAD_CAT = /thin section|building|construction|architecture|quarr|slab|stair|worker|map|diagram|industry|church|wall|monument|sculpture|tiles|floor|text|things named|animals|plants|lichen|by country|by continent|by color|by type|by age|intrusion|in art|use of|products|stones? of|people/i;
const GOOD_CAT = /samples|specimens|outcrop|boulder|pebble|cobble|erratic|hand ?specimen|close-?up|textures|clasts|weathered|exposures|rocks$/i;

// ── Wikidata: categorie, P18, namen ─────────────────────────────────────────

async function wikidata() {
  const ids = LIST.rocks.map((r) => `wd:${r.qid}`).join(" ");
  const rows = await sparql(`
    SELECT ?item ?cat ?img ?en WHERE {
      VALUES ?item { ${ids} }
      OPTIONAL { ?item wdt:P373 ?cat } OPTIONAL { ?item wdt:P18 ?img }
      OPTIONAL { ?item rdfs:label ?en FILTER(LANG(?en) = "en") }
    }`);
  const labels = await sparql(`
    SELECT ?item ?l ?lang WHERE {
      VALUES ?item { ${ids} }
      { ?item rdfs:label ?l } UNION { ?item skos:altLabel ?l }
      BIND(LANG(?l) AS ?lang) FILTER(?lang IN ("nl","en"))
    }`);
  const out = new Map();
  for (const r of rows) {
    const qid = r.item.split("/").pop();
    const w = out.get(qid) ?? { qid, cat: null, img: new Set(), en: null, names: { nl: new Set(), en: new Set() } };
    if (r.cat) w.cat ??= r.cat;
    if (r.img) w.img.add(commonsName(r.img));
    if (r.en) w.en ??= r.en;
    out.set(qid, w);
  }
  for (const r of labels) out.get(r.item.split("/").pop())?.names[r.lang].add(r.l);
  return out;
}

// ── Kandidaten ──────────────────────────────────────────────────────────────

const commonsApi = (params) => getJson("https://commons.wikimedia.org/w/api.php?"
  + new URLSearchParams({ action: "query", format: "json", formatversion: "2", maxlag: "5", ...params }));

async function categoryMembers(cat, type) {
  const json = await commonsApi({ list: "categorymembers", cmtitle: "Category:" + cat, cmtype: type, cmlimit: "200" });
  return (json.query?.categorymembers ?? []).map((m) => m.title.replace(/^(File|Category):/, ""));
}

async function stJohn(en) {
  const json = await commonsApi({ list: "search", srnamespace: "6", srlimit: "40",
    srsearch: `intitle:"${en}" "James St. John"` });
  return (json.query?.search ?? []).map((s) => s.title.replace(/^File:/, ""))
    .filter((t) => t.toLowerCase().startsWith(en.toLowerCase()));
}

async function candidates(rock, w) {
  const seen = new Set();
  const list = [];
  const add = (names, from, max = Infinity) => {
    for (const n of names.slice(0, max)) {
      if (seen.has(n) || BAD.test(n)) continue;
      seen.add(n);
      list.push({ name: n, from });
    }
  };
  const en = w.en ?? rock.name;
  add(await stJohn(en), "stjohn", 10);
  if (w.cat) {
    const subcats = await categoryMembers(w.cat, "subcat");
    const good = subcats.filter((c) => GOOD_CAT.test(c) && !BAD_CAT.test(c));
    for (const c of good) add(await categoryMembers(c, "file"), c, 6);
    add(await categoryMembers(w.cat, "file"), w.cat);
  }
  add([...w.img], "P18");
  const info = await commonsInfo(list.map((c) => c.name), { width: 800 });
  const ok = [];
  for (const c of list) {
    const i = info.get(c.name);
    if (!i || !/^image\/(jpeg|png|webp)$/.test(i.mime) || !licenseOk(i.license) || !i.author) continue;
    ok.push({ ...c, license: i.license, author: i.author, thumb: i.thumb });
    if (ok.length >= MAX_CANDIDATES) break;
  }
  return ok;
}

async function contactSheet(rock, cands, dir) {
  const tiles = [];
  for (const [i, c] of cands.entries()) {
    try {
      const f = await getFile(c.thumb);
      const tile = path.join(dir, `.tile-${i}.jpg`);
      await run("magick", [f + "[0]", "-auto-orient", "-thumbnail", "320x240", "-background", "#222", "-gravity", "center",
        "-extent", "320x240", "-fill", "yellow", "-undercolor", "#000a", "-pointsize", "28", "-gravity", "northwest",
        "-annotate", "+4+2", String(i + 1), tile]);
      tiles.push(tile);
    } catch (e) { console.warn(`  ${c.name}: ${e.message}`); }
  }
  if (!tiles.length) return;
  await run("montage", [...tiles, "-tile", "5x", "-geometry", "+3+3", "-background", "#fff",
    "-title", `${rock.name} (${rock.qid})`, "-pointsize", "22", path.join(dir, `${rock.name}.jpg`)]);
  await Promise.all(tiles.map((t) => fs.unlink(t)));
}

async function findCandidates(names) {
  const wd = await wikidata();
  const dir = path.join(OUT_DIR, "rocks-candidates");
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, "candidates.json");
  let all = {};
  try { all = JSON.parse(await fs.readFile(file, "utf8")); } catch {}
  for (const rock of LIST.rocks) {
    if (names.length && !names.includes(rock.name)) continue;
    const cands = await candidates(rock, wd.get(rock.qid));
    all[rock.name] = cands.map(({ thumb, ...c }) => c);
    await contactSheet(rock, cands, dir);
    console.log(`${rock.name}: ${cands.length} kandidaten (${[...new Set(cands.map((c) => c.from))].join(", ")})`);
    await fs.writeFile(file, JSON.stringify(all, null, 1));
  }
}

// ── Deck bouwen ─────────────────────────────────────────────────────────────

// Varianten uit Wikidata die geen goed antwoord zijn (bijvoeglijk, een mineraal
// of verwant gesteente, een andere taal dan nl/en).
const NOT_ACCEPTED = new Set(["basaltoid", "andesitoid", "fonolitoid", "rhyolitisch", "porfirisch",
  "porfirisch gesteente", "porphyritisch", "porphyrite", "kalkstein", "carbone", "crystalline shales", "bitterspaat",
  "keisteen", "chert", "egg stone", "massive talc", "soapstone silicate", "travertine marble", "nefeliensyeniet",
  "clastic sandstone", "clastic conglomerate", "schieffer", "leistenen"]);
const fold = (s) => s.toLocaleLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const mediaItem = (m) => { const { bytes, ...rest } = m; return rest; };

// ── Blokken ─────────────────────────────────────────────────────────────────
//
//   1. Welke soort is het?        (soortkaarten: meerdere foto's, "welke soort en waarom")
//   2. Stollingsgesteente         ┐ wachten op 1, daarbinnen:
//   3. Sedimentgesteente          │   a. Welke familie?  (familiekaarten)
//   4. Metamorf gesteente         ┘   b… één blok per familie, na elkaar
//                                     z. Door elkaar (paren tussen families)
//   5. Soorten door elkaar        (paren tussen soorten; wacht op 2, 3 en 4)
//
// Afhankelijkheden liggen altijd tussen broers en zussen (deckBlocks.js).

const KIND_KEYS = Object.keys(LIST.kinds);
const FAMILY_KEYS = Object.keys(LIST.families);
const familiesOf = (kind) => FAMILY_KEYS.filter((f) => LIST.families[f].kind === kind);
const blockId = (key) => stableId(`block:${DECK_KEY}:${key}`);
const rockByName = new Map(LIST.rocks.map((r) => [r.name, r]));
const kindOfRock = (rock) => LIST.families[rock.family].kind;

function makeBlocks() {
  const blocks = [];
  const add = (key, name, parent, deps, i) => blocks.push({
    id: blockId(key), name, depends_on: deps.map(blockId),
    ...(parent ? { parent_id: blockId(parent) } : {}), sort_key: sortKey(i),
  });
  add("soort", "Welke soort is het?", null, [], 0);
  KIND_KEYS.forEach((k, i) => {
    add(k, LIST.kinds[k].name, null, ["soort"], i + 1);
    add(`${k}:fam`, "Welke familie?", k, [], 0);
    let prev = `${k}:fam`;
    familiesOf(k).forEach((f, j) => {
      add(`${k}:${f}`, LIST.families[f].name, k, [prev], j + 1);
      prev = `${k}:${f}`;
    });
    add(`${k}:mix`, "Families door elkaar", k, familiesOf(k).map((f) => `${k}:${f}`), familiesOf(k).length + 1);
  });
  add("mix", "Soorten door elkaar", null, KIND_KEYS, KIND_KEYS.length + 1);
  return blocks;
}

// Blok van een gesteente, en het kleinste blok waar een groep gesteenten samen in past.
const rockPlace = (rock) => `${kindOfRock(rock)}:${rock.family}`;
function commonPlace(rocks) {
  const places = new Set(rocks.map(rockPlace));
  if (places.size === 1) return [...places][0];
  const kinds = new Set(rocks.map(kindOfRock));
  return kinds.size === 1 ? `${[...kinds][0]}:mix` : "mix";
}

const join = (xs, last = "en") => xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} ${last} ${xs.at(-1)}`;

function answerText(rock) {
  const f = LIST.families[rock.family];
  return `${capFirst(rock.name)}\n${LIST.kinds[f.kind].name} › ${f.name.toLowerCase()}\n${rock.features}`;
}

async function build() {
  const wd = await wikidata();
  const deckId = stableId(`deck:${DECK_KEY}`);
  const blocks = makeBlocks();
  const allNames = LIST.rocks.flatMap((r) => r.photos ?? []).map((n) => n.replace(/^File:/, ""));
  const info = await commonsInfo(allNames, { width: 800 });
  const photoCards = [];
  const photoMedia = new Map(); // "graniet:1" → media-item
  const review = [];
  const problems = [];
  for (const rock of LIST.rocks) {
    const w = wd.get(rock.qid);
    const photos = (rock.photos ?? []).map((n) => n.replace(/^File:/, ""));
    if (photos.length < PHOTOS_PER_ROCK) problems.push(`${rock.name}: ${photos.length} foto's`);
    // Goede antwoorden zonder AI: de naam, de varianten uit rocks.json en
    // Wikidata (nl), en de Engelse naam.
    const accepted = new Map();
    for (const n of [rock.name, ...(rock.accepted ?? []), ...(w?.names.nl ?? []), w?.en, ...(w?.names.en ?? [])]) {
      if (n && n.length <= 60 && !/[()]/.test(n) && !NOT_ACCEPTED.has(n.trim().toLowerCase())) accepted.set(fold(n), n.trim());
    }
    const made = [];
    for (const [n, name] of photos.entries()) {
      const i = info.get(name);
      if (!i) { problems.push(`${rock.name}: ${name} niet gevonden`); continue; }
      if (!licenseOk(i.license) || !i.author) { problems.push(`${rock.name}: ${name} licentie ${i.license}`); continue; }
      const m = await makeImage(i);
      const { bytes, ...preview } = await makePreview(m);
      const image = { ...m, preview, credit: { author: i.author, license: i.license, source: i.source } };
      made.push({ name, image });
      photoMedia.set(`${rock.name}:${n + 1}`, mediaItem(image));
      photoCards.push({
        id: stableId(`card:${DECK_KEY}:${rock.qid}:${name}`), key: `${rock.qid}:${name}`,
        place: rockPlace(rock), order: [n, rock.level, LIST.rocks.indexOf(rock)],
        question: "Welk gesteente is dit?", answer: answerText(rock),
        answer_check: {
          accepted: [...accepted.values()].slice(0, 20),
          notes: "Goed als de naam van het gesteente klopt (of een synoniem). De groep, de familie en de kenmerken zijn uitleg en hoeven niet genoemd te worden.",
        },
        speech: { unsuitable: true }, depends_on: [],
        media: { question: [mediaItem(image)], answer: [] },
        info: { qid: rock.qid, file: name },
      });
    }
    review.push({ rock, accepted: [...accepted.values()], made });
  }
  // Kaarten van hetzelfde gesteente niet na elkaar: per blok eerst alle
  // eerste foto's (makkelijkste gesteente eerst), dan alle tweede, enz.
  photoCards.sort((a, b) => a.order[0] - b.order[0] || a.order[1] - b.order[1] || a.order[2] - b.order[2]);

  const media = (refs, where) => refs.map((ref) => {
    const m = photoMedia.get(ref);
    if (!m) problems.push(`${where}: foto ${ref} bestaat niet`);
    return m;
  }).filter(Boolean);
  const namesIn = (refs) => join([...new Set(refs.map((r) => r.split(":")[0]))]);

  const soort = kindCards(media, namesIn);
  const fam = familyCards(media, namesIn);
  const pairs = confusionCards(photoCards);

  // Volgorde per blok: eerst de fotokaarten, dan de rest. Elke kaart krijgt
  // block_id uit zijn plek.
  const all = [...soort, ...fam, ...photoCards, ...pairs];
  const order = blocks.map((b) => b.id);
  const cards = [];
  for (const id of order) cards.push(...all.filter((c) => blockId(c.place) === id));
  const lost = all.filter((c) => !order.includes(blockId(c.place)));
  if (lost.length) throw new Error(`kaarten zonder blok: ${lost.map((c) => c.place).join(", ")}`);
  cards.forEach((c, i) => {
    c.block_id = blockId(c.place);
    c.sort_key = sortKey(i);
    delete c.place; delete c.order;
  });

  const bundle = {
    key: DECK_KEY, kind: "photo", generated_at: new Date().toISOString(),
    deck: {
      id: deckId, title: "Gesteenten herkennen",
      description: `${LIST.rocks.length} gesteenten op foto's: handstukken, losse stenen en rotswanden. `
        + "Eerst leer je stollings-, sediment- en metamorf gesteente uit elkaar te houden, dan per soort de families, "
        + "en daarna per familie de gesteenten die op elkaar lijken. Het antwoord geeft steeds de kenmerken waaraan je het herkent. "
        + "Foto's: Wikimedia Commons — tik op ⓘ voor maker en licentie.",
      tags: ["gesteenten", "geologie", "natuur", "foto's"], language: "nl", blocks,
    },
    cards, knowledge: knowledgeText(), skipped: problems,
  };
  await fs.mkdir(OUT_DIR, { recursive: true });
  await fs.writeFile(path.join(OUT_DIR, "rocks-nl.json"), JSON.stringify(bundle, null, 1));
  await fs.writeFile(path.join(OUT_DIR, "rocks.html"), reviewHtml(review, bundle));
  await fs.writeFile(path.join(OUT_DIR, "rocks-knowledge.md"),
    bundle.knowledge.content + "\n\n# insight_instructions\n\n" + bundle.knowledge.insight_instructions + "\n");
  const perBlock = blocks.map((b) => `${b.name}: ${cards.filter((c) => c.block_id === b.id).length}`);
  console.log(`"${bundle.deck.title}": ${cards.length} kaarten in ${blocks.length} blokken; `
    + `kennistekst ${bundle.knowledge.content.length} tekens\n  ${perBlock.join("\n  ")}`);
  if (problems.length) console.log("Problemen:\n  " + problems.join("\n  "));
}

// ── Blok 1: welke soort? ────────────────────────────────────────────────────
//
// Uitlegkaarten (hoe ontstaat het?), dan kenmerkkaarten met 2–3 foto's van
// verschillende gesteenten met hetzelfde kenmerk, dan valkuilen (twee foto's,
// twee soorten). Nakijken: de soort én een kenmerk; de naam hoeft niet.

const photoCheck = (what, key, other = "soort") => ({
  accepted: [],
  notes: `Goed als ${what} klopt én er een kenmerk genoemd wordt dat daarop wijst, in eigen woorden, bijvoorbeeld: ${key.replace(/\.$/, "")}. `
    + "Een ander kenmerk dat echt op de foto's te zien is en hierbij hoort telt ook. De naam van het gesteente hoeft niet "
    + `(een juiste naam is ook goed als uitleg). Fout als het kenmerk ontbreekt, niet klopt of bij een andere ${other} hoort.`,
});

function kindCards(media, namesIn) {
  const kinds = LIST.kinds;
  const all = KIND_KEYS.map((k) => kinds[k].short);
  const out = [];
  const theory = (k) => stableId(`card:${DECK_KEY}:origin:${k}`);
  out.push({
    id: stableId(`card:${DECK_KEY}:kinds`), key: "kinds", place: "soort",
    question: "Welke drie soorten gesteente zijn er, naar hoe ze ontstaan?",
    answer: KIND_KEYS.map((k) => `${kinds[k].name}: ${kinds[k].brief}.`).join("\n"),
    answer_check: { accepted: [], notes: `Goed als alle drie genoemd worden: ${all.join(", ")} (of synoniemen). Hoe ze ontstaan hoeft niet.` },
    depends_on: [],
  });
  for (const k of KIND_KEYS) {
    out.push({
      id: theory(k), key: `origin:${k}`, place: "soort",
      question: `Hoe ontstaat een ${kinds[k].short}, en waaraan herken je het?`,
      answer: `${kinds[k].origin}\n${kinds[k].signs}`,
      answer_check: { accepted: [], notes: "Goed als de ontstaanswijze in eigen woorden klopt en er minstens één passend kenmerk genoemd wordt." },
      depends_on: [stableId(`card:${DECK_KEY}:kinds`)],
    });
  }
  const byKind = new Map(KIND_KEYS.map((k) => [k, []]));
  for (const c of LIST.kindCards) {
    // idKey: de oude sleutel als `key` later herschreven is, zodat id en voortgang blijven.
    const id = stableId(`card:${DECK_KEY}:kind:${c.kind}:${c.idKey ?? c.key}`);
    byKind.get(c.kind).push(id);
    out.push({
      id, key: `kind:${c.kind}:${c.idKey ?? c.key}`, place: "soort",
      question: (c.photos.length > 1 ? "Deze foto's tonen dezelfde soort gesteente. Welke soort is het" : "Welke soort gesteente is dit")
        + ": stollings-, sediment- of metamorf gesteente? Waaraan zie je dat?",
      answer: `${kinds[c.kind].name}\n${c.text}\nOp de foto's: ${namesIn(c.photos)}.`,
      answer_check: photoCheck(`de soort (${kinds[c.kind].accepted})`, c.key),
      speech: { unsuitable: true }, depends_on: [theory(c.kind)],
      media: { question: media(c.photos, c.key), answer: [] },
    });
  }
  for (const t of LIST.kindTraps) {
    const [a, b] = t.kinds.map((k) => kinds[k]);
    out.push({
      id: stableId(`card:${DECK_KEY}:kindtrap:${t.photos.join("+")}`), key: `kindtrap:${t.photos.join("+")}`, place: "soort",
      question: `Een van deze twee is een ${a.short}, de ander een ${b.short}. Welke is welke, en waaraan zie je dat?`,
      answer: t.text,
      answer_check: {
        accepted: [],
        notes: `Goed als beide goed zijn toegewezen (eerste foto ${a.short}, tweede ${b.short}) en het verschil genoemd wordt, `
          + `in eigen woorden: ${t.key}. De namen van de gesteenten hoeven niet. Fout als ze omgedraaid zijn.`,
      },
      speech: { unsuitable: true }, depends_on: t.kinds.flatMap((k) => byKind.get(k)),
      media: { question: media(t.photos, t.key), answer: [] },
    });
  }
  return out;
}

// ── Per soort: welke familie? ───────────────────────────────────────────────

function familyCards(media, namesIn) {
  const out = [];
  const byFamily = new Map(FAMILY_KEYS.map((f) => [f, []]));
  for (const c of LIST.familyCards) {
    const f = LIST.families[c.family];
    const k = LIST.kinds[f.kind];
    const options = familiesOf(f.kind).map((x) => LIST.families[x].name.toLowerCase());
    const id = stableId(`card:${DECK_KEY}:family:${c.family}:${c.photos.join("+")}`);
    byFamily.get(c.family).push(id);
    out.push({
      id, key: `family:${c.family}:${c.photos.join("+")}`, place: `${f.kind}:fam`,
      question: `Dit zijn allemaal ${k.plural}. `
        + `Bij welke familie ${c.photos.length > 1 ? "horen ze" : "hoort het"}: ${join(options, "of")}? `
        + "Waaraan zie je dat?",
      answer: `${f.name}\n${f.features}\nOp de foto's: ${namesIn(c.photos)}.`,
      answer_check: photoCheck(`de familie (${f.name.toLowerCase()})`, f.features, "familie"),
      speech: { unsuitable: true }, depends_on: [],
      media: { question: media(c.photos, c.family), answer: [] },
    });
  }
  for (const t of LIST.familyTraps) {
    const [a, b] = t.families.map((x) => LIST.families[x]);
    out.push({
      id: stableId(`card:${DECK_KEY}:familytrap:${t.photos.join("+")}`), key: `familytrap:${t.photos.join("+")}`,
      place: `${a.kind}:fam`,
      question: `Deze twee horen bij verschillende families: ${a.name.toLowerCase()} en ${b.name.toLowerCase()}. `
        + "Welke hoort waar, en waaraan zie je dat?",
      answer: t.text,
      answer_check: {
        accepted: [],
        notes: `Goed als beide goed zijn toegewezen (eerste foto ${a.name.toLowerCase()}, tweede ${b.name.toLowerCase()}) en het verschil `
          + `genoemd wordt, in eigen woorden: ${t.key}. De namen van de gesteenten hoeven niet. Fout als ze omgedraaid zijn.`,
      },
      speech: { unsuitable: true }, depends_on: t.families.flatMap((x) => byFamily.get(x)),
      media: { question: media(t.photos, t.key), answer: [] },
    });
  }
  return out;
}

// ── Lijkende gesteenten ─────────────────────────────────────────────────────
//
// rocks.json `confusions`: paren die je makkelijk verwart, met het
// beslissende verschil (`key`, waar het nakijken op let) en de uitleg
// (`text`, het antwoord). Per paar een kaart "waar zit het verschil?": in de
// familie als beide erin zitten, anders in "Families door elkaar" van de
// soort, of in "Soorten door elkaar". Hij hangt af van de fotokaarten van
// beide gesteenten als die in hetzelfde blok staan (anders wacht het hele
// blok al op die blokken).
//
// Per gesteente een kaart "met welke gesteenten verwar je X?": alleen
// gesteenten van dezelfde soort (die van andere soorten staan in de
// verschilkaarten van "Soorten door elkaar"); heeft een gesteente alleen
// paren met andere soorten, dan die. Hangt af van zijn verschilkaarten in
// hetzelfde blok.

function confusionCards(photoCards) {
  const photosOf = (rock, place) => photoCards.filter((c) => c.info.qid === rock.qid && c.place === place).map((c) => c.id);
  const pairCards = new Map(); // naam → [{ other, key, id, place }]
  const out = [];
  for (const conf of LIST.confusions ?? []) {
    const [a, b] = [rockByName.get(conf.a), rockByName.get(conf.b)];
    const place = commonPlace([a, b]);
    const id = stableId(`card:${DECK_KEY}:pair:${[a.qid, b.qid].sort().join(":")}`);
    out.push({
      id, key: `pair:${a.qid}:${b.qid}`, place,
      question: `${capFirst(a.name)} en ${b.name} lijken op elkaar. Waar zit het verschil?`,
      answer: conf.text,
      answer_check: {
        accepted: [],
        notes: `Goed als het beslissende verschil genoemd wordt, in eigen woorden: ${conf.key}. `
          + "Een ander verschil telt alleen als het echt onderscheidend is. Fout als het verschil omgedraaid is "
          + "(het kenmerk bij het verkeerde gesteente) of alleen geldt voor een van beide zonder te zeggen hoe de ander is.",
      },
      depends_on: [...photosOf(a, place), ...photosOf(b, place)],
      info: { pair: [a.qid, b.qid] },
    });
    for (const [x, y] of [[a, b], [b, a]]) {
      if (!pairCards.has(x.name)) pairCards.set(x.name, []);
      pairCards.get(x.name).push({ other: y, key: conf.key, id, place });
    }
  }
  for (const rock of LIST.rocks) {
    const all = pairCards.get(rock.name);
    if (!all) continue;
    const same = all.filter((p) => kindOfRock(p.other) === kindOfRock(rock));
    const pairs = same.length ? same : all;
    const place = commonPlace([rock, ...pairs.map((p) => p.other)]);
    const need = pairs.length === 1 ? "het gesteente" : "minstens twee van deze gesteenten";
    out.push({
      id: stableId(`card:${DECK_KEY}:alike:${rock.qid}`), key: `alike:${rock.qid}`, place,
      question: `Met welk${pairs.length === 1 ? "" : "e"} gesteente${pairs.length === 1 ? "" : "n"} kun je ${rock.name} verwarren?`,
      answer: pairs.map((p) => `${capFirst(p.other.name)}: ${p.key}`).join("\n"),
      answer_check: {
        accepted: [],
        notes: `Goed als ${need} genoemd ${pairs.length === 1 ? "wordt" : "worden"}: `
          + `${pairs.map((p) => p.other.name).join(", ")} (of een synoniem). De verschillen hoeven niet genoemd te worden; `
          + "een genoemd gesteente dat niet in deze lijst staat maakt het antwoord niet fout.",
      },
      depends_on: pairs.filter((p) => p.place === place).map((p) => p.id),
      info: { alike: rock.qid },
    });
  }
  return out;
}

// ── Kennistekst ─────────────────────────────────────────────────────────────
//
// Met de hand, niet door AI: dezelfde koppen als KNOWLEDGE_HEADINGS
// (src/ai/prompts.js), zodat inzichtvragen en meerkeuze (POST /insight/quiz)
// hem gewoon lezen. Gericht op meerkeuze: per gesteente de mineralen, en de
// verwarringsparen als afleiders.

function knowledgeText() {
  const k = LIST.knowledge;
  const lines = (xs) => xs.map((x) => `- ${x}`).join("\n");
  const rocks = LIST.rocks.map((r) => `- ${r.name} — ${LIST.groups[r.group].toLowerCase()}, familie ${LIST.families[r.family].name.toLowerCase()}; `
    + `mineralen: ${r.minerals}; ${r.features}`
    + (r.accepted?.length ? ` Ook: ${r.accepted.join(", ")}.` : ""));
  const confusions = (LIST.confusions ?? []).map((c) => `- ${c.a} ↔ ${c.b}: ${c.key}`);
  const content = [
    "## Afbakening", k.scope,
    "## Begrippen en feiten",
    "Soorten (zo is het deck ingedeeld: eerst de soort, dan de familie, dan het gesteente):",
    lines(KIND_KEYS.map((x) => `${LIST.kinds[x].name.toLowerCase()} — ${LIST.kinds[x].origin} ${LIST.kinds[x].signs}`)),
    "Families:",
    lines(FAMILY_KEYS.map((f) => { const fam = LIST.families[f]; return `${fam.name.toLowerCase()} (${LIST.kinds[fam.kind].short}) — `
      + `${fam.features} Leden: ${LIST.rocks.filter((r) => r.family === f).map((r) => r.name).join(", ")}.`; })),
    "Groepen:", lines(k.groups), "Mineralen:", lines(k.minerals), "Gesteenten:", rocks.join("\n"),
    "## Regels", lines(k.rules),
    "## Uitzonderingen", lines(k.exceptions),
    "## Voorbeelden", "-",
    "## Veelgemaakte fouten", confusions.join("\n"),
    "## Vraagrichtingen", lines(k.directions),
  ].join("\n\n").replace(/:\n\n- /g, ":\n- ");
  return { content, insight_instructions: k.instructions };
}

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

function reviewHtml(review, bundle) {
  const mediaBase = process.env.REVIEW_MEDIA_BASE ?? "../../../media";
  const rows = review.map(({ rock, accepted, made }) => `<tr>
    <td>${esc(LIST.families[rock.family].name)}</td>
    <td><b>${esc(capFirst(rock.name))}</b><br><small>${esc(LIST.groups[rock.group])}<br>
      <a href="https://www.wikidata.org/wiki/${rock.qid}">${rock.qid}</a><br>ook goed: ${esc(accepted.join(", "))}</small>
      <p>${esc(rock.features)}</p></td>
    <td>${made.map(({ name, image }) => `<figure><img loading="lazy" src="${mediaBase}/${image.id}.webp" width="260">
      <figcaption><a href="${esc(image.credit.source)}">${esc(name)}</a><br>${esc(image.credit.author)} · ${esc(image.credit.license)}</figcaption></figure>`).join("")}</td>
  </tr>`).join("\n");
  return `<!DOCTYPE html><html lang="nl"><meta charset="utf-8"><title>Review Gesteenten herkennen</title>
<style>body{font:14px system-ui;margin:20px}td{vertical-align:top;padding:6px;border-bottom:1px solid #ddd}td:nth-child(2){width:300px}
figure{display:inline-block;margin:0 8px 8px 0;width:260px;vertical-align:top}img{border-radius:6px}small,figcaption{color:#666;font-size:12px}</style>
<h1>${esc(bundle.deck.title)} — review</h1><p>${esc(bundle.deck.description)}</p>
<p>${bundle.cards.length} kaarten${bundle.skipped.length ? ` · problemen: ${esc(bundle.skipped.join("; "))}` : ""}</p>
<table>${rows}</table></html>`;
}

// ── Hoofdprogramma ──────────────────────────────────────────────────────────

const args = process.argv.slice(2);
if (args.includes("--candidates")) await findCandidates(args.filter((a) => !a.startsWith("-")));
else await build();
