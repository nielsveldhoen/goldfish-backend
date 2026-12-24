// Een kaart met de hand splitsen: POST /cards/:id/split (queries/cardSplit.js).
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import request from "supertest";
import WebSocket from "ws";
import app from "../src/app.js";
import { pool } from "../src/db.js";
import { createWsServer } from "../src/ws.js";
import { keysBetween } from "../src/utils/sortKeys.js";
import {
  tokenFor, createUser, createDeck, createAcceptedShare, createBlock, createCardWith,
  createProgressWith, liveProgress, cleanupUser, closePool,
} from "./helpers.js";

let owner, editor, reader, deck;
const api = (user, method, path, body) =>
  request(app)[method](`/v2${path}`).set({ Authorization: `Bearer ${tokenFor(user.id)}` }).send(body);
const split = (user, card, parts, base = { question: card.question, answer: card.answer }) =>
  api(user, "post", `/cards/${card.id}/split`, { base, parts });
const TWO = [{ question: "wanneer?", answer: "1648" }, { question: "waar?", answer: "Münster" }];
const make = async (q = "wanneer en waar?", opts) => {
  const c = await createCardWith(deck.id, q, "1648, Münster", opts);
  return { ...c, question: q, answer: "1648, Münster" };
};
const card = async (id) => (await pool.query(`SELECT * FROM cards WHERE id = $1`, [id])).rows[0];
const at = (id, ms) => pool.query(
  `UPDATE cards SET created_at = '2026-01-01T00:00:00Z'::timestamptz + $2 * interval '1 ms' WHERE id = $1`, [id, ms]);
const set = (id, col, v) => pool.query(`UPDATE cards SET ${col} = $2 WHERE id = $1`, [id, v]);

// De volgorde zoals de app die toont (kaarten op één plek, zonder blokken).
const order = async (blockId = null) => (await pool.query(
  `SELECT question FROM cards WHERE deck_id = $1 AND deleted_at IS NULL AND block_id IS NOT DISTINCT FROM $2
   ORDER BY sort_key NULLS LAST, date_trunc('milliseconds', created_at), id`, [deck.id, blockId]
)).rows.map((r) => r.question);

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

test("deel 1 houdt de id; elk deel krijgt ieders voortgang, kern en uit-stand", async () => {
  const c = await make();
  await createProgressWith(owner.id, c.id, { stable: 7, core: true, repetitions: "o" });
  await createProgressWith(reader.id, c.id, { stable: 3, repetitions: "r" });
  await pool.query(`UPDATE user_card_progress SET inactive = true WHERE card_id = $1 AND user_id = $2`, [c.id, reader.id]);
  const res = await split(editor, c, [...TWO, { question: "wie?", answer: "Spanje" }]);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.created_card_ids.length, 2);
  assert.equal((await card(c.id)).question, "wanneer?");
  for (const id of [c.id, ...res.body.created_card_ids]) {
    const rows = await liveProgress(id);
    const of = (u) => rows.find((r) => r.user_id === u.id);
    assert.deepEqual([of(owner).stable_score, of(owner).is_core, of(owner).repetitions], [7, true, "o"]);
    assert.deepEqual([of(reader).stable_score, of(reader).inactive], [3, true]);
  }
});

test("statistiek: anderen zien n-1 erbij met de echte scores; uitgezet telt niet; de dader niet", async () => {
  const c = await make();
  await createProgressWith(owner.id, c.id, { remote: 8 });
  await createProgressWith(reader.id, c.id, { remote: 8 });
  await pool.query(`UPDATE user_card_progress SET inactive = true WHERE card_id = $1 AND user_id = $2`, [c.id, reader.id]);
  await pool.query(`DELETE FROM deck_stats WHERE deck_id = $1`, [deck.id]);
  assert.equal((await split(editor, c, TWO)).status, 200);
  const { rows } = await pool.query(
    `SELECT user_id, cards_added, cards_removed, avg_remote_score::float AS remote FROM deck_stats WHERE deck_id = $1`, [deck.id]);
  assert.deepEqual(rows, [{ user_id: owner.id, cards_added: 1, cards_removed: 0, remote: 8 }]);
});

