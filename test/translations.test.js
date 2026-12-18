// Vertalingen van decks (TRANSLATIONS_PLAN.md, migratie 056).
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import app from "../src/app.js";
import { pool } from "../src/db.js";
import { waitForJob } from "../src/ai/jobs.js";
import { resetFake, fakeCalls, setFakeHandler } from "../src/ai/drivers/fake.js";
import { AiError } from "../src/utils/aiProvider.js";
import { AI_LIMITS } from "../src/config/ai.js";
import {
  tokenFor, createUser, createDeck, createCardWith, createAcceptedShare,
  grantProduct, cleanupUser, closePool,
} from "./helpers.js";

const H = { "X-Client-Build": "999999" };
const auth = (u) => ({ ...H, Authorization: `Bearer ${tokenFor(u.id)}` });

let owner, editor, reader, stranger;

before(async () => {
  owner = await createUser();
  editor = await createUser();
  reader = await createUser();
  stranger = await createUser();
  for (const u of [owner, editor, reader, stranger]) await grantProduct(u.id);
});

beforeEach(() => resetFake());

after(async () => {
  for (const u of [owner, editor, reader, stranger]) await cleanupUser(u.id);
  await closePool();
});

async function makeDeck({ cards = 3 } = {}) {
  const deck = await createDeck(owner.id, "Vogels");
  await pool.query(`UPDATE decks SET language = 'nl', description = 'Herken ze' WHERE id = $1`, [deck.id]);
  await createAcceptedShare(deck.id, owner.id, editor.id, { canEdit: true });
  await createAcceptedShare(deck.id, owner.id, reader.id, { kind: "subscribed" });
  const list = [];
  for (let i = 0; i < cards; i++) list.push(await createCardWith(deck.id, `Vraag ${i}`, `Antwoord ${i}`));
  return { deck, cards: list };
}

async function translate(user, deckId, language) {
  const res = await request(app).post("/v2/translations").set(auth(user)).send({ deck_id: deckId, language });
  if (res.status === 202) await waitForJob(res.body.job.id);
  return res;
}

const cardRow = async (id) => (await pool.query(`SELECT * FROM cards WHERE id = $1`, [id])).rows[0];
const deckRow = async (id) => (await pool.query(`SELECT * FROM decks WHERE id = $1`, [id])).rows[0];

describe("een taal toevoegen", () => {
  test("een lezer vertaalt het hele deck; de taal is voor iedereen, één keer", async () => {
    const { deck, cards } = await makeDeck();
    const res = await translate(reader, deck.id, "fr");
    assert.equal(res.status, 202, JSON.stringify(res.body));

    const d = await deckRow(deck.id);
    assert.equal(d.translations.fr.status, "ready");
    assert.equal(d.translations.fr.title, "[fr] Vogels");
    assert.equal(d.translations.fr.description, "[fr] Herken ze");
    assert.equal(d.translations.fr.by, reader.id);
    const c = await cardRow(cards[0].id);
    assert.equal(c.translations.fr.question, "[fr] Vraag 0");
    assert.equal(c.translations.fr.answer, "[fr] Antwoord 0");
    assert.equal(c.translations.fr.source, "ai");
    // Brontaal en doeltaal gaan mee naar de AI.
    const call = fakeCalls.find((f) => f.task === "translate");
    assert.match(call.data.source_language, /^nl/);
    assert.match(call.data.target_language, /^fr/);
    assert.equal(call.purpose, "translate");
    // Kosten op de aanvrager.
    const usage = await pool.query(`SELECT COUNT(*)::int AS n FROM ai_usage WHERE user_id = $1 AND purpose = 'translate'`, [reader.id]);
    assert.ok(usage.rows[0].n >= 2);

    // Iedereen die het deck kan lezen ziet de vertaling (sync: c.*).
    const sync = await request(app).get(`/v2/cards?deck_id=${deck.id}`).set(auth(owner));
    assert.equal(sync.status, 200);
    assert.ok(sync.body.every((x) => x.translations?.fr));

    const again = await translate(editor, deck.id, "fr");
    assert.equal(again.status, 409);
    assert.equal(again.body.code, "translation_exists");
  });

  test("brontaal, onbekende taal, geen toegang, vertalen uit", async () => {
    const { deck } = await makeDeck({ cards: 1 });
    assert.equal((await translate(reader, deck.id, "nl")).body.code, "source_language");
    assert.equal((await translate(reader, deck.id, "xx")).status, 400);
    assert.equal((await translate(stranger, deck.id, "fr")).status, 404);
    await pool.query(`UPDATE decks SET translatable = false WHERE id = $1`, [deck.id]);
    assert.equal((await translate(reader, deck.id, "fr")).body.code, "not_translatable");
  });

  test("tegoed te laag: 429 met de schatting, niets geclaimd", async () => {
    const { deck } = await makeDeck({ cards: 2 });
    const old = process.env.AI_DAILY_CAP_USD_AI_AUTHORING;
    process.env.AI_DAILY_CAP_USD_AI_AUTHORING = "0.0000001";
    try {
      const est = await request(app).post("/v2/translations/estimate").set(auth(reader))
        .send({ deck_id: deck.id, languages: ["de"] });
      assert.equal(est.status, 200);
      assert.ok(est.body.estimate_usd > 0);
      assert.equal(est.body.affordable, false);
      const res = await translate(reader, deck.id, "de");
      assert.equal(res.status, 429);
      assert.equal(res.body.code, "ai_daily_cap_reached");
      assert.ok(res.body.estimate_usd > 0);
      assert.equal((await deckRow(deck.id)).translations, null);
    } finally {
      if (old === undefined) delete process.env.AI_DAILY_CAP_USD_AI_AUTHORING;
      else process.env.AI_DAILY_CAP_USD_AI_AUTHORING = old;
    }
  });
});

