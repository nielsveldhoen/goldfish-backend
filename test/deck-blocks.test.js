// Blokken binnen een deck (AI_PLAN.md §1b, migratie 038):
// PUT /decks/:id/blocks, POST /cards/set-block, afhankelijkheden alleen
// binnen één blok, en blocks/block_id in de sync.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import request from "supertest";
import app from "../src/app.js";
import { pool } from "../src/db.js";
import {
  tokenFor, createUser, createDeck, createCardWith, createAcceptedShare,
  cleanupUser, closePool,
} from "./helpers.js";

let owner, ownerToken, editor, editorToken, reader, readerToken;
let deck, otherDeck, eon, era, era2, period, otherCard;
const EONS = randomUUID();
const ERAS = randomUUID();
const PERIODS = randomUUID();

const auth = (token) => ({ Authorization: `Bearer ${token}` });
const putBlocks = (token, deckId, blocks) =>
  request(app).put(`/v2/decks/${deckId}/blocks`).set(auth(token)).send({ blocks });
const setBlock = (token, cardIds, blockId) =>
  request(app).post("/v2/cards/set-block").set(auth(token))
    .send({ card_ids: cardIds, block_id: blockId });
const putDeps = (token, id, dependsOn) =>
  request(app).put(`/v2/cards/${id}/dependencies`).set(auth(token))
    .send({ depends_on: dependsOn });

const threeBlocks = [
  { id: EONS, name: "Eonen", depends_on: [] },
  { id: ERAS, name: "Era's", depends_on: [EONS] },
  { id: PERIODS, name: "Perioden", depends_on: [ERAS] },
];

before(async () => {
  owner = await createUser();
  ownerToken = tokenFor(owner.id);
  editor = await createUser();
  editorToken = tokenFor(editor.id);
  reader = await createUser();
  readerToken = tokenFor(reader.id);

  deck = await createDeck(owner.id, "Geologische tijd");
  otherDeck = await createDeck(owner.id, "Ander deck");
  eon = await createCardWith(deck.id, "Eon na het Proterozoïcum?", "Fanerozoïcum");
  era = await createCardWith(deck.id, "Eerste era van het Fanerozoïcum?", "Paleozoïcum");
  era2 = await createCardWith(deck.id, "Tweede era?", "Mesozoïcum");
  period = await createCardWith(deck.id, "Eerste periode van het Paleozoïcum?", "Cambrium");
  otherCard = await createCardWith(otherDeck.id, "x", "y");
  await createAcceptedShare(deck.id, owner.id, editor.id, { canEdit: true });
  await createAcceptedShare(deck.id, owner.id, reader.id);
});

after(async () => {
  for (const u of [owner, editor, reader]) await cleanupUser(u.id);
  await closePool();
});

describe("PUT /decks/:id/blocks", () => {
  test("slaat de lijst op en geeft het deck terug", async () => {
    const res = await putBlocks(ownerToken, deck.id, threeBlocks);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.blocks, threeBlocks);
    assert.equal(res.body.can_edit, true);
  });

  test("een editor mag blokken indelen, een lezer niet", async () => {
    let res = await putBlocks(editorToken, deck.id, threeBlocks);
    assert.equal(res.status, 200);
    assert.equal(res.body.role, "recipient");
    res = await putBlocks(readerToken, deck.id, threeBlocks);
    assert.equal(res.status, 404);
  });

  test("weigert cycli, zelfverwijzing, onbekende blokken en lege namen", async () => {
    let res = await putBlocks(ownerToken, deck.id, [
      { id: EONS, name: "A", depends_on: [ERAS] },
      { id: ERAS, name: "B", depends_on: [EONS] },
    ]);
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "block_cycle");

    res = await putBlocks(ownerToken, deck.id, [{ id: EONS, name: "A", depends_on: [EONS] }]);
    assert.equal(res.body.code, "block_cycle");

    res = await putBlocks(ownerToken, deck.id, [{ id: EONS, name: "A", depends_on: [randomUUID()] }]);
    assert.equal(res.body.code, "block_unknown");

    res = await putBlocks(ownerToken, deck.id, [{ id: EONS, name: "  ", depends_on: [] }]);
    assert.equal(res.body.code, "blocks_invalid");

    res = await putBlocks(ownerToken, deck.id, [{ id: "nope", name: "A" }]);
    assert.equal(res.body.code, "blocks_invalid");

    res = await putBlocks(ownerToken, deck.id, "geen lijst");
    assert.equal(res.status, 400);

    // De oude lijst staat er nog.
    const { rows } = await pool.query(`SELECT blocks FROM decks WHERE id = $1`, [deck.id]);
    assert.deepEqual(rows[0].blocks, threeBlocks);
  });
});