test("rechten, invoer en een intussen gewijzigde kaart", async () => {
  const c = await make();
  assert.equal((await split(reader, c, TWO)).status, 404);
  assert.equal((await split(owner, c, [TWO[0]])).status, 400);
  assert.equal((await split(owner, c, [TWO[0], TWO[0]])).status, 400);
  assert.equal((await split(owner, c, [TWO[0], { question: "x", answer: "  " }])).status, 400);
  const stale = await split(owner, c, TWO, { question: "ouder", answer: "ouder" });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "card_changed");
  assert.equal(stale.body.current.question, c.question);
  assert.deepEqual(await order(), [c.question]);
  // Nog een keer versturen na succes maakt geen dubbele delen.
  assert.equal((await split(owner, c, TWO)).status, 200);
  assert.equal((await split(owner, c, TWO)).status, 409);
  assert.equal((await order()).length, 2);
});

test("plek: zonder sleutel, met sleutel en als er geen ruimte is", async () => {
  const [a, b, c] = [await make("a"), await make("b"), await make("c")];
  for (const [i, x] of [a, b, c].entries()) await at(x.id, i * 1000);
  const before = (await card(c.id)).updated_at;
  await split(owner, a, TWO);
  assert.deepEqual(await order(), ["wanneer?", "waar?", "b", "c"]);
  assert.deepEqual((await card(c.id)).updated_at, before, "andere kaarten blijven onaangeraakt");

  for (const [x, k] of [[a, "V"], [b, "k"], [c, "s"]]) await set(x.id, "sort_key", k);
  await split(owner, b, [{ question: "b1", answer: "1" }, { question: "b2", answer: "2" }, { question: "b3", answer: "3" }]);
  assert.deepEqual(await order(), ["wanneer?", "b1", "b2", "b3", "c", "waar?"]);
});

test("plek: zelfde milliseconde en blokken ertussen geeft iedereen een sleutel", async () => {
  const outer = await createBlock(deck.id, "buiten");
  const inner = await createBlock(deck.id, "binnen");
  await pool.query(
    `UPDATE decks SET blocks = (SELECT jsonb_agg(CASE WHEN b->>'id' = $2 THEN b || jsonb_build_object('parent_id', $3::text) ELSE b END)
       FROM jsonb_array_elements(blocks) b) WHERE id = $1`, [deck.id, inner, outer]);
  const cards = [];
  for (const q of ["a", "b", "c"]) cards.push(await make(q, { blockId: outer }));
  for (const c of cards) await at(c.id, 0);
  const shown = await order(outer);
  const target = cards.find((c) => c.question === shown[1]);
  const res = await split(owner, target, TWO);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(await order(outer), [shown[0], "wanneer?", "waar?", shown[2]]);
  // Het subblok stond vóór de kaarten en blijft daar.
  const key = res.body.deck_blocks.find((b) => b.id === inner).sort_key;
  assert.ok(key < (await card(cards.find((c) => c.question === shown[0]).id)).sort_key);
});

test("afhankelijkheden: kaart en blok, beide kanten op", async () => {
  const block = await createBlock(deck.id, "blok");
  const waiting = await createBlock(deck.id, "wacht");
  const base = await make("basis");
  const c = await make();
  const top = await make("top");
  await api(owner, "put", `/cards/${c.id}/dependencies`, { depends_on: [base.id], depends_on_blocks: [block] });
  await api(owner, "put", `/cards/${top.id}/dependencies`, { depends_on: [c.id] });
  await pool.query(
    `UPDATE decks SET blocks = (SELECT jsonb_agg(CASE WHEN b->>'id' = $2 THEN b || jsonb_build_object('depends_on_cards', jsonb_build_array($3::text)) ELSE b END)
       FROM jsonb_array_elements(blocks) b) WHERE id = $1`, [deck.id, waiting, c.id]);
  const res = await split(owner, c, TWO);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const [fresh] = res.body.created_card_ids;
  const of = (id) => res.body.cards.find((x) => x.id === id);
  assert.deepEqual([of(fresh).depends_on, of(fresh).depends_on_blocks], [[base.id], [block]]);
  assert.deepEqual([...of(top.id).depends_on].sort(), [c.id, fresh].sort());
  assert.deepEqual(res.body.deck_blocks.find((b) => b.id === waiting).depends_on_cards, [c.id, fresh]);
});