describe("bronkaart aangepast", () => {
  test("tekst anders → vertalingen verouderd (Nee, 057); spraak → ongemoeid", async () => {
    const { deck, cards } = await makeDeck({ cards: 2 });
    await translate(reader, deck.id, "fr");
    await translate(reader, deck.id, "de");

    const speech = await request(app).put(`/v2/cards/${cards[1].id}`).set(auth(editor))
      .send({ speech: { answer_languages: ["nl"] } });
    assert.equal(speech.status, 200, JSON.stringify(speech.body));
    assert.ok(speech.body.translations.fr, "spraak raakt de vertaling niet");

    const res = await request(app).put(`/v2/cards/${cards[0].id}`).set(auth(editor))
      .send({ question: "Nieuwe vraag" });
    assert.equal(res.status, 200);
    assert.equal(res.body.translations.fr.stale, true);
    assert.equal(res.body.translations.de.stale, true);
    assert.match(res.body.translations.fr.question, /Vraag 0/, "de oude vertaling blijft staan");

    const check = await request(app).put(`/v2/cards/${cards[1].id}`).set(auth(editor))
      .send({ answer_check: { accepted: ["iets"] } });
    assert.equal(check.body.translations.fr.stale, true, "controle is ook tekst");

    const overview = await request(app).get(`/v2/translations/decks/${deck.id}`).set(auth(reader));
    assert.equal(overview.status, 200);
    const fr = overview.body.languages.find((l) => l.language === "fr");
    assert.equal(fr.missing, 0);
    assert.equal(fr.stale, 2);
  });

  test("Ja: de schrijver laat de kaart opnieuw vertalen in alle talen; een lezer mag dat niet", async () => {
    const { deck, cards } = await makeDeck({ cards: 2 });
    await translate(reader, deck.id, "fr");
    await translate(reader, deck.id, "de");
    await request(app).put(`/v2/cards/${cards[0].id}`).set(auth(editor)).send({ answer: "Ander antwoord" });

    const denied = await request(app).post("/v2/translations/cards").set(auth(reader))
      .send({ deck_id: deck.id, card_ids: [cards[0].id] });
    assert.equal(denied.status, 403);

    resetFake();
    const res = await request(app).post("/v2/translations/cards").set(auth(editor))
      .send({ deck_id: deck.id, card_ids: [cards[0].id] });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    await waitForJob(res.body.job.id);
    const c = await cardRow(cards[0].id);
    assert.equal(c.translations.fr.answer, "[fr] Ander antwoord");
    assert.equal(c.translations.de.answer, "[de] Ander antwoord");
    assert.equal(c.translations.fr.stale, undefined, "opnieuw vertaald = niet meer verouderd");
    // Alleen deze kaart, en de decktekst niet opnieuw.
    const asked = fakeCalls.filter((f) => f.task === "translate").flatMap((f) => f.data.cards);
    assert.equal(asked.length, 2);
    assert.equal(fakeCalls.filter((f) => f.task === "translate_deck").length, 0);
    const usage = await pool.query(`SELECT COUNT(*)::int AS n FROM ai_usage WHERE user_id = $1 AND purpose = 'translate'`, [editor.id]);
    assert.ok(usage.rows[0].n >= 2, "op het tegoed van de schrijver");
  });

  test("Ja overschrijft ook een nagekeken vertaling", async () => {
    const { deck, cards } = await makeDeck({ cards: 1 });
    await translate(reader, deck.id, "fr");
    await request(app).put(`/v2/translations/cards/${cards[0].id}/fr`).set(auth(editor))
      .send({ question: "Question 0", answer: "Réponse 0" });
    await request(app).put(`/v2/cards/${cards[0].id}`).set(auth(editor)).send({ answer: "Nieuw" });
    const res = await request(app).post("/v2/translations/cards").set(auth(editor))
      .send({ deck_id: deck.id, card_ids: [cards[0].id] });
    await waitForJob(res.body.job.id);
    const c = await cardRow(cards[0].id);
    assert.equal(c.translations.fr.source, "ai");
    assert.equal(c.translations.fr.answer, "[fr] Nieuw");
  });

  test("bijwerken door een volger: alleen ontbrekende en verouderde kaarten, eigen tegoed", async () => {
    const { deck, cards } = await makeDeck({ cards: 3 });
    await translate(owner, deck.id, "fr");
    await request(app).put(`/v2/cards/${cards[2].id}`).set(auth(owner)).send({ question: "Anders" });
    resetFake();
    const res = await request(app).post("/v2/translations/fill").set(auth(reader))
      .send({ deck_id: deck.id, language: "fr" });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    await waitForJob(res.body.job.id);
    const asked = fakeCalls.filter((f) => f.task === "translate").flatMap((f) => f.data.cards);
    assert.deepEqual(asked.map((c) => c.question), ["Anders"]);
    assert.equal((await cardRow(cards[2].id)).translations.fr.question, "[fr] Anders");
    // Niets meer te doen.
    const none = await request(app).post("/v2/translations/fill").set(auth(reader))
      .send({ deck_id: deck.id, language: "fr" });
    assert.equal(none.status, 200);
    assert.equal(none.body.job, null);
  });
});

