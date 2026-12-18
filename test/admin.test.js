// GET /admin/users: alleen voor ADMIN_USERS, met de gebruikscijfers per gebruiker.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import app from "../src/app.js";
import { pool } from "../src/db.js";
import { tokenFor, createUser, createDeck, createCard, createProgress, cleanupUser, closePool } from "./helpers.js";

let admin, other, deck;

before(async () => {
  admin = await createUser();
  other = await createUser();
  process.env.ADMIN_USERS = admin.username;
  deck = await createDeck(other.id);
  await pool.query(
    `UPDATE decks SET blocks = $2::jsonb WHERE id = $1`,
    [deck.id, JSON.stringify([
      { id: "11111111-1111-4111-8111-111111111111", name: "A", depends_on: [] },
      { id: "22222222-2222-4222-8222-222222222222", name: "B", depends_on: [] },
    ])]
  );
  await pool.query(
    `INSERT INTO exams (owner_id, name, exam_date) VALUES ($1, 'Toets', NOW() + INTERVAL '7 days')`,
    [other.id]
  );
  const card = await createCard(deck.id);
  await createProgress(other.id, card.id);
  await pool.query(
    `INSERT INTO deck_stats (user_id, deck_id, date, cards_practiced, cards_correct_first_try,
                             core_cards_practiced, core_correct_first_try)
     VALUES ($1, $2, CURRENT_DATE, 12, 9, 0, 0), ($1, $2, CURRENT_DATE - 40, 5, 5, 0, 0)`,
    [other.id, deck.id]
  );
});

after(async () => {
  delete process.env.ADMIN_USERS;
  await pool.query(`DELETE FROM deck_stats WHERE user_id = $1`, [other.id]);
  await cleanupUser(other.id);
  await cleanupUser(admin.id);
  await closePool();
});

describe("GET /admin/users", () => {
  test("niet-admin: 404", async () => {
    const res = await request(app).get("/v2/admin/users").set("Authorization", `Bearer ${tokenFor(other.id)}`);
    assert.equal(res.status, 404);
  });

  test("zonder token: 401", async () => {
    const res = await request(app).get("/v2/admin/users");
    assert.equal(res.status, 401);
  });

  test("admin ziet iedereen met gebruikscijfers", async () => {
    const res = await request(app).get("/v2/admin/users").set("Authorization", `Bearer ${tokenFor(admin.id)}`);
    assert.equal(res.status, 200);
    const u = res.body.users.find((x) => x.id === other.id);
    assert.ok(u, "de andere gebruiker staat erin");
    assert.equal(u.username, other.username);
    assert.equal(u.decks, 1);
    assert.equal(u.cards, 1);
    assert.equal(u.blocks, 2);
    assert.equal(u.exams, 1);
    assert.equal(u.practiced_total, 17);
    assert.equal(u.practiced_7d, 12);
    assert.equal(u.practiced_30d, 12);
    assert.equal(u.active_days_30d, 1);
    assert.ok(u.last_active_at);
    assert.equal(typeof u.ai_usd, "number");
    assert.ok(!("password_hash" in u), "geen wachtwoordhash");
    assert.ok(res.body.users.some((x) => x.id === admin.id));
  });
});
