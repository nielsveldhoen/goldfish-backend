// Eigen tags voor geleende decks en vertaalde tags (migratie 059).
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import app from "../src/app.js";
import { pool } from "../src/db.js";
import { waitForJob } from "../src/ai/jobs.js";
import { resetFake } from "../src/ai/drivers/fake.js";
import {
  tokenFor, createUser, createDeck, createAcceptedShare, createCardWith,
  grantProduct, cleanupUser, closePool,
} from "./helpers.js";

const H = { "X-Client-Build": "999999" };
const auth = (u) => ({ ...H, Authorization: `Bearer ${tokenFor(u.id)}` });

let owner, follower, invited;

before(async () => {
  owner = await createUser();
  follower = await createUser();
  invited = await createUser();
  for (const u of [owner, follower, invited]) await grantProduct(u.id);
});

beforeEach(() => resetFake());

after(async () => {
  for (const u of [owner, follower, invited]) await cleanupUser(u.id);
  await closePool();
});

async function makeDeck() {
  const deck = await createDeck(owner.id, "Vogels");
  await pool.query(
    `UPDATE decks SET language = 'nl', is_public = true, tags = '{vogels,natuur}' WHERE id = $1`,
    [deck.id]
  );
  await createCardWith(deck.id, "Wilde eend?", "eend");
  return deck;
}

async function translate(deckId, language) {
  const res = await request(app).post("/v2/translations").set(auth(owner)).send({ deck_id: deckId, language });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  await waitForJob(res.body.job.id);
}

// Beide leesroutes: de decklijst en de sync (met een recente since).
async function tagsFor(user, deckId) {
  const list = await request(app).get("/v2/decks").set(auth(user));
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const fromList = list.body.find((d) => d.id === deckId)?.tags;
  const since = new Date(Date.now() - 3600_000).toISOString();
  const sync = await request(app).get(`/v2/sync/changes?since=${since}`).set(auth(user));
  assert.equal(sync.status, 200, JSON.stringify(sync.body));
  const fromSync = sync.body.decks.find((d) => d.id === deckId)?.tags;
  assert.deepEqual(fromSync, fromList);
  return fromList;
}

describe("tags van geleende decks", () => {
  test("vertaling vertaalt de tags; volgen als vertaling neemt ze over, eenmalig", async () => {
    const deck = await makeDeck();
    await translate(deck.id, "en");
    const d = (await pool.query(`SELECT translations FROM decks WHERE id = $1`, [deck.id])).rows[0];
    assert.deepEqual(d.translations.en.tags, ["en-vogels", "en-natuur"]);

    const follow = await request(app).post(`/v2/decks/${deck.id}/follow`).set(auth(follower))
      .send({ language: "en" });
    assert.equal(follow.status, 201, JSON.stringify(follow.body));
    assert.equal(follow.body.chosen_language, "en");
    assert.deepEqual(follow.body.tags, ["en-vogels", "en-natuur"]);
    assert.deepEqual(await tagsFor(follower, deck.id), ["en-vogels", "en-natuur"]);

    // De eigenaar past zijn tags aan: de volger merkt er niets van.
    await pool.query(`UPDATE decks SET tags = '{dieren}' WHERE id = $1`, [deck.id]);
    assert.deepEqual(await tagsFor(follower, deck.id), ["en-vogels", "en-natuur"]);
    assert.deepEqual(await tagsFor(owner, deck.id), ["dieren"]);
  });

  test("onbekende vertaling bij volgen: 404", async () => {
    const deck = await makeDeck();
    const res = await request(app).post(`/v2/decks/${deck.id}/follow`).set(auth(follower))
      .send({ language: "fr" });
    assert.equal(res.status, 404);
  });

  test("uitgenodigd: momentopname van de tags; eigen tags blijven bij een andere taal", async () => {
    const deck = await makeDeck();
    await createAcceptedShare(deck.id, owner.id, invited.id);
    assert.deepEqual(await tagsFor(invited, deck.id), ["vogels", "natuur"]);

    const own = await request(app).put(`/v2/decks/${deck.id}/my-tags`).set(auth(invited))
      .send({ tags: [" mijn ", "mijn", "lijst"] });
    assert.equal(own.status, 200, JSON.stringify(own.body));
    assert.deepEqual(own.body.tags, ["mijn", "lijst"]);
    assert.deepEqual(await tagsFor(invited, deck.id), ["mijn", "lijst"]);

    // Een andere taal kiezen laat zelfgekozen tags staan.
    await translate(deck.id, "de");
    const choose = await request(app).put(`/v2/translations/choice/${deck.id}`).set(auth(invited))
      .send({ language: "de" });
    assert.equal(choose.status, 200, JSON.stringify(choose.body));
    assert.deepEqual(await tagsFor(invited, deck.id), ["mijn", "lijst"]);
  });

  test("taal kiezen zonder eigen tags: de tags in die taal", async () => {
    const deck = await makeDeck();
    await translate(deck.id, "es");
    const follow = await request(app).post(`/v2/decks/${deck.id}/follow`).set(auth(follower)).send({});
    assert.equal(follow.status, 201);
    assert.deepEqual(await tagsFor(follower, deck.id), ["vogels", "natuur"]);
    await request(app).put(`/v2/translations/choice/${deck.id}`).set(auth(follower)).send({ language: "es" });
    assert.deepEqual(await tagsFor(follower, deck.id), ["es-vogels", "es-natuur"]);
  });

  test("eigen tags alleen voor een ontvanger; eigenaar 404", async () => {
    const deck = await makeDeck();
    const res = await request(app).put(`/v2/decks/${deck.id}/my-tags`).set(auth(owner)).send({ tags: ["x"] });
    assert.equal(res.status, 404);
    const bad = await request(app).put(`/v2/decks/${deck.id}/my-tags`).set(auth(invited)).send({ tags: "x" });
    assert.equal(bad.status, 400);
  });
});