describe("POST /cards/set-block", () => {
  test("zet kaarten in een blok en levert de rijen", async () => {
    let res = await setBlock(ownerToken, [eon.id], EONS);
    assert.equal(res.status, 200);
    assert.equal(res.body[0].block_id, EONS);
    res = await setBlock(editorToken, [era.id, era2.id], ERAS);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.map((r) => r.block_id), [ERAS, ERAS]);
    res = await setBlock(ownerToken, [period.id], PERIODS);
    assert.equal(res.status, 200);
  });

  test("weigert een onbekend blok, een ander deck en een lezer", async () => {
    let res = await setBlock(ownerToken, [eon.id], randomUUID());
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "block_unknown");

    res = await setBlock(ownerToken, [eon.id, otherCard.id], EONS);
    assert.equal(res.status, 400);

    res = await setBlock(readerToken, [eon.id], null);
    assert.equal(res.status, 404);

    res = await setBlock(ownerToken, [], EONS);
    assert.equal(res.status, 400);
  });

  test("blocks en block_id reizen mee in de sync", async () => {
    const since = new Date(Date.now() - 60_000).toISOString();
    const sync = await request(app)
      .get(`/v2/sync/changes?since=${encodeURIComponent(since)}`)
      .set(auth(readerToken));
    assert.equal(sync.status, 200);
    assert.deepEqual(sync.body.decks.find((d) => d.id === deck.id).blocks, threeBlocks);
    assert.equal(sync.body.cards.find((c) => c.id === era.id).block_id, ERAS);
    // Ook de volledige deckfetch (eerste opening) draagt het blok.
    const full = await request(app).get(`/v2/review/deck/${deck.id}`).set(auth(readerToken));
    assert.equal(full.body.find((c) => c.id === era.id).block_id, ERAS);
  });
});

describe("afhankelijkheden alleen binnen één blok", () => {
  test("binnen het blok mag het", async () => {
    const res = await putDeps(ownerToken, era2.id, [era.id]);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.depends_on, [era.id]);
  });

  test("over een blokgrens niet", async () => {
    const res = await putDeps(ownerToken, period.id, [era.id]);
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "dependency_other_block");
  });

  test("de database weigert het ook (trigger)", async () => {
    await assert.rejects(
      pool.query(
        `INSERT INTO card_dependencies (card_id, depends_on_card_id) VALUES ($1, $2)`,
        [period.id, era.id]
      ),
      /crosses blocks/
    );
  });

  test("een kaart naar een ander blok verliest zijn randen over de grens", async () => {
    const res = await setBlock(ownerToken, [era.id], PERIODS);
    assert.equal(res.status, 200);
    const era2Row = res.body.find((r) => r.id === era2.id);
    assert.ok(era2Row, "de afhankelijke kaart komt mee terug");
    assert.deepEqual(era2Row.depends_on, []);
    await setBlock(ownerToken, [era.id], ERAS);
  });

  test("een verdwenen blok maakt zijn kaarten los; samen los houden ze hun rand", async () => {
    await putDeps(ownerToken, era2.id, [era.id]);
    const res = await putBlocks(ownerToken, deck.id, threeBlocks.filter((b) => b.id !== ERAS)
      .map((b) => (b.id === PERIODS ? { ...b, depends_on: [] } : b)));
    assert.equal(res.status, 200);
    const { rows } = await pool.query(
      `SELECT id, block_id FROM cards WHERE id = ANY($1::uuid[]) ORDER BY id`,
      [[era.id, era2.id]]
    );
    assert.deepEqual(rows.map((r) => r.block_id), [null, null]);
    // Allebei in de wortel: nog steeds broers en zussen (besluit 2026-11-30,
    // de wortel is ook een plek), dus de rand blijft.
    const deps = await pool.query(
      `SELECT depends_on_card_id FROM card_dependencies WHERE card_id = $1`, [era2.id]);
    assert.deepEqual(deps.rows.map((r) => r.depends_on_card_id), [era.id]);
  });

  test("losse kaarten mogen van elkaar afhangen, niet van een kaart in een blok", async () => {
    let res = await putDeps(ownerToken, era2.id, []);
    assert.equal(res.status, 200);
    res = await putDeps(ownerToken, era2.id, [era.id]);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.depends_on, [era.id]);
    // period zit nog in PERIODS: een andere plek.
    res = await putDeps(ownerToken, era2.id, [period.id]);
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "dependency_other_block");
    await assert.rejects(
      pool.query(
        `INSERT INTO card_dependencies (card_id, depends_on_card_id) VALUES ($1, $2)`,
        [era2.id, period.id]
      ),
      /crosses blocks/
    );
  });
});

describe("nieuwe kaart direct in een blok", () => {
  test("POST /cards en /cards/bulk nemen block_id mee; een onbekend blok wordt los", async () => {
    let res = await request(app).post("/v2/cards").set(auth(ownerToken))
      .send({ deck_id: deck.id, question: "Fanerozoïcum?", answer: "eon", block_id: EONS });
    assert.equal(res.status, 201);
    assert.equal(res.body.block_id, EONS);

    res = await request(app).post("/v2/cards").set(auth(ownerToken))
      .send({ deck_id: deck.id, question: "Weg?", answer: "x", block_id: randomUUID() });
    assert.equal(res.status, 201);
    assert.equal(res.body.block_id, null);

    res = await request(app).post("/v2/cards/bulk").set(auth(editorToken)).send({
      deck_id: deck.id,
      cards: [
        { question: "a", answer: "1", block_id: PERIODS },
        { question: "b", answer: "2" },
      ],
    });
    assert.equal(res.status, 201);
    assert.deepEqual(res.body.map((c) => c.block_id), [PERIODS, null]);
  });
});
