// scripts/backfill_cards_added.js: telt AI-kaarten en gevolgde decks
// alsnog mee in deck_stats (TODO 156). Draait als los proces, met --user zodat andere tests niet meedoen.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pool } from "../src/db.js";
import { createUser, createDeck, cleanupUser, closePool, createAcceptedShare } from "./helpers.js";

let owner, email;
const script = new URL("../scripts/backfill_cards_added.js", import.meta.url).pathname;
const run = async (...args) =>
  (await promisify(execFile)(process.execPath, [script, "--user", email, ...args], { env: process.env })).stdout;

const addCards = (deckId, times) => pool.query(
  `INSERT INTO cards (deck_id, question, answer, created_at)
   SELECT $1, 'v', 'a', t FROM unnest($2::timestamptz[]) AS t`, [deckId, times]);
const stats = async (deckId) => (await pool.query(
  `SELECT date, cards_added, cards_practiced, avg_remote_score::float AS remote, total_cards
   FROM deck_stats WHERE deck_id = $1 ORDER BY date`, [deckId])).rows;
const addStats = (deckId, date, added) => pool.query(
  `INSERT INTO deck_stats (user_id, deck_id, date, cards_added, cards_practiced, core_cards_practiced,
     core_correct_first_try, avg_remote_score, total_cards)
   VALUES ($1, $2, $3, $4, 7, 0, 0, 50, 10)`, [owner.id, deckId, date, added]);

before(async () => {
  owner = await createUser();
  email = (await pool.query(`SELECT email FROM users WHERE id = $1`, [owner.id])).rows[0].email;
});
after(async () => {
  await cleanupUser(owner.id);
  await closePool();
});

test("alleen kijken wijzigt niets, --apply vult precies één keer aan", async () => {
  const bestaand = await createDeck(owner.id, "bestaand");
  const nieuw = await createDeck(owner.id, "nieuw");
  const script_ = await createDeck(owner.id, "uit een script");
  const deels = await createDeck(owner.id, "deels geteld");

  // Drie AI-kaarten (microseconden) en één met de hand (milliseconden, geteld).
  await addCards(bestaand.id, [
    "2026-11-20T10:00:00.123456Z", "2026-11-20T10:00:01.123457Z",
    "2026-11-20T10:00:02.123458Z", "2026-11-20T11:00:00.500Z",
  ]);
  await addStats(bestaand.id, "2026-11-20", 1);
  // Eén kaart om 23:30 UTC hoort in Nederland bij de volgende dag, zonder rij.
  await addCards(bestaand.id, ["2026-11-22T23:30:00.000001Z"]);
  await addCards(nieuw.id, ["2026-11-21T10:00:00.123456Z"]);
  await addCards(script_.id, Array(40).fill("2026-11-21T10:00:00.123456Z"));
  await addCards(deels.id, ["2026-11-21T10:00:00.123456Z", "2026-11-21T10:00:01.123456Z"]);
  await addStats(deels.id, "2026-11-21", 1);

  const before_ = await stats(bestaand.id);
  assert.match(await run(), /^6 kaarten op 4 regels te gaan/m);
  assert.deepEqual(await stats(bestaand.id), before_);

  assert.match(await run("--apply"), /^6 kaarten op 4 regels aangevuld/m);
  assert.deepEqual(await stats(bestaand.id), [
    { date: "2026-11-20", cards_added: 4, cards_practiced: 7, remote: 50, total_cards: 10 },
    { date: "2026-11-23", cards_added: 1, cards_practiced: 0, remote: 50, total_cards: 11 },
  ]);
  assert.deepEqual(await stats(nieuw.id), [
    { date: "2026-11-21", cards_added: 1, cards_practiced: 0, remote: 0, total_cards: 1 },
  ]);
  assert.deepEqual(await stats(script_.id), []);
  assert.equal((await stats(deels.id))[0].cards_added, 2);

  assert.match(await run("--apply"), /^0 kaarten op 0 regels/m);
});

test("gevolgd deck: volgdag, latere kaarten op hun eigen dag, uitgezet telt niet", async () => {
  const maker = await createUser();
  try {
    const deck = await createDeck(maker.id, "gevolgd");
    await addCards(deck.id, [
      "2026-11-01T10:00:00Z", "2026-11-02T10:00:00Z", "2026-11-03T10:00:00Z", "2026-11-12T10:00:00Z",
    ]);
    await createAcceptedShare(deck.id, maker.id, owner.id);
    await pool.query(`UPDATE deck_shares SET accepted_at = '2026-11-10T12:00:00Z' WHERE deck_id = $1`, [deck.id]);
    await pool.query(`DELETE FROM deck_stats WHERE deck_id = $1`, [deck.id]); // stand van vóór 071
    await pool.query(
      `INSERT INTO user_card_progress (user_id, card_id, remote_score, stable_score, inactive)
       SELECT $1, id, 0, 0, true FROM cards WHERE deck_id = $2 ORDER BY created_at LIMIT 1`, [owner.id, deck.id]);

    assert.match(await run("--apply"), /^3 kaarten op 2 regels aangevuld/m);
    assert.deepEqual((await stats(deck.id)).map((r) => [r.date, r.cards_added]),
      [["2026-11-10", 2], ["2026-11-12", 1]]);
    assert.match(await run(), /^0 kaarten op 0 regels/m);
  } finally {
    await cleanupUser(maker.id);
  }
});
