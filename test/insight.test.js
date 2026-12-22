// Inzichtsessies (AI_PLAN.md §6): live gegenereerde vragen over een combinatie
// decks, AI-beoordeling van het vrije antwoord, en de inzichtscore.
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import app from "../src/app.js";
import { pool } from "../src/db.js";
import {
  insightPlan, insightScore, deckShares, deckInsight, coverageTarget, parseConnections, connectionPlan, decksInConnection,
  pickQuizDecks, shapeQuizQuestion, revisedScore,
} from "../src/routes/insight.js";
import { resetFake, setFakeHandler, fakeCalls } from "../src/ai/drivers/fake.js";
import {
  tokenFor, createUser, createDeck, createCardWith, grantProduct, cleanupUser, closePool,
} from "./helpers.js";

let user, token, free, freeToken, stranger;
let deckA, deckB, bare;

const auth = (t) => ({ Authorization: `Bearer ${t}` });
const start = (t, body) => request(app).post("/v2/insight/sessions").set(auth(t)).send(body);
const combined = (t, ids) =>
  request(app).get(`/v2/insight/combined?deck_ids=${ids.join(",")}`).set(auth(t));
const makeCombination = (t, body) =>
  request(app).post("/v2/insight/combination").set(auth(t)).send(body);
const editCombination = (t, body) =>
  request(app).put("/v2/insight/combination").set(auth(t)).send(body);
const answer = (t, id, text) =>
  request(app).post(`/v2/insight/questions/${id}/answer`).set(auth(t)).send({ answer: text });

async function withKnowledge(ownerId, title, content) {
  const deck = await createDeck(ownerId, title);
  await createCardWith(deck.id, "q", "a");
  await pool.query(
    `INSERT INTO deck_knowledge (deck_id, content, based_on_cards_at)
     VALUES ($1, $2, (SELECT MAX(updated_at) FROM cards WHERE deck_id = $1))`,
    [deck.id, content]
  );
  return deck;
}

before(async () => {
  user = await createUser();
  token = tokenFor(user.id);
  await grantProduct(user.id);
  free = await createUser();
  freeToken = tokenFor(free.id);
  stranger = await createUser();

  deckA = await withKnowledge(user.id, "Woorden", "kennis A");
  deckB = await withKnowledge(user.id, "Grammatica", "kennis B");
  bare = await createDeck(user.id, "Zonder tekst");
});

beforeEach(() => resetFake());

after(async () => {
  for (const u of [user, free, stranger]) await cleanupUser(u.id);
  await closePool();
});

describe("inzichtscore (formule)", () => {
  test("geen getal onder het minimum; recent weegt zwaarder", () => {
    assert.equal(insightScore([100, 100]), null);
    assert.equal(insightScore([50, 50, 50]), 50);
    assert.ok(insightScore([0, 0, 100]) > insightScore([100, 0, 0]));
  });

  test("naar aandeel: minimum in hele vragen; een klein aandeel weegt licht", () => {
    // 5 × 50% = 2,5 hele vragen: nog geen getal; 6 × 50% wel.
    assert.equal(insightScore(Array(5).fill({ score: 80, share: 0.5 })), null);
    assert.equal(insightScore(Array(6).fill({ score: 80, share: 0.5 })), 80);
    // Een nieuwe vraag die er maar voor 10% over ging, verschuift weinig.
    const base = [{ score: 90, share: 1 }, { score: 90, share: 1 }, { score: 90, share: 1 }];
    const small = insightScore([...base, { score: 0, share: 0.1 }]);
    const full = insightScore([...base, { score: 0, share: 1 }]);
    assert.ok(small > 80 && full < 70, `${small} ${full}`);
  });

  test("dekking: klein deck één inzichtsvraag per kaart, groot naar verhouding minder", () => {
    assert.equal(coverageTarget(0), 1);
    assert.equal(coverageTarget(4), 4);
    assert.equal(coverageTarget(10), 10);
    assert.equal(coverageTarget(200), 50);
    assert.ok(coverageTarget(50) > 20 && coverageTarget(50) < 30);
    assert.deepEqual(deckInsight([90, 90, 90], 200),
      { score: 5, quality: 90, coverage: 0.06, weight: 3 });
    assert.equal(deckInsight([90, 90], 10).score, null);
  });

  test("aandelen per deck uit de percentages van het model", () => {
    const refs = new Map([["d1", "A"], ["d2", "B"], ["d3", "C"]]);
    assert.deepEqual(deckShares(["A", "B"], [{ ref: "d1", percent: 70 }, { ref: "d2", percent: 30 }], refs),
      { A: 0.7, B: 0.3 });
    // Niets bruikbaars (onbekend deck, 0, onzin): gelijk verdeeld.
    assert.deepEqual(deckShares(["A", "B"], [{ ref: "d9", percent: 50 }, { ref: "d1", percent: 0 }], refs),
      { A: 0.5, B: 0.5 });
    assert.deepEqual(deckShares(["A"], undefined, refs), { A: 1 });
    // Een deck zonder percentage krijgt het gemiddelde van de rest.
    assert.deepEqual(deckShares(["A", "B", "C"], [{ ref: "d1", percent: 60 }, { ref: "d2", percent: 20 }], refs),
      { A: 0.5, B: 0.167, C: 0.333 });
  });
});

