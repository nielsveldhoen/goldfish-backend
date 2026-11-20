// Afhankelijkheden tussen kaarten (AI_PLAN.md §1, migratie 027):
// PUT /cards/:id/dependencies, depends_on op elke kaartrij, cyclus-weigering,
// rechten, en het opruimen van randen bij verwijderen.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import app from "../src/app.js";
import { pool } from "../src/db.js";
import {
  tokenFor, createUser, createDeck, createCardWith, createAcceptedShare, createBlock,
  cleanupUser, closePool,
} from "./helpers.js";

let owner, ownerToken, reader, readerToken, stranger, strangerToken;
let block, words, sentences, hond, kat, zin, otherDeckCard, strangerCard;

const put = (token, id, dependsOn) =>
  request(app).put(`/v2/cards/${id}/dependencies`)
    .set("Authorization", `Bearer ${token}`)
    .send({ depends_on: dependsOn });

before(async () => {
  owner = await createUser();
  ownerToken = tokenFor(owner.id);
  reader = await createUser();
  readerToken = tokenFor(reader.id);
  stranger = await createUser();
  strangerToken = tokenFor(stranger.id);

  words = await createDeck(owner.id, "Woorden");
  sentences = await createDeck(owner.id, "Zinnen");
  // Afhankelijkheden blijven binnen één deck: woorden en zin delen het deck.
  // Afhankelijkheden bestaan alleen binnen een blok (migratie 039).
  block = await createBlock(sentences.id, "Zinnen");
  hond = await createCardWith(sentences.id, "hond", "dog", { blockId: block });
  kat = await createCardWith(sentences.id, "kat", "cat", { blockId: block });
  zin = await createCardWith(sentences.id, "de hond ziet de kat", "the dog sees the cat", { blockId: block });
  otherDeckCard = await createCardWith(words.id, "muis", "mouse");
  await createAcceptedShare(sentences.id, owner.id, reader.id);

  const strangerDeck = await createDeck(stranger.id, "Vreemd");
  strangerCard = await createCardWith(strangerDeck.id, "x", "y");
});

after(async () => {
  for (const u of [owner, reader, stranger]) await cleanupUser(u.id);
  await closePool();
});

