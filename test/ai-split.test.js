// AI-splitsing: de oude kaart wordt deel 1, elk nieuw deel krijgt ieders
// voortgang (besluit Niels 2026-12-24). Plus foto's en geluid per deel
// (splitMedia.js). Met de hand splitsen: card-split.test.js.
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import app from "../src/app.js";
import { pool } from "../src/db.js";
import { waitForJob } from "../src/ai/jobs.js";
import { resetFake, setFakeHandler } from "../src/ai/drivers/fake.js";
import {
  tokenFor, createUser, createDeck, createCardWith, createProgressWith, createBlock,
  createAcceptedShare, grantProduct, liveProgress, cleanupUser, closePool,
} from "./helpers.js";

let owner, ownerToken, reader;
let deck, block;

const auth = (token) => ({ Authorization: `Bearer ${token}` });

async function runJob(body) {
  const start = await request(app).post("/v2/ai/jobs").set(auth(ownerToken)).send(body);
  assert.equal(start.status, 202, JSON.stringify(start.body));
  await waitForJob(start.body.job.id);
  return (await request(app).get(`/v2/ai/jobs/${start.body.job.id}/proposals`).set(auth(ownerToken))).body;
}

const accept = (id, body = {}) =>
  request(app).post(`/v2/ai/proposals/${id}/accept`).set(auth(ownerToken)).send(body);

const setDeps = (id, dependsOn) =>
  request(app).put(`/v2/cards/${id}/dependencies`).set(auth(ownerToken)).send({ depends_on: dependsOn });

async function depsOf(id) {
  const { rows } = await pool.query(
    `SELECT depends_on_card_id FROM card_dependencies WHERE card_id = $1 ORDER BY 1`, [id]);
  return rows.map((r) => r.depends_on_card_id).sort();
}

const splitInTwo = ({ data }) => ({
  splits: data.cards.map((c) => ({
    ref: c.ref,
    cards: [{ question: "deel 1", answer: "a" }, { question: "deel 2", answer: "b" }],
    note: "twee feiten",
  })),
});

before(async () => {
  owner = await createUser();
  ownerToken = tokenFor(owner.id);
  await grantProduct(owner.id);
  reader = await createUser();
  deck = await createDeck(owner.id, "Geschiedenis");
  // Afhankelijkheden bestaan alleen binnen een blok (migratie 039).
  block = await createBlock(deck.id);
  await createAcceptedShare(deck.id, owner.id, reader.id);
});

beforeEach(() => resetFake());

after(async () => {
  for (const u of [owner, reader]) await cleanupUser(u.id);
  await closePool();
});

