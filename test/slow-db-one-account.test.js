// Eén account, een trage database, en verzoeken die sneller komen dan ze
// verwerkt worden (zie slow-db.js).
import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import request from "supertest";
import app from "../src/app.js";
import { pool } from "../src/db.js";
import { slowDb } from "./slow-db.js";
import {
  tokenFor, createUser, createDeck, createCardWith, createAcceptedShare,
  createProgressWith, cleanupUser,
} from "./helpers.js";

let db, user, follower, deck, cards;
const api = (method, path, body) =>
  request(app)[method](`/v2${path}`).set({ Authorization: `Bearer ${tokenFor(user.id)}` }).send(body);
const all = (list) => Promise.all(list);
const statuses = (list) => list.map((r) => r.status).sort();
const rows = async (sql, params) => (await db.direct.query(sql, params)).rows;
const keys = async () => Object.fromEntries(
  (await rows(`SELECT id, sort_key FROM cards WHERE deck_id = $1`, [deck.id])).map((r) => [r.id, r.sort_key]));
const arrange = (order) => api("post", `/decks/${deck.id}/arrange`, {
  cards: order.map((id, i) => ({ id, sort_key: `a${i + 1}` })),
});
const keysFor = (order) => Object.fromEntries(order.map((id, i) => [id, `a${i + 1}`]));

before(async () => {
  db = await slowDb({ seed: 11 });
  user = await createUser();
  follower = await createUser();
});
beforeEach(async () => {
  deck = await createDeck(user.id, "traag");
  cards = [];
  for (let i = 0; i < 6; i++) cards.push((await createCardWith(deck.id, `v${i}`, `a${i}`)).id);
  db.slow([2, 15], [2, 15]);
});
afterEach(() => db.fast());
after(async () => {
  for (const u of [user, follower]) await cleanupUser(u.id);
  await db.close();
});

test("volgorde: snel wijzigen en weer terugdraaien eindigt precies waar het begon", async () => {
  await arrange(cards);
  const history = [cards];
  for (let i = 0; i < 6; i++) {
    const next = [...history.at(-1)];
    next.splice((i * 2) % 6, 0, ...next.splice(i, 1));
    history.push(next);
    const res = await arrange(next);
    assert.equal(res.status, 200);
    // Het antwoord hoort bij déze wijziging, niet bij een eerdere.
    assert.deepEqual(Object.fromEntries(res.body.cards.map((c) => [c.id, c.sort_key])), keysFor(next));
  }
  for (const order of history.slice(0, -1).reverse()) assert.equal((await arrange(order)).status, 200);
  assert.deepEqual(await keys(), keysFor(cards));
});

test("volgorde: acht wijzigingen tegelijk geven één hele volgorde, geen mengsel", async () => {
  const orders = Array.from({ length: 8 }, (_, i) => [...cards.slice(i % 6), ...cards.slice(0, i % 6)])
    .map((o, i) => (i > 5 ? o.reverse() : o));
  const res = await all(orders.map(arrange));
  assert.deepEqual(statuses(res), Array(8).fill(200));
  const end = JSON.stringify(Object.entries(await keys()).sort());
  assert.ok(orders.some((o) => JSON.stringify(Object.entries(keysFor(o)).sort()) === end));
});

test("dezelfde versie zes keer tegelijk bewerken: één wint, de rest krijgt 409 met de winnaar", async () => {
  const [{ updated_at: cardAt }] = await rows(`SELECT updated_at FROM cards WHERE id = $1`, [cards[0]]);
  await createProgressWith(user.id, cards[1]);
  const [{ updated_at: progressAt }] = await rows(
    `SELECT updated_at FROM user_card_progress WHERE card_id = $1`, [cards[1]]);
  // Iets later dan de rij: een Date heeft milliseconden, Postgres microseconden.
  const seen = (at) => new Date(at.getTime() + 1).toISOString();
  const cases = [
    ["question", (i) => api("put", `/cards/${cards[0]}`, { question: `q${i}`, client_updated_at: seen(cardAt) })],
    ["title", (i) => api("put", `/decks/${deck.id}`, { title: `t${i}`, client_updated_at: seen(deck.updated_at) })],
    ["stable_score", (i) => api("post", "/review/progress", {
      card_id: cards[1], remote_score: 1, stable_score: i, due_date: "2026-07-01",
      client_updated_at: seen(progressAt),
    })],
  ];
  for (const [field, send] of cases) {
    const res = await all([10, 11, 12, 13, 14, 15].map(send));
    assert.deepEqual(statuses(res), [200, 409, 409, 409, 409, 409], field);
    const won = res.find((r) => r.status === 200).body[field];
    for (const r of res.filter((x) => x.status === 409)) assert.equal(r.body.current[field], won);
  }
});

