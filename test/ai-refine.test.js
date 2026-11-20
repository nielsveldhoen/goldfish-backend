// Bijsturen na een AI-job (POST /ai/jobs/:id/refine): een nieuwe ronde op
// dezelfde kaarten, met de vorige voorstellen en de bijsturing erbij; de open
// voorstellen van de vorige ronde worden vervangen. Nep-driver.
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import app from "../src/app.js";
import { pool } from "../src/db.js";
import { waitForJob } from "../src/ai/jobs.js";
import { resetFake, setFakeHandler, fakeCalls } from "../src/ai/drivers/fake.js";
import {
  tokenFor, createUser, createDeck, createCardWith, grantProduct, cleanupUser, closePool,
} from "./helpers.js";

let owner, token, deck;
const auth = (t = token) => ({ Authorization: `Bearer ${t}` });

async function run(path, body) {
  const start = await request(app).post(path).set(auth()).send(body);
  assert.equal(start.status, 202, JSON.stringify(start.body));
  await waitForJob(start.body.job.id);
  const res = await request(app).get(`/v2/ai/jobs/${start.body.job.id}/proposals`).set(auth());
  return res.body;
}

before(async () => {
  owner = await createUser();
  token = tokenFor(owner.id);
  await grantProduct(owner.id);
  deck = await createDeck(owner.id, "Spaans");
});

beforeEach(() => resetFake());

after(async () => {
  await cleanupUser(owner.id);
  await closePool();
});

