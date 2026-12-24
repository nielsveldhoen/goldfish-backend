// Migratie 071: kaartmutaties van een ander tellen mee in deck_stats, die van
// jezelf niet (dat doet je app). Zie TODO 156.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import app from "../src/app.js";
import { pool } from "../src/db.js";
import { waitForJob } from "../src/ai/jobs.js";
import { resetFake, setFakeHandler } from "../src/ai/drivers/fake.js";
import {
  tokenFor, createUser, createDeck, createAcceptedShare, createBlock, createCardWith,
  createProgressWith, grantProduct, cleanupUser, closePool,
} from "./helpers.js";

let owner, editor, reader, deck;
const api = (user) => (method, path, body) =>
  request(app)[method](`/v2${path}`).set({ Authorization: `Bearer ${tokenFor(user.id)}` }).send(body);

const row = async (user, deckId = deck.id) => (await pool.query(
  `SELECT SUM(cards_added)::int AS added, SUM(cards_removed)::int AS removed, COUNT(*)::int AS rows,
          MAX(total_cards) AS total, MAX(avg_remote_score)::float AS remote
   FROM deck_stats WHERE user_id = $1 AND deck_id = $2`, [user.id, deckId])).rows[0];
const churn = async (user, deckId) => {
  const r = await row(user, deckId);
  return [r.added ?? 0, r.removed ?? 0];
};
const bulk = (user, n, deckId = deck.id) => api(user)("post", "/cards/bulk", {
  deck_id: deckId, cards: Array.from({ length: n }, (_, i) => ({ question: `v${i}`, answer: "a" })),
});

before(async () => {
  [owner, editor, reader] = [await createUser(), await createUser(), await createUser()];
  await grantProduct(owner.id);
});
beforeEach(async () => {
  resetFake();
  deck = await createDeck(owner.id, "gedeeld");
  await createAcceptedShare(deck.id, owner.id, editor.id, { canEdit: true });
  await createAcceptedShare(deck.id, owner.id, reader.id);
});
after(async () => {
  for (const u of [owner, editor, reader]) await cleanupUser(u.id);
  await closePool();
});

test("toevoegen en verwijderen: iedereen behalve de dader", async () => {
  assert.equal((await api(owner)("post", "/cards", { deck_id: deck.id, question: "v", answer: "a" })).status, 201);
  const made = (await bulk(owner, 3)).body;
  assert.deepEqual(await churn(owner), [0, 0]);
  assert.deepEqual(await churn(editor), [4, 0]);
  assert.deepEqual(await churn(reader), [4, 0]);

  assert.equal((await bulk(editor, 2)).status, 201);
  assert.deepEqual(await churn(owner), [2, 0]);
  assert.deepEqual(await churn(editor), [4, 0]);
  assert.deepEqual(await churn(reader), [6, 0]);

  await api(owner)("delete", `/cards/${made[0].id}`);
  await api(owner)("post", "/cards/bulk-delete", { card_ids: [made[1].id, made[2].id] });
  assert.deepEqual(await churn(owner), [2, 0]);
  assert.deepEqual(await churn(reader), [6, 3]);
  assert.equal((await row(reader)).total, 3);
});

test("AI-voorstel accepteren telt bij de volgers", async () => {
  const card = await createCardWith(deck.id, "wanneer en waar?", "1648, Münster");
  await pool.query(`DELETE FROM deck_stats WHERE deck_id = $1`, [deck.id]);
  setFakeHandler(({ data }) => ({
    splits: data.cards.map((c) => ({
      ref: c.ref, note: "",
      cards: [{ question: "deel 1", answer: "a" }, { question: "deel 2", answer: "b" }],
    })),
  }));
  const start = await api(owner)("post", "/ai/jobs", { deck_id: deck.id, kind: "split", card_ids: [card.id] });
  assert.equal(start.status, 202, JSON.stringify(start.body));
  await waitForJob(start.body.job.id);
  const { body } = await api(owner)("get", `/ai/jobs/${start.body.job.id}/proposals`);
  assert.equal((await api(owner)("post", `/ai/proposals/${body.proposals[0].id}/accept`, {})).status, 200);
  assert.deepEqual(await churn(owner), [0, 0]);
  // De oude kaart is deel 1: er komt er één bij en er gaat er geen weg.
  assert.deepEqual(await churn(reader), [1, 0]);
});

