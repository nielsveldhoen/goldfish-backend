// Losse wijzigingen aan blokken (`block_changes`, src/utils/blockChanges.js):
// wat de client niet noemt blijft zoals het nu op de server staat.
import { test, describe, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import request from "supertest";
import app from "../src/app.js";
import { pool } from "../src/db.js";
import {
  tokenFor, createUser, createDeck, createCardWith, createAcceptedShare, cleanupUser, closePool,
} from "./helpers.js";

const [A, B, C, D, E] = Array.from({ length: 5 }, () => randomUUID());
const block = (id, name, more = {}) => ({ id, name, depends_on: [], ...more });
let owner, reader, deck;
const send = (method, path, body, user = owner) =>
  request(app)[method](`/v2/decks/${deck.id}${path}`)
    .set({ Authorization: `Bearer ${tokenFor(user.id)}` }).send(body);
const change = (changes, user) => send("put", "/blocks", { block_changes: changes }, user);
const now = async () =>
  (await pool.query(`SELECT blocks FROM decks WHERE id = $1`, [deck.id])).rows[0].blocks;
const names = async () => (await now()).map((b) => b.name).join(" ");
const cardRow = async (id) => (await pool.query(`SELECT * FROM cards WHERE id = $1`, [id])).rows[0];

before(async () => { owner = await createUser(); reader = await createUser(); });
beforeEach(async () => {
  deck = await createDeck(owner.id, "Los");
  await createAcceptedShare(deck.id, owner.id, reader.id);
  const res = await send("put", "/blocks", { blocks: [block(A, "A"), block(B, "B", { depends_on: [A] }), block(C, "C")] });
  assert.equal(res.status, 200);
});
after(async () => {
  await cleanupUser(owner.id);
  await cleanupUser(reader.id);
  await closePool();
});

describe("PUT /decks/:id/blocks met block_changes", () => {
  test("alleen de genoemde velden veranderen; het antwoord is de hele lijst", async () => {
    let res = await change({ changed: [{ id: B, name: " Bee " }] });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.blocks, [block(A, "A"), block(B, "Bee", { depends_on: [A] }), block(C, "C")]);
    res = await change({ changed: [{ id: B, parent_id: C, sort_key: "V" }] });
    // De voorwaarde op A lag tussen broers en vervalt met de verhuizing.
    assert.deepEqual(res.body.blocks, [block(A, "A"), block(C, "C"), block(B, "Bee", { parent_id: C, sort_key: "V" })]);
    res = await change({ changed: [{ id: B, parent_id: null, sort_key: null }] });
    assert.deepEqual(res.body.blocks.find((b) => b.id === B), block(B, "Bee"));
  });

  test("een lege wijziging laat alles staan", async () => {
    const was = await now();
    assert.equal((await change({})).status, 200);
    assert.deepEqual(await now(), was);
  });

  test("erbij en eraf; kaarten en subblokken van een verdwenen blok komen in de wortel", async () => {
    await change({ added: [block(D, "D", { parent_id: A, sort_key: "V" })] });
    const card = await createCardWith(deck.id, "v", "a");
    await pool.query(`UPDATE cards SET block_id = $2 WHERE id = $1`, [card.id, A]);
    // De verwijderaar kende D nog niet: D blijft bestaan.
    assert.equal((await change({ removed: [A] })).status, 200);
    assert.deepEqual((await now()).find((b) => b.id === D), block(D, "D"));
    assert.deepEqual((await now()).find((b) => b.id === B).depends_on, []);
    assert.equal((await cardRow(card.id)).block_id, null);
  });

  test("een wijziging aan een verwijderd blok brengt het niet terug", async () => {
    await change({ removed: [A] });
    const res = await change({ changed: [{ id: A, name: "toch" }, { id: C, name: "Cee" }] });
    assert.equal(res.status, 200);
    assert.equal(await names(), "B Cee");
  });

  test("ongedaan maken: een verwijderd blok komt terug op zijn plek, met wat ervan afhing", async () => {
    const was = await now();
    await change({ removed: [A] });
    await change({
      added: [block(A, "A")],
      changed: [{ id: B, depends_on: { add: [A] } }],
      order: [[A, B, C]],
    });
    assert.deepEqual(await now(), was);
  });

  test("een herhaald verzoek voegt niets dubbel toe en zet niets terug", async () => {
    const add = { added: [block(D, "D")] };
    await change(add);
    await change({ changed: [{ id: D, name: "van een ander" }] });
    assert.equal((await change(add)).status, 200);
    assert.equal(await names(), "A B C van een ander");
  });

  test("naar iets wat er niet meer is: in de wortel, voorwaarde vervalt", async () => {
    await change({ removed: [C] });
    const res = await change({
      added: [block(D, "D", { parent_id: C, sort_key: "V", depends_on: [C, A] })],
      changed: [{ id: B, parent_id: C, sort_key: "V" }],
    });
    assert.equal(res.status, 200);
    const list = await now();
    assert.deepEqual(list.find((b) => b.id === D), block(D, "D", { depends_on: [A] }));
    assert.equal(list.find((b) => b.id === B).parent_id, undefined);
  });

  test("volgorde: een blok dat de client niet kende blijft staan", async () => {
    await change({ added: [block(D, "D")], order: [[A, D, B, C]] });
    assert.equal(await names(), "A D B C");
    await change({ order: [[C, B, A]] });
    assert.equal(await names(), "C D B A");
  });

  test("samen een ouderlus, te diep of een cirkel: geweigerd, met de echte lijst", async () => {
    await change({ changed: [{ id: B, parent_id: A }] });
    const was = await now();
    let res = await change({ changed: [{ id: A, parent_id: B }] });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "block_parent_invalid");
    assert.deepEqual(res.body.blocks, was);

    res = await change({ added: [block(D, "D", { parent_id: B }), block(E, "E", { parent_id: D })] });
    assert.equal(res.body.code, "block_too_deep");
    assert.deepEqual(await now(), was);

    await change({ changed: [{ id: A, depends_on: { add: [C] } }] });
    res = await change({ changed: [{ id: C, depends_on: { add: [A] } }] });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "block_cycle");
    assert.deepEqual(res.body.blocks, await now());
  });

  test("een cirkel via een kaart geeft ook de echte lijst", async () => {
    const card = await createCardWith(deck.id, "v", "a");
    await pool.query(`INSERT INTO card_block_dependencies (card_id, depends_on_block_id) VALUES ($1, $2)`, [card.id, A]);
    const was = await now();
    const res = await change({ changed: [{ id: A, depends_on_cards: { add: [card.id] } }] });
    assert.equal(res.body.code, "dependency_cycle");
    assert.deepEqual(res.body.blocks, was);
    assert.deepEqual(await now(), was);
  });

  test("ongeldige vorm wordt geweigerd, een lezer mag niets", async () => {
    for (const wrong of [
      null, [], "x", { added: {} }, { added: [null] }, { added: [{ id: "x", name: "x" }] },
      { added: [block(D, "")] }, { added: [block(D, "D", { depends_on_cards: ["x"] })] },
      { added: [block(D, "D", { parent_id: 5 })] }, { added: [block(D, "D", { depends_on: "x" })] },
      { removed: "x" }, { removed: ["x"] }, { removed: null },
      { changed: [{ name: "x" }] }, { changed: [{ id: A, name: "" }] }, { changed: [{ id: A, name: "x".repeat(101) }] },
      { changed: [{ id: A, parent_id: "x" }] }, { changed: [{ id: A, sort_key: "a0" }] },
      { changed: [{ id: A, depends_on: [B] }] }, { changed: [{ id: A, depends_on: { add: ["x"] } }] },
      { changed: [{ id: A, depends_on: { add: [A] } }] },
      { order: [A] }, { order: [null] }, { order: "x" },
    ]) {
      assert.equal((await change(wrong)).status, 400, JSON.stringify(wrong));
    }
    assert.equal((await send("put", "/blocks", {})).status, 400);
    assert.equal((await send("put", "/blocks", { blocks: [], block_changes: {} })).status, 400);
    assert.equal(await names(), "A B C");
    assert.equal((await change({ removed: [A] }, reader)).status, 404);
  });
});

