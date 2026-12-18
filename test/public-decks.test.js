// Publieke decks (PUBLIC_DECKS_PLAN.md): is_public is onomkeerbaar en de
// publieke bibliotheek is zoek-gestuurd (search verplicht, min. 2 tekens).
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import "../src/config/env.js";
import app from "../src/app.js";
import { tokenFor, createUser, createDeck, createAcceptedShare, cleanupUser, cleanupDeck, closePool } from "./helpers.js";
import { pool } from "../src/db.js";
import { GOLDFISH_USER_ID } from "../src/routes/admin.js";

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

describe("Publieke decks", () => {
  test("is_public is onomkeerbaar zodra er volgers zijn; idempotent true oké", async () => {
    const { user: owner, token } = await freshUser();
    const deck = await createDeck(owner.id, "Onomkeerbaar publiek GF-test");

    // Privé → privé mag gewoon (er is nog niets onomkeerbaars gebeurd).
    const stillPrivate = await request(app)
      .put(`/v2/decks/${deck.id}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ is_public: false });
    assert.equal(stillPrivate.status, 200);
    assert.equal(stillPrivate.body.is_public, false);

    const makePublic = await request(app)
      .put(`/v2/decks/${deck.id}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ is_public: true });
    assert.equal(makePublic.status, 200);
    assert.equal(makePublic.body.is_public, true);

    // Zonder volgers mag het terug naar privé (besluit 2026-12-17)…
    const undoFree = await request(app)
      .put(`/v2/decks/${deck.id}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ is_public: false });
    assert.equal(undoFree.status, 200);
    assert.equal(undoFree.body.is_public, false);
    await request(app)
      .put(`/v2/decks/${deck.id}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ is_public: true });

    // …met een volger niet meer.
    const { user: follower } = await freshUser();
    await createAcceptedShare(deck.id, owner.id, follower.id, { kind: "subscribed" });
    const undo = await request(app)
      .put(`/v2/decks/${deck.id}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ is_public: false });
    assert.equal(undo.status, 400);
    assert.equal(undo.body.error, "is_public_irreversible");

    // Nogmaals true is idempotent; een PUT zónder is_public laat de vlag staan.
    const again = await request(app)
      .put(`/v2/decks/${deck.id}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ is_public: true });
    assert.equal(again.status, 200);
    assert.equal(again.body.is_public, true);

    const titleOnly = await request(app)
      .put(`/v2/decks/${deck.id}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ title: "Nog steeds publiek GF-test" });
    assert.equal(titleOnly.status, 200);
    assert.equal(titleOnly.body.is_public, true);
  });

  test("beschrijving: opslaan getrimd, leeg wist hem, zichtbaar in de bibliotheek", async () => {
    const { user: owner, token } = await freshUser();
    const { token: readerToken } = await freshUser();
    const deck = await createDeck(owner.id, "Beschrijving qwvbz GF-test");
    const put = (body) => request(app)
      .put(`/v2/decks/${deck.id}`)
      .set("Authorization", `Bearer ${token}`)
      .send(body);

    const set = await put({ is_public: true, description: "  Zang en roep  " });
    assert.equal(set.status, 200);
    assert.equal(set.body.description, "Zang en roep");

    const found = await request(app)
      .get("/v2/decks/public?search=qwvbz")
      .set("Authorization", `Bearer ${readerToken}`);
    assert.equal(found.body.find((d) => d.id === deck.id)?.description, "Zang en roep");

    // Zonder description in de body blijft hij staan.
    assert.equal((await put({ title: "Beschrijving qwvbz 2 GF-test" })).body.description, "Zang en roep");
    // Leeg of alleen spaties = geen beschrijving.
    assert.equal((await put({ description: "   " })).body.description, null);
  });

  test("GET /decks/public vereist een zoekterm van minstens 2 tekens", async () => {
    const { user: owner, token: ownerToken } = await freshUser();
    const { token: readerToken } = await freshUser();

    const deck = await createDeck(owner.id, "Middenwoord xyzzyq GF-test");
    await request(app)
      .put(`/v2/decks/${deck.id}`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ is_public: true });

    // Geen, lege, te korte of alleen-whitespace zoekterm → 400 search_required.
    for (const qs of ["", "?search=", "?search=a", `?search=${encodeURIComponent("  a ")}`]) {
      const res = await request(app)
        .get(`/v2/decks/public${qs}`)
        .set("Authorization", `Bearer ${readerToken}`);
      assert.equal(res.status, 400, `verwacht 400 voor "${qs}"`);
      assert.equal(res.body.error, "search_required");
    }

    // Substring midden in een titelwoord matcht (ILIKE %term%).
    const mid = await request(app)
      .get("/v2/decks/public?search=zzy")
      .set("Authorization", `Bearer ${readerToken}`);
    assert.equal(mid.status, 200);
    assert.ok(mid.body.some((d) => d.id === deck.id), "middenstuk van woord moet matchen");
  });
});

describe("Publieke decks van goldfish: alleen voor beheerders", () => {
  test("niet-beheerder vindt en volgt ze niet; beheerder wel", async () => {
    const { rowCount: madeGoldfish } = await pool.query(
      `INSERT INTO users (id, email, username, password_hash, email_verified)
       VALUES ($1, 'goldfish@goldfish.test', 'goldfish', 'x', true)
       ON CONFLICT DO NOTHING`, [GOLDFISH_USER_ID]);
    const deck = await createDeck(GOLDFISH_USER_ID, "Gesteenten GFADMIN-test");
    await pool.query(`UPDATE decks SET is_public = true WHERE id = $1`, [deck.id]);
    const { user: admin, token: adminToken } = await freshUser();
    const { token: otherToken } = await freshUser();
    process.env.ADMIN_USERS = admin.username;
    try {
      const search = (token) => request(app)
        .get("/v2/decks/public?search=GFADMIN")
        .set("Authorization", `Bearer ${token}`);
      const follow = (token) => request(app)
        .post(`/v2/decks/${deck.id}/follow`)
        .set("Authorization", `Bearer ${token}`);

      const otherSearch = await search(otherToken);
      assert.equal(otherSearch.status, 200);
      assert.ok(!otherSearch.body.some((d) => d.id === deck.id));
      assert.equal((await follow(otherToken)).status, 404);

      const adminSearch = await search(adminToken);
      assert.equal(adminSearch.status, 200);
      assert.ok(adminSearch.body.some((d) => d.id === deck.id));
      assert.equal((await follow(adminToken)).status, 201);
    } finally {
      delete process.env.ADMIN_USERS;
      await cleanupDeck(deck.id);
      if (madeGoldfish) await pool.query(`DELETE FROM users WHERE id = $1`, [GOLDFISH_USER_ID]);
    }
  });
});