describe("POST /insight/sessions", () => {
  test("entitlement ai_insight vereist", async () => {
    const res = await start(freeToken, { deck_ids: [deckA.id] });
    assert.equal(res.status, 403);
    assert.equal(res.body.entitlement, "ai_insight");
  });

  test("validatie, onbekend deck, en ontbrekende kennistekst", async () => {
    assert.equal((await start(token, { deck_ids: [] })).status, 400);
    assert.equal((await start(token, { deck_ids: [deckA.id], count: 99 })).status, 400);
    const foreign = await createDeck(stranger.id);
    assert.equal((await start(token, { deck_ids: [foreign.id] })).status, 404);

    const res = await start(token, { deck_ids: [deckA.id, bare.id] });
    assert.equal(res.status, 409);
    assert.equal(res.body.code, "knowledge_missing");
    assert.deepEqual(res.body.deck_ids, [bare.id]);
    assert.equal(fakeCalls.length, 0);
  });

  test("genereert vragen over de combinatie; de rubric blijft op de server", async () => {
    const handler = ({ task, data }) => (task !== "insight_generate" ? undefined : {
      questions: [
        { question: "Verbind A en B", model_answer: "zo", criteria: ["noemt A", "noemt B"], deck_refs: ["d1", "d2"] },
        { question: "Alleen B", model_answer: "zus", criteria: ["noemt B"], deck_refs: ["d2", "d9"] },
        { question: "", model_answer: "leeg telt niet", criteria: [], deck_refs: [] },
      ].slice(0, data.count + 1),
    });
    setFakeHandler(handler);

    // Zonder combinatietekst geen sessie over meerdere decks.
    const none = await start(token, { deck_ids: [deckA.id, deckB.id], count: 2 });
    assert.equal(none.status, 409);
    assert.equal(none.body.code, "combination_missing");
    assert.equal(fakeCalls.length, 0);

    // Een combinatie zonder verbindingen: dan om de beurt per deck.
    const noLinks = await editCombination(token, {
      deck_ids: [deckA.id, deckB.id], content: "## Rollen\n- x\n## Verbindingen\n-\n## Leemtes\n- alles",
    });
    assert.equal(noLinks.status, 200);
    assert.deepEqual(noLinks.body.connections, []);

    const res = await start(token, { deck_ids: [deckA.id, deckB.id], count: 2 });
    assert.equal(res.status, 201);
    assert.equal(res.body.questions.length, 2);
    assert.deepEqual(res.body.stale_deck_ids, []);
    const [q1, q2] = res.body.questions;
    assert.equal(q1.model_answer, undefined);
    assert.equal(q1.criteria, undefined);
    // Het plan geeft elk deck één van de twee vragen; dat deck staat vooraan.
    const plan = fakeCalls[0].data.plan;
    assert.deepEqual(plan.map((p) => p.question), [1, 2]);
    assert.deepEqual(plan.map((p) => p.focus).sort(), ["d1", "d2"]);
    const byRef = { d1: deckA.id, d2: deckB.id };
    assert.deepEqual(q1.deck_ids, [...new Set([byRef[plan[0].focus], deckA.id, deckB.id])]);
    // Onbekende verwijzing valt weg.
    assert.deepEqual(q2.deck_ids, [...new Set([byRef[plan[1].focus], deckB.id])]);

    // De vragen komen uit de kennisteksten aan elkaar, elk onder zijn titel.
    const [call] = fakeCalls;
    assert.equal(fakeCalls.length, 1);
    assert.equal(call.task, "insight_generate");
    assert.equal(call.data.knowledge, "# Woorden\n\nkennis A\n\n# Grammatica\n\nkennis B");
    assert.deepEqual(call.data.decks, [
      { ref: "d1", title: "Woorden" }, { ref: "d2", title: "Grammatica" },
    ]);
    assert.deepEqual(call.data.previous_questions, []);

    // Een tweede sessie over dezelfde combinatie (andere volgorde) gebruikt
    // dezelfde tekst en krijgt de eerdere vragen mee.
    await start(token, { deck_ids: [deckB.id, deckA.id], count: 1 });
    assert.equal(fakeCalls.length, 2);
    assert.deepEqual(fakeCalls[1].data.previous_questions.sort(), ["Alleen B", "Verbind A en B"]);

    // Hervatten: de sessie is terug te lezen, nog steeds zonder rubric.
    const again = await request(app).get(`/v2/insight/sessions/${res.body.session.id}`).set(auth(token));
    assert.equal(again.body.questions.length, 2);
    assert.equal(again.body.questions[0].model_answer, undefined);
  });

  test("Spaanse lesstof maakt de vragen niet Spaans: decktaal, anders app-taal", async () => {
    const spanish = await withKnowledge(user.id, "Spaans",
      "el perro es de la casa y el gato no es de la casa que tiene un jardín con los árboles");

    await start(token, { deck_ids: [spanish.id], count: 1, language: "nl" });
    assert.match(fakeCalls.at(-1).input, /in het Nederlands/);

    await pool.query(`UPDATE decks SET language = 'en' WHERE id = $1`, [spanish.id]);
    await start(token, { deck_ids: [spanish.id], count: 1, language: "nl" });
    assert.match(fakeCalls.at(-1).input, /in English/);
  });

  test("een verouderde kennistekst geeft een waarschuwing, geen blokkade", async () => {
    await createCardWith(deckA.id, "nieuw", "kaart");
    const res = await start(token, { deck_ids: [deckA.id], count: 1 });
    assert.equal(res.status, 201);
    assert.deepEqual(res.body.stale_deck_ids, [deckA.id]);
  });
});

describe("verdeling over de decks", () => {
  test("om en om; elk deck evenveel, hooguit één verschil", () => {
    assert.deepEqual(insightPlan(5, 2, 0), ["d1", "d2", "d1", "d2", "d1"]);
    assert.deepEqual(insightPlan(5, 2, 1), ["d2", "d1", "d2", "d1", "d2"]);
    assert.deepEqual(insightPlan(4, 3, 2), ["d3", "d1", "d2", "d3"]);
    for (let k = 0; k < 50; k++) {
      const counts = {};
      for (const ref of insightPlan(7, 3)) counts[ref] = (counts[ref] ?? 0) + 1;
      const v = Object.values(counts);
      assert.equal(v.length, 3);
      assert.ok(Math.max(...v) - Math.min(...v) <= 1);
    }
  });

  test("één deck: geen plan", async () => {
    await start(token, { deck_ids: [deckA.id], count: 2 });
    assert.equal(fakeCalls.at(-1).data.plan, undefined);
  });
});

describe("samengevoegde kennistekst", () => {
  test("de kennisteksten aan elkaar, volledig; verouderd met nieuwe kaarten", async () => {
    const one = await withKnowledge(user.id, "Werkwoorden", "kennis W");
    const two = await withKnowledge(user.id, "Woorden", "kennis V");
    const ids = [one.id, two.id];

    const res = await combined(token, ids);
    assert.equal(res.status, 200);
    assert.equal(res.body.content, "# Werkwoorden\n\nkennis W\n\n# Woorden\n\nkennis V");
    assert.equal(res.body.stale, false);
    assert.equal(fakeCalls.length, 0); // geen AI

    // Volgt de deckteksten vanzelf.
    await pool.query(`UPDATE deck_knowledge SET content = 'kennis W2' WHERE deck_id = $1`, [one.id]);
    assert.match((await combined(token, ids)).body.content, /kennis W2/);
    await createCardWith(two.id, "nieuw", "kaart");
    assert.equal((await combined(token, ids)).body.stale, true);
  });

  test("validatie, toegang en ontbrekende kennistekst", async () => {
    assert.equal((await combined(token, [deckA.id])).status, 400);
    const missing = await combined(token, [deckA.id, bare.id]);
    assert.equal(missing.status, 409);
    assert.equal(missing.body.code, "knowledge_missing");
    const strangerToken = tokenFor(stranger.id);
    assert.equal((await combined(strangerToken, [deckA.id, deckB.id])).status, 404);
  });
});

