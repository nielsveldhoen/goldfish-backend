// Snelkeuze "Talen voor spraak" (job-soort languages, migratie 051): de AI
// zet taaltags in de vraag en stelt vraag- en antwoordtaal voor; de tekst
// zelf mag niet veranderen en de scores blijven.
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import app from "../src/app.js";
import { pool } from "../src/db.js";
import { waitForJob } from "../src/ai/jobs.js";
import { resetFake, setFakeHandler, fakeCalls } from "../src/ai/drivers/fake.js";
import {
  tokenFor, createUser, createDeck, createCardWith, createProgressWith,
  grantProduct, liveProgress, cleanupUser, closePool,
} from "./helpers.js";

let owner, ownerToken, deck;
const auth = (token) => ({ Authorization: `Bearer ${token}` });

async function runJob(body) {
  const start = await request(app).post("/v2/ai/jobs").set(auth(ownerToken)).send(body);
  assert.equal(start.status, 202, JSON.stringify(start.body));
  await waitForJob(start.body.job.id);
  return (await request(app).get(`/v2/ai/jobs/${start.body.job.id}/proposals`).set(auth(ownerToken))).body;
}

before(async () => {
  owner = await createUser();
  ownerToken = tokenFor(owner.id);
  await grantProduct(owner.id);
  deck = await createDeck(owner.id, "Servisch");
  await pool.query(`UPDATE decks SET language = 'nl', speech = '{"answer_languages":["sr"]}' WHERE id = $1`, [deck.id]);
});

beforeEach(() => resetFake());

after(async () => {
  await cleanupUser(owner.id);
  await closePool();
});

describe("talen voor spraak", () => {
  test("taaltags + talen als voorstel; accepteren houdt de scores", async () => {
    const tagged = await createCardWith(deck.id, "Wat betekent bile?", "waren");
    const own = await createCardWith(deck.id, "Kako si?", "Hoe gaat het?");
    const fine = await createCardWith(deck.id, "Wat is 'ja'?", "da");
    await createProgressWith(owner.id, tagged.id, { stable: 7 });

    setFakeHandler(({ task, data }) => {
      if (task !== "languages") return undefined;
      assert.match(data.deck_language, /^nl/);
      assert.deepEqual(data.deck_answer_languages, ["sr"]);
      const byQ = Object.fromEntries(data.cards.map((c) => [c.question, c.ref]));
      return {
        changes: [
          { ref: byQ["Wat betekent bile?"], question: "Wat betekent {sr:bile}?", answer: "waren",
            question_language: "nl", answer_languages: ["nl"], note: "tag" },
          // Hele vraag Servisch, antwoord Nederlands.
          { ref: byQ["Kako si?"], question: "Kako si?", answer: "Hoe gaat het?",
            question_language: "sr", answer_languages: ["nl"], note: "talen" },
          // Herschreven tekst: de tekstwijziging valt weg, en verder verandert er niets.
          { ref: byQ["Wat is 'ja'?"], question: "Hoe zeg je ja?", answer: "da",
            question_language: "nl", answer_languages: ["sr"], note: "fout" },
        ],
      };
    });

    const { proposals } = await runJob({
      deck_id: deck.id, kind: "languages", card_ids: [tagged.id, own.id, fine.id], language: "nl",
    });
    assert.equal(fakeCalls.length, 1);
    assert.equal(proposals.length, 2, JSON.stringify(proposals.map((p) => p.payload)));
    const forCard = (id) => proposals.find((p) => p.source_card_ids[0] === id);

    const p1 = forCard(tagged.id);
    assert.equal(p1.payload.question, "Wat betekent {sr:bile}?");
    assert.deepEqual(p1.payload.speech, { answer_languages: ["nl"] });
    const p2 = forCard(own.id);
    assert.equal(p2.payload.question, "Kako si?");
    assert.deepEqual(p2.payload.speech, { question_language: "sr", answer_languages: ["nl"] });

    // Ook zonder keep_scores: alleen tags, dus de score blijft.
    const res = await request(app).post(`/v2/ai/proposals/${p1.id}/accept`).set(auth(ownerToken))
      .send({ keep_scores: false });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const card = res.body.cards.find((c) => c.id === tagged.id);
    assert.equal(card.question, "Wat betekent {sr:bile}?");
    assert.deepEqual(card.speech, { answer_languages: ["nl"] });
    assert.equal((await liveProgress(tagged.id))[0]?.stable_score, 7);
  });

  test("antwoordtaal niet uit de vraag: vermelding erachter; altijd één antwoordtaal", async () => {
    const plain = await createCardWith(deck.id, "Zij was thuis.", "Она је била код куће.");
    const clear = await createCardWith(deck.id, "Vertaal naar het Servisch: ja", "da");
    await createProgressWith(owner.id, plain.id, { stable: 5 });
    setFakeHandler(({ task, data }) => {
      if (task !== "languages") return undefined;
      const byQ = Object.fromEntries(data.cards.map((c) => [c.question, c.ref]));
      return {
        changes: [
          { ref: byQ["Zij was thuis."], question: "Zij was thuis.", answer: "Она је била код куће.",
            question_language: "nl", answer_languages: ["sr", "nl"], answer_hint: "in het Servisch", note: "hint" },
          // Staat er al: niet nog eens.
          { ref: byQ["Vertaal naar het Servisch: ja"], question: "Vertaal naar het Servisch: ja", answer: "da",
            question_language: "nl", answer_languages: ["sr"], answer_hint: "Servisch", note: "dubbel" },
        ],
      };
    });
    const { proposals } = await runJob({ deck_id: deck.id, kind: "languages", card_ids: [plain.id, clear.id] });
    assert.equal(proposals.length, 1, JSON.stringify(proposals.map((p) => p.payload)));
    const p = proposals[0];
    assert.equal(p.source_card_ids[0], plain.id);
    assert.equal(p.payload.question, "Zij was thuis. (in het Servisch)");
    // Eén antwoordtaal (sr = deckstandaard: niets eigens).
    assert.equal(p.payload.speech, null);
    assert.equal(p.payload.tags_only, true);
    const res = await request(app).post(`/v2/ai/proposals/${p.id}/accept`).set(auth(ownerToken))
      .send({ keep_scores: false });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal((await liveProgress(plain.id))[0]?.stable_score, 5);
  });

  test("zonder opdracht mag; zonder kaarten niet", async () => {
    const c = await createCardWith(deck.id, "vraag", "antwoord");
    const ok = await request(app).post("/v2/ai/jobs").set(auth(ownerToken))
      .send({ deck_id: deck.id, kind: "languages", card_ids: [c.id] });
    assert.equal(ok.status, 202);
    await waitForJob(ok.body.job.id);
    const bad = await request(app).post("/v2/ai/jobs").set(auth(ownerToken))
      .send({ deck_id: deck.id, kind: "languages", card_ids: [] });
    assert.equal(bad.status, 400);
  });
});
