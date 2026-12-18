// Meest gevolgde publieke decks (migratie 061): zonder zoekterm toont de
// bibliotheek GET /decks/public/popular, een wekelijks vernieuwde ranglijst.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import "../src/config/env.js";
import app from "../src/app.js";
import { tokenFor, createUser, createDeck, cleanupUser, closePool } from "./helpers.js";
import { pool } from "../src/db.js";

const createdUserIds = [];
async function freshUser() {
  const user = await createUser();
  createdUserIds.push(user.id);
  return { user, token: tokenFor(user.id) };
}

after(async () => {
  for (const id of createdUserIds) await cleanupUser(id);
  await closePool();
});

async function publicDeck(ownerId, title) {
  const deck = await createDeck(ownerId, title);
  await pool.query(`UPDATE decks SET is_public = true WHERE id = $1`, [deck.id]);
  return deck;
}

const follow = (deckId, token) => request(app)
  .post(`/v2/decks/${deckId}/follow`)
  .set("Authorization", `Bearer ${token}`);

const popular = (token) => request(app)
  .get("/v2/decks/public/popular")
  .set("Authorization", `Bearer ${token}`);

// Een verlopen momentopname nabootsen (goldfish mag DELETE, geen UPDATE).
const expireSnapshot = () => pool.query(`DELETE FROM popular_decks`);

describe("Meest gevolgde publieke decks", () => {
  test("volgorde op volgers, eigen decks eruit, follower_count erbij", async () => {
    const { user: owner, token: ownerToken } = await freshUser();
    const { token: readerToken } = await freshUser();
    const fans = [];
    for (let i = 0; i < 3; i++) fans.push((await freshUser()).token);

    const top = await publicDeck(owner.id, "Populair top GF-test");
    const mid = await publicDeck(owner.id, "Populair midden GF-test");
    const none = await publicDeck(owner.id, "Populair geen GF-test");
    for (const t of fans) assert.equal((await follow(top.id, t)).status, 201);
    assert.equal((await follow(mid.id, fans[0])).status, 201);

    await expireSnapshot();
    const res = await popular(readerToken);
    assert.equal(res.status, 200);
    assert.ok(res.body.length <= 50);
    const ids = res.body.map((d) => d.id);
    const iTop = ids.indexOf(top.id);
    const iMid = ids.indexOf(mid.id);
    assert.ok(iTop >= 0 && iMid > iTop, "top vóór midden");
    // Een deck zonder volgers mag de lijst vullen, maar na de gevolgde.
    const iNone = ids.indexOf(none.id);
    if (iNone >= 0) assert.ok(iNone > iMid);
    const topRow = res.body[iTop];
    assert.equal(topRow.follower_count, 3);
    assert.equal(topRow.title, "Populair top GF-test");
    assert.ok("card_count" in topRow && "owner_username" in topRow);

    // De eigenaar ziet zijn eigen decks niet in de lijst.
    const own = await popular(ownerToken);
    assert.equal(own.status, 200);
    assert.ok(!own.body.some((d) => d.id === top.id || d.id === mid.id));
  });

  test("lijst blijft een week staan; daarna opnieuw berekend", async () => {
    const { user: owner } = await freshUser();
    const { token: readerToken } = await freshUser();
    const fans = [];
    for (let i = 0; i < 2; i++) fans.push((await freshUser()).token);

    const a = await publicDeck(owner.id, "Weeklijst A GF-test");
    const b = await publicDeck(owner.id, "Weeklijst B GF-test");
    assert.equal((await follow(a.id, fans[0])).status, 201);

    await expireSnapshot();
    const first = await popular(readerToken);
    const order1 = first.body.map((d) => d.id);
    assert.ok(order1.indexOf(a.id) < order1.indexOf(b.id) || order1.indexOf(b.id) < 0);

    // B krijgt meer volgers, maar de momentopname is nog vers.
    for (const t of fans) assert.equal((await follow(b.id, t)).status, 201);
    const second = await popular(readerToken);
    assert.deepEqual(second.body.map((d) => d.id), order1);
    const { rows } = await pool.query(
      `SELECT follower_count FROM popular_decks WHERE deck_id = $1`, [a.id]);
    assert.equal(rows[0].follower_count, 1);

    // Ouder dan 7 dagen → opnieuw berekend: B staat nu vóór A.
    await pool.query(`DELETE FROM popular_decks`);
    const third = await popular(readerToken);
    const order3 = third.body.map((d) => d.id);
    assert.ok(order3.indexOf(b.id) >= 0 && order3.indexOf(b.id) < order3.indexOf(a.id));
  });

  test("verwijderd deck verdwijnt meteen, ook uit een verse lijst", async () => {
    const { user: owner } = await freshUser();
    const { token: readerToken } = await freshUser();
    const { token: fan } = await freshUser();
    const deck = await publicDeck(owner.id, "Weg GF-test");
    assert.equal((await follow(deck.id, fan)).status, 201);

    await expireSnapshot();
    assert.ok((await popular(readerToken)).body.some((d) => d.id === deck.id));
    await pool.query(`UPDATE decks SET deleted_at = NOW() WHERE id = $1`, [deck.id]);
    assert.ok(!(await popular(readerToken)).body.some((d) => d.id === deck.id));
  });

  test("zonder token → 401", async () => {
    const res = await request(app).get("/v2/decks/public/popular");
    assert.equal(res.status, 401);
  });
});