describe("combinatietekst", () => {
  test("verbindingen lezen uit de tekst", () => {
    const text = [
      "## Rollen", "- Woorden: woordenschat",
      "## Verbindingen",
      "- Woorden + Werkwoorden: werkwoord vervoegen. Bijv.: ja čitam",
      "* Woorden + Werkwoorden: zin herkennen",
      "  - ingesprongen telt ook",
      "- —",
      "geen opsommingsteken: telt niet",
      "## Leemtes", "- geen naamvallen",
    ].join("\n");
    assert.deepEqual(parseConnections(text), [
      "Woorden + Werkwoorden: werkwoord vervoegen. Bijv.: ja čitam",
      "Woorden + Werkwoorden: zin herkennen",
      "ingesprongen telt ook",
    ]);
    assert.deepEqual(parseConnections("## Verbindingen\n-"), []);
    assert.deepEqual(parseConnections(""), []);
    assert.deepEqual(
      decksInConnection("woorden + Werkwoorden: x", [{ id: 1, title: "Woorden" }, { id: 2, title: "Werkwoorden" }, { id: 3, title: "Data" }]),
      [1, 2]);
  });

  test("plan: steeds de minst gevraagde verbinding, ook over sessies heen", () => {
    const seq = [0.5, 0.1, 0.9, 0.3, 0.7, 0.2, 0.8];
    let i = 0;
    const rnd = () => seq[i++ % seq.length];
    // a al 2x, b 1x, c nooit gevraagd → eerst c, dan b, dan a/b/c gelijk op.
    const plan = connectionPlan(5, ["a", "b", "c"], new Map([["a", 2], ["b", 1]]), rnd);
    assert.equal(plan[0], "c");
    const counts = { a: 2, b: 1, c: 0 };
    for (const c of plan) counts[c]++;
    assert.ok(Math.max(...Object.values(counts)) - Math.min(...Object.values(counts)) <= 1);
    // Meer vragen dan verbindingen: elke verbinding komt aan de beurt.
    assert.deepEqual(new Set(connectionPlan(4, ["x", "y"])), new Set(["x", "y"]));
  });

  test("maken met ideeën, per gebruiker opgeslagen; bijwerken krijgt de vorige versie mee", async () => {
    const verbs = await withKnowledge(user.id, "Werkwoorden", "vervoegingen");
    const words = await withKnowledge(user.id, "Woorden", "woordenlijst");
    const ids = [words.id, verbs.id];

    assert.equal((await makeCombination(freeToken, { deck_ids: ids })).status, 403);
    assert.equal((await makeCombination(token, { deck_ids: [words.id] })).status, 400);
    assert.equal((await makeCombination(token, { deck_ids: [words.id, bare.id] })).status, 409);
    assert.equal((await makeCombination(token, { deck_ids: ids, ideas: "x".repeat(4001) })).status, 400);
    assert.equal(fakeCalls.length, 0);

    const ideas = "Ik kan geen cyrillisch typen, wel lezen.";
    const res = await makeCombination(token, { deck_ids: ids, ideas });
    assert.equal(res.status, 201);
    assert.equal(res.body.ideas, ideas);
    assert.equal(res.body.edited_by_user, false);
    assert.equal(res.body.stale, false);
    assert.equal(res.body.connections.length, 2);
    assert.deepEqual(res.body.deck_ids, [...ids].sort());

    const [call] = fakeCalls;
    assert.equal(call.task, "insight_combine");
    assert.equal(call.purpose, "insight_combine");
    assert.deepEqual(call.data.decks.map((d) => d.knowledge), ["woordenlijst", "vervoegingen"]);
    assert.equal(call.data.current, undefined);
    assert.match(call.instruction, /geen cyrillisch typen/);

    // Andere volgorde = dezelfde combinatie; zonder ideeën blijven de oude.
    const again = await makeCombination(token, { deck_ids: [verbs.id, words.id] });
    assert.equal(again.body.ideas, ideas);
    assert.equal(fakeCalls[1].data.current, res.body.content);
    assert.match(fakeCalls[1].instruction, /geen cyrillisch typen/);

    // Leesbaar via /combined, naast de kennisteksten.
    const read = await combined(token, ids);
    assert.equal(read.body.combination.content, again.body.content);
    assert.match(read.body.content, /woordenlijst/);

    // Een gewijzigde kennistekst maakt de combinatie verouderd.
    await pool.query(`UPDATE deck_knowledge SET content = 'meer woorden' WHERE deck_id = $1`, [words.id]);
    assert.equal((await combined(token, ids)).body.combination.stale, true);

    // Met de hand bewerken: gratis, geldt weer als bij.
    const edited = await editCombination(token, {
      deck_ids: ids, content: "## Verbindingen\n- Woorden + Werkwoorden: eigen regel",
    });
    assert.equal(edited.status, 200);
    assert.equal(edited.body.edited_by_user, true);
    assert.equal(edited.body.stale, false);
    assert.deepEqual(edited.body.connections, ["Woorden + Werkwoorden: eigen regel"]);
    const ideasOnly = await editCombination(token, { deck_ids: ids, ideas: "" });
    assert.equal(ideasOnly.body.ideas, "");
    assert.equal(ideasOnly.body.content, edited.body.content);
    assert.equal((await editCombination(token, { deck_ids: ids })).status, 400);
    assert.equal((await editCombination(token, { deck_ids: ids, content: "" })).status, 400);
    assert.equal(fakeCalls.length, 2);

    // Een ander ziet hem niet: geen toegang tot de decks.
    assert.equal((await editCombination(tokenFor(stranger.id), { deck_ids: ids, ideas: "x" })).status, 404);
  });

  test("sessie: elke vraag test een verbinding; ideeën gaan mee naar het beoordelen", async () => {
    const verbs = await withKnowledge(user.id, "Glagoli", "vervoegingen");
    const words = await withKnowledge(user.id, "Reči", "woorden");
    const data = await withKnowledge(user.id, "Datums", "jaartallen");
    const ids = [words.id, verbs.id, data.id];
    const content = [
      "## Verbindingen",
      "- Reči + Glagoli: woord in een vervoegde zin. Bijv.: x",
      "- Glagoli + Datums: iets anders",
      "## Leemtes", "- geen naamvallen",
    ].join("\n");
    await editCombination(token, { deck_ids: ids, content, ideas: "Alleen Servisch → Nederlands voor woorden zonder vervoeging." });

    setFakeHandler(({ task, data: d }) => (task !== "insight_generate" ? undefined : {
      questions: d.plan.map((p, i) => ({
        question: `Vraag ${i + 1}`, model_answer: "m", criteria: ["c"], deck_refs: [],
      })),
    }));
    const res = await start(token, { deck_ids: ids, count: 3 });
    assert.equal(res.status, 201);
    assert.equal(res.body.combination_stale, false);
    const call = fakeCalls.at(-1);
    assert.equal(call.data.combination, content);
    assert.match(call.instruction, /Servisch → Nederlands/);
    const plan = call.data.plan.map((p) => p.connection);
    assert.equal(plan.length, 3);
    assert.ok(plan.every(Boolean));
    assert.ok(call.data.plan.every((p) => p.focus === undefined));
    // Twee verbindingen, drie vragen: beide komen aan bod.
    assert.equal(new Set(plan).size, 2);

    // De decks die de verbinding noemt; het model gaf er geen.
    const expected = {
      "Reči + Glagoli: woord in een vervoegde zin. Bijv.: x": [words.id, verbs.id].sort(),
      "Glagoli + Datums: iets anders": [verbs.id, data.id].sort(),
    };
    res.body.questions.forEach((q, i) => {
      assert.deepEqual([...q.deck_ids].sort(), expected[plan[i]]);
      assert.equal(q.connection, undefined); // pas na het antwoord
    });

    // De volgende sessie begint bij de minst gevraagde verbinding.
    const counts = {};
    for (const c of plan) counts[c] = (counts[c] ?? 0) + 1;
    const least = Object.keys(expected).find((c) => counts[c] === 1);
    await start(token, { deck_ids: [data.id, words.id, verbs.id], count: 1 });
    assert.equal(fakeCalls.at(-1).data.plan[0].connection, least);

    // Na het antwoord: de verbinding, en de ideeën bij het beoordelen.
    const answered = await answer(token, res.body.questions[0].id, "een lang genoeg antwoord hier");
    assert.equal(answered.body.connection, plan[0]);
    assert.match(fakeCalls.at(-1).instruction, /Servisch → Nederlands/);
  });
});

