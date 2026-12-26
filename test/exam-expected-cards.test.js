// Schatting van het aantal kaarten bij een examen (EXAM_DAILY_GOAL_PLAN.md).
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import "../src/config/env.js";
import app from "../src/app.js";
import { pool } from "../src/db.js";
import { tokenFor, createUser, cleanupUser, closePool } from "./helpers.js";

const createdUserIds = [];
after(async () => {
  for (const id of createdUserIds) await cleanupUser(id);
  await closePool();
});

async function proToken() {
  const user = await createUser();
  createdUserIds.push(user.id);
  await pool.query(
    `INSERT INTO subscriptions (user_id, product_key) VALUES ($1, 'pro')`, [user.id]);
  return tokenFor(user.id);
}

const call = (method, path, token, body) =>
  request(app)[method](`/v2/exams${path}`)
    .set("Authorization", `Bearer ${token}`).send(body);

const exam_date = new Date(Date.now() + 30 * 864e5).toISOString();

describe("Schatting van het aantal kaarten", () => {
  test("meegeven, laten staan, wijzigen en wissen", async () => {
    const token = await proToken();
    const made = await call("post", "", token, { name: "T", exam_date, expected_cards: 300 });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.expected_cards, 300);
    const { id } = made.body;

    // Een client die het veld niet kent laat de schatting met rust.
    const renamed = await call("put", `/${id}`, token, { name: "T2" });
    assert.equal(renamed.body.expected_cards, 300);

    const changed = await call("put", `/${id}`, token, { expected_cards: 250 });
    assert.equal(changed.body.expected_cards, 250);
    assert.equal(changed.body.name, "T2");

    const cleared = await call("put", `/${id}`, token, { expected_cards: null });
    assert.equal(cleared.body.expected_cards, null);

    const list = await call("get", "", token);
    assert.equal(list.body[0].expected_cards, null);
  });

  test("zonder schatting is het veld null", async () => {
    const token = await proToken();
    const made = await call("post", "", token, { name: "T", exam_date });
    assert.equal(made.body.expected_cards, null);
  });

  test("onzin wordt geweigerd", async () => {
    const token = await proToken();
    for (const expected_cards of [0, -5, 1.5, "300", 100_001]) {
      const res = await call("post", "", token, { name: "T", exam_date, expected_cards });
      assert.equal(res.status, 400, JSON.stringify(expected_cards));
    }
  });
});