describe("POST /decks/:id/arrange met block_changes", () => {
  test("nieuw blok en zijn kaarten in één keer", async () => {
    const card = await createCardWith(deck.id, "v", "a");
    const res = await send("post", "/arrange", {
      block_changes: { added: [block(D, "D")] }, cards: [{ id: card.id, block_id: D, sort_key: "V" }],
    });
    assert.equal(res.status, 200);
    assert.equal(await names(), "A B C D");
    assert.equal((await cardRow(card.id)).block_id, D);
  });

  test("een kaart naar een blok dat een ander weghaalde komt in de wortel, de rest gaat door", async () => {
    const [one, two] = [await createCardWith(deck.id, "v", "a"), await createCardWith(deck.id, "w", "a")];
    await change({ removed: [C] });
    const res = await send("post", "/arrange", {
      block_changes: { changed: [{ id: A, sort_key: "V" }] },
      cards: [{ id: one.id, block_id: C, sort_key: "V" }, { id: two.id, block_id: B, sort_key: "V" }],
    });
    assert.equal(res.status, 200);
    const [r1, r2] = [await cardRow(one.id), await cardRow(two.id)];
    assert.deepEqual([r1.block_id, r1.sort_key, r2.block_id, r2.sort_key], [null, null, B, "V"]);
  });
});