describe("POST /insight/questions/:id/answer", () => {
  test("AI beoordeelt; score, feedback en modelantwoord komen terug; één keer", async () => {
    const session = await start(token, { deck_ids: [deckB.id], count: 1 });
    const q = session.body.questions[0];

    setFakeHandler(({ task }) => (task === "insight_grade" ? { score: 140, feedback: "Goed, maar …" } : undefined));
    const res = await answer(token, q.id, "mijn antwoord");
    assert.equal(res.status, 200);
    assert.equal(res.body.score, 100); // afgekapt op 0–100
    assert.equal(res.body.feedback, "Goed, maar …");
    assert.equal(res.body.model_answer, "Modelantwoord 1");
    assert.deepEqual(res.body.criteria, ["noemt het kernbegrip"]);

    const grade = fakeCalls.find((c) => c.task === "insight_grade");
    assert.equal(grade.data.answer, "mijn antwoord");
    assert.equal(grade.data.model_answer, "Modelantwoord 1");

    const twice = await answer(token, q.id, "nog eens");
    assert.equal(twice.status, 409);
    assert.equal(twice.body.code, "already_answered");
  });

  test("een gekozen model maakt de vragen én beoordeelt de antwoorden", async () => {
    const bad = await start(token, { deck_ids: [deckB.id], count: 1, model: "iets-anders" });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, "model_not_allowed");

    // Sonnet/Opus/Fable zijn niet meer kiesbaar: alleen Haiku.
    assert.equal((await start(token, { deck_ids: [deckB.id], count: 1, model: "claude-fable-5-2" })).status, 400);
    const session = await start(token, { deck_ids: [deckB.id], count: 1, model: "claude-haiku-5-5" });
    assert.equal(session.status, 201);
    assert.equal(fakeCalls.at(-1).model, "claude-haiku-5-5");
    const res = await answer(token, session.body.questions[0].id, "mijn antwoord");
    assert.equal(res.status, 200);
    assert.equal(fakeCalls.at(-1).purpose, "insight_grade");
    assert.equal(fakeCalls.at(-1).model, "claude-haiku-5-5");
  });

  test("instructies van de decks en van de sessie gaan mee bij maken en beoordelen", async () => {
    const serbian = await withKnowledge(user.id, "Servisch", "kennis S");
    await pool.query(`UPDATE deck_knowledge SET insight_instructions = $2 WHERE deck_id = $1`,
      [serbian.id, "Gebruik cyrillisch in de vraag; vraag nooit om een cyrillisch antwoord."]);
    await editCombination(token, { deck_ids: [serbian.id, deckA.id], content: "## Verbindingen\n-" });

    const res = await start(token, {
      deck_ids: [serbian.id, deckA.id], count: 1, instructions: "Houd de vragen kort.", language: "nl",
    });
    assert.equal(res.status, 201);
    const gen = fakeCalls.at(-1);
    // De taal staat als laatste regel in het bericht, in die taal zelf, en
    // ligt vast in het uitvoerschema.
    assert.match(gen.input, /in het Nederlands\. .*"language" de waarde "nl"\.$/s);
    assert.ok(gen.input.indexOf("<data>") < gen.input.indexOf("<instruction>"));
    assert.match(gen.instruction, /"Servisch":\nGebruik cyrillisch/);
    assert.match(gen.instruction, /For this session:\nHoud de vragen kort\./);
    // Een deck zonder instructies voegt niets toe.
    assert.doesNotMatch(gen.instruction, /Woorden/);
    // De regel tegen voorzeggen staat in de systeemprompt.
    assert.match(gen.system, /must not give the answer away/);

    await answer(token, res.body.questions[0].id, "pas");
    const grade = fakeCalls.at(-1);
    assert.equal(grade.purpose, "insight_grade");
    assert.equal(grade.instruction, gen.instruction);
    assert.match(grade.input, /Schrijf de feedback in het Nederlands/);

    // Te lange sessie-instructies: 400.
    const long = await start(token, { deck_ids: [deckA.id], instructions: "x".repeat(4001) });
    assert.equal(long.status, 400);
  });

  test("één deck: decktaal; meerdere decks: app-taal; geen taalcontrole achteraf", async () => {
    const deck = await withKnowledge(user.id, "Taaldeck", "kennis T");
    const other = await withKnowledge(user.id, "Ander taaldeck", "kennis U");
    await pool.query(`UPDATE decks SET language = 'es' WHERE id = ANY($1::uuid[])`, [[deck.id, other.id]]);

    // Eén deck: de decktaal, ook als de app Engels is en het model in een
    // andere taal antwoordt (geen herkansing, geen fout).
    const english = {
      questions: [{
        language: "es",
        question: "Why is it that the plant does not grow when it is in the dark and what does this mean for the leaves?",
        model_answer: "x", criteria: ["it is about the light"], deck_refs: ["d1"],
      }],
    };
    let calls = 0;
    setFakeHandler(({ task }) => (task === "insight_generate" ? (++calls, english) : undefined));
    const one = await start(token, { deck_ids: [deck.id], count: 1, language: "en" });
    setFakeHandler(null);
    assert.equal(one.status, 201);
    assert.equal(calls, 1);
    assert.equal(one.body.session.language, "es");
    assert.match(fakeCalls.at(-1).input, /en español/);

    // Deck zonder taal: de app-taal.
    await pool.query(`UPDATE decks SET language = NULL WHERE id = $1`, [deck.id]);
    const bare = await start(token, { deck_ids: [deck.id], count: 1, language: "de" });
    assert.equal(bare.body.session.language, "de");

    // Meerdere decks: de app-taal, ook als de decks dezelfde taal hebben.
    await pool.query(`UPDATE decks SET language = 'es' WHERE id = $1`, [deck.id]);
    await editCombination(token, { deck_ids: [deck.id, other.id], content: "## Verbindingen\n-" });
    const both = await start(token, { deck_ids: [deck.id, other.id], count: 1, language: "en" });
    assert.equal(both.status, 201);
    assert.equal(both.body.session.language, "en");
    assert.match(fakeCalls.at(-1).input, /in English/);

    // Oude sessie zonder taal: beoordelen volgt dezelfde regel (hier één deck).
    const old = await start(token, { deck_ids: [deck.id], count: 1, language: "nl" });
    await pool.query(`UPDATE insight_sessions SET language = NULL WHERE id = $1`, [old.body.session.id]);
    await answer(token, old.body.questions[0].id, "mijn antwoord");
    assert.match(fakeCalls.at(-1).input, /en español/);
  });

  test("andermans vraag bestaat niet; leeg antwoord 400", async () => {
    const session = await start(token, { deck_ids: [deckB.id], count: 1 });
    const q = session.body.questions[0];
    await grantProduct(stranger.id);
    assert.equal((await answer(tokenFor(stranger.id), q.id, "x")).status, 404);
    assert.equal((await answer(token, q.id, "   ")).status, 400);
  });
});

