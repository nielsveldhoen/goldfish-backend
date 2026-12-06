// Eigen volgorde, geneste blokken en gemengde afhankelijkheden
// (ORDER_PLAN.md, migratie 045): POST /decks/:id/arrange, de nestregels van
// PUT /decks/:id/blocks, kaart → blok (depends_on_blocks), blok → kaart
// (depends_on_cards), en het opruimen na een verhuizing.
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

let owner, ownerToken, reader, readerToken, deck;
const auth = (token) => ({ Authorization: `Bearer ${token}` });
const putBlocks = (blocks, token = ownerToken) =>
  request(app).put(`/v2/decks/${deck.id}/blocks`).set(auth(token)).send({ blocks });
const arrange = (body, token = ownerToken) =>
  request(app).post(`/v2/decks/${deck.id}/arrange`).set(auth(token)).send(body);
const putDeps = (id, dependsOn, dependsOnBlocks) =>
  request(app).put(`/v2/cards/${id}/dependencies`).set(auth(ownerToken))
    .send({ depends_on: dependsOn, ...(dependsOnBlocks ? { depends_on_blocks: dependsOnBlocks } : {}) });
const blocksNow = async () =>
  (await pool.query(`SELECT blocks FROM decks WHERE id = $1`, [deck.id])).rows[0].blocks;
const cardRow = async (id) =>
  (await pool.query(`SELECT * FROM cards WHERE id = $1`, [id])).rows[0];

before(async () => {
  owner = await createUser();
  ownerToken = tokenFor(owner.id);
  reader = await createUser();
  readerToken = tokenFor(reader.id);
});

after(async () => {
  await cleanupUser(owner.id);
  await cleanupUser(reader.id);
  await closePool();
});

describe("geneste blokken", () => {
  const A = randomUUID(), B = randomUUID(), C = randomUUID(), D = randomUUID();

  before(async () => {
    deck = await createDeck(owner.id, "Nest");
  });

  test("tot 3 lagen; opgeslagen in pre-order, lege velden weg", async () => {
    const res = await putBlocks([
      { id: C, name: "Laag 3", parent_id: B, depends_on: [] },
      { id: A, name: "Laag 1", parent_id: null, sort_key: null, depends_on: [] },
      { id: B, name: "Laag 2", parent_id: A, sort_key: "V", depends_on: [] },
    ]);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.blocks, [
      { id: A, name: "Laag 1", depends_on: [] },
      { id: B, name: "Laag 2", depends_on: [], parent_id: A, sort_key: "V" },
      { id: C, name: "Laag 3", depends_on: [], parent_id: B },
    ]);
  });

  test("een vierde laag, een ouderlus en een onbekende ouder worden geweigerd", async () => {
    let res = await putBlocks([
      { id: A, name: "1", depends_on: [] },
      { id: B, name: "2", parent_id: A, depends_on: [] },
      { id: C, name: "3", parent_id: B, depends_on: [] },
      { id: D, name: "4", parent_id: C, depends_on: [] },
    ]);
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "block_too_deep");
    res = await putBlocks([
      { id: A, name: "1", parent_id: B, depends_on: [] },
      { id: B, name: "2", parent_id: A, depends_on: [] },
    ]);
    assert.equal(res.body.code, "block_parent_invalid");
    res = await putBlocks([{ id: A, name: "1", parent_id: randomUUID(), depends_on: [] }]);
    assert.equal(res.body.code, "block_parent_invalid");
    res = await putBlocks([{ id: A, name: "1", sort_key: "a0", depends_on: [] }]);
    assert.equal(res.body.code, "sort_key_invalid");
  });

  test("een nieuwe blokvoorwaarde alleen tussen broers en zussen", async () => {
    const res = await putBlocks([
      { id: A, name: "1", depends_on: [] },
      { id: B, name: "2", parent_id: A, depends_on: [] },
      { id: C, name: "3", depends_on: [B] },
    ]);
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "dependency_not_sibling");
  });

  test("een blok naar een andere ouder verliest zijn voorwaarden naar de oude broers", async () => {
    let res = await putBlocks([
      { id: A, name: "1", depends_on: [] },
      { id: B, name: "2", depends_on: [A] },
      { id: C, name: "3", depends_on: [B] },
    ]);
    assert.equal(res.status, 200);
    // B verhuist in A: B → A en C → B liggen niet meer tussen broers en zussen.
    res = await putBlocks([
      { id: A, name: "1", depends_on: [] },
      { id: B, name: "2", parent_id: A, depends_on: [A] },
      { id: C, name: "3", depends_on: [B] },
    ]);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const byId = new Map(res.body.blocks.map((b) => [b.id, b]));
    assert.deepEqual(byId.get(B).depends_on, []);
    assert.deepEqual(byId.get(C).depends_on, []);
  });

  test("een ouder weghalen maakt de kinderen niet wees: de route weigert", async () => {
    const res = await putBlocks([{ id: B, name: "2", parent_id: A, depends_on: [] }]);
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "block_parent_invalid");
  });
});

