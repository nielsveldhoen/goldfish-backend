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

  test("live mode: say_answer alleen het relevante deel, met taaltags, Servisch Cyrillisch", async () => {
    await pool.query(`UPDATE decks SET language = 'nl' WHERE id = $1`, [deck.id]);
    setFakeHandler(({ data }) => {
      assert.equal(data.say_language, "nl");
      return { verdict: "wrong", distance: "far", feedback: "Nee.", say_answer: "{sr:Ona je bila kod kuće.} {x" };
    });
    const res = await check(token, {
      deck_id: deck.id, question: "Zij was thuis.", answer: "top", spoken: true, say_language: "nl",
      expected: "Она је била код куће.\n\no-na je bie-la kod koe-tsje.\n\nOna betekent 'zij'.",
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.say_answer, "{sr:Она је била код куће.} \\{x");
    assert.match(fakeCalls.at(-1).input, /Read-aloud answer/);

    // Zonder say_language geen say_answer en geen extra regels.
    resetFake();
    const plain = await check(token, { deck_id: deck.id, question: "q", expected: "a", answer: "b", spoken: true });
    assert.equal(plain.body.say_answer, undefined);
    assert.doesNotMatch(fakeCalls.at(-1).input, /Read-aloud answer/);
    // Alleen met spoken en een geldige taal.
    assert.equal((await check(token, { deck_id: deck.id, question: "q", expected: "a", answer: "b", say_language: "nl" })).status, 400);
    assert.equal((await check(token, { deck_id: deck.id, question: "q", expected: "a", answer: "b", spoken: true, say_language: "xx" })).status, 400);
  });

  test("sayText: tags in de basistaal weg, ongeldig of leeg = null", async () => {
    const { sayText } = await import("../src/routes/answerCheck.js");
    assert.equal(sayText("Het is {nl:huis} en {sr:kuća}", "nl"), "Het is huis en {sr:кућа}");
    assert.equal(sayText("Dobro jutro", "sr"), "Добро јутро");
    assert.equal(sayText("  ", "nl"), null);
    assert.equal(sayText(undefined, "nl"), null);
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

  test("gesproken antwoord: spoken + alternatieven gaan mee; letterlijk alternatief = goed zonder AI", async () => {
    const res = await check(token, {
      deck_id: deck.id, question: "Ik kom uit de stad", expected: "Dolazim iz grada",
      answer: "Dozvolim iz grada", spoken: true, alternatives: ["Dozvolim iz grada", "Dolazi iz grada"],
    });
    assert.equal(res.status, 200);
    const call = fakeCalls.at(-1);
    assert.equal(call.data.spoken, true);
    // Het antwoord zelf staat niet nog eens bij de alternatieven.
    assert.deepEqual(call.data.alternatives, ["Dolazi iz grada"]);

    resetFake();
    const hit = await check(token, {
      deck_id: deck.id, question: "Ik kom uit de stad", expected: "Dolazim iz grada",
      answer: "Dozvolim iz grada", spoken: true, alternatives: ["dolazim iz grada"],
    });
    assert.equal(hit.body.verdict, "correct");
    assert.equal(hit.body.matched, true);
    assert.equal(fakeCalls.length, 0);

    // Niet gesproken: alternatieven tellen niet, en er gaat geen spoken mee.
    const typed = await check(token, {
      deck_id: deck.id, question: "q", expected: "huis", answer: "hui", alternatives: ["huis"],
    });
    assert.equal(typed.body.matched, false);
    assert.equal(fakeCalls.at(-1).data.spoken, undefined);

    for (const bad of [{ spoken: "ja" }, { spoken: true, alternatives: "x" }, { spoken: true, alternatives: Array(6).fill("x") }]) {
      const r = await check(token, { deck_id: deck.id, question: "q", expected: "a", answer: "b", ...bad });
      assert.equal(r.status, 400);
    }
  });

  test("afstand: een beetje fout of totaal anders", async () => {
    setFakeHandler(() => ({ verdict: "wrong", distance: "close", feedback: "bijna" }));
    const close = await check(token, { deck_id: deck.id, question: "q", expected: "Dolazim", answer: "Dolazi" });
    assert.equal(close.body.distance, "close");
    setFakeHandler(() => ({ verdict: "wrong", feedback: "x" }));
    const missing = await check(token, { deck_id: deck.id, question: "q", expected: "Dolazim", answer: "kuća" });
    assert.equal(missing.body.distance, "far");
    const empty = await check(token, { deck_id: deck.id, question: "q", expected: "a", answer: " " });
    assert.equal(empty.body.distance, "far");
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

describe("POST /ai/check-answer/chat", () => {
  const chat = (t, body) => request(app).post("/v2/ai/check-answer/chat").set(auth(t)).send(body);
  const base = () => ({
    deck_id: deck.id, question: "kuća", expected: "huis", answer: "een huis",
    verdict: "wrong", feedback: "Alleen het zelfstandig naamwoord.",
    messages: [{ role: "learner", text: "Waarom is dit fout?" }],
  });

  test("inloggen vereist", async () => {
    const res = await request(app).post("/v2/ai/check-answer/chat").send(base());
    assert.equal(res.status, 401);
    assert.equal(fakeCalls.length, 0);
  });

  test("entitlement ai_answer_check vereist", async () => {
    const res = await chat(freeToken, base());
    assert.equal(res.status, 403);
    assert.equal(res.body.entitlement, "ai_answer_check");
    assert.equal(fakeCalls.length, 0);
  });

  test("antwoord met de kaart, het oordeel en het gesprek; alleen verbruik opgeslagen", async () => {
    await pool.query(`UPDATE decks SET language = 'nl' WHERE id = $1`, [deck.id]);
    const before = await pool.query(
      `SELECT COUNT(*)::int AS n FROM ai_usage WHERE user_id = $1 AND purpose = 'answer_chat'`, [user.id]);
    setFakeHandler(({ task }) => (task === "answer_chat" ? { reply: "  Omdat de kaart alleen 'huis' vraagt.  " } : undefined));
    const res = await chat(token, {
      ...base(),
      language: "en",
      answer_check: { notes: "- alleen het zelfstandig naamwoord" },
      messages: [
        { role: "learner", text: "Waarom is dit fout?" },
        { role: "tutor", text: "Het lidwoord hoort er niet bij." },
        { role: "learner", text: "Geef een voorbeeld" },
      ],
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.reply, "Omdat de kaart alleen 'huis' vraagt.");
    assert.equal(res.body.language, "nl");
    assert.equal(res.body.cost.reference_model, "claude-haiku-5-5");
    assert.ok(res.body.cost.reference_usd > 0);
    assert.equal(res.body.cost.calls, 1);

    const call = fakeCalls.at(-1);
    assert.equal(call.purpose, "answer_chat");
    assert.equal(call.data.question, "kuća");
    assert.equal(call.data.expected, "huis");
    assert.equal(call.data.answer, "een huis");
    assert.equal(call.data.verdict, "wrong");
    assert.equal(call.data.feedback, "Alleen het zelfstandig naamwoord.");
    assert.equal(call.data.check_points, "- alleen het zelfstandig naamwoord");
    assert.equal(call.data.messages.length, 3);
    assert.equal(call.data.messages.at(-1).text, "Geef een voorbeeld");
    assert.match(call.input, /Schrijf je antwoord in het Nederlands/);

    const after = await pool.query(
      `SELECT COUNT(*)::int AS n, SUM(shadow_cost_usd)::float AS usd
       FROM ai_usage WHERE user_id = $1 AND purpose = 'answer_chat'`, [user.id]);
    assert.equal(after.rows[0].n, before.rows[0].n + 1);
    assert.ok(after.rows[0].usd >= 0);
  });

  test("zonder oordeel (#154): geen antwoord gegeven, of een ongecontroleerd antwoord", async () => {
    setFakeHandler(({ task }) => (task === "answer_chat" ? { reply: "Een ezelsbruggetje." } : undefined));
    const open = { ...base() };
    delete open.verdict;
    delete open.feedback;
    for (const answer of [undefined, null, "", "  "]) {
      const res = await chat(token, { ...open, answer });
      assert.equal(res.status, 200);
      assert.equal(res.body.reply, "Een ezelsbruggetje.");
      assert.ok(res.body.cost.reference_usd > 0);
      const { data } = fakeCalls.at(-1);
      assert.equal(data.no_answer, true);
      assert.equal(data.expected, "huis");
      for (const key of ["answer", "verdict", "feedback"]) assert.ok(!(key in data), key);
    }
    // Wel iets getypt, niet gecontroleerd; verdict null telt als geen oordeel.
    const res = await chat(token, { ...open, answer: "hut", verdict: null });
    assert.equal(res.status, 200);
    const { data } = fakeCalls.at(-1);
    assert.equal(data.answer, "hut");
    for (const key of ["no_answer", "verdict", "feedback"]) assert.ok(!(key in data), key);
    // Mét oordeel verandert er niets voor oude apps.
    await chat(token, base());
    assert.equal(fakeCalls.at(-1).data.verdict, "wrong");
    assert.ok(!("no_answer" in fakeCalls.at(-1).data));
    setFakeHandler(null);
  });

  test("validatie: velden, oordeel, berichten, deck", async () => {
    const bad = async (patch) => (await chat(token, { ...base(), ...patch })).status;
    assert.equal(await bad({ question: undefined }), 400);
    assert.equal(await bad({ expected: 5 }), 400);
    assert.equal(await bad({ verdict: "almost" }), 400);
    assert.equal(await bad({ verdict: "" }), 400);
    // Met een oordeel hoort een antwoord; zonder is het optioneel, niet vrij.
    assert.equal(await bad({ answer: undefined }), 400);
    assert.equal(await bad({ answer: "" }), 400);
    assert.equal(await bad({ verdict: undefined, answer: 5 }), 400);
    assert.equal(await bad({ verdict: undefined, answer: "x".repeat(4001) }), 400);
    assert.equal(await bad({ feedback: "x".repeat(4001) }), 400);
    assert.equal(await bad({ messages: [] }), 400);
    assert.equal(await bad({ messages: "hoi" }), 400);
    assert.equal(await bad({ messages: [{ role: "system", text: "hoi" }] }), 400);
    assert.equal(await bad({ messages: [{ role: "tutor", text: "hoi" }] }), 400);
    assert.equal(await bad({ messages: [{ role: "learner", text: "   " }] }), 400);
    assert.equal(await bad({ messages: [{ role: "learner", text: "x".repeat(2001) }] }), 400);
    const many = Array.from({ length: 21 }, (_, i) => ({ role: i % 2 ? "tutor" : "learner", text: "m" }));
    many[20] = { role: "learner", text: "laatste" };
    assert.equal(await bad({ messages: many }), 400);
    assert.equal(await bad({ answer_check: { x: 1 } }), 400);
    assert.equal(await bad({ deck_id: "x" }), 400);
    assert.equal(await bad({ model: "gpt" }), 400);
    // Een deck dat de gebruiker niet kan lezen: dezelfde 404 als de controle.
    const foreign = await createDeck(other.id, "Niet van jou");
    assert.equal(await bad({ deck_id: foreign.id }), 404);
    assert.equal(fakeCalls.length, 0);
  });

  test("leeg antwoord van de AI: 502", async () => {
    setFakeHandler(() => ({ reply: "   " }));
    const res = await chat(token, base());
    assert.equal(res.status, 502);
    assert.equal(res.body.code, "ai_bad_output");
  });

  test("dagcap bereikt: 429 zonder AI-call", async () => {
    await pool.query(
      `INSERT INTO ai_usage (user_id, purpose, provider, model, input_tokens, output_tokens, shadow_cost_usd, billed)
       VALUES ($1, 'answer_check', 'fake', 'fake', 0, 0, 100000, false)`, [user.id]);
    try {
      const res = await chat(token, base());
      assert.equal(res.status, 429);
      assert.equal(res.body.code, "ai_daily_cap_reached");
      assert.equal(fakeCalls.length, 0);
    } finally {
      await pool.query(`DELETE FROM ai_usage WHERE user_id = $1 AND shadow_cost_usd = 100000`, [user.id]);
    }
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

describe("POST /ai/suggest-description", () => {
  const suggest = (t, body) => request(app).post("/v2/ai/suggest-description").set(auth(t)).send(body);

  test("voorstel uit naam en kaarten, niets bewaard; alleen eigenaar met ai_authoring", async () => {
    assert.equal((await suggest(freeToken, { deck_id: deck.id })).status, 403);

    const own = (await pool.query(
      `INSERT INTO decks (user_id, title, language) VALUES ($1, 'Vogels', 'en') RETURNING id`, [user.id])).rows[0];
    try {
      for (let i = 0; i < 70; i++) {
        await pool.query(`INSERT INTO cards (deck_id, question, answer) VALUES ($1, $2, 'a')`, [own.id, `vraag ${i}`]);
      }
      let seen;
      setFakeHandler(({ task, data, input }) => {
        if (task !== "description_suggest") return undefined;
        seen = { data, input };
        return { description: "  Een deck over vogels.  " };
      });
      const res = await suggest(token, { deck_id: own.id, title: "Vogels van Europa", tags: ["natuur"] });
      assert.equal(res.status, 200);
      assert.equal(res.body.description, "Een deck over vogels.");
      // De nog niet opgeslagen naam uit het paneel, de steekproef en de decktaal.
      assert.equal(seen.data.title, "Vogels van Europa");
      assert.deepEqual(seen.data.tags, ["natuur"]);
      assert.equal(seen.data.card_count, 70);
      assert.equal(seen.data.cards.length, 60);
      assert.equal(seen.data.cards[0].question, "vraag 0");
      assert.match(seen.input, /Write the description in English/);
      assert.equal(fakeCalls.at(-1).purpose, "description_suggest");
      const { rows } = await pool.query(`SELECT description FROM decks WHERE id = $1`, [own.id]);
      assert.equal(rows[0].description, null);

      // Lege uitkomst → 502.
      setFakeHandler(({ task }) => (task === "description_suggest" ? { description: " " } : undefined));
      assert.equal((await suggest(token, { deck_id: own.id })).status, 502);

      // Een deck van een ander → 404.
      const foreign = await createDeck(other.id, "Niet van jou");
      assert.equal((await suggest(token, { deck_id: foreign.id })).status, 404);
    } finally {
      await pool.query(`DELETE FROM cards WHERE deck_id = $1`, [own.id]);
      await pool.query(`DELETE FROM decks WHERE id = $1`, [own.id]);
    }
  });
});

describe("POST /ai/suggest-tags", () => {
  const suggest = (t, body) => request(app).post("/v2/ai/suggest-tags").set(auth(t)).send(body);

  test("bestaande tags eerst, nieuwe erbij; gefilterd, niets bewaard", async () => {
    assert.equal((await suggest(freeToken, { deck_id: deck.id })).status, 403);

    const own = (await pool.query(
      `INSERT INTO decks (user_id, title, language, tags) VALUES ($1, 'Vogels', 'nl', '{natuur}') RETURNING id`,
      [user.id])).rows[0];
    try {
      await pool.query(`INSERT INTO cards (deck_id, question, answer) VALUES ($1, 'merel', 'zwart')`, [own.id]);
      let seen;
      setFakeHandler(({ task, data, input }) => {
        if (task !== "tag_suggest") return undefined;
        seen = { data, input };
        return {
          // "Natuur" staat er al op, "verzonnen" bestaat niet, "Dieren" komt
          // als nieuw binnen maar bestaat al.
          existing: ["biologie", "Natuur", "verzonnen", "biologie"],
          new: ["Dieren", "#vogels.", "zang", "een tag die veel te lang is om nog een tag te zijn hoor"],
        };
      });
      const res = await suggest(token, {
        deck_id: own.id,
        title: "Vogels van Europa",
        tags: ["natuur"],
        existing_tags: ["natuur", "biologie", "dieren", "talen"],
      });
      assert.equal(res.status, 200);
      assert.deepEqual(res.body.existing, ["biologie", "dieren"]);
      assert.deepEqual(res.body.new, ["vogels", "zang"]);
      // Wat het deck al heeft gaat niet als keuze mee.
      assert.deepEqual(seen.data.existing_tags, ["biologie", "dieren", "talen"]);
      assert.deepEqual(seen.data.current_tags, ["natuur"]);
      assert.equal(seen.data.title, "Vogels van Europa");
      assert.equal(seen.data.cards.length, 1);
      assert.match(seen.input, /Schrijf nieuwe tags in het Nederlands/);
      assert.equal(fakeCalls.at(-1).purpose, "tag_suggest");
      const { rows } = await pool.query(`SELECT tags FROM decks WHERE id = $1`, [own.id]);
      assert.deepEqual(rows[0].tags, ["natuur"]);

      // Niets bruikbaars → 502.
      setFakeHandler(({ task }) => (task === "tag_suggest" ? { existing: ["natuur"], new: [] } : undefined));
      assert.equal((await suggest(token, { deck_id: own.id })).status, 502);

      // Validatie.
      assert.equal((await suggest(token, { deck_id: own.id, existing_tags: "x" })).status, 400);
      assert.equal((await suggest(token, { deck_id: own.id, existing_tags: [1] })).status, 400);

      // Een deck van een ander dat je niet mag lezen → 404.
      const foreign = await createDeck(other.id, "Niet van jou");
      assert.equal((await suggest(token, { deck_id: foreign.id })).status, 404);
    } finally {
      await pool.query(`DELETE FROM cards WHERE deck_id = $1`, [own.id]);
      await pool.query(`DELETE FROM decks WHERE id = $1`, [own.id]);
    }
  });
});
