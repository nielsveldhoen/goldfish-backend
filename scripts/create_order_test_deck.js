// Maakt een testdeck voor de eigen volgorde (ORDER_PLAN.md): hoofdstukken,
// subhoofdstukken en een derde laag, losse kaarten op elke laag, een leeg
// blok en een paar afhankelijkheden (om de waarschuwing bij verhuizen te zien).
//
//   node scripts/create_order_test_deck.js <gebruikersnaam of e-mail>
//   node scripts/create_order_test_deck.js niels --replace   # oud testdeck weg
//   node scripts/create_order_test_deck.js niels --api http://localhost:3000
//
// Gaat via de API van de draaiende backend (standaard http://localhost:3000),
// dus naar de database waar die mee verbonden is (dev.sh --db remote =
// productie). Vraagt je wachtwoord; dat wordt nergens opgeslagen. In plaats
// daarvan mag ook GOLDFISH_TOKEN=<jwt> in de omgeving staan.
// De app ziet het deck meteen (websocket) of bij de volgende sync.
import { randomUUID } from "node:crypto";
import readline from "node:readline";

const TITLE = "Volgordetest: Europa";
const args = process.argv.slice(2);
const apiArg = args.indexOf("--api");
const API = `${(apiArg >= 0 ? args[apiArg + 1] : "http://localhost:3000").replace(/\/$/, "")}/v2`;
const identifier = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--api");
const replace = args.includes("--replace");
if (!identifier && !process.env.GOLDFISH_TOKEN) {
  console.error("gebruik: node scripts/create_order_test_deck.js <gebruikersnaam|e-mail> [--replace] [--api URL]");
  process.exit(2);
}

// ── De inhoud ────────────────────────────────────────────────────────────
// Een blok: { key, name, items: [...] }; een kaart: [vraag, antwoord, key?].
// `deps` (na afloop gezet) verwijst naar keys van broers en zussen.
const block = (key, name, items) => ({ key, name, items });
const card = (q, a, key) => ({ key, q, a });

const TREE = [
  card("Grootste land van Europa?", "Rusland", "groot"),
  block("noord", "1 · Noord-Europa", [
    card("Hoofdstad van IJsland?", "Reykjavik", "ijsland"),
    block("scan", "1.1 · Scandinavië", [
      card("Hoofdstad van Noorwegen?", "Oslo", "noorwegen"),
      card("Hoofdstad van Zweden?", "Stockholm", "zweden"),
      card("Hoofdstad van Denemarken?", "Kopenhagen", "denemarken"),
    ]),
    block("balt", "1.2 · Baltische staten", [
      card("Hoofdstad van Estland?", "Tallinn", "estland"),
      card("Hoofdstad van Letland?", "Riga", "letland"),
      card("Hoofdstad van Litouwen?", "Vilnius", "litouwen"),
      block("balttaal", "1.2.1 · Talen", [
        card("Officiële taal van Estland?", "Estisch"),
        card("Officiële taal van Letland?", "Lets"),
        card("Officiële taal van Litouwen?", "Litouws"),
      ]),
    ]),
    card("Hoofdstad van Finland?", "Helsinki", "finland"),
  ]),
  block("west", "2 · West-Europa", [
    card("Hoofdstad van Frankrijk?", "Parijs"),
    card("Hoofdstad van België?", "Brussel"),
    card("Hoofdstad van Nederland?", "Amsterdam", "nederland"),
    block("brit", "2.1 · Britse eilanden", [
      card("Hoofdstad van het VK?", "Londen"),
      card("Hoofdstad van Ierland?", "Dublin"),
      block("vk", "2.1.1 · Landen van het VK", [
        card("Hoofdstad van Schotland?", "Edinburgh"),
        card("Hoofdstad van Wales?", "Cardiff"),
        card("Hoofdstad van Noord-Ierland?", "Belfast"),
      ]),
    ]),
    block("alpen", "2.2 · Alpenlanden", [
      card("Hoofdstad van Zwitserland?", "Bern"),
      card("Hoofdstad van Oostenrijk?", "Wenen"),
      card("Hoofdstad van Liechtenstein?", "Vaduz"),
    ]),
  ]),
  block("zuid", "3 · Zuid-Europa", [
    block("iberie", "3.1 · Iberisch schiereiland", [
      card("Hoofdstad van Spanje?", "Madrid"),
      card("Hoofdstad van Portugal?", "Lissabon"),
      card("Hoofdstad van Andorra?", "Andorra la Vella"),
    ]),
    block("balkan", "3.2 · Balkan", [
      card("Hoofdstad van Griekenland?", "Athene"),
      card("Hoofdstad van Albanië?", "Tirana"),
      block("joego", "3.2.1 · Voormalig Joegoslavië", [
        card("Hoofdstad van Kroatië?", "Zagreb"),
        card("Hoofdstad van Servië?", "Belgrado"),
        card("Hoofdstad van Slovenië?", "Ljubljana"),
        card("Hoofdstad van Bosnië?", "Sarajevo"),
      ]),
    ]),
    card("Hoofdstad van Italië?", "Rome"),
    card("Hoofdstad van Malta?", "Valletta"),
  ]),
  block("oost", "4 · Oost-Europa", [
    card("Hoofdstad van Polen?", "Warschau"),
    card("Hoofdstad van Tsjechië?", "Praag"),
    card("Hoofdstad van Hongarije?", "Boedapest"),
    card("Hoofdstad van Roemenië?", "Boekarest"),
  ]),
  block("leeg", "5 · Leeg hoofdstuk", []),
  card("Kleinste land van Europa?", "Vaticaanstad", "klein"),
  card("Hoogste berg van de Alpen?", "Mont Blanc"),
];