test("zonder dader (script): de eigenaar telt niet, de volgers wel", async () => {
  await pool.query(`INSERT INTO cards (deck_id, question, answer) VALUES ($1, 'v', 'a')`, [deck.id]);
  assert.deepEqual(await churn(owner), [0, 0]);
  assert.deepEqual(await churn(reader), [1, 0]);
});

test("gemiddelde zakt mee en de oefentellers blijven staan", async () => {
  const card = await createCardWith(deck.id, "v", "a");
  await createProgressWith(reader.id, card.id, { remote: 80 });
  await pool.query(`UPDATE deck_stats SET cards_practiced = 5 WHERE user_id = $1 AND deck_id = $2`, [reader.id, deck.id]);
  await bulk(owner, 3);
  const r = await row(reader);
  assert.deepEqual([r.rows, r.total, r.remote], [1, 4, 20]);
  const { rows } = await pool.query(
    `SELECT cards_practiced FROM deck_stats WHERE user_id = $1 AND deck_id = $2`, [reader.id, deck.id]);
  assert.equal(rows[0].cards_practiced, 5);
});

test("nieuwe kaart in een uitgezet blok telt niet", async () => {
  const block = await createBlock(deck.id);
  const card = await createCardWith(deck.id, "v", "a", { blockId: block });
  await createProgressWith(reader.id, card.id);
  await pool.query(`UPDATE user_card_progress SET inactive = true WHERE user_id = $1 AND card_id = $2`, [reader.id, card.id]);
  await pool.query(`DELETE FROM deck_stats WHERE deck_id = $1`, [deck.id]);
  await api(owner)("post", "/cards", { deck_id: deck.id, question: "v2", answer: "a", block_id: block });
  assert.deepEqual(await churn(reader), [0, 0]);
  assert.deepEqual(await churn(editor), [1, 0]);
});

test("gaan volgen telt alles, opnieuw volgen alleen wat er bij kwam", async () => {
  const open = await createDeck(owner.id, "openbaar");
  await pool.query(`UPDATE decks SET is_public = true WHERE id = $1`, [open.id]);
  await bulk(owner, 3, open.id);
  const follow = await api(reader)("post", `/decks/${open.id}/follow`, {});
  assert.ok(follow.status < 300, JSON.stringify(follow.body));
  assert.deepEqual(await churn(reader, open.id), [3, 0]);
  await api(reader)("post", `/decks/${open.id}/follow`, {});
  assert.deepEqual(await churn(reader, open.id), [3, 0]);

  assert.ok((await api(reader)("delete", `/decks/${open.id}/follow`)).status < 300);
  await bulk(owner, 2, open.id);
  assert.deepEqual(await churn(reader, open.id), [3, 0]);
  await api(reader)("post", `/decks/${open.id}/follow`, {});
  assert.deepEqual(await churn(reader, open.id), [5, 0]);
});

test("uitnodiging telt pas bij accepteren", async () => {
  const other = await createDeck(owner.id, "uitnodiging");
  await bulk(owner, 2, other.id);
  await createAcceptedShare(other.id, owner.id, reader.id);
  await pool.query(`DELETE FROM deck_shares WHERE deck_id = $1`, [other.id]);
  await pool.query(`DELETE FROM deck_stats WHERE deck_id = $1`, [other.id]);
  await pool.query(
    `INSERT INTO deck_shares (deck_id, owner_id, recipient_id, kind, accepted_at) VALUES ($1, $2, $3, 'invited', NULL)`,
    [other.id, owner.id, reader.id]);
  assert.deepEqual(await churn(reader, other.id), [0, 0]);
  assert.equal((await api(reader)("post", `/decks/${other.id}/share/accept`, {})).status, 200);
  assert.deepEqual(await churn(reader, other.id), [2, 0]);
});