describe("antwoordtaal per vraag", () => {
  test("één taal, vóór het antwoord zichtbaar; onbekend → sessietaal", async () => {
    setFakeHandler(({ task }) => task !== "insight_generate" ? undefined : {
      questions: [
        { question: "Vertaal {sr:x}", model_answer: "m", criteria: ["c"], deck_refs: ["d1"], answer_language: "sr-RS" },
        { question: "Leg uit", model_answer: "m", criteria: ["c"], deck_refs: ["d1"], answer_language: "klingon" },
      ],
    });
    const res = await start(token, { deck_ids: [deckA.id], count: 2, language: "nl" });
    assert.equal(res.status, 201);
    assert.deepEqual(res.body.questions.map((q) => q.answer_language), ["sr", res.body.session.language]);
    assert.equal(res.body.questions[0].model_answer, undefined);
  });
});

describe("vergeten taaltags in een ander schrift", () => {
  test("Cyrillisch in vraag en feedback wordt alsnog getagd met de studietaal", async () => {
    setFakeHandler(({ task }) => {
      if (task === "insight_generate") {
        return { questions: [{ question: "Vertaal: Ми смо уморне.", model_answer: "m", criteria: ["c"], deck_refs: ["d1"], answer_language: "nl" },
          { question: "Vertaal naar het Servisch", model_answer: "m", criteria: ["c"], deck_refs: ["d1"], answer_language: "sr" }] };
      }
      if (task === "insight_grade") return { score: 100, feedback: "Goed: {sr:Nismo tamo.} (Нисмо тамо)." };
      return undefined;
    });
    const res = await start(token, { deck_ids: [deckA.id], count: 2, language: "nl" });
    assert.equal(res.body.questions[0].question, "Vertaal: {sr:Ми смо уморне.}");
    const graded = await answer(token, res.body.questions[0].id, "Wij zijn moe");
    assert.equal(graded.body.feedback, "Goed: {sr:Nismo tamo.} ({sr:Нисмо тамо}).");
  });
});

describe("vergeten taaltags in Latijns schrift", () => {
  test("woorden uit modelantwoord en antwoord krijgen in de feedback alsnog hun tag", async () => {
    setFakeHandler(({ task }) => {
      if (task === "insight_generate") {
        return { questions: [{ question: 'Vertaal naar het Servisch: "Ik moet vandaag daar zijn."',
          model_answer: "Moram da budem tamo danas.", criteria: ["c"], deck_refs: ["d1"], answer_language: "sr" }] };
      }
      if (task === "insight_grade") {
        return { score: 100, feedback: 'Goed: "moram" voor "moet", sutra vi ste ovde, en tamo voor "daar". Dan klopt het.' };
      }
      return undefined;
    });
    const res = await start(token, { deck_ids: [deckA.id], count: 1, language: "nl" });
    const graded = await answer(token, res.body.questions[0].id, "Сутра ви сте овде");
    assert.equal(graded.body.feedback,
      'Goed: "{sr:moram}" voor "moet", {sr:sutra vi ste ovde}, en {sr:tamo} voor "daar". Dan klopt het.');
  });
});

describe("POST /insight/questions/:id/answer (gesproken)", () => {
  test("lezingen in andere talen gaan mee naar het beoordelen; onzin 400", async () => {
    setFakeHandler(({ task, data }) => {
      if (task === "insight_generate") {
        return { questions: [{ question: "Hoe zeg je wit?", model_answer: "bel", criteria: ["bel"], deck_refs: ["d1"] }] };
      }
      if (task === "insight_grade") return { score: 100, feedback: `ok ${JSON.stringify(data.spoken ?? null)}` };
      return undefined;
    });
    const session = await start(token, { deck_ids: [deckA.id], count: 1 });
    const id = session.body.questions[0].id;
    const post = (body) => request(app).post(`/v2/insight/questions/${id}/answer`).set(auth(token)).send(body);

    assert.equal((await post({ answer: "bel", spoken: "x" })).status, 400);
    assert.equal((await post({ answer: "bel", spoken: [{ text: "bel" }] })).status, 400);
    assert.equal((await post({ answer: "bel", spoken: Array(5).fill({ language: "sr", text: "b" }) })).status, 400);

    const res = await post({ answer: "bel", spoken: [{ language: "sr", text: "бел", extra: 1 }] });
    assert.equal(res.status, 200);
    const grade = fakeCalls.find((c) => c.task === "insight_grade");
    assert.deepEqual(grade.data.spoken, [{ language: "sr", text: "бел" }]);
    assert.equal(grade.data.answer, "bel");
  });
});

describe("POST /insight/questions/:id/chat", () => {
  const chat = (t, id, messages) =>
    request(app).post(`/v2/insight/questions/${id}/chat`).set(auth(t)).send({ messages });

  test("pas na het antwoord; het gesprek en de beoordeling gaan mee; score blijft", async () => {
    const session = await start(token, { deck_ids: [deckB.id], count: 1, language: "nl" });
    const q = session.body.questions[0];

    const early = await chat(token, q.id, [{ role: "learner", text: "Wat is het antwoord?" }]);
    assert.equal(early.status, 409);
    assert.equal(early.body.code, "not_answered");

    await answer(token, q.id, "mijn antwoord dat lang genoeg is");
    const res = await chat(token, q.id, [
      { role: "learner", text: "Waarom niet goed?" },
      { role: "tutor", text: "Omdat …" },
      { role: "learner", text: "En nu?" },
    ]);
    assert.equal(res.status, 200);
    assert.equal(res.body.reply, "Nep-antwoord op: En nu?");

    const call = fakeCalls.at(-1);
    assert.equal(call.purpose, "insight_chat");
    assert.equal(call.data.answer, "mijn antwoord dat lang genoeg is");
    assert.equal(call.data.score, 80);
    assert.equal(call.data.model_answer, "Modelantwoord 1");
    assert.equal(call.data.messages.length, 3);
    assert.match(call.input, /Schrijf je antwoord in het Nederlands/);

    const again = await request(app).get(`/v2/insight/sessions/${session.body.session.id}`).set(auth(token));
    assert.equal(again.body.questions[0].score, 80);
  });

  test("bleek de beoordeling onjuist, dan past de AI de score aan", async () => {
    const session = await start(token, { deck_ids: [deckB.id], count: 1 });
    const q = session.body.questions[0];
    await answer(token, q.id, "kort");
    const stored = async () => (await request(app)
      .get(`/v2/insight/sessions/${session.body.session.id}`).set(auth(token))).body.questions[0];
    assert.equal((await stored()).score, 30);

    let res = await chat(token, q.id, [{ role: "learner", text: "Dat stond er wel, herzie 85" }]);
    assert.equal(res.status, 200);
    assert.equal(res.body.score, 85);
    assert.equal(res.body.previous_score, 30);
    assert.equal((await stored()).score, 85);
    assert.equal((await stored()).feedback, "Nep-beoordeling.");

    // Het volgende bericht gaat uit van de aangepaste score, en zonder reden
    // blijft die staan.
    res = await chat(token, q.id, [{ role: "learner", text: "Dank je" }]);
    assert.equal(fakeCalls.at(-1).data.score, 85);
    assert.equal(res.body.score, 85);
    assert.equal(res.body.previous_score, undefined);

    // Buiten 0–100 wordt afgekapt; een ander kan er niet bij.
    res = await chat(token, q.id, [{ role: "learner", text: "herzie 140" }]);
    assert.equal(res.body.score, 100);
    const other = await createUser();
    await grantProduct(other.id);
    assert.equal((await chat(tokenFor(other.id), q.id, [{ role: "learner", text: "herzie 1" }])).status, 404);
    assert.equal((await stored()).score, 100);
  });

  test("revisedScore: alleen een geldig, ander getal", () => {
    assert.equal(revisedScore({ revise_score: true, new_score: 70 }, 40), 70);
    assert.equal(revisedScore({ revise_score: false, new_score: 70 }, 40), null);
    assert.equal(revisedScore({ revise_score: true, new_score: 40 }, 40), null);
    assert.equal(revisedScore({ revise_score: true }, 40), null);
    assert.equal(revisedScore({ revise_score: true, new_score: null }, 40), null);
  });

  test("ongeldige berichten: 400", async () => {
    const session = await start(token, { deck_ids: [deckB.id], count: 1 });
    const q = session.body.questions[0];
    await answer(token, q.id, "mijn antwoord");
    for (const messages of [
      undefined,
      [],
      [{ role: "tutor", text: "ik begin" }],
      [{ role: "learner", text: "" }],
      [{ role: "system", text: "x" }],
      [{ role: "learner", text: "x".repeat(4001) }],
    ]) {
      const res = await chat(token, q.id, messages);
      assert.equal(res.status, 400, JSON.stringify(messages));
    }
  });
});