describe("bewerken en verwijderen alleen met schrijfrecht", () => {
  test("schrijver bewerkt: nagekeken; lezer kan niet", async () => {
    const { deck, cards } = await makeDeck({ cards: 1 });
    await translate(reader, deck.id, "fr");
    const denied = await request(app).put(`/v2/translations/cards/${cards[0].id}/fr`).set(auth(reader))
      .send({ question: "X", answer: "Y" });
    assert.equal(denied.status, 404);
    const res = await request(app).put(`/v2/translations/cards/${cards[0].id}/fr`).set(auth(editor))
      .send({ question: "Question 0", answer: "Réponse 0", accepted: ["réponse zéro"] });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.translations.fr.source, "reviewed");
    assert.deepEqual(res.body.translations.fr.accepted, ["réponse zéro"]);
    // De brontekst blijft, de vertaling ook (geen tekstwijziging van de bron).
    assert.equal(res.body.question, "Vraag 0");

    const title = await request(app).put(`/v2/translations/decks/${deck.id}/fr`).set(auth(editor))
      .send({ title: "Oiseaux" });
    assert.equal(title.status, 200);
    assert.equal(title.body.translations.fr.title, "Oiseaux");
    assert.equal((await request(app).put(`/v2/translations/decks/${deck.id}/fr`).set(auth(reader))
      .send({ title: "Hack" })).status, 403);
  });

  test("taal verwijderen: weg bij deck en kaarten, keuzes terug naar de bron", async () => {
    const { deck, cards } = await makeDeck({ cards: 2 });
    await translate(reader, deck.id, "fr");
    await request(app).put(`/v2/translations/choice/${deck.id}`).set(auth(reader)).send({ language: "fr" });
    assert.equal((await request(app).delete(`/v2/translations/decks/${deck.id}/fr`).set(auth(reader))).status, 403);
    const res = await request(app).delete(`/v2/translations/decks/${deck.id}/fr`).set(auth(owner));
    assert.equal(res.status, 200);
    assert.equal((await deckRow(deck.id)).translations, null);
    assert.equal((await cardRow(cards[0].id)).translations, null);
    const d = await request(app).get(`/v2/decks/${deck.id}`).set(auth(reader));
    assert.equal(d.body.chosen_language, null);
  });
});