test("vertaling: een nieuw deel staat er in de brontekst, als verouderd", async () => {
  const c = await make();
  await set(c.id, "translations", JSON.stringify({ en: { question: "when and where?", answer: "1648, Münster", source: "human" } }));
  const res = await split(owner, c, TWO);
  const fresh = (await card(res.body.created_card_ids[0])).translations.en;
  assert.deepEqual([fresh.question, fresh.answer, fresh.stale], ["waar?", "Münster", true]);
  const first = (await card(c.id)).translations.en;
  assert.deepEqual([first.question, first.stale], ["when and where?", true]);
});

test("media per deel, controle weg bij een ander antwoord, melding blijft op deel 1", async () => {
  const photo = { id: "a".repeat(64), ext: "webp", kind: "image" };
  const sound = { id: "b".repeat(64), ext: "m4a", kind: "audio" };
  const c = await make();
  await set(c.id, "media", JSON.stringify({ question: [photo, sound], answer: [] }));
  await set(c.id, "answer_check", JSON.stringify({ notes: "n" }));
  await api(reader, "post", "/flags", { deck_id: deck.id, card_ids: [c.id], reason: "edit" });
  // Een foto die de bewerker nog niet zag verdwijnt niet stilletjes.
  assert.equal((await split(owner, c, TWO)).status, 409);
  const base = { question: c.question, answer: c.answer,
    media: [{ side: "question", id: sound.id }, { side: "question", id: photo.id }] };
  const wrong = await split(owner, c, [{ ...TWO[0], media: [{ side: "answer", id: photo.id }] }, TWO[1]], base);
  assert.equal(wrong.status, 400);
  const res = await split(owner, c, [
    { ...TWO[0], media: [{ side: "question", id: photo.id }] },
    { ...TWO[1], media: [{ side: "question", id: sound.id }] }], base);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const first = await card(c.id);
  assert.deepEqual(first.media, { question: [photo], answer: [] });
  assert.equal(first.answer_check, null);
  assert.equal(first.deleted_at, null);
  assert.deepEqual((await card(res.body.created_card_ids[0])).media, { question: [sound], answer: [] });
});

test("websocket: een volger krijgt de nieuwe delen met alleen zijn eigen voortgang", async () => {
  const server = http.createServer(app);
  const wss = createWsServer(server);
  await new Promise((r) => server.listen(0, r));
  const events = [];
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws`);
  await new Promise((r) => ws.on("open", r));
  ws.on("message", (m) => events.push(JSON.parse(m)));
  ws.send(JSON.stringify({ type: "auth", token: tokenFor(reader.id) }));
  await new Promise((r) => setTimeout(r, 200));
  try {
    const c = await make();
    await createProgressWith(owner.id, c.id, { stable: 9, repetitions: "geheim" });
    await createProgressWith(reader.id, c.id, { stable: 3, repetitions: "r" });
    await split(owner, c, TWO);
    for (let i = 0; i < 40 && events.filter((e) => e.type.startsWith("card_")).length < 2; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const made = events.find((e) => e.type === "card_created").payload;
    assert.equal(made.length, 1);
    assert.deepEqual([made[0].stable_score, made[0].repetitions], [3, "r"]);
    assert.ok(made[0].progress_updated_at);
    assert.equal(events.find((e) => e.type === "card_updated").payload[0].id, c.id);
    assert.ok(!JSON.stringify(events).includes("geheim"));
  } finally {
    ws.terminate();
    wss.close();
    server.closeAllConnections?.();
    server.close();
  }
});

test("sorteersleutels: oplopend, tussen de grenzen, nooit op 0", () => {
  for (const [a, b] of [[null, null], ["V", "W"], ["V", "V1"], [null, "1"], ["z", null], ["Vz", "W"]]) {
    const keys = keysBetween(a, b, 25);
    const all = [...(a ? [a] : []), ...keys, ...(b ? [b] : [])];
    assert.deepEqual(all, [...new Set(all)].sort());
    assert.ok(keys.every((k) => /^[0-9A-Za-z]{0,63}[1-9A-Za-z]$/.test(k)), keys.join());
  }
});
