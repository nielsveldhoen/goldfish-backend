// GET /v2/sync/changes?tz=…&due_since=… — planning per dag voor de kalender
// (utils/dueDays.js): alles bij de eerste keer, daarna alleen gewijzigde decks.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import app from "../src/app.js";
import { pool } from "../src/db.js";
import { parseTz } from "../src/utils/dueDays.js";
import {
  tokenFor, createUser, createDeck, createCard, createProgressWith,
  createAcceptedShare, cleanupUser, closePool,
} from "./helpers.js";

const users = [];
after(async () => {
  for (const id of users) await cleanupUser(id);
  await closePool();
});

const DAY = 864e5;
const RECENT = new Date(Date.now() - DAY).toISOString();
const newUser = async () => {
  const user = await createUser();
  users.push(user.id);
  return user;
};
const sync = async (user, params, status = 200) => {
  const res = await request(app).get("/v2/sync/changes").query({ since: RECENT, ...params })
    .set("Authorization", `Bearer ${tokenFor(user.id)}`);
  assert.equal(res.status, status);
  return res.body;
};
const dbNow = async () => (await pool.query("SELECT clock_timestamp() AS now")).rows[0].now.toISOString();
// Middag UTC, n dagen vanaf vandaag.
const noon = (n) => `${new Date(Date.now() + n * DAY).toISOString().slice(0, 10)}T12:00:00Z`;

const planned = async (user, deck, due, extra = {}) => {
  const card = await createCard(deck.id);
  await createProgressWith(user.id, card.id, { due, ...extra });
  return card;
};

describe("GET /v2/sync/changes — due_days", () => {
  test("zonder tz geen veld (oude app)", async () => {
    assert.ok(!("due_days" in await sync(await newUser(), {})));
  });

  test("eerste keer: per dag, achterstand op vandaag, kern apart, nieuw en uitgezet niet", async () => {
    const user = await newUser();
    const deck = await createDeck(user.id);
    const empty = await createDeck(user.id);
    await planned(user, deck, noon(-9));
    await planned(user, deck, noon(0));
    await planned(user, deck, noon(3), { core: true });
    await planned(user, deck, noon(3));
    await planned(user, deck, noon(3), { repetitions: "" });
    const off = await planned(user, deck, noon(3));
    await pool.query("UPDATE user_card_progress SET inactive = true WHERE card_id = $1", [off.id]);

    for (const params of [{}, { since: "" }]) {
      const { due_days, full_resync } = await sync(user, { tz: "0", ...params });
      assert.equal(Boolean(full_resync), "since" in params);
      assert.equal(due_days.day, new Date().toISOString().slice(0, 10));
      assert.equal(due_days.full, true);
      assert.deepEqual(due_days.decks[deck.id], { all: { 0: 2, 3: 2 }, core: { 3: 1 } });
      assert.ok(!(empty.id in due_days.decks));
    }
  });

  test("daarna alleen gewijzigde decks, ook als er niets meer gepland staat", async () => {
    const user = await newUser();
    const [a, b] = [await createDeck(user.id), await createDeck(user.id)];
    const card = await planned(user, a, noon(2));
    await planned(user, b, noon(2));
    const since = await dbNow();
    assert.deepEqual((await sync(user, { tz: "0", due_since: since })).due_days.decks, {});

    await pool.query("UPDATE user_card_progress SET due_date = $2 WHERE card_id = $1", [card.id, noon(5)]);
    const changed = (await sync(user, { tz: "0", due_since: since })).due_days;
    assert.equal(changed.full, false);
    assert.deepEqual(changed.decks, { [a.id]: { all: { 5: 1 } } });

    // Uitzetten en kern wijzigen tellen ook als wijziging.
    const later = await dbNow();
    await pool.query("UPDATE user_card_progress SET inactive = true WHERE card_id = $1", [card.id]);
    assert.deepEqual((await sync(user, { tz: "0", due_since: later })).due_days.decks, { [a.id]: { all: {} } });
  });

  test("gedeeld deck: ieder zijn eigen planning; een vreemde ziet niets", async () => {
    const [owner, reader, stranger] = [await newUser(), await newUser(), await newUser()];
    const deck = await createDeck(owner.id);
    const card = await planned(owner, deck, noon(1));
    const since = await dbNow();
    await createAcceptedShare(deck.id, owner.id, reader.id);
    await createProgressWith(reader.id, card.id, { due: noon(4) });
    await createProgressWith(stranger.id, card.id, { due: noon(4) });
    assert.deepEqual((await sync(reader, { tz: "0", due_since: since })).due_days.decks[deck.id], { all: { 4: 1 } });
    assert.deepEqual((await sync(owner, { tz: "0" })).due_days.decks[deck.id], { all: { 1: 1 } });
    assert.deepEqual((await sync(stranger, { tz: "0" })).due_days.decks, {});
  });

  test("tijdzone en klokwissel bepalen de dag", async () => {
    const user = await newUser();
    const deck = await createDeck(user.id);
    await planned(user, deck, noon(3).replace("12:00", "22:30"));
    const days = async (tz) => {
      const { due_days } = await sync(user, { tz });
      const [n] = Object.keys(due_days.decks[deck.id].all);
      return new Date(Date.parse(due_days.day) + n * DAY).toISOString().slice(0, 10);
    };
    const switchAt = Date.parse(noon(2)) / 1000;
    assert.equal(await days("60"), noon(3).slice(0, 10));
    assert.equal(await days("120"), noon(4).slice(0, 10));
    assert.equal(await days(`60,${switchAt}:120`), noon(4).slice(0, 10));
  });

  test("ongeldige invoer → 400", async () => {
    const user = await newUser();
    for (const tz of ["Europe/Amsterdam", "900", "60,5:120,4:60", ""]) {
      assert.equal(parseTz(tz), null);
      await sync(user, { tz }, 400);
    }
    await sync(user, { tz: "0", due_since: "gisteren" }, 400);
  });
});