describe("POST /decks/:id/arrange", () => {
  const X = randomUUID(), Y = randomUUID();
  let k1, k2, k3;

  before(async () => {
    deck = await createDeck(owner.id, "Volgorde");
    await createAcceptedShare(deck.id, owner.id, reader.id);
    await pool.query(`UPDATE decks SET blocks = $2::jsonb WHERE id = $1`, [deck.id,
      JSON.stringify([{ id: X, name: "X", depends_on: [] }, { id: Y, name: "Y", depends_on: [] }])]);
    k1 = await createCardWith(deck.id, "k1", "a", { blockId: X });
    k2 = await createCardWith(deck.id, "k2", "a", { blockId: X });
    k3 = await createCardWith(deck.id, "k3", "a", { blockId: X });
  });

  test("zet sort_key en block_id in één keer en levert de rijen", async () => {
    const res = await arrange({ cards: [
      { id: k3.id, sort_key: "A" },
      { id: k1.id, sort_key: "F" },
    ] });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const rows = new Map(res.body.cards.map((r) => [r.id, r]));
    assert.equal(rows.get(k3.id).sort_key, "A");
    assert.equal(rows.get(k1.id).sort_key, "F");
    assert.equal(rows.get(k3.id).block_id, X, "block_id weglaten = blijven");
    assert.ok(Array.isArray(rows.get(k3.id).depends_on_blocks));
    assert.equal(res.body.deck.id, deck.id);
  });

  test("sort_key reist mee in de sync", async () => {
    const sync = await request(app).get(`/v2/sync/changes?since=${encodeURIComponent(new Date(Date.now() - 60000).toISOString())}`)
      .set(auth(readerToken));
    assert.equal(sync.status, 200);
    assert.equal(sync.body.cards.find((c) => c.id === k3.id).sort_key, "A");
  });

  test("weigert een ongeldige sleutel, een onbekend blok, een vreemde kaart en een lezer", async () => {
    let res = await arrange({ cards: [{ id: k1.id, sort_key: "B0" }] });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "sort_key_invalid");
    res = await arrange({ cards: [{ id: k1.id, block_id: randomUUID(), sort_key: null }] });
    assert.equal(res.body.code, "block_unknown");
    res = await arrange({ cards: [{ id: randomUUID(), sort_key: null }] });
    assert.equal(res.status, 404);
    res = await arrange({ cards: [{ id: k1.id, sort_key: null }] }, readerToken);
    assert.equal(res.status, 404);
    await assert.rejects(
      pool.query(`UPDATE cards SET sort_key = 'A0' WHERE id = $1`, [k1.id]),
      /cards_sort_key_format/
    );
  });

  test("verhuizen naar een ander blok neemt alle soorten randen mee weg", async () => {
    // k2 → k1 (kaart → kaart), k2 → Y? nee: Y is geen broer van k2 (k2 zit in X).
    let res = await putDeps(k2.id, [k1.id]);
    assert.equal(res.status, 200);
    res = await arrange({ cards: [{ id: k2.id, block_id: Y, sort_key: null }] });
    assert.equal(res.status, 200);
    const row = res.body.cards.find((r) => r.id === k2.id);
    assert.equal(row.block_id, Y);
    assert.deepEqual(row.depends_on, []);
    // Terug, zonder randen.
    await arrange({ cards: [{ id: k2.id, block_id: X, sort_key: null }] });
  });

  test("set-block wist de sleutel alleen bij een echte verhuizing", async () => {
    let res = await request(app).post("/v2/cards/set-block").set(auth(ownerToken))
      .send({ card_ids: [k3.id], block_id: X });
    assert.equal(res.status, 200);
    assert.equal((await cardRow(k3.id)).sort_key, "A");
    res = await request(app).post("/v2/cards/set-block").set(auth(ownerToken))
      .send({ card_ids: [k3.id], block_id: Y });
    assert.equal(res.status, 200);
    assert.equal((await cardRow(k3.id)).sort_key, null);
  });

  test("een blok tussen kaarten: blokken en kaarten in één transactie", async () => {
    const res = await arrange({
      blocks: [
        { id: X, name: "X", depends_on: [] },
        { id: Y, name: "Y", parent_id: X, sort_key: "C", depends_on: [] },
      ],
      cards: [{ id: k1.id, sort_key: "B" }, { id: k2.id, sort_key: "D" }],
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const y = res.body.deck.blocks.find((b) => b.id === Y);
    assert.equal(y.parent_id, X);
    assert.equal(y.sort_key, "C");
    // k3 zat in Y en verhuist mee: zijn blok bestaat nog.
    assert.equal((await cardRow(k3.id)).block_id, Y);
  });
});

describe("gemengde afhankelijkheden", () => {
  const P = randomUUID(), S = randomUUID(), T = randomUUID();
  let inP, inP2, loose, inS;

  before(async () => {
    deck = await createDeck(owner.id, "Gemengd");
    // P (wortel) met daarin kaarten en de subblokken S en T.
    await pool.query(`UPDATE decks SET blocks = $2::jsonb WHERE id = $1`, [deck.id, JSON.stringify([
      { id: P, name: "P", depends_on: [] },
      { id: S, name: "S", parent_id: P, depends_on: [] },
      { id: T, name: "T", parent_id: P, depends_on: [] },
    ])]);
    inP = await createCardWith(deck.id, "inP", "a", { blockId: P });
    inP2 = await createCardWith(deck.id, "inP2", "a", { blockId: P });
    inS = await createCardWith(deck.id, "inS", "a", { blockId: S });
    loose = await createCardWith(deck.id, "los", "a");
  });

  test("kaart → blok tussen broers en zussen; reist mee als depends_on_blocks", async () => {
    let res = await putDeps(inP.id, [], [S]);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.depends_on_blocks, [S]);
    // Een losse kaart mag van een wortelblok afhangen.
    res = await putDeps(loose.id, [], [P]);
    assert.equal(res.status, 200);
    // Maar niet van een subblok (andere plek).
    res = await putDeps(loose.id, [], [S]);
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "dependency_not_sibling");
    res = await putDeps(loose.id, [], [randomUUID()]);
    assert.equal(res.body.code, "block_unknown");
    // depends_on_blocks weglaten laat de set staan.
    res = await putDeps(inP.id, [inP2.id]);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.depends_on_blocks, [S]);
  });

  test("blok → kaart tussen broers en zussen", async () => {
    let res = await putBlocks([
      { id: P, name: "P", depends_on: [] },
      { id: S, name: "S", parent_id: P, depends_on: [] },
      { id: T, name: "T", parent_id: P, depends_on: [S], depends_on_cards: [inP2.id] },
    ]);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.blocks.find((b) => b.id === T).depends_on_cards, [inP2.id]);
    // Een kaart op een andere plek: geweigerd.
    res = await putBlocks([
      { id: P, name: "P", depends_on: [] },
      { id: S, name: "S", parent_id: P, depends_on: [] },
      { id: T, name: "T", parent_id: P, depends_on: [S], depends_on_cards: [inP2.id, inS.id] },
    ]);
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "dependency_not_sibling");
  });

  test("een gemengde cyclus wordt geweigerd", async () => {
    // T wacht op inP2; inP2 → T sluit de cirkel.
    let res = await putDeps(inP2.id, [], [T]);
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "dependency_cycle");
    // Andersom via de blokken: inP → S bestaat; S → inP sluit de cirkel.
    res = await putBlocks([
      { id: P, name: "P", depends_on: [] },
      { id: S, name: "S", parent_id: P, depends_on: [], depends_on_cards: [inP.id] },
      { id: T, name: "T", parent_id: P, depends_on: [S], depends_on_cards: [inP2.id] },
    ]);
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "dependency_cycle");
  });

  test("een kaart naar een andere plek: kaart → blok en blok → kaart vervallen", async () => {
    const res = await arrange({ cards: [
      { id: inP.id, block_id: null, sort_key: null },
      { id: inP2.id, block_id: null, sort_key: null },
    ] });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const rows = new Map(res.body.cards.map((r) => [r.id, r]));
    assert.deepEqual(rows.get(inP.id).depends_on_blocks, []);
    // Samen verhuisd: inP → inP2 blijft (allebei in de wortel).
    assert.deepEqual(rows.get(inP.id).depends_on, [inP2.id]);
    const t = (await blocksNow()).find((b) => b.id === T);
    assert.equal(t.depends_on_cards, undefined);
    assert.deepEqual(t.depends_on, [S]);
  });

  test("een verwijderde kaart verdwijnt uit depends_on_cards", async () => {
    await arrange({ cards: [{ id: inP2.id, block_id: P, sort_key: null }] });
    let res = await putBlocks([
      { id: P, name: "P", depends_on: [] },
      { id: S, name: "S", parent_id: P, depends_on: [] },
      { id: T, name: "T", parent_id: P, depends_on: [S], depends_on_cards: [inP2.id] },
    ]);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    res = await request(app).delete(`/v2/cards/${inP2.id}`).set(auth(ownerToken));
    assert.equal(res.status, 200);
    const t = (await blocksNow()).find((b) => b.id === T);
    assert.equal(t.depends_on_cards, undefined);
  });

  test("een blok weg: kaarten die erop wachtten verliezen die rand", async () => {
    let res = await putDeps(loose.id, [], [P]);
    assert.equal(res.status, 200);
    res = await putBlocks([]);
    assert.equal(res.status, 200);
    const { rows } = await pool.query(
      `SELECT 1 FROM card_block_dependencies WHERE card_id = $1`, [loose.id]);
    assert.equal(rows.length, 0);
    assert.equal((await cardRow(inS.id)).block_id, null);
  });
});
