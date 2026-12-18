// "Controle instellen" voor meerdere kaarten (job-soort check, migratie 058):
// per kaart punten en varianten als voorstel; accepteren zet answer_check en
// houdt de scores. Bij een lang antwoord geen varianten.
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import app from "../src/app.js";
import { pool } from "../src/db.js";
import { waitForJob } from "../src/ai/jobs.js";
import { resetFake, setFakeHandler, fakeCalls } from "../src/ai/drivers/fake.js";
import { isLongAnswer } from "../src/utils/answerCheck.js";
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
  deck = await createDeck(owner.id, "Controle");
});

beforeEach(() => resetFake());

after(async () => {
  await cleanupUser(owner.id);
  await closePool();
});

describe("controle instellen", () => {
  test("lang antwoord", () => {
    assert.equal(isLongAnswer("de hond"), false);
    assert.equal(isLongAnswer("Een cel deelt zich door mitose waarbij twee identieke dochtercellen ontstaan"), true);
    assert.equal(isLongAnswer("{sr:jedan dva tri četiri pet šest sedam}"), false);
  });

  test("voorstel per kaart; varianten aangevuld; lang antwoord zonder varianten", async () => {
    const short = await createCardWith(deck.id, "Hond in het Engels?", "dog");
    const long = await createCardWith(deck.id, "Wat is mitose?",
      "Een celdeling waarbij uit één cel twee genetisch identieke dochtercellen ontstaan");
    const good = await createCardWith(deck.id, "2+2?", "4");
    await pool.query(
      `UPDATE cards SET answer_check = $2 WHERE id = $1`,
      [short.id, JSON.stringify({ notes: "", accepted: ["a dog"], ignore: { case: true, spaces: true, newlines: true, punctuation: true, accents: false } })]
    );
    await createProgressWith(owner.id, short.id, { stable: 5 });

    setFakeHandler(({ task, data }) => {
      if (task !== "check") return undefined;
      const byQ = Object.fromEntries(data.cards.map((c) => [c.question, c]));
      assert.deepEqual(byQ["Hond in het Engels?"].accepted, ["a dog"]);
      return {
        checks: [
          { ref: byQ["Hond in het Engels?"].ref, notes: "- het dier", accepted: ["the dog", "Dog", "a dog"] },
          { ref: byQ["Wat is mitose?"].ref, notes: "- celdeling\n- identiek", accepted: ["deling van cellen"] },
        ],
      };
    });

    const { proposals } = await runJob({
      deck_id: deck.id, kind: "check", card_ids: [short.id, long.id, good.id], language: "nl",
    });
    assert.equal(fakeCalls.length, 1);
    assert.equal(proposals.length, 2);
    const forCard = (id) => proposals.find((p) => p.source_card_ids[0] === id);

    const p1 = forCard(short.id);
    assert.equal(p1.payload.check_only, true);
    // "Dog" is de achterkant, "a dog" stond er al.
    assert.deepEqual(p1.payload.answer_check.accepted, ["a dog", "the dog"]);
    assert.equal(p1.payload.answer_check.notes, "- het dier");
    assert.deepEqual(p1.payload.before[0].answer_check.accepted, ["a dog"]);

    const p2 = forCard(long.id);
    assert.deepEqual(p2.payload.answer_check.accepted, []);
    assert.match(p2.payload.answer_check.notes, /celdeling/);

    // Aangepast accepteren, zonder keep_scores: de score blijft toch.
    const edited = { notes: "- het dier, enkelvoud", accepted: ["the dog"] };
    const res = await request(app).post(`/v2/ai/proposals/${p1.id}/accept`).set(auth(ownerToken))
      .send({ keep_scores: false, payload: { answer_check: edited } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const card = res.body.cards.find((c) => c.id === short.id);
    assert.equal(card.question, "Hond in het Engels?");
    assert.equal(card.answer_check.notes, "- het dier, enkelvoud");
    assert.deepEqual(card.answer_check.accepted, ["the dog"]);
    assert.equal((await liveProgress(short.id))[0]?.stable_score, 5);

    const bad = await request(app).post(`/v2/ai/proposals/${p2.id}/accept`).set(auth(ownerToken))
      .send({ payload: { answer_check: { foo: 1 } } });
    assert.equal(bad.status, 400);
  });

  test("zonder kaarten niet", async () => {
    const bad = await request(app).post("/v2/ai/jobs").set(auth(ownerToken))
      .send({ deck_id: deck.id, kind: "check", card_ids: [] });
    assert.equal(bad.status, 400);
  });
});
