// AI stelt een blokindeling voor (AI_PLAN.md §1b, migratie 039): job-soort
// 'blocks', voorstel 'blocks', accepteren zet decks.blocks en cards.block_id.
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import app from "../src/app.js";
import { pool } from "../src/db.js";
import { waitForJob } from "../src/ai/jobs.js";
import { resetFake, setFakeHandler, fakeCalls } from "../src/ai/drivers/fake.js";
import {
  tokenFor, createUser, createDeck, createCardWith, createBlock, grantProduct,
  cleanupUser, closePool,
} from "./helpers.js";

let owner, ownerToken, deck, cards, existing;
const auth = (token) => ({ Authorization: `Bearer ${token}` });

async function runJob(body) {
  const start = await request(app).post("/v2/ai/jobs").set(auth(ownerToken)).send(body);
  assert.equal(start.status, 202, JSON.stringify(start.body));
  await waitForJob(start.body.job.id);
  const res = await request(app).get(`/v2/ai/jobs/${start.body.job.id}/proposals`).set(auth(ownerToken));
  assert.equal(res.status, 200);
  return res.body;
}
const accept = (id, body = {}) =>
  request(app).post(`/v2/ai/proposals/${id}/accept`).set(auth(ownerToken)).send(body);

before(async () => {
  owner = await createUser();
  ownerToken = tokenFor(owner.id);
  await grantProduct(owner.id);
  deck = await createDeck(owner.id, "Geologische tijd");
  existing = await createBlock(deck.id, "Oud blok");
  cards = [];
  for (const [q, a] of [["Eon 1?", "Hadeïcum"], ["Eon 2?", "Archeïcum"], ["Era 1?", "Paleozoïcum"], ["Era 2?", "Mesozoïcum"]]) {
    cards.push(await createCardWith(deck.id, q, a));
  }
});

beforeEach(() => resetFake());

after(async () => {
  await cleanupUser(owner.id);
  await closePool();
});

describe("AI-voorstel voor blokken", () => {
  test("één voorstel met de complete indeling; een bestaand blok houdt zijn id", async () => {
    const { proposals, job } = await runJob({
      deck_id: deck.id, kind: "blocks", card_ids: cards.map((c) => c.id),
    });
    assert.equal(job.kind, "blocks");
    assert.equal(proposals.length, 1);
    const p = proposals[0];
    assert.equal(p.kind, "blocks");
    // De bestaande blokken gaan mee als data.
    assert.deepEqual(fakeCalls[0].data.blocks.map((b) => b.name), ["Oud blok"]);
    const [basis, verder] = p.payload.blocks;
    assert.equal(basis.id, existing);
    assert.equal(basis.existing, true);
    assert.deepEqual(basis.card_ids, [cards[0].id, cards[1].id]);
    assert.deepEqual(verder.depends_on, [existing]);
    assert.equal(verder.cards[0].question, "Era 1?");
  });

  test("accepteren zet de blokken en de kaarten; aanpassen kan namen wijzigen", async () => {
    const { proposals } = await runJob({
      deck_id: deck.id, kind: "blocks", card_ids: cards.map((c) => c.id),
    });
    const p = proposals[0];
    const res = await accept(p.id, {
      payload: { blocks: p.payload.blocks.map((b) => ({ id: b.id, name: `${b.name}!` })) },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.deck_blocks.map((b) => b.name), ["Basis!", "Verder!"]);
    const { rows } = await pool.query(
      `SELECT question, block_id FROM cards WHERE deck_id = $1 ORDER BY question`, [deck.id]);
    const verderId = p.payload.blocks[1].id;
    assert.deepEqual(rows.map((r) => r.block_id), [existing, existing, verderId, verderId]);
    // Alle vier stonden los en verhuizen: ze komen terug met hun nieuwe blok.
    assert.equal(res.body.cards.length, 4);
  });

  test("een blok weglaten: zijn kaarten blijven waar ze stonden, de voorwaarde vervalt", async () => {
    setFakeHandler(({ data }) => ({
      blocks: [
        { key: "n1", name: "A", depends_on: ["n2"], cards: [data.cards[0].ref] },
        { key: "n2", name: "B", depends_on: ["n1"], cards: [data.cards[1].ref, "k99"] },
      ],
      note: "",
    }));
    const { proposals } = await runJob({
      deck_id: deck.id, kind: "blocks", card_ids: [cards[0].id, cards[1].id],
    });
    const [a, b] = proposals[0].payload.blocks;
    // De rand die de cirkel zou sluiten is weggelaten.
    assert.deepEqual(a.depends_on, [b.id]);
    assert.deepEqual(b.depends_on, []);
    assert.deepEqual(b.card_ids, [cards[1].id]);

    const res = await accept(proposals[0].id, { payload: { blocks: [{ id: a.id }] } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const names = res.body.deck_blocks.map((x) => x.name);
    assert.equal(names[0], "A");
    assert.ok(!names.includes("B"));
    assert.deepEqual(res.body.deck_blocks[0].depends_on, []);
  });

  test("een blokvoorstel weigert een vreemd blok bij aanpassen", async () => {
    const { proposals } = await runJob({
      deck_id: deck.id, kind: "blocks", card_ids: [cards[0].id],
    });
    const res = await accept(proposals[0].id, {
      payload: { blocks: [{ id: "00000000-0000-0000-0000-000000000000" }] },
    });
    assert.equal(res.status, 400);
  });

  test("bestaande blokken gaan mee met voorbeeldkaarten (niet de kaarten die meedoen)", async () => {
    const d = await createDeck(owner.id, "Met voorbeelden");
    const blok = await createBlock(d.id, "Werkwoorden");
    const inBlok = await createCardWith(d.id, "comer", "eten");
    await pool.query(`UPDATE cards SET block_id = $2 WHERE id = $1`, [inBlok.id, blok]);
    const nieuw = await createCardWith(d.id, "beber", "drinken");
    await runJob({ deck_id: d.id, kind: "blocks", card_ids: [nieuw.id] });
    const [b] = fakeCalls[0].data.blocks;
    assert.equal(b.name, "Werkwoorden");
    assert.deepEqual(b.example_cards, [{ question: "comer", answer: "eten" }]);
    assert.match(fakeCalls[0].system, /fits one of the existing blocks/);
  });

  test("per kaart afwijzen: card_ids houdt een deel; de rest blijft staan", async () => {
    const d = await createDeck(owner.id, "Per kaart");
    const k = [];
    for (const q of ["a", "b", "c"]) k.push(await createCardWith(d.id, q, q));
    setFakeHandler(({ data }) => ({
      blocks: [{ key: "n1", name: "Alles", depends_on: [], cards: data.cards.map((c) => c.ref) }],
      note: "",
    }));
    const { proposals } = await runJob({ deck_id: d.id, kind: "blocks", card_ids: k.map((c) => c.id) });
    const [blk] = proposals[0].payload.blocks;

    const bad = await accept(proposals[0].id, {
      payload: { blocks: [{ id: blk.id, card_ids: [k[0].id, "00000000-0000-0000-0000-000000000000"] }] },
    });
    assert.equal(bad.status, 400);

    const res = await accept(proposals[0].id, {
      payload: { blocks: [{ id: blk.id, card_ids: [k[0].id, k[2].id] }] },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const { rows } = await pool.query(
      `SELECT question, block_id FROM cards WHERE deck_id = $1 ORDER BY question`, [d.id]);
    assert.deepEqual(rows.map((r) => r.block_id), [blk.id, null, blk.id]);
  });
});