describe("GET /insight/scores", () => {
  test("per deck een gewogen gemiddelde vanaf het minimum aantal vragen", async () => {
    const u = await createUser();
    await grantProduct(u.id);
    const t = tokenFor(u.id);
    const d1 = await withKnowledge(u.id, "Een", "k1");
    const d2 = await withKnowledge(u.id, "Twee", "k2");

    const scores = [40, 60, 90];
    let i = 0;
    setFakeHandler(({ task, data }) => {
      if (task === "insight_generate") {
        return {
          questions: Array.from({ length: data.count }, (_, n) => ({
            question: `vraag ${n}`, model_answer: "m", criteria: ["c"], deck_refs: ["d1"],
          })),
        };
      }
      if (task === "insight_grade") return { score: scores[i++], feedback: "f" };
      return undefined;
    });

    const session = await start(t, { deck_ids: [d1.id], count: 3 });
    for (const q of session.body.questions) {
      assert.equal((await answer(t, q.id, "antwoord")).status, 200);
    }

    const res = await request(app).get("/v2/insight/scores").set(auth(t));
    assert.equal(res.status, 200);
    // Alle vragen gingen over d1; d2 heeft dus geen score.
    assert.equal(res.body.decks.length, 1);
    assert.equal(res.body.decks[0].deck_id, d1.id);
    assert.equal(res.body.decks[0].questions, 3);
    // Kwaliteit × dekking: d1 heeft 1 kaart → doel 1 vraag, 3 gedaan → vol.
    assert.equal(res.body.decks[0].quality, insightScore(scores));
    assert.equal(res.body.decks[0].coverage, 1);
    assert.equal(res.body.decks[0].score, insightScore(scores));
    assert.equal(res.body.total, res.body.decks[0].score);
    assert.equal(res.body.decks[0].weight, 3);

    // Vragen over twee decks tellen naar hun aandeel: 80% d1, 20% d2.
    const shared = [100, 100, 100];
    let j = 0;
    setFakeHandler(({ task, data }) => {
      if (task === "insight_generate") {
        return {
          questions: Array.from({ length: data.count }, (_, n) => ({
            question: `samen ${n}`, model_answer: "m", criteria: ["c"], deck_refs: ["d1", "d2"],
            deck_shares: [{ ref: "d1", percent: 80 }, { ref: "d2", percent: 20 }],
          })),
        };
      }
      if (task === "insight_grade") return { score: shared[j++], feedback: "f" };
      if (task === "combination") return { content: "## Verbindingen\n-" };
      return undefined;
    });
    await editCombination(t, { deck_ids: [d1.id, d2.id], content: "## Rollen\n- x\n## Verbindingen\n-\n## Leemtes\n- y" });
    const both = await start(t, { deck_ids: [d1.id, d2.id], count: 3 });
    assert.equal(both.status, 201);
    for (const q of both.body.questions) {
      assert.equal((await answer(t, q.id, "antwoord")).status, 200);
    }
    const saved = await pool.query(
      `SELECT deck_shares FROM insight_questions WHERE session_id = $1`, [both.body.session.id]);
    for (const r of saved.rows) assert.deepEqual(r.deck_shares, { [d1.id]: 0.8, [d2.id]: 0.2 });
    const after = await request(app).get("/v2/insight/scores").set(auth(t));
    const byId = Object.fromEntries(after.body.decks.map((d) => [d.deck_id, d]));
    assert.equal(byId[d1.id].weight, 5.4);
    const items = [
      ...scores.map((x) => ({ score: x, share: 1 })),
      ...shared.map((x) => ({ score: x, share: 0.8 })),
    ];
    assert.equal(byId[d1.id].quality, insightScore(items));
    assert.equal(byId[d1.id].score, insightScore(items)); // 1 kaart: volle dekking

    // Per dag: alles vandaag → één dag met de huidige stand.
    const hist = await request(app).get("/v2/insight/history?tz_offset=60").set(auth(t));
    assert.equal(hist.status, 200);
    const h1 = hist.body.decks.find((d) => d.deck_id === d1.id);
    assert.equal(h1.days.length, 1);
    assert.equal(h1.days[0].score, byId[d1.id].score);
    // Een eerdere dag (antwoorden terugzetten): twee dagen, de eerste met
    // alleen de eerste drie vragen, en de deckgrootte van die dag.
    await pool.query(
      `UPDATE insight_questions SET answered_at = answered_at - interval '3 days'
       WHERE user_id = $1 AND question LIKE 'vraag %'`, [u.id]);
    const day = (await pool.query(
      `SELECT to_char((NOW() - interval '3 days') AT TIME ZONE 'UTC' + interval '60 minutes', 'YYYY-MM-DD') AS d`)).rows[0].d;
    await pool.query(
      `INSERT INTO deck_stats (user_id, deck_id, date, core_cards_practiced, core_correct_first_try, total_cards)
       VALUES ($1, $2, $3, 0, 0, 100)`, [u.id, d1.id, day]);
    const hist2 = await request(app).get("/v2/insight/history?tz_offset=60").set(auth(t));
    const days = hist2.body.decks.find((d) => d.deck_id === d1.id).days;
    assert.equal(days.length, 2);
    assert.equal(days[0].date, day);
    // 100 kaarten → doel 34; 3 vragen → dekking 0,09.
    assert.equal(days[0].score, deckInsight(scores, 100).score);
    assert.equal(days[0].coverage, 0.09);
    // Vandaag geldt de laatst bekende deckgrootte (100) nog.
    assert.equal(days[1].score, deckInsight(items, 100).score);
    // d2: samen maar 0,6 hele vraag → nog geen getal.
    assert.equal(byId[d2.id].weight, 0.6);
    assert.equal(byId[d2.id].score, null);

    // De SRS-voortgang is niet geraakt.
    const progress = await pool.query(`SELECT 1 FROM user_card_progress WHERE user_id = $1`, [u.id]);
    assert.equal(progress.rowCount, 0);
    await cleanupUser(u.id);
  });
});

