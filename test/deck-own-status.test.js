// Eigen deckstatus (alleen kernkaarten, archief) op geleende decks (migratie 064).
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import app from "../src/app.js";
import { pool } from "../src/db.js";
import { tokenFor, createUser, createDeck, createAcceptedShare, cleanupUser, closePool } from "./helpers.js";

const auth = (u) => ({ "X-Client-Build": "999999", Authorization: `Bearer ${tokenFor(u.id)}` });
let owner, friend, stranger;

before(async () => {
  owner = await createUser();
  friend = await createUser();
  stranger = await createUser();
});
after(async () => {
  for (const u of [owner, friend, stranger]) await cleanupUser(u.id);
  await closePool();
});

// Alle leesroutes moeten hetzelfde zeggen: lijst, los deck, overzicht en sync.
async function statusFor(user, id) {
  const list = await request(app).get("/v2/decks").set(auth(user));
  const one = await request(app).get(`/v2/decks/${id}`).set(auth(user));
  const summary = await request(app).get("/v2/review/decks/summary").set(auth(user));
  const since = new Date(Date.now() - 3600_000).toISOString();
  const sync = await request(app).get(`/v2/sync/changes?since=${since}`).set(auth(user));
  const pick = (d) => ({ inactive: d.inactive, core_only: d.core_only });
  const out = pick(one.body);
  const synced = sync.body.decks.find((d) => d.id === id);
  assert.deepEqual(pick(list.body.find((d) => d.id === id)), out);
  assert.deepEqual(pick(synced), out);
  assert.deepEqual(pick(summary.body.find((d) => d.id === id)), out);
  assert.ok(!("effective_core_only" in synced) && !("effective_core_only" in one.body));
  return out;
}
const setState = (user, id, body) =>
  request(app).put(`/v2/decks/${id}/share-state`).set(auth(user)).send(body);

describe("deckstatus van een geleend deck", () => {
  test("core-only van de ontvanger en de eigenaar staan los van elkaar", async () => {
    const deck = await createDeck(owner.id, "Vogels");
    await createAcceptedShare(deck.id, owner.id, friend.id);
    const put = await setState(friend, deck.id, { inactive: false, core_only: true });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.deepEqual(put.body, { deck_id: deck.id, inactive: false, core_only: true });
    assert.deepEqual(await statusFor(friend, deck.id), { inactive: false, core_only: true });
    assert.deepEqual(await statusFor(owner, deck.id), { inactive: false, core_only: false });

    // De eigenaar wijzigt zijn deck: de keuze van de ontvanger blijft staan.
    await request(app).put(`/v2/decks/${deck.id}`).set(auth(owner)).send({ title: "Vogels 2", core_only: false });
    assert.deepEqual(await statusFor(friend, deck.id), { inactive: false, core_only: true });

    await setState(friend, deck.id, { inactive: false, core_only: false });
    await request(app).put(`/v2/decks/${deck.id}`).set(auth(owner)).send({ core_only: true });
    assert.deepEqual(await statusFor(friend, deck.id), { inactive: false, core_only: false });
  });

  test("een oude app stuurt alleen inactive; core-only blijft dan staan", async () => {
    const deck = await createDeck(owner.id, "Bomen");
    await createAcceptedShare(deck.id, owner.id, friend.id);
    await setState(friend, deck.id, { core_only: true });
    const put = await setState(friend, deck.id, { inactive: true });
    assert.equal(put.status, 200);
    assert.deepEqual(await statusFor(friend, deck.id), { inactive: true, core_only: true });
  });

  test("eigen tags en core-only zitten elkaar niet in de weg", async () => {
    const deck = await createDeck(owner.id, "Stenen");
    await createAcceptedShare(deck.id, owner.id, friend.id);
    await request(app).put(`/v2/decks/${deck.id}/my-tags`).set(auth(friend)).send({ tags: ["mijn"] });
    await setState(friend, deck.id, { core_only: true });
    const row = (await pool.query(
      `SELECT tags, core_only FROM deck_language_choice WHERE user_id = $1 AND deck_id = $2`,
      [friend.id, deck.id])).rows[0];
    assert.deepEqual(row, { tags: ["mijn"], core_only: true });
  });

  test("ongeldig: 400; geen toegang of eigenaar: 404 en niets bewaard", async () => {
    const deck = await createDeck(owner.id, "Wolken");
    assert.equal((await setState(stranger, deck.id, {})).status, 400);
    assert.equal((await setState(stranger, deck.id, { core_only: "ja" })).status, 400);
    assert.equal((await setState(stranger, deck.id, { core_only: true })).status, 404);
    assert.equal((await setState(owner, deck.id, { core_only: true })).status, 404);
    const n = await pool.query(`SELECT 1 FROM deck_language_choice WHERE deck_id = $1`, [deck.id]);
    assert.equal(n.rowCount, 0);
  });
});