describe("splitsen 1 → N", () => {
  test("oude kaart wordt deel 1, ieders rij naar elk nieuw deel", async () => {
    const card = await createCardWith(deck.id, "wanneer en waar?", "1648, Münster", { blockId: block });
    await createProgressWith(owner.id, card.id, { stable: 7, remote: 5, core: true, repetitions: "log-owner" });
    await createProgressWith(reader.id, card.id, { stable: 3, repetitions: "log-reader" });

    setFakeHandler(splitInTwo);
    const { proposals } = await runJob({ deck_id: deck.id, kind: "split", card_ids: [card.id] });
    assert.equal(proposals.length, 1);
    assert.equal(proposals[0].kind, "split");
    assert.equal(proposals[0].payload.cards.length, 2);

    const res = await accept(proposals[0].id, { keep_scores: true });
    assert.equal(res.status, 200);
    assert.equal(res.body.cards.length, 2);
    assert.deepEqual(res.body.deleted_card_ids, []);
    assert.equal(res.body.created_card_ids.length, 1);
    assert.equal(res.body.cards.find((c) => c.id === card.id).question, "deel 1");
    assert.equal(res.body.deck_id, deck.id);

    for (const part of res.body.cards) {
      // De response draagt de eigen (gekopieerde) voortgang.
      assert.equal(part.repetitions, "log-owner");
      assert.equal(part.stable_score, 7);
      assert.equal(part.is_core, true);
      const rows = await liveProgress(part.id);
      assert.equal(rows.length, 2);
      const r = rows.find((x) => x.user_id === reader.id);
      assert.equal(r.repetitions, "log-reader");
      assert.equal(r.stable_score, 3);
      assert.equal(r.is_core, false);
    }

    const source = (await pool.query(`SELECT deleted_at FROM cards WHERE id = $1`, [card.id])).rows[0];
    assert.equal(source.deleted_at, null);
  });

  test("keep_scores: false wist niets: splitsen behoudt altijd", async () => {
    const card = await createCardWith(deck.id, "wie en wat?", "x, y", { blockId: block });
    await createProgressWith(owner.id, card.id);
    setFakeHandler(splitInTwo);
    const { proposals } = await runJob({ deck_id: deck.id, kind: "split", card_ids: [card.id] });
    const res = await accept(proposals[0].id, { keep_scores: false });
    assert.equal(res.status, 200);
    for (const part of res.body.cards) assert.equal((await liveProgress(part.id)).length, 1);
  });

  test("alles accepteren: een splitsing maakt de volgende niet verouderd", async () => {
    const d = await createDeck(owner.id, "import");
    const a = await createCardWith(d.id, "een", "1");
    const b = await createCardWith(d.id, "twee", "2");
    // Zelfde milliseconde: de eerste splitsing deelt nieuwe sleutels uit.
    await pool.query(`UPDATE cards SET created_at = '2026-01-01' WHERE deck_id = $1`, [d.id]);
    setFakeHandler(splitInTwo);
    const { job } = await runJob({ deck_id: d.id, kind: "split", card_ids: [a.id, b.id] });
    const res = await request(app).post(`/v2/ai/jobs/${job.id}/accept-all`).set(auth(ownerToken)).send({});
    assert.equal(res.status, 200);
    assert.deepEqual([res.body.accepted, res.body.stale, res.body.failed], [2, 0, 0]);
  });

  test("delen erven de inkomende en uitgaande randen", async () => {
    const base = await createCardWith(deck.id, "basis", "b", { blockId: block });
    const middle = await createCardWith(deck.id, "midden (twee feiten)", "m", { blockId: block });
    const top = await createCardWith(deck.id, "top", "t", { blockId: block });
    await setDeps(middle.id, [base.id]);
    await setDeps(top.id, [middle.id]);

    setFakeHandler(splitInTwo);
    const { proposals } = await runJob({ deck_id: deck.id, kind: "split", card_ids: [middle.id] });
    const res = await accept(proposals[0].id);
    assert.equal(res.status, 200);

    const parts = res.body.cards.filter((c) => c.question.startsWith("deel"));
    assert.equal(parts.length, 2);
    for (const part of parts) assert.deepEqual(part.depends_on, [base.id]);
    assert.deepEqual(await depsOf(top.id), parts.map((p) => p.id).sort());
    // De afhankelijke kaart reist mee in de response (zijn depends_on wijzigde).
    const topRow = res.body.cards.find((c) => c.id === top.id);
    assert.deepEqual([...topRow.depends_on].sort(), parts.map((p) => p.id).sort());
  });

  test("eigen delen meegeven bij accepteren; één deel is geen splitsing", async () => {
    const card = await createCardWith(deck.id, "drie dingen", "a, b, c", { blockId: block });
    setFakeHandler(splitInTwo);
    const { proposals } = await runJob({ deck_id: deck.id, kind: "split", card_ids: [card.id] });

    const bad = await accept(proposals[0].id, { payload: { cards: [{ question: "q", answer: "a" }] } });
    assert.equal(bad.status, 400);

    const res = await accept(proposals[0].id, {
      payload: { cards: [1, 2, 3].map((n) => ({ question: `q${n}`, answer: `a${n}` })) },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.cards.length, 3);
  });
});

const PHOTO = { id: "a".repeat(64), ext: "webp", kind: "image", w: 800, h: 600,
  credit: { source: "https://commons.wikimedia.org/wiki/File:Turdus_merula_male.jpg" } };
const SOUND = { id: "b".repeat(64), ext: "m4a", kind: "audio", autoplay: true };

async function birdCard() {
  const card = await createCardWith(deck.id, "Welke vogel zie en hoor je?", "Merel", { blockId: block });
  await pool.query(
    `UPDATE cards SET media = $2, speech = $3, answer_check = $4 WHERE id = $1`,
    [card.id, JSON.stringify({ question: [PHOTO, SOUND], answer: [] }),
      JSON.stringify({ question_language: "nl" }), JSON.stringify({ notes: "merel" })]
  );
  return card;
}

describe("splitsen met foto en geluid", () => {
  test("de AI ziet de media en kiest per deel; spraak gaat mee, controle niet", async () => {
    const card = await birdCard();
    let seen;
    setFakeHandler(({ data }) => {
      seen = data.cards[0].media;
      return {
        splits: [{
          ref: data.cards[0].ref,
          cards: [
            { question: "Welke vogel zie je?", answer: "Merel", media: ["m1"] },
            { question: "Welke vogel hoor je?", answer: "Merel", media: ["m2", "m9"] },
            { question: "Wanneer broedt hij?", answer: "Maart", media: [] },
          ],
          note: "zien, horen, broeden",
        }],
      };
    });
    const { proposals } = await runJob({ deck_id: deck.id, kind: "split", card_ids: [card.id] });
    assert.deepEqual(seen, [
      { ref: "m1", side: "question", kind: "image", name: "Turdus merula male.jpg" },
      { ref: "m2", side: "question", kind: "audio" },
    ]);
    const parts = proposals[0].payload.cards;
    assert.deepEqual(parts[0].media, { question: [PHOTO], answer: [] });
    assert.deepEqual(parts[1].media, { question: [SOUND], answer: [] }); // m9 bestaat niet
    assert.equal(parts[2].media, null);
    assert.deepEqual(proposals[0].payload.before[0].media.question.length, 2);

    const res = await accept(proposals[0].id);
    assert.equal(res.status, 200);
    const byQ = Object.fromEntries(res.body.cards.map((c) => [c.question, c]));
    assert.deepEqual(byQ["Welke vogel zie je?"].media, { question: [PHOTO], answer: [] });
    assert.deepEqual(byQ["Welke vogel hoor je?"].media, { question: [SOUND], answer: [] });
    assert.equal(byQ["Wanneer broedt hij?"].media, null);
    for (const c of res.body.cards) {
      assert.deepEqual(c.speech, { question_language: "nl" });
      assert.equal(c.answer_check, null);
    }
  });

  test("aanpassen: eigen keuze per deel, alleen media van de bronkaart", async () => {
    const card = await birdCard();
    setFakeHandler(({ data }) => ({
      splits: [{
        ref: data.cards[0].ref,
        cards: [
          { question: "zie", answer: "Merel", media: ["m1"] },
          { question: "hoor", answer: "Merel", media: ["m2"] },
        ],
        note: "",
      }],
    }));
    const { proposals } = await runJob({ deck_id: deck.id, kind: "split", card_ids: [card.id] });

    const foreign = await accept(proposals[0].id, { payload: { cards: [
      { question: "zie", answer: "Merel", media: [{ side: "question", id: "c".repeat(64) }] },
      { question: "hoor", answer: "Merel" },
    ] } });
    assert.equal(foreign.status, 400);
    const wrongSide = await accept(proposals[0].id, { payload: { cards: [
      { question: "zie", answer: "Merel", media: [{ side: "answer", id: PHOTO.id }] },
      { question: "hoor", answer: "Merel" },
    ] } });
    assert.equal(wrongSide.status, 400);

    // Deel 1: foto weg; deel 2 zonder `media`: houdt de keuze van de AI.
    const res = await accept(proposals[0].id, { payload: { cards: [
      { question: "zie", answer: "Merel", media: [] },
      { question: "hoor (aangepast)", answer: "Merel" },
    ] } });
    assert.equal(res.status, 200);
    const byQ = Object.fromEntries(res.body.cards.map((c) => [c.question, c]));
    assert.equal(byQ.zie.media, null);
    assert.deepEqual(byQ["hoor (aangepast)"].media, { question: [SOUND], answer: [] });
  });
});

describe("samenvoegen is weg", () => {
  test("een merge-job starten kan niet meer", async () => {
    const a = await createCardWith(deck.id, "x", "y");
    const b = await createCardWith(deck.id, "x2", "y2");
    const res = await request(app).post("/v2/ai/jobs").set(auth(ownerToken))
      .send({ deck_id: deck.id, kind: "merge", card_ids: [a.id, b.id] });
    assert.equal(res.status, 400);
  });

  test("een oud samenvoeg-voorstel: accepteren 409, afwijzen kan", async () => {
    const a = await createCardWith(deck.id, "oud 1", "y");
    const b = await createCardWith(deck.id, "oud 2", "y");
    setFakeHandler(splitInTwo);
    const { job } = (await request(app).post("/v2/ai/jobs").set(auth(ownerToken))
      .send({ deck_id: deck.id, kind: "split", card_ids: [a.id] })).body;
    await waitForJob(job.id);
    const { rows } = await pool.query(
      `INSERT INTO ai_proposals (job_id, deck_id, kind, source_card_ids, source_versions, payload, position)
       SELECT $1, $2, 'merge', ARRAY[$3::uuid, $4::uuid],
              ARRAY[(SELECT updated_at FROM cards WHERE id = $3), (SELECT updated_at FROM cards WHERE id = $4)],
              '{"question":"q","answer":"a"}', 999
       RETURNING id`,
      [job.id, deck.id, a.id, b.id]
    );
    const res = await accept(rows[0].id);
    assert.equal(res.status, 409);
    assert.equal(res.body.code, "proposal_kind_removed");
    const rej = await request(app).post(`/v2/ai/proposals/${rows[0].id}/reject`).set(auth(ownerToken));
    assert.equal(rej.status, 200);
  });
});