describe("taalkeuze", () => {
  test("per gebruiker; in de deckrij en de sync; alleen bestaande talen", async () => {
    const { deck } = await makeDeck({ cards: 1 });
    await translate(owner, deck.id, "fr");
    const since = (await pool.query(`SELECT NOW() - INTERVAL '1 second' AS t`)).rows[0].t;
    assert.equal((await request(app).put(`/v2/translations/choice/${deck.id}`).set(auth(reader))
      .send({ language: "de" })).status, 404);
    const res = await request(app).put(`/v2/translations/choice/${deck.id}`).set(auth(reader))
      .send({ language: "fr" });
    assert.equal(res.status, 200);
    assert.equal((await request(app).get(`/v2/decks/${deck.id}`).set(auth(reader))).body.chosen_language, "fr");
    assert.equal((await request(app).get(`/v2/decks/${deck.id}`).set(auth(owner))).body.chosen_language, null);
    const sync = await request(app).get(`/v2/sync/changes?since=${since.toISOString()}`).set(auth(reader));
    assert.equal(sync.status, 200);
    assert.equal(sync.body.decks.find((d) => d.id === deck.id)?.chosen_language, "fr");
    // De brontaal kiezen = geen keuze.
    const back = await request(app).put(`/v2/translations/choice/${deck.id}`).set(auth(reader))
      .send({ language: "nl" });
    assert.equal(back.body.chosen_language, null);
  });

  test("de AI-uitleg gebruikt de gekozen taal", async () => {
    const { deck } = await makeDeck({ cards: 1 });
    await translate(owner, deck.id, "en");
    await request(app).put(`/v2/translations/choice/${deck.id}`).set(auth(reader)).send({ language: "en" });
    const res = await request(app).post("/v2/ai/check-answer").set(auth(reader)).send({
      question: "Question", expected: "Answer", answer: "something else", deck_id: deck.id,
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.language, "en");
  });
});

describe("vertaalfout melden", () => {
  test("lezer meldt; alleen schrijvers zien het en lossen het op", async () => {
    const { deck, cards } = await makeDeck({ cards: 1 });
    await translate(owner, deck.id, "fr");
    const rep = await request(app).post("/v2/translations/report").set(auth(reader))
      .send({ card_id: cards[0].id, language: "fr", text: "Verkeerde vogel" });
    assert.equal(rep.status, 201);
    assert.equal((await request(app).post("/v2/translations/report").set(auth(stranger))
      .send({ card_id: cards[0].id, language: "fr" })).status, 404);
    const forReader = await request(app).get(`/v2/translations/decks/${deck.id}`).set(auth(reader));
    assert.deepEqual(forReader.body.reports, []);
    const forEditor = await request(app).get(`/v2/translations/decks/${deck.id}`).set(auth(editor));
    assert.equal(forEditor.body.reports.length, 1);
    assert.equal(forEditor.body.reports[0].text, "Verkeerde vogel");
    assert.equal((await request(app).post(`/v2/translations/reports/${rep.body.id}/resolve`).set(auth(reader))).status, 404);
    assert.equal((await request(app).post(`/v2/translations/reports/${rep.body.id}/resolve`).set(auth(editor))).status, 200);
  });
});

describe("kennistekst", () => {
  test("vertalen maakt een actuele kennistekst niet verouderd", async () => {
    const { deck } = await makeDeck({ cards: 2 });
    await pool.query(
      `INSERT INTO deck_knowledge (deck_id, content, based_on_cards_at, edited_by_user)
       VALUES ($1, 'kennis', (SELECT MAX(updated_at) FROM cards WHERE deck_id = $1), false)`,
      [deck.id]
    );
    await translate(owner, deck.id, "fr");
    const { rows } = await pool.query(
      `SELECT k.based_on_cards_at >= (SELECT MAX(updated_at) FROM cards WHERE deck_id = $1) AS fresh
       FROM deck_knowledge k WHERE k.deck_id = $1`,
      [deck.id]
    );
    assert.equal(rows[0].fresh, true);
  });
});

describe("deckinstellingen", () => {
  test("eigenaar zet vertalen uit; brontaal kan geen bestaande vertaling worden", async () => {
    const { deck } = await makeDeck({ cards: 1 });
    await translate(owner, deck.id, "fr");
    const off = await request(app).put(`/v2/decks/${deck.id}`).set(auth(owner)).send({ translatable: false });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    assert.equal(off.body.translatable, false);
    assert.equal((await translate(reader, deck.id, "de")).body.code, "not_translatable");
    const clash = await request(app).put(`/v2/decks/${deck.id}`).set(auth(owner)).send({ language: "fr" });
    assert.equal(clash.body.code, "language_is_translation");
  });
});

describe("tellers", () => {
  test("in een vertaling tellen ontbrekende kaarten niet mee", async () => {
    const { deck, cards } = await makeDeck({ cards: 3 });
    await translate(owner, deck.id, "fr");
    // Verouderd telt mee (wordt nog gevraagd), een nieuwe kaart zonder vertaling niet.
    await request(app).put(`/v2/cards/${cards[0].id}`).set(auth(owner)).send({ question: "Anders" });
    await createCardWith(deck.id, "Nieuw", "New");
    const count = async () => (await request(app).get("/v2/review/decks/summary").set(auth(reader)))
      .body.find((d) => d.id === deck.id);
    assert.equal(Number((await count()).total_count), 4);
    await request(app).put(`/v2/translations/choice/${deck.id}`).set(auth(reader)).send({ language: "fr" });
    const row = await count();
    assert.equal(Number(row.total_count), 3);
    assert.equal(row.chosen_language, "fr");
    assert.ok(row.translations.fr);
  });
});

describe("schatting voor losse teksten", () => {
  test("cards geeft een schatting per taal", async () => {
    const { deck } = await makeDeck({ cards: 1 });
    await translate(owner, deck.id, "fr");
    const res = await request(app).post("/v2/translations/estimate").set(auth(owner))
      .send({ deck_id: deck.id, cards: [{ question: "Hond", answer: "Dog" }] });
    assert.equal(res.status, 200);
    assert.equal(res.body.cards, 1);
    assert.ok(res.body.estimate_usd > 0);
    assert.deepEqual(res.body.languages, ["fr"]);
    const bad = await request(app).post("/v2/translations/estimate").set(auth(owner))
      .send({ deck_id: deck.id, cards: [{ question: 1 }] });
    assert.equal(bad.status, 400);
  });
});

describe("andere talen blijven staan", () => {
  test("antwoordtaal van het deck is niet de brontaal: antwoord blijft letterlijk", async () => {
    const { deck, cards } = await makeDeck({ cards: 2 });
    await pool.query(`UPDATE decks SET speech = '{"answer_languages":["sr"]}' WHERE id = $1`, [deck.id]);
    await pool.query(`UPDATE cards SET question = 'huis', answer = 'kuća', answer_check = '{"accepted":["kuca"]}' WHERE id = $1`, [cards[0].id]);
    await translate(owner, deck.id, "fr");
    const t = (await cardRow(cards[0].id)).translations.fr;
    assert.match(t.question, /huis$/);
    assert.notEqual(t.question, "huis");
    assert.equal(t.answer, "kuća");
    assert.deepEqual(t.accepted, ["kuca"]);
    const sent = fakeCalls.find((c) => c.task === "translate").data.cards[0];
    assert.equal(sent.keep_answer, true);
  });

  test("beide kanten in een andere taal en geen controlepunten: geen AI nodig", async () => {
    const { deck, cards } = await makeDeck({ cards: 1 });
    await pool.query(`UPDATE decks SET speech = '{"answer_languages":["sr"]}' WHERE id = $1`, [deck.id]);
    await pool.query(`UPDATE cards SET speech = '{"question_language":"sr"}' WHERE id = $1`, [cards[0].id]);
    await translate(owner, deck.id, "fr");
    const t = (await cardRow(cards[0].id)).translations.fr;
    assert.equal(t.question, "Vraag 0");
    assert.equal(t.answer, "Antwoord 0");
    assert.equal(fakeCalls.filter((c) => c.task === "translate").length, 0);
  });

  test("een taaltag die de AI verandert: die kaart blijft onvertaald", async () => {
    const { deck, cards } = await makeDeck({ cards: 2 });
    await pool.query(`UPDATE cards SET answer = 'wit is {sr:belo}' WHERE id = ANY($1::uuid[])`,
      [[cards[0].id, cards[1].id]]);
    setFakeHandler(({ task, data }) => task !== "translate" ? undefined : {
      cards: data.cards.map((c, i) => ({
        ref: c.ref, question: `q ${c.question}`,
        answer: i === 0 ? "blanc est {sr:blanc}" : `blanc est {sr:belo}`,
        accepted: [], notes: "",
      })),
    });
    await translate(owner, deck.id, "fr");
    const rows = await Promise.all(cards.map((c) => cardRow(c.id)));
    const texts = rows.map((r) => r.translations?.fr?.answer ?? null);
    assert.equal(texts.filter((x) => x === null).length, 1);
    assert.ok(texts.includes("blanc est {sr:belo}"));
  });
});

describe("batches", () => {
  test("een vastgelopen batch blijft onvertaald, de rest gaat door; voortgang weg na afloop", async () => {
    const { deck, cards } = await makeDeck({ cards: AI_LIMITS.TRANSLATE_CHUNK_CARDS + 2 });
    let calls = 0;
    setFakeHandler(({ task }) => {
      if (task === "translate" && ++calls === 1) throw new AiError("ai_failed", "vastgelopen");
      return undefined;
    });
    const res = await translate(owner, deck.id, "fr");
    assert.equal(res.status, 202);
    const rows = await Promise.all(cards.map((c) => cardRow(c.id)));
    const done = rows.filter((r) => r.translations?.fr).length;
    assert.equal(done, 2);
    const d = await deckRow(deck.id);
    assert.equal(d.translations.fr.status, "ready");
    assert.equal(d.translations.fr.progress, null);
    const job = (await pool.query(`SELECT status FROM ai_jobs WHERE id = $1`, [res.body.job.id])).rows[0];
    assert.equal(job.status, "done");
    const ov = await request(app).get(`/v2/translations/decks/${deck.id}`).set(auth(reader));
    assert.equal(ov.body.languages[0].missing, AI_LIMITS.TRANSLATE_CHUNK_CARDS);
    assert.equal(ov.body.languages[0].requested_by, undefined);
  });
});

describe("kaarten in één taal", () => {
  test("lezer haalt de kaarten van een taal op; onbekende taal 404", async () => {
    const { deck, cards } = await makeDeck({ cards: 2 });
    await translate(owner, deck.id, "fr");
    const res = await request(app).get(`/v2/translations/decks/${deck.id}/cards/fr`).set(auth(reader));
    assert.equal(res.status, 200);
    assert.equal(res.body.cards.length, 2);
    const one = res.body.cards.find((c) => c.id === cards[0].id);
    assert.equal(one.translation.question, "[fr] Vraag 0");
    assert.equal(res.body.can_edit, false);
    const none = await request(app).get(`/v2/translations/decks/${deck.id}/cards/de`).set(auth(reader));
    assert.equal(none.status, 404);
    const stranger_ = await request(app).get(`/v2/translations/decks/${deck.id}/cards/fr`).set(auth(stranger));
    assert.equal(stranger_.status, 404);
  });
});

describe("kaarten ophalen houdt de vertaling", () => {
  test("GET /review/deck geeft de vertaling in de gekozen taal mee, en alleen die", async () => {
    const { deck, cards } = await makeDeck({ cards: 1 });
    assert.equal((await translate(owner, deck.id, "fr")).status, 202);
    assert.equal((await translate(owner, deck.id, "de")).status, 202);
    const choose = await request(app).put(`/v2/translations/choice/${deck.id}`).set(auth(reader))
      .send({ language: "fr" });
    assert.equal(choose.status, 200);
    const res = await request(app).get(`/v2/review/deck/${deck.id}`).set(auth(reader));
    assert.equal(res.status, 200);
    const row = res.body.find((c) => c.id === cards[0].id);
    assert.deepEqual(Object.keys(row.translations), ["fr"]);
    assert.equal(row.translations.fr.question, "[fr] Vraag 0");
    // In de bron: geen vertalingen.
    const own = await request(app).get(`/v2/review/deck/${deck.id}`).set(auth(owner));
    assert.equal(own.body.find((c) => c.id === cards[0].id).translations, null);
  });
});
