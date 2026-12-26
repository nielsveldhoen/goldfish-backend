// Een examen verandert op de server geen enkele due-datum: niet bij aanmaken,
// niet bij een deck erbij of eruit en niet bij een andere datum. De client
// rekent ze uit het repetitielog (ExamScheduling) en uploadt ze zelf.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import "../src/config/env.js";
import app from "../src/app.js";
import { pool } from "../src/db.js";
import {
  tokenFor, createUser, createDeck, createCard, cleanupUser, closePool,
} from "./helpers.js";

const createdUserIds = [];

async function freshUser() {
  const user = await createUser();
  createdUserIds.push(user.id);
  await pool.query(
    `INSERT INTO subscriptions (user_id, product_key) VALUES ($1, 'pro')`,
    [user.id]
  );
  return { user, token: tokenFor(user.id) };
}

after(async () => {
  for (const id of createdUserIds) await cleanupUser(id);
  await closePool();
});

const future = (days) => new Date(Date.now() + days * 864e5).toISOString();

/// Kaart met voortgang die ver in de toekomst staat.
async function cardWithProgress(userId, deckId, { dueInDays = 90 } = {}) {
  const card = await createCard(deckId);
  await pool.query(
    `INSERT INTO user_card_progress
       (user_id, card_id, remote_score, stable_score, recent_score,
        due_date, repetitions, is_core, longest_in_streak_hours)
     VALUES ($1, $2, 80, 70, 75, $3, '[3]2026*09#01&09A', false, 768)`,
    [userId, card.id, future(dueInDays)]
  );
  return card;
}

describe("Examen: due-datums blijven van de client", () => {
  test("aanmaken, deck erbij, datum schuiven, deck eruit en verwijderen", async () => {
    const { user, token } = await freshUser();
    const deckA = await createDeck(user.id, "A");
    const deckB = await createDeck(user.id, "B");
    const cards = [
      await cardWithProgress(user.id, deckA.id),
      await cardWithProgress(user.id, deckB.id),
    ];
    const row = async () => (await pool.query(
      `SELECT card_id, due_date, updated_at FROM user_card_progress
        WHERE user_id = $1 ORDER BY card_id`, [user.id])).rows;
    const before = await row();
    assert.equal(before.length, cards.length);

    const auth = (r) => r.set("Authorization", `Bearer ${token}`);
    const made = await auth(request(app).post("/v2/exams"))
      .send({ name: "Tentamen", exam_date: future(30), deck_ids: [deckA.id] });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.deepEqual(await row(), before, "aanmaken");

    for (const [what, body] of [
      ["deck erbij", { deck_ids: [deckA.id, deckB.id] }],
      ["datum schuift", { exam_date: future(10) }],
      ["deck eruit", { deck_ids: [deckB.id] }],
    ]) {
      const res = await auth(request(app).put(`/v2/exams/${made.body.id}`)).send(body);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual(await row(), before, what);
    }
    const gone = await auth(request(app).delete(`/v2/exams/${made.body.id}`));
    assert.equal(gone.status, 200);
    assert.deepEqual(await row(), before, "verwijderen");
  });
});