// Afhankelijkheden, alleen tussen broers en zussen (zelfde plek):
//   kaart → kaart, kaart → blok, blok → blok, blok → kaart.
const CARD_DEPS = {
  zweden: { cards: ["noorwegen"] },          // binnen 1.1
  finland: { blocks: ["scan"] },             // kaart → blok, binnen 1
  nederland: { blocks: ["brit"] },           // kaart → blok, binnen 2
  klein: { cards: ["groot"] },               // losse kaarten in de wortel
};
const BLOCK_DEPS = {
  balt: { blocks: ["scan"] },                // blok → blok, binnen 1
  zuid: { blocks: ["noord"] },               // hoofdstuk → hoofdstuk
  alpen: { cards: ["nederland"] },           // blok → kaart, binnen 2
};

// ── API ──────────────────────────────────────────────────────────────────
let token = process.env.GOLDFISH_TOKEN ?? null;

async function call(method, path, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-Client-Build": "9",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    throw new Error(`${method} ${path} → ${res.status}: ${typeof data === "string" ? data : JSON.stringify(data)}`);
  }
  return data;
}

function askHidden(prompt) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl.stdoutMuted = false;
    rl._writeToOutput = (s) => { if (!rl.stdoutMuted) rl.output.write(s); };
    rl.question(prompt, (answer) => { rl.output.write("\n"); rl.close(); resolve(answer); });
    rl.stdoutMuted = true;
  });
}