describe("bijsturen", () => {
  test("edit: vorige voorstellen en bijsturing gaan mee, oude open voorstellen vervallen", async () => {
    const c1 = await createCardWith(deck.id, "el perro", "de hond");
    const c2 = await createCardWith(deck.id, "el gato", "de kat");
    const c3 = await createCardWith(deck.id, "la casa", "het huis");

    // Ronde 1: c1 en c2 krijgen een voorstel, c3 niet.
    setFakeHandler(({ data }) => ({
      changes: data.cards
        .filter((c) => c.question !== "la casa")
        .map((c) => ({ ref: c.ref, action: "update", question: c.question, answer: `${c.answer}!`, note: "" })),
    }));
    const first = await run("/v2/ai/jobs", {
      deck_id: deck.id, kind: "edit", prompt: "Maak het enthousiast", card_ids: [c1.id, c2.id, c3.id],
    });
    assert.equal(first.proposals.length, 2);
    // c1 accepteren: die doet niet meer mee in de volgende ronde.
    const p1 = first.proposals.find((p) => p.source_card_ids[0] === c1.id);
    const acc = await request(app).post(`/v2/ai/proposals/${p1.id}/accept`).set(auth()).send({});
    assert.equal(acc.status, 200, JSON.stringify(acc.body));

    resetFake();
    setFakeHandler(({ data }) => ({
      changes: data.cards.map((c) => ({
        ref: c.ref, action: "update", question: c.question, answer: `${c.answer} (rustig)`, note: "",
      })),
    }));
    const second = await run(`/v2/ai/jobs/${first.job.id}/refine`, { prompt: "Toch wat rustiger" });

    // Alleen c2 en c3, met wat er vorige keer voorgesteld werd.
    const sent = fakeCalls[0];
    assert.equal(sent.data.refining, true);
    assert.deepEqual(sent.data.cards.map((c) => c.question), ["el gato", "la casa"]);
    assert.deepEqual(sent.data.cards[0].previous_suggestion,
      { action: "update", question: "el gato", answer: "de kat!" });
    assert.deepEqual(sent.data.cards[1].previous_suggestion, { action: "none" });
    assert.match(sent.instruction, /Maak het enthousiast\n\n↳ Toch wat rustiger$/);

    assert.equal(second.job.kind, "edit");
    assert.equal(second.proposals.length, 2);
    assert.match(second.job.prompt, /↳ Toch wat rustiger/);

    // De open voorstellen van ronde 1 zijn vervangen; het geaccepteerde blijft.
    const old = await pool.query(
      `SELECT source_card_ids[1] AS card, status FROM ai_proposals WHERE job_id = $1`, [first.job.id]);
    const byCard = Object.fromEntries(old.rows.map((r) => [r.card, r.status]));
    assert.equal(byCard[c1.id], "accepted");
    assert.equal(byCard[c2.id], "rejected");
  });

  test("generate: de vorige kaarten gaan mee en worden vervangen", async () => {
    setFakeHandler(() => ({ cards: [{ question: "q1", answer: "a1" }, { question: "q2", answer: "a2" }] }));
    const first = await run("/v2/ai/jobs", { deck_id: deck.id, kind: "generate", prompt: "Dieren" });
    assert.equal(first.proposals.length, 2);

    resetFake();
    setFakeHandler(() => ({ cards: [{ question: "q1 kort", answer: "a1" }] }));
    const second = await run(`/v2/ai/jobs/${first.job.id}/refine`, { prompt: "Korter" });
    assert.deepEqual(fakeCalls[0].data.previous_suggestions,
      [{ question: "q1", answer: "a1" }, { question: "q2", answer: "a2" }]);
    assert.equal(second.proposals.length, 1);
    const old = await pool.query(`SELECT status FROM ai_proposals WHERE job_id = $1`, [first.job.id]);
    assert.deepEqual(old.rows.map((r) => r.status), ["rejected", "rejected"]);
  });

  test("mislukt de bijsturing, dan blijven de oude voorstellen open", async () => {
    setFakeHandler(() => ({ cards: [{ question: "x", answer: "y" }] }));
    const first = await run("/v2/ai/jobs", { deck_id: deck.id, kind: "generate", prompt: "Iets" });
    setFakeHandler(() => {
      throw new Error("kapot");
    });
    const second = await run(`/v2/ai/jobs/${first.job.id}/refine`, { prompt: "Anders" });
    assert.equal(second.job.status, "failed");
    const old = await pool.query(`SELECT status FROM ai_proposals WHERE job_id = $1`, [first.job.id]);
    assert.deepEqual(old.rows.map((r) => r.status), ["pending"]);
  });

  test("validatie: lege bijsturing, verkeerde soort, alles al geaccepteerd", async () => {
    setFakeHandler(() => ({ cards: [{ question: "x", answer: "y" }] }));
    const gen = await run("/v2/ai/jobs", { deck_id: deck.id, kind: "generate", prompt: "Iets" });
    const empty = await request(app).post(`/v2/ai/jobs/${gen.job.id}/refine`).set(auth()).send({ prompt: "  " });
    assert.equal(empty.status, 400);

    const c = await createCardWith(deck.id, "uno", "een");
    const split = await run("/v2/ai/jobs", { deck_id: deck.id, kind: "split", card_ids: [c.id] });
    const wrong = await request(app).post(`/v2/ai/jobs/${split.job.id}/refine`).set(auth()).send({ prompt: "x" });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.body.code, "not_refinable");

    setFakeHandler(({ data }) => ({
      changes: data.cards.map((k) => ({ ref: k.ref, action: "update", question: k.question, answer: "1", note: "" })),
    }));
    const edit = await run("/v2/ai/jobs", { deck_id: deck.id, kind: "edit", prompt: "x", card_ids: [c.id] });
    await request(app).post(`/v2/ai/proposals/${edit.proposals[0].id}/accept`).set(auth()).send({});
    const none = await request(app).post(`/v2/ai/jobs/${edit.job.id}/refine`).set(auth()).send({ prompt: "x" });
    assert.equal(none.status, 409);
    assert.equal(none.body.code, "nothing_to_refine");
  });

  test("blocks: vorige indeling en weggeklikte kaarten gaan mee", async () => {
    const d = await createDeck(owner.id, "Blokken bijsturen");
    const k = [];
    for (const q of ["ser", "estar", "rojo"]) k.push(await createCardWith(d.id, q, q));
    setFakeHandler(({ data }) => ({
      blocks: [{ key: "n1", name: "Woorden", depends_on: [], cards: data.cards.map((c) => c.ref) }],
      note: "",
    }));
    const first = await run("/v2/ai/jobs", { deck_id: d.id, kind: "blocks", card_ids: k.map((c) => c.id) });

    const bad = await request(app).post(`/v2/ai/jobs/${first.job.id}/refine`).set(auth())
      .send({ prompt: "x", rejected_card_ids: ["nee"] });
    assert.equal(bad.status, 400);

    setFakeHandler(({ data }) => ({
      blocks: [
        { key: "n1", name: "Werkwoorden", depends_on: [], cards: [data.cards[0].ref, data.cards[1].ref] },
      ],
      note: "",
    }));
    const second = await run(`/v2/ai/jobs/${first.job.id}/refine`, {
      prompt: "werkwoorden apart", rejected_card_ids: [k[2].id],
    });
    const call = fakeCalls.at(-1);
    assert.equal(call.data.refining, true);
    assert.deepEqual(call.data.previous_division[0].cards, ["k1", "k2", "k3"]);
    assert.deepEqual(call.data.rejected_placements, ["k3"]);
    assert.match(call.instruction, /werkwoorden apart/);
    assert.equal(second.proposals[0].payload.blocks[0].name, "Werkwoorden");
    const old = await request(app).get(`/v2/ai/jobs/${first.job.id}/proposals`).set(auth());
    assert.equal(old.body.proposals[0].status, "rejected");

    // Beslist: niets meer bij te sturen.
    await request(app).post(`/v2/ai/proposals/${second.proposals[0].id}/reject`).set(auth()).send({});
    const none = await request(app).post(`/v2/ai/jobs/${second.job.id}/refine`).set(auth()).send({ prompt: "x" });
    assert.equal(none.status, 409);
  });

  test("zonder bewerkrecht: 404", async () => {
    setFakeHandler(() => ({ cards: [{ question: "x", answer: "y" }] }));
    const gen = await run("/v2/ai/jobs", { deck_id: deck.id, kind: "generate", prompt: "Iets" });
    const other = await createUser();
    await grantProduct(other.id);
    const res = await request(app).post(`/v2/ai/jobs/${gen.job.id}/refine`)
      .set(auth(tokenFor(other.id))).send({ prompt: "x" });
    assert.equal(res.status, 404);
    await cleanupUser(other.id);
  });
});
