// Verwijderde kaarten terugzetten: POST /cards/restore (queries/cardRestore.js).
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import app from "../src/app.js";
import { pool } from "../src/db.js";
import {
  tokenFor, createUser, createDeck, createAcceptedShare, createCardWith,
  createProgressWith, liveProgress, cleanupUser, closePool,
} from "./helpers.js";

let owner, editor, reader, deck;
const api = (user, method, path, body) =>
  request(app)[method](`/v2${path}`).set({ Authorization: `Bearer ${tokenFor(user.id)}` }).send(body);
const restore = (user, ids) => api(user, "post", "/cards/restore", { card_ids: ids });
const remove = (user, ids) => api(user, "post", "/cards/bulk-delete", { card_ids: ids });
const card = async (id) => (await pool.query(`SELECT * FROM cards WHERE id = $1`, [id])).rows[0];

before(async () => {
  [owner, editor, reader] = [await createUser(), await createUser(), await createUser()];
});
beforeEach(async () => {
  deck = await createDeck(owner.id, "gedeeld");
  await createAcceptedShare(deck.id, owner.id, editor.id, { canEdit: true });
  await createAcceptedShare(deck.id, owner.id, reader.id);
});
after(async () => {
  for (const u of [owner, editor, reader]) await cleanupUser(u.id);
  await closePool();
});

test("kaart en ieders voortgang komen terug, een eerdere reset niet", async () => {
  const c = await createCardWith(deck.id, "v", "a");
  await createProgressWith(owner.id, c.id, { stable: 7, core: true });
  await createProgressWith(reader.id, c.id, { stable: 3 });
  await createProgressWith(editor.id, c.id, { stable: 5 });
  assert.equal((await api(editor, "delete", `/review/progress/${c.id}`)).status, 200);
  assert.equal((await remove(editor, [c.id])).body.deleted, 1);
  assert.equal((await liveProgress(c.id)).length, 0);

  const res = await restore(editor, [c.id]);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.restored_ids, [c.id]);
  assert.equal(res.body.cards[0].question, "v");
  assert.equal((await card(c.id)).deleted_at, null);
  const rows = await liveProgress(c.id);
  assert.deepEqual(rows.map((r) => r.user_id).sort(), [owner.id, reader.id].sort());
  const own = rows.find((r) => r.user_id === owner.id);
  assert.deepEqual([own.stable_score, own.is_core], [7, true]);
});

test("ook na DELETE /cards/:id, en herhalen is onschadelijk", async () => {
  const c = await createCardWith(deck.id, "v", "a");
  await createProgressWith(owner.id, c.id);
  assert.equal((await api(owner, "delete", `/cards/${c.id}`)).status, 200);
  assert.deepEqual((await restore(owner, [c.id])).body.restored_ids, [c.id]);
  const again = await restore(owner, [c.id]);
  assert.deepEqual(again.body.restored_ids, []);
  assert.deepEqual(again.body.cards.map((x) => x.id), [c.id]);
  assert.equal((await liveProgress(c.id)).length, 1);
});

test("niet zonder schrijfrecht, niet na 7 dagen, niet in een verwijderd deck", async () => {
  const c = await createCardWith(deck.id, "v", "a");
  await remove(owner, [c.id]);
  assert.deepEqual((await restore(reader, [c.id])).body, { restored_ids: [], cards: [] });
  await pool.query(`UPDATE cards SET deleted_at = NOW() - interval '8 days' WHERE id = $1`, [c.id]);
  assert.deepEqual((await restore(owner, [c.id])).body.restored_ids, []);
  await pool.query(`UPDATE cards SET deleted_at = NOW() WHERE id = $1`, [c.id]);
  await pool.query(`UPDATE decks SET deleted_at = NOW() WHERE id = $1`, [deck.id]);
  assert.deepEqual((await restore(owner, [c.id])).body.restored_ids, []);
  assert.notEqual((await card(c.id)).deleted_at, null);
});

test("statistiek: anderen zien hem weg en weer terug, de dader niet", async () => {
  const c = await createCardWith(deck.id, "v", "a");
  await pool.query(`DELETE FROM deck_stats WHERE deck_id = $1`, [deck.id]);
  await remove(editor, [c.id]);
  await restore(editor, [c.id]);
  const { rows } = await pool.query(
    `SELECT user_id, cards_added, cards_removed FROM deck_stats WHERE deck_id = $1`, [deck.id]);
  assert.equal(rows.find((r) => r.user_id === editor.id), undefined);
  for (const u of [owner, reader]) {
    const r = rows.find((x) => x.user_id === u.id);
    assert.deepEqual([r.cards_added, r.cards_removed], [1, 1]);
  }
});

test("een gewist bestand gaat van de kaart af", async () => {
  const c = await createCardWith(deck.id, "v", "a");
  const media = { question: [{ id: "a".repeat(64), ext: "jpg", kind: "image" }], answer: [] };
  await pool.query(`UPDATE cards SET media = $2 WHERE id = $1`, [c.id, JSON.stringify(media)]);
  await remove(owner, [c.id]);
  assert.equal((await restore(owner, [c.id])).status, 200);
  assert.equal((await card(c.id)).media, null);
});

test("ongeldige invoer", async () => {
  assert.equal((await restore(owner, [])).status, 400);
  assert.equal((await restore(owner, "x")).status, 400);
  assert.deepEqual((await restore(owner, ["geen-uuid"])).body.cards, []);
});