test("meer verzoeken tegelijk dan verbindingen: alles komt aan, niets blijft hangen", async () => {
  const res = await all(Array.from({ length: 40 }, (_, i) => (i % 2
    ? api("post", "/cards", { deck_id: deck.id, question: `n${i}`, answer: "a" })
    : api("post", "/cards/bulk", { deck_id: deck.id, cards: [{ question: `n${i}`, answer: "a" }] }))));
  assert.deepEqual(statuses(res), Array(40).fill(201));
  const [{ n }] = await rows(`SELECT count(*)::int AS n FROM cards WHERE deck_id = $1`, [deck.id]);
  assert.equal(n, 46);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(pool.waitingCount, 0);
  assert.equal(pool.idleCount, pool.totalCount, "elke verbinding is terug in de pool");
});

test("dezelfde kaarten vijf keer tegelijk verwijderen en terugzetten telt één keer", async () => {
  await createAcceptedShare(deck.id, user.id, follower.id);
  await createProgressWith(user.id, cards[0], { stable: 6 });
  await db.direct.query(`DELETE FROM deck_stats WHERE deck_id = $1`, [deck.id]);

  const gone = await all(Array.from({ length: 5 }, () => api("post", "/cards/bulk-delete", { card_ids: cards })));
  assert.deepEqual(statuses(gone), Array(5).fill(200));
  assert.equal(gone.reduce((n, r) => n + r.body.deleted, 0), 6);

  const back = await all(Array.from({ length: 5 }, () => api("post", "/cards/restore", { card_ids: cards })));
  assert.deepEqual(statuses(back), Array(5).fill(200));
  assert.equal(back.reduce((n, r) => n + r.body.restored_ids.length, 0), 6);

  const [stat] = await rows(
    `SELECT cards_added, cards_removed FROM deck_stats WHERE deck_id = $1 AND user_id = $2`, [deck.id, follower.id]);
  assert.deepEqual(stat, { cards_added: 6, cards_removed: 6 });
  const [p] = await rows(`SELECT stable_score, deleted_at FROM user_card_progress WHERE card_id = $1`, [cards[0]]);
  assert.deepEqual(p, { stable_score: 6, deleted_at: null });
});

test("afhankelijkheden, blokken en verplaatsen door elkaar: geen fout en een kloppend deck", async () => {
  const block = randomUUID();
  await api("put", `/decks/${deck.id}/blocks`, { blocks: [{ id: block, name: "B", depends_on: [] }] });
  const res = await all([
    ...[1, 2, 3].map((i) => api("put", `/cards/${cards[i]}/dependencies`, { depends_on: [cards[i - 1]] })),
    api("post", "/cards/set-block", { card_ids: [cards[3], cards[0]], block_id: block }),
    api("post", "/cards/set-block", { card_ids: [cards[0], cards[3]], block_id: null }),
    arrange([...cards].reverse()),
    arrange(cards),
  ]);
  // 400 mag: een afhankelijkheid over een blokgrens wordt geweigerd.
  assert.deepEqual(res.filter((r) => ![200, 400].includes(r.status)).map((r) => r.status), []);
  const [{ n }] = await rows(
    `SELECT count(*)::int AS n FROM card_dependencies cd JOIN cards a ON a.id = cd.card_id
       JOIN cards b ON b.id = cd.depends_on_card_id
      WHERE a.deck_id = $1 AND a.block_id IS DISTINCT FROM b.block_id`, [deck.id]);
  assert.equal(n, 0);
});

test("lijn valt weg midden in een wijziging: niets half, en daarna gewoon verder", async () => {
  const before = await keys();
  // Vast op de laatste kaart: het deck en de eerste kaarten zijn dan al bezig.
  const release = await db.hold(`SELECT 1 FROM cards WHERE id = $1 FOR UPDATE`, [cards[5]]);
  const block = randomUUID();
  const pending = api("post", `/decks/${deck.id}/arrange`, {
    blocks: [{ id: block, name: "half", depends_on: [] }],
    cards: cards.map((id, i) => ({ id, block_id: block, sort_key: `b${i + 1}` })),
  }).then((r) => r);
  await db.waiting(1);
  db.cut();
  const res = await pending;
  assert.ok(res.status >= 500, `kreeg ${res.status}`);
  await release();

  assert.deepEqual(await keys(), before);
  assert.deepEqual((await rows(`SELECT blocks FROM decks WHERE id = $1`, [deck.id]))[0].blocks, []);
  // De app stuurt een 5xx opnieuw.
  assert.equal((await arrange(cards)).status, 200);
  assert.deepEqual(await keys(), keysFor(cards));
});
