// AI-antwoordcontrole in een reviewsessie (POST /ai/check-answer) en
// bewaarde instructies (/ai/instructions). Draait met AI_PROVIDER=fake.
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import app from "../src/app.js";
import { pool } from "../src/db.js";
import { resetFake, setFakeHandler, fakeCalls } from "../src/ai/drivers/fake.js";
import {
  tokenFor, createUser, createDeck, grantProduct, cleanupUser, closePool,
} from "./helpers.js";

let user, token, free, freeToken, other, otherToken, deck, deck2;
const auth = (t) => ({ Authorization: `Bearer ${t}` });
const check = (t, body) => request(app).post("/v2/ai/check-answer").set(auth(t)).send(body);

before(async () => {
  user = await createUser();
  token = tokenFor(user.id);
  await grantProduct(user.id);
  free = await createUser();
  freeToken = tokenFor(free.id);
  other = await createUser();
  otherToken = tokenFor(other.id);
  deck = await createDeck(user.id, "Huis en tuin");
  deck2 = await createDeck(user.id, "Ander deck");
});

beforeEach(() => resetFake());

after(async () => {
  for (const u of [user, free, other]) await cleanupUser(u.id);
  await closePool();
});

describe("POST /ai/check-answer", () => {
  test("entitlement ai_answer_check vereist", async () => {
    const res = await check(freeToken, { deck_id: deck.id, question: "q", expected: "a", answer: "a" });
    assert.equal(res.status, 403);
    assert.equal(res.body.entitlement, "ai_answer_check");
  });

  test("oordeel, feedback in de decktaal, niets opgeslagen behalve verbruik", async () => {
    await pool.query(`UPDATE decks SET language = 'nl' WHERE id = $1`, [deck.id]);
    const res = await check(token, {
      deck_id: deck.id, question: "kuća", expected: "huis", answer: "een huis", language: "en",
      answer_check: { notes: "- alleen het zelfstandig naamwoord" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.verdict, "wrong");
    assert.equal(res.body.matched, false);
    assert.equal(res.body.language, "nl");
    assert.equal(fakeCalls.at(-1).data.check_points, "- alleen het zelfstandig naamwoord");
    // Wat het via de Claude-API met Haiku gekost zou hebben.
    assert.equal(res.body.cost.reference_model, "claude-haiku-5-5");
    assert.ok(res.body.cost.reference_usd > 0);
    assert.ok(res.body.cost.input_tokens > 0);
    assert.equal(res.body.cost.calls, 1);
    const call = fakeCalls.at(-1);
    assert.equal(call.purpose, "answer_check");
    assert.match(call.input, /Schrijf de feedback in het Nederlands/);
    const usage = await pool.query(`SELECT purpose FROM ai_usage WHERE user_id = $1`, [user.id]);
    assert.deepEqual(usage.rows.map((r) => r.purpose), ["answer_check"]);
  });

  test("leeg antwoord zonder AI-call; validatie", async () => {
    const empty = await check(token, { deck_id: deck.id, question: "q", expected: "a", answer: "  " });
    assert.equal(empty.status, 200);
    assert.equal(empty.body.verdict, "wrong");
    assert.equal(fakeCalls.length, 0);
    assert.equal((await check(token, { deck_id: deck.id, question: "q", answer: "a" })).status, 400);
    assert.equal((await check(token, { question: "q", expected: "a", answer: "a", deck_id: "x" })).status, 400);
    assert.equal((await check(token, { deck_id: deck.id, question: "q", expected: "a", answer: "a", model: "gpt" })).status, 400);
    // Zonder deck geen taal: deck_id is verplicht, en het deck moet leesbaar zijn.
    assert.equal((await check(token, { question: "q", expected: "a", answer: "b" })).status, 400);
    const foreign = await createDeck(other.id, "Niet van jou");
    assert.equal((await check(token, { deck_id: foreign.id, question: "q", expected: "a", answer: "b" })).status, 404);
    assert.equal(fakeCalls.length, 0);
  });

  test("goed volgens de kaart (na normaliseren) of een goed antwoord: geen AI-call", async () => {
    const same = await check(token, { deck_id: deck.id, question: "q", expected: "De hond.", answer: "de  hond" });
    assert.equal(same.body.verdict, "correct");
    assert.equal(same.body.matched, true);
    assert.equal(same.body.cost, null);
    const alt = await check(token, {
      deck_id: deck.id, question: "q", expected: "de hond", answer: "Één HOND",
      answer_check: { accepted: ["een hond"], ignore: { accents: true } },
    });
    assert.equal(alt.body.matched, true);
    // Hoofdletters tellen als de kaart dat zegt.
    const strict = await check(token, {
      deck_id: deck.id, question: "q", expected: "Berlijn", answer: "berlijn", answer_check: { ignore: { case: false } },
    });
    assert.equal(strict.body.matched, false);
    assert.equal(fakeCalls.length, 1);
    assert.equal((await check(token, { deck_id: deck.id, question: "q", expected: "a", answer: "b", answer_check: { x: 1 } })).status, 400);
  });

  test("half goed bestaat niet: alleen correct of wrong", async () => {
    setFakeHandler(() => ({ verdict: "almost", feedback: "" }));
    const res = await check(token, { deck_id: deck.id, question: "q", expected: "a", answer: "b" });
    assert.equal(res.status, 502);
  });

  test("feedback in de taal van het deck; deck zonder taal: app-taal; geen controle achteraf", async () => {
    await pool.query(`UPDATE decks SET language = 'es' WHERE id = $1`, [deck.id]);
    const body = { deck_id: deck.id, question: "hond", expected: "el perro", answer: "perro", language: "en" };

    // De decktaal gaat voor de app-taal; wat het model schrijft wordt niet
    // nagekeken (één call, de feedback blijft staan).
    resetFake();
    setFakeHandler(({ task }) => (task !== "answer_check" ? undefined
      : { language: "es", verdict: "wrong", feedback: "Bijna: het lidwoord ontbreekt." }));
    const res = await check(token, body);
    assert.equal(res.status, 200);
    assert.equal(res.body.language, "es");
    assert.equal(res.body.feedback, "Bijna: het lidwoord ontbreekt.");
    assert.equal(res.body.cost.calls, 1);
    assert.equal(fakeCalls.length, 1);
    assert.match(fakeCalls.at(-1).input, /en español/);

    // Deck zonder taal: de meegestuurde taal van de app.
    await pool.query(`UPDATE decks SET language = NULL WHERE id = $1`, [deck.id]);
    const bare = await check(token, body);
    assert.equal(bare.body.language, "en");
    setFakeHandler(null);
    await pool.query(`UPDATE decks SET language = 'nl' WHERE id = $1`, [deck.id]);
  });

  test("onbruikbaar oordeel: 502", async () => {
    setFakeHandler(() => ({ verdict: "misschien", feedback: "" }));
    const res = await check(token, { deck_id: deck.id, question: "q", expected: "a", answer: "b" });
    assert.equal(res.status, 502);
  });
});

describe("POST /ai/suggest-check", () => {
  const suggest = (t, body) => request(app).post("/v2/ai/suggest-check").set(auth(t)).send(body);

  test("voorstel zonder iets op te slaan; entitlement ai_authoring", async () => {
    assert.equal((await suggest(freeToken, { question: "q", answer: "a" })).status, 403);
    setFakeHandler(({ task }) => (task === "check_suggest"
      ? { notes: "- noemt de hoofdstad", accepted: ["Berlin", "berlijn", "  "] } : undefined));
    const res = await suggest(token, { question: "Hoofdstad van Duitsland?", answer: "Berlijn", deck_id: deck.id });
    assert.equal(res.status, 200);
    assert.equal(res.body.notes, "- noemt de hoofdstad");
    // De eigen achterkant (ook anders geschreven) en lege regels vallen weg.
    assert.deepEqual(res.body.accepted, ["Berlin"]);
    assert.equal(fakeCalls.at(-1).purpose, "check_suggest");
    assert.equal((await suggest(token, { question: "q", answer: " " })).status, 400);
  });
});

describe("PUT /cards/:id answer_check", () => {
  test("bewaren, opschonen, behouden en wissen", async () => {
    const card = (await pool.query(
      `INSERT INTO cards (deck_id, question, answer) VALUES ($1, 'q', 'a') RETURNING id`, [deck.id])).rows[0];
    const put = (body) => request(app).put(`/v2/cards/${card.id}`).set(auth(token)).send(body);

    const saved = await put({ answer_check: { notes: " let op ", accepted: ["x", "x", " "], ignore: { accents: true } } });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body.answer_check, {
      notes: "let op", accepted: ["x"],
      ignore: { case: true, spaces: true, newlines: true, punctuation: true, accents: true },
    });
    // Zonder answer_check in de body blijft hij staan.
    assert.ok((await put({ question: "q2" })).body.answer_check);
    // null of een lege controle wist hem.
    assert.equal((await put({ answer_check: { notes: "" } })).body.answer_check, null);
    assert.equal((await put({ answer_check: { ignore: { case: "ja" } } })).status, 400);
  });
});

describe("/ai/instructions", () => {
  const list = (t, q) => request(app).get("/v2/ai/instructions").query(q).set(auth(t));
  const save = (t, body) => request(app).post("/v2/ai/instructions").set(auth(t)).send(body);

  test("niets bewaard tot de gebruiker bewaart; recent komt uit eerdere opdrachten", async () => {
    await pool.query(
      `INSERT INTO ai_jobs (user_id, deck_id, kind, prompt, card_ids, status)
       VALUES ($1, $2, 'generate', 'Tien kaarten over tuinplanten', '{}', 'done')`,
      [user.id, deck.id]
    );
    const before = await list(token, { purpose: "generate", deck_ids: deck.id });
    assert.equal(before.status, 200);
    assert.deepEqual(before.body.saved, []);
    assert.deepEqual(before.body.recent, [{ text: "Tien kaarten over tuinplanten" }]);
    const count = await pool.query(`SELECT COUNT(*)::int AS n FROM ai_saved_instructions WHERE user_id = $1`, [user.id]);
    assert.equal(count.rows[0].n, 0);

    const saved = await save(token, { purpose: "generate", text: "Tien kaarten over tuinplanten", deck_ids: [deck.id] });
    assert.equal(saved.status, 201);
    const after = await list(token, { purpose: "generate", deck_ids: deck.id });
    assert.equal(after.body.saved.length, 1);
    // Wat bewaard is, staat niet nog eens onder recent.
    assert.deepEqual(after.body.recent, []);
    // Bij een ander deck niet, tenzij algemeen.
    assert.equal((await list(token, { purpose: "generate", deck_ids: deck2.id })).body.saved.length, 0);
  });

  test("zelfde tekst opnieuw bewaren voegt decks samen; aanpassen en weggooien", async () => {
    const a = await save(token, { purpose: "insight", text: "Vraag naar tijden.", deck_ids: [deck.id] });
    const b = await save(token, { purpose: "insight", text: "Vraag naar tijden.", deck_ids: [deck2.id] });
    assert.equal(a.body.id, b.body.id);
    assert.equal(b.body.deck_ids.length, 2);

    const patched = await request(app).patch(`/v2/ai/instructions/${a.body.id}`)
      .set(auth(token)).send({ text: "Vraag vooral naar tijden.", deck_ids: [] });
    assert.equal(patched.status, 200);
    assert.deepEqual(patched.body.deck_ids, []);

    // Van een ander: bestaat niet.
    assert.equal((await request(app).delete(`/v2/ai/instructions/${a.body.id}`).set(auth(otherToken))).status, 404);
    assert.equal((await request(app).delete(`/v2/ai/instructions/${a.body.id}`).set(auth(token))).status, 204);
  });

  test("recent voor inzicht: alleen het eigen sessiedeel", async () => {
    await pool.query(
      `INSERT INTO insight_sessions (user_id, deck_ids, instructions)
       VALUES ($1, $2::uuid[], $3)`,
      [user.id, [deck.id], 'For questions about the deck "X":\nregel\n\nFor this session:\nAlleen vertalen.']
    );
    const res = await list(token, { purpose: "insight", deck_ids: deck.id });
    assert.ok(res.body.recent.some((r) => r.text === "Alleen vertalen."));
  });

  test("validatie", async () => {
    assert.equal((await list(token, { purpose: "x" })).status, 400);
    assert.equal((await list(token, { purpose: "edit", deck_ids: "nope" })).status, 400);
    assert.equal((await save(token, { purpose: "edit", text: "  " })).status, 400);
  });
});