describe("POST /insight/quiz (meerkeuzevragen om te oefenen)", () => {
  const quiz = (t, body) => request(app).post("/v2/insight/quiz").set(auth(t)).send(body);

  test("entitlement ai_insight vereist; validatie", async () => {
    const res = await quiz(freeToken, { deck_ids: [deckA.id] });
    assert.equal(res.status, 403);
    assert.equal(res.body.entitlement, "ai_insight");

    assert.equal((await quiz(token, { deck_ids: [] })).status, 400);
    assert.equal((await quiz(token, { deck_ids: ["x"] })).status, 400);
    assert.equal((await quiz(token, { deck_ids: [deckA.id], count: 11 })).status, 400);
    assert.equal((await quiz(token, { deck_ids: [deckA.id], previous_questions: "x" })).status, 400);
    assert.equal((await quiz(token, { deck_ids: [deckA.id], model: "onbekend" })).status, 400);
    assert.equal((await quiz(token, { deck_ids: [deckA.id], kinds: [] })).status, 400);
    assert.equal((await quiz(token, { deck_ids: [deckA.id], kinds: ["essay"] })).status, 400);
    assert.equal(fakeCalls.length, 0);
  });

  test("andermans deck bestaat niet; zonder enige kennistekst 409", async () => {
    const foreign = await createDeck(stranger.id);
    assert.equal((await quiz(token, { deck_ids: [foreign.id] })).status, 404);

    const res = await quiz(token, { deck_ids: [bare.id] });
    assert.equal(res.status, 409);
    assert.equal(res.body.code, "knowledge_missing");
    assert.deepEqual(res.body.deck_ids, [bare.id]);
    assert.equal(fakeCalls.length, 0);
  });

  test("vragen uit de kennisteksten; decks zonder tekst doen niet mee; niets bewaard", async () => {
    const before = await pool.query(
      `SELECT COUNT(*)::int AS n FROM insight_questions WHERE user_id = $1`, [user.id]);
    const foreign = await createDeck(stranger.id);

    const res = await quiz(token, {
      deck_ids: [deckA.id, bare.id, deckB.id, foreign.id], count: 3,
      previous_questions: ["Al gevraagd"],
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.questions.length, 3);
    assert.deepEqual(res.body.deck_ids, [deckA.id, deckB.id]);
    assert.deepEqual(res.body.skipped_deck_ids, [bare.id]);

    for (const [i, q] of res.body.questions.entries()) {
      assert.equal(q.options.length, 4);
      assert.equal(q.options[q.correct_index], `Goed antwoord ${i + 1}`);
      assert.equal(q.explanation, `Uitleg ${i + 1}`);
      assert.deepEqual(q.deck_ids, [deckA.id, deckB.id]);
    }

    const call = fakeCalls.at(-1);
    assert.equal(call.purpose, "quiz_generate");
    assert.equal(call.data.count, 3);
    assert.deepEqual(call.data.decks.map((d) => d.knowledge), ["kennis A", "kennis B"]);
    assert.deepEqual(call.data.previous_questions, ["Al gevraagd"]);
    // Zonder "kinds" alleen de oude soort: een oudere app kent geen andere.
    assert.deepEqual(call.data.kinds, ["single"]);

    const after = await pool.query(
      `SELECT COUNT(*)::int AS n FROM insight_questions WHERE user_id = $1`, [user.id]);
    assert.equal(after.rows[0].n, before.rows[0].n);
    // Wel een verbruiksregel, onder de dagcap van ai_insight.
    const usage = await pool.query(
      `SELECT COUNT(*)::int AS n FROM ai_usage WHERE user_id = $1 AND purpose = 'quiz_generate'`,
      [user.id]);
    assert.ok(usage.rows[0].n >= 1);
  });

  test("onbruikbare vragen vallen af; alleen onbruikbare geeft 502", async () => {
    setFakeHandler(({ task }) => (task !== "quiz_generate" ? undefined : {
      questions: [
        { question: "Goed", correct: "ja", distractors: ["nee", "Ja", "misschien", "nee"], explanation: "x", deck_refs: ["d1", "d9"] },
        { question: "Te weinig afleiders", correct: "a", distractors: ["a", "b"], explanation: "" },
        { question: "", correct: "a", distractors: ["b", "c", "d"], explanation: "" },
      ],
    }));
    const res = await quiz(token, { deck_ids: [deckA.id, deckB.id], count: 3 });
    assert.equal(res.status, 200);
    assert.equal(res.body.questions.length, 1);
    const [q] = res.body.questions;
    // "Ja" is hetzelfde als het goede antwoord en de dubbele "nee" telt één keer.
    assert.deepEqual([...q.options].sort(), ["ja", "misschien", "nee"]);
    assert.equal(q.options[q.correct_index], "ja");
    assert.deepEqual(q.deck_ids, [deckA.id]);

    setFakeHandler(({ task }) => (task !== "quiz_generate" ? undefined : { questions: [{}] }));
    const bad = await quiz(token, { deck_ids: [deckA.id] });
    assert.equal(bad.status, 502);
    assert.equal(bad.body.code, "ai_bad_output");
  });

  test("meer goede antwoorden en verbinden, alleen als de client ze vraagt", async () => {
    setFakeHandler(({ task }) => (task !== "quiz_generate" ? undefined : {
      questions: [
        { kind: "multiple", question: "Welke?", correct: ["a", "b", "A"], distractors: ["c", "d", "e"], pairs: [], explanation: "x" },
        { kind: "match", question: "Verbind", correct: [], distractors: [], explanation: "y",
          pairs: [{ left: "hond", right: "dog" }, { left: "kat", right: "cat" }, { left: "Hond", right: "x" },
            { left: "paard", right: "horse" }, { left: "koe", right: "Cat" }] },
        { kind: "single", question: "Een", correct: ["ja"], distractors: ["nee", "soms"], pairs: [], explanation: "" },
      ],
    }));
    const all = await quiz(token, { deck_ids: [deckA.id], count: 3, kinds: ["single", "multiple", "match"] });
    assert.equal(all.status, 200);
    assert.deepEqual(fakeCalls.at(-1).data.kinds, ["single", "multiple", "match"]);
    const [multi, match, single] = all.body.questions;

    assert.equal(multi.kind, "multiple");
    // "A" is dubbel; met twee goede blijft er plek voor drie afleiders.
    assert.equal(multi.options.length, 5);
    assert.deepEqual(multi.correct_indices.map((i) => multi.options[i]).sort(), ["a", "b"]);
    assert.equal(multi.correct_index, undefined);

    assert.equal(match.kind, "match");
    // Dubbele links/rechts vallen weg (zonder op hoofdletters te letten).
    assert.deepEqual(match.left, ["hond", "kat", "paard"]);
    assert.deepEqual(match.left.map((_, i) => match.right[match.matches[i]]), ["dog", "cat", "horse"]);

    assert.equal(single.kind, "single");
    assert.deepEqual(single.correct_indices, [single.correct_index]);

    // Alleen "single" gevraagd: de andere soorten vallen weg.
    const old = await quiz(token, { deck_ids: [deckA.id], count: 3 });
    assert.equal(old.status, 200);
    assert.deepEqual(old.body.questions.map((q) => q.question), ["Een"]);
  });

  test("quiz: één deck in de decktaal, meerdere in de app-taal; uitvoer niet gefilterd", async () => {
    await pool.query(`UPDATE decks SET language = 'es' WHERE id = $1`, [deckA.id]);
    const es = { kind: "single", question: "¿Qué significa la palabra 'mesa'?", correct: ["tafel"],
      distractors: ["stoel", "kast", "bed"], pairs: [], explanation: "Mesa es un mueble con patas." };
    setFakeHandler(({ task }) => (task !== "quiz_generate" ? undefined : { questions: [es] }));
    const one = await quiz(token, { deck_ids: [deckA.id], count: 1, language: "en" });
    assert.equal(one.status, 200);
    assert.equal(one.body.language, "es");
    assert.equal(one.body.questions.length, 1);
    assert.equal(fakeCalls.filter((c) => c.purpose === "quiz_generate").length, 1);

    const two = await quiz(token, { deck_ids: [deckA.id, deckB.id], count: 1, language: "en" });
    setFakeHandler(null);
    assert.equal(two.status, 200);
    assert.equal(two.body.deck_ids.length, 2);
    assert.equal(two.body.language, "en");
    await pool.query(`UPDATE decks SET language = 'nl' WHERE id = $1`, [deckA.id]);
  });

  test("kiest hooguit het maximum aan decks, binnen het budget", () => {
    const decks = Array.from({ length: 30 }, (_, i) => ({ id: i, content: "x".repeat(100) }));
    assert.equal(pickQuizDecks(decks, { maxDecks: 10, budget: 1e6 }).length, 10);
    assert.equal(pickQuizDecks(decks, { maxDecks: 10, budget: 350 }).length, 3);
    // Eén te lange tekst doet toch mee: anders valt er niets te vragen.
    assert.equal(pickQuizDecks([{ id: 1, content: "x".repeat(999) }], { budget: 10 }).length, 1);
    // De volgorde van kiezen blijft staan.
    const picked = pickQuizDecks(decks, { maxDecks: 5, budget: 1e6 }).map((d) => d.id);
    assert.deepEqual(picked, [...picked].sort((a, b) => a - b));

    const shaped = shapeQuizQuestion(
      { question: " V ", correct: " goed ", distractors: ["a", "b", "c"], explanation: " u " });
    assert.equal(shaped.question, "V");
    assert.equal(shaped.options[shaped.correct_index], "goed");
    assert.equal(shaped.explanation, "u");

    // Een "multiple" met één goed antwoord is gewoon een "single".
    const one = shapeQuizQuestion(
      { kind: "multiple", question: "V", correct: ["a"], distractors: ["b", "c", "d"] });
    assert.equal(one.kind, "single");
    // Verbinden met minder dan drie paren is geen vraag.
    assert.equal(shapeQuizQuestion(
      { kind: "match", question: "V", pairs: [{ left: "a", right: "b" }, { left: "c", right: "d" }] }), null);
  });
});

describe("voorkennis (migratie 060)", () => {
  const getPrior = (t) => request(app).get("/v2/insight/prior-knowledge").set(auth(t));
  const putPrior = (t, items) =>
    request(app).put("/v2/insight/prior-knowledge").set(auth(t)).send({ items });

  test("lezen en opslaan: leeg begin, opgeschoond, ontdubbeld, ook zonder abonnement", async () => {
    assert.deepEqual((await getPrior(freeToken)).body, { items: [] });
    const res = await putPrior(freeToken, [
      "  Engels   A1 ", "", "engels a1",
      "Geologische tijdschalen \r\n  Eonen en  era's \n\n\n\nnog geen tijdvakken ",
    ]);
    assert.equal(res.status, 200);
    const want = ["Engels A1", "Geologische tijdschalen\nEonen en era's\n\nnog geen tijdvakken"];
    assert.deepEqual(res.body.items, want);
    assert.deepEqual((await getPrior(freeToken)).body.items, want);
    assert.equal((await putPrior(freeToken, "Engels")).status, 400);
    assert.equal((await putPrior(freeToken, ["x".repeat(2001)])).status, 400);
    assert.equal((await putPrior(freeToken, Array.from({ length: 31 }, (_, i) => `k${i}`))).status, 400);
    assert.equal((await request(app).get("/v2/insight/prior-knowledge")).status, 401);
  });

  test("gaat mee naar inzicht (maken, beoordelen) en meerkeuze; leeg = niet in de data", async () => {
    await putPrior(token, []);
    const plain = await start(token, { deck_ids: [deckA.id], count: 1 });
    assert.equal(plain.status, 201, JSON.stringify(plain.body));
    assert.equal(fakeCalls.at(-1).data.prior_knowledge, undefined);
    assert.doesNotMatch(fakeCalls.at(-1).input, /Exception: words, phrases/);

    await putPrior(token, ["Engels A1"]);
    const res = await start(token, { deck_ids: [deckA.id], count: 1 });
    assert.equal(res.status, 201);
    assert.deepEqual(fakeCalls.at(-1).data.prior_knowledge, ["Engels A1"]);
    assert.match(fakeCalls.at(-1).system, /prior_knowledge/);
    // De uitzondering op de taalregel staat als laatste in het bericht.
    assert.match(fakeCalls.at(-1).input, /Exception: words, phrases and grammar[^]*$/);

    await answer(token, res.body.questions[0].id, "mijn antwoord");
    const grade = fakeCalls.at(-1);
    assert.equal(grade.task, "insight_grade");
    assert.deepEqual(grade.data.prior_knowledge, ["Engels A1"]);

    // Meerkeuze ook; de kern van de vraag komt uit de kennistekst.
    const q = await request(app).post("/v2/insight/quiz").set(auth(token))
      .send({ deck_ids: [deckA.id], count: 1 });
    assert.equal(q.status, 200, JSON.stringify(q.body));
    const call = fakeCalls.at(-1);
    assert.equal(call.task, "quiz_generate");
    assert.deepEqual(call.data.prior_knowledge, ["Engels A1"]);
    assert.match(call.system, /main element of every question/);
    assert.match(call.input, /Exception: words, phrases and grammar/);
    await putPrior(token, []);
    await request(app).post("/v2/insight/quiz").set(auth(token)).send({ deck_ids: [deckA.id], count: 1 });
    assert.equal(fakeCalls.at(-1).data.prior_knowledge, undefined);
  });
});