// ── Aanmaken ─────────────────────────────────────────────────────────────
try {
  if (!token) {
    const password = process.env.GOLDFISH_PASSWORD ?? await askHidden(`Wachtwoord voor ${identifier}: `);
    token = (await call("POST", "/auth/login", { identifier, password })).token;
  }

  const decks = await call("GET", "/decks");
  const old = (Array.isArray(decks) ? decks : decks.decks ?? []).filter((d) => d.title === TITLE);
  if (old.length > 0) {
    if (!replace) throw new Error(`"${TITLE}" bestaat al; gebruik --replace om het opnieuw te maken`);
    for (const d of old) await call("DELETE", `/decks/${d.id}`);
    console.log(`oud testdeck verwijderd (${old.length})`);
  }

  const deck = await call("POST", "/decks", {
    title: TITLE,
    description: "Testdeck voor slepen: 5 hoofdstukken, subhoofdstukken tot 3 lagen, losse kaarten ertussen en een paar afhankelijkheden.",
    tags: ["test"],
    language: "nl",
  });
  console.log(`deck ${deck.id}`);

  // Blokken: ids hier bedacht, ouder via parent_id. Zonder sort_key — de
  // volgorde komt hieronder uit één arrange.
  const ids = {};            // key → id (kaarten en blokken)
  const blocks = [];
  const walkBlocks = (items, parent) => {
    for (const it of items) {
      if (!it.items) continue;
      const id = randomUUID();
      ids[it.key] = id;
      blocks.push({ id, name: it.name, ...(parent ? { parent_id: parent } : {}) });
      walkBlocks(it.items, id);
    }
  };
  walkBlocks(TREE, null);
  await call("PUT", `/decks/${deck.id}/blocks`, { blocks });

  // Kaarten, met oplopende created_at.
  const t0 = Date.now() - 60_000;
  let n = 0;
  const placed = [];        // per plek de items in de gewenste volgorde
  const walkCards = async (items, place) => {
    const order = [];
    for (const it of items) {
      if (it.items) {
        order.push({ kind: "block", id: ids[it.key] });
        await walkCards(it.items, ids[it.key]);
      } else {
        const c = await call("POST", "/cards", {
          deck_id: deck.id, question: it.q, answer: it.a,
          created_at: new Date(t0 + n++ * 1000).toISOString(),
          ...(place ? { block_id: place } : {}),
        });
        if (it.key) ids[it.key] = c.id;
        order.push({ kind: "card", id: c.id });
      }
    }
    placed.push({ place, order });
  };
  await walkCards(TREE, null);
  console.log(`${n} kaarten, ${blocks.length} blokken`);

  // De volgorde: kaarten en blokken door elkaar, dus iedereen een sleutel
  // (A, B, C, … — geldige base-62 sleutels, oplopend).
  const DIGITS = "123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  const keyFor = (i) => DIGITS[Math.floor(i / DIGITS.length) + 1] + DIGITS[i % DIGITS.length];
  const cardPlacements = [];
  const blockKeys = {};
  for (const { place, order } of placed) {
    order.forEach((o, i) => {
      if (o.kind === "card") cardPlacements.push({ id: o.id, block_id: place, sort_key: keyFor(i) });
      else blockKeys[o.id] = keyFor(i);
    });
  }
  const withDeps = blocks.map((b) => {
    const key = Object.keys(ids).find((k) => ids[k] === b.id);
    const dep = BLOCK_DEPS[key] ?? {};
    return {
      ...b,
      sort_key: blockKeys[b.id],
      ...(dep.blocks ? { depends_on: dep.blocks.map((k) => ids[k]) } : {}),
      ...(dep.cards ? { depends_on_cards: dep.cards.map((k) => ids[k]) } : {}),
    };
  });
  await call("POST", `/decks/${deck.id}/arrange`, { cards: cardPlacements, blocks: withDeps });

  for (const [key, dep] of Object.entries(CARD_DEPS)) {
    await call("PUT", `/cards/${ids[key]}/dependencies`, {
      depends_on: (dep.cards ?? []).map((k) => ids[k]),
      depends_on_blocks: (dep.blocks ?? []).map((k) => ids[k]),
    });
  }
  console.log(`klaar: "${TITLE}" met ${Object.keys(CARD_DEPS).length + Object.keys(BLOCK_DEPS).length} afhankelijkheden`);
} catch (err) {
  console.error(`FOUT: ${err.message}`);
  process.exitCode = 1;
}