describe("PUT /cards/:id/dependencies", () => {
  test("legt een set binnen het deck en tikt updated_at", async () => {
    const res = await put(ownerToken, zin.id, [hond.id, kat.id]);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.depends_on, [hond.id, kat.id]);
    assert.ok(new Date(res.body.updated_at) > new Date(zin.updated_at));
  });

  test("vervangt de set; een lege array wist hem", async () => {
    let res = await put(ownerToken, zin.id, [kat.id]);
    assert.deepEqual(res.body.depends_on, [kat.id]);
    res = await put(ownerToken, zin.id, []);
    assert.deepEqual(res.body.depends_on, []);
    await put(ownerToken, zin.id, [hond.id, kat.id]);
  });

  test("depends_on reist mee in kaartlijst, deckfetch en sync", async () => {
    const list = await request(app).get(`/v2/cards?deck_id=${sentences.id}`)
      .set("Authorization", `Bearer ${ownerToken}`);
    assert.deepEqual(list.body.find((c) => c.id === zin.id).depends_on, [hond.id, kat.id]);

    const review = await request(app).get(`/v2/review/deck/${sentences.id}`)
      .set("Authorization", `Bearer ${readerToken}`);
    assert.deepEqual(review.body.find((c) => c.id === zin.id).depends_on, [hond.id, kat.id]);

    const since = new Date(Date.now() - 60_000).toISOString();
    const sync = await request(app).get(`/v2/sync/changes?since=${encodeURIComponent(since)}`)
      .set("Authorization", `Bearer ${ownerToken}`);
    const row = sync.body.cards.find((c) => c.id === zin.id);
    assert.deepEqual(row.depends_on, [hond.id, kat.id]);
    assert.deepEqual(sync.body.cards.find((c) => c.id === hond.id).depends_on, []);
  });

  test("een nieuwe kaart heeft een lege depends_on", async () => {
    const res = await request(app).post("/v2/cards")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ deck_id: words.id, question: "muis", answer: "mouse" });
    assert.equal(res.status, 201);
    assert.deepEqual(res.body.depends_on, []);
  });

  test("weigert zelfverwijzing en cycli", async () => {
    let res = await put(ownerToken, zin.id, [zin.id]);
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "dependency_cycle");

    // hond → zin zou zin → hond → zin sluiten.
    res = await put(ownerToken, hond.id, [zin.id]);
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "dependency_cycle");

    // Indirect: kat → muis, muis → zin (zin → kat bestaat al).
    const muis = await createCardWith(sentences.id, "muis2", "mouse", { blockId: block });
    assert.equal((await put(ownerToken, kat.id, [muis.id])).status, 200);
    res = await put(ownerToken, muis.id, [zin.id]);
    assert.equal(res.body.code, "dependency_cycle");
    // De mislukte poging liet de bestaande set intact.
    await put(ownerToken, kat.id, []);
  });

  test("twee kaarten kunnen niet van elkaar afhangen", async () => {
    const a = await createCardWith(sentences.id, "a", "1", { blockId: block });
    const b = await createCardWith(sentences.id, "b", "2", { blockId: block });
    assert.equal((await put(ownerToken, a.id, [b.id])).status, 200);
    const res = await put(ownerToken, b.id, [a.id]);
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "dependency_cycle");
    await put(ownerToken, a.id, []);
  });

  test("weigert een voorwaarde uit een ander deck, ook een eigen deck", async () => {
    const res = await put(ownerToken, zin.id, [hond.id, otherDeckCard.id]);
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "dependency_unknown_card");
    const row = await request(app).get(`/v2/cards/${zin.id}`)
      .set("Authorization", `Bearer ${ownerToken}`);
    assert.deepEqual(row.body.depends_on, [hond.id, kat.id]);
  });

  test("de database weigert een rand tussen decks (migratie 031)", async () => {
    await assert.rejects(
      pool.query(
        `INSERT INTO card_dependencies (card_id, depends_on_card_id) VALUES ($1, $2)`,
        [zin.id, otherDeckCard.id]
      ),
      /crosses decks/
    );
  });

  test("rechten: bewerken op de kaart, lezen op de voorwaarde", async () => {
    // Lezer zonder bewerkrecht: de kaart bestaat voor hem niet als bewerkbaar.
    assert.equal((await put(readerToken, zin.id, [])).status, 404);
    // Voorwaarde in een deck zonder leestoegang.
    const res = await put(ownerToken, zin.id, [strangerCard.id]);
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "dependency_unknown_card");
    // Vreemde en kapotte invoer.
    assert.equal((await put(strangerToken, zin.id, [])).status, 404);
    assert.equal((await put(ownerToken, "geen-uuid", [])).status, 404);
    assert.equal((await put(ownerToken, zin.id, "nee")).status, 400);
    assert.equal((await put(ownerToken, zin.id, ["nee"])).status, 400);
  });

  test("verwijderen van een voorwaarde ruimt de rand op en tikt de afhankelijke kaart", async () => {
    const before = (await pool.query(`SELECT updated_at FROM cards WHERE id = $1`, [zin.id])).rows[0];
    const del = await request(app).delete(`/v2/cards/${hond.id}`)
      .set("Authorization", `Bearer ${ownerToken}`);
    assert.equal(del.status, 200);

    const row = await request(app).get(`/v2/cards/${zin.id}`)
      .set("Authorization", `Bearer ${ownerToken}`);
    assert.deepEqual(row.body.depends_on, [kat.id]);
    assert.ok(new Date(row.body.updated_at) > before.updated_at);

    // Bulk-delete doet hetzelfde.
    const bulk = await request(app).post("/v2/cards/bulk-delete")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ card_ids: [kat.id] });
    assert.equal(bulk.status, 200);
    const after = await request(app).get(`/v2/cards/${zin.id}`)
      .set("Authorization", `Bearer ${ownerToken}`);
    assert.deepEqual(after.body.depends_on, []);
  });
});
