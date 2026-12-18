// Kaarten uitzetten ("doet niet mee", migratie 062, CARD_INACTIVE_PLAN.md):
// POST /review/progress/inactive, wat er niet meer meetelt, en de regel dat
// een nieuwe kaart in een blok dat helemaal uit staat ook uit staat.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import app from "../src/app.js";
import { pool } from "../src/db.js";
import {
  tokenFor,
  createUser,
  createDeck,
  createCard,
  createCardWith,
  createBlock,
  createProgressWith,
  createContact,
  createAcceptedShare,
  cleanupUser,
  closePool,
} from "./helpers.js";

const users = [];
async function user() {
  const u = await createUser();
  users.push(u.id);
  return { ...u, token: tokenFor(u.id) };
}

function setInactive(token, cardIds, inactive = true) {
  return request(app)
    .post("/v2/review/progress/inactive")
    .set("Authorization", `Bearer ${token}`)
    .send({ card_ids: cardIds, inactive });
}

async function row(userId, cardId) {
  const { rows } = await pool.query(
    `SELECT * FROM user_card_progress WHERE user_id = $1 AND card_id = $2`,
    [userId, cardId]
  );
  return rows[0] ?? null;
}

async function summary(token, deckId) {
  const res = await request(app)
    .get("/v2/review/decks/summary")
    .set("Authorization", `Bearer ${token}`);
  assert.equal(res.status, 200);
  return res.body.find((d) => d.id === deckId);
}

after(async () => {
  for (const id of users) await cleanupUser(id);
  await closePool();
});

describe("POST /review/progress/inactive", () => {
  test("zet uit en aan, maakt een rij als die er niet is, voortgang blijft", async () => {
    const u = await user();
    const deck = await createDeck(u.id);
    const practiced = await createCard(deck.id);
    const fresh = await createCard(deck.id);
    const other = await createCard(deck.id);
    await createProgressWith(u.id, practiced.id, { remote: 5, stable: 4, due: "2026-01-01" });

    let s = await summary(u.token, deck.id);
    assert.equal(Number(s.total_count), 3);

    const res = await setInactive(u.token, [practiced.id, fresh.id]);
    assert.equal(res.status, 200);
    assert.equal(res.body.progress.length, 2);
    assert.deepEqual(res.body.skipped, []);
    assert.ok(res.body.progress.every((r) => r.inactive === true && r.deck_id === deck.id));

    const p = await row(u.id, practiced.id);
    assert.equal(p.inactive, true);
    assert.equal(p.remote_score, 5, "scores blijven staan");
    const f = await row(u.id, fresh.id);
    assert.equal(f.inactive, true);
    assert.equal(f.repetitions, "", "een nieuwe rij is een nieuwe kaart");
    assert.equal(f.due_date, null);

    s = await summary(u.token, deck.id);
    assert.equal(Number(s.total_count), 1);
    assert.equal(Number(s.new_count), 1);
    assert.equal(Number(s.due_count), 0);

    // Niet aan de beurt en niet nieuw.
    const due = await request(app).get(`/v2/review/due?deck_id=${deck.id}`)
      .set("Authorization", `Bearer ${u.token}`);
    assert.deepEqual(due.body.map((c) => c.id), []);
    const fresh2 = await request(app).get(`/v2/review/new?deck_id=${deck.id}`)
      .set("Authorization", `Bearer ${u.token}`);
    assert.deepEqual(fresh2.body.map((c) => c.id), [other.id]);

    // De rijvorm draagt de vlag.
    const deckRows = await request(app).get(`/v2/review/deck/${deck.id}`)
      .set("Authorization", `Bearer ${u.token}`);
    const byId = Object.fromEntries(deckRows.body.map((c) => [c.id, c]));
    assert.equal(byId[practiced.id].inactive, true);
    assert.equal(byId[other.id].inactive, null);

    // Weer aan: verder waar hij was.
    const back = await setInactive(u.token, [practiced.id], false);
    assert.equal(back.status, 200);
    const p2 = await row(u.id, practiced.id);
    assert.equal(p2.inactive, false);
    assert.equal(p2.remote_score, 5);
    s = await summary(u.token, deck.id);
    assert.equal(Number(s.total_count), 2);
  });

  test("een kernkaart die uit staat telt niet als kern, de kernvlag blijft", async () => {
    const u = await user();
    const deck = await createDeck(u.id);
    const card = await createCard(deck.id);
    await createProgressWith(u.id, card.id, { core: true });

    await setInactive(u.token, [card.id]);
    const core = await request(app).get("/v2/review/core/summary")
      .set("Authorization", `Bearer ${u.token}`);
    assert.equal(Number(core.body.total_core_count), 0);
    assert.equal((await row(u.id, card.id)).is_core, true);

    await setInactive(u.token, [card.id], false);
    const core2 = await request(app).get("/v2/review/core/summary")
      .set("Authorization", `Bearer ${u.token}`);
    assert.equal(Number(core2.body.total_core_count), 1);
  });

  test("een gereset rij begint opnieuw in plaats van oude scores terug te halen", async () => {
    const u = await user();
    const deck = await createDeck(u.id);
    const card = await createCard(deck.id);
    await createProgressWith(u.id, card.id, { remote: 7, stable: 6, core: true });
    await pool.query(
      `UPDATE user_card_progress SET deleted_at = NOW() WHERE user_id = $1 AND card_id = $2`,
      [u.id, card.id]
    );
    await setInactive(u.token, [card.id]);
    const p = await row(u.id, card.id);
    assert.equal(p.deleted_at, null);
    assert.equal(p.inactive, true);
    assert.equal(p.remote_score, 0);
    assert.equal(p.repetitions, "");
    assert.equal(p.is_core, true, "de kernvlag blijft, net als in de app");
  });

  test("kaarten zonder toegang worden overgeslagen", async () => {
    const u = await user();
    const stranger = await user();
    const deck = await createDeck(stranger.id);
    const card = await createCard(deck.id);
    const res = await setInactive(u.token, [card.id]);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.progress, []);
    assert.deepEqual(res.body.skipped, [card.id]);
    assert.equal(await row(u.id, card.id), null);
  });

  test("ongeldige invoer → 400", async () => {
    const u = await user();
    for (const body of [
      {},
      { card_ids: [], inactive: true },
      { card_ids: ["geen-uuid"], inactive: true },
      { card_ids: ["11111111-1111-4111-8111-111111111111"], inactive: "ja" },
    ]) {
      const res = await request(app).post("/v2/review/progress/inactive")
        .set("Authorization", `Bearer ${u.token}`).send(body);
      assert.equal(res.status, 400, JSON.stringify(body));
    }
  });

  test("de deck-tallies in /sync/changes tellen uitgezette kaarten niet", async () => {
    const u = await user();
    const since = new Date(Date.now() - 864e5).toISOString();
    const deck = await createDeck(u.id);
    const a = await createCard(deck.id);
    await createCard(deck.id);
    await setInactive(u.token, [a.id]);
    const res = await request(app)
      .get(`/v2/sync/changes?since=${encodeURIComponent(since)}`)
      .set("Authorization", `Bearer ${u.token}`);
    assert.equal(res.status, 200);
    const d = res.body.decks.find((x) => x.id === deck.id);
    assert.equal(Number(d.total_count), 1);
    const prog = res.body.progress.find((x) => x.card_id === a.id);
    assert.equal(prog.inactive, true);
  });
});

describe("nieuwe kaart in een blok dat helemaal uit staat", () => {
  async function setup() {
    const owner = await user();
    const reader = await user();
    await createContact(owner.id, reader.id);
    const deck = await createDeck(owner.id);
    await createAcceptedShare(deck.id, owner.id, reader.id, { kind: "subscribed" });
    const block = await createBlock(deck.id, "Top 50");
    const a = await createCardWith(deck.id, "a", "A", { blockId: block });
    const b = await createCardWith(deck.id, "b", "B", { blockId: block });
    return { owner, reader, deck, block, a, b };
  }

  test("staat ook uit bij wie het hele blok uit heeft, niet bij de rest", async () => {
    const { owner, reader, deck, block, a, b } = await setup();
    await setInactive(reader.token, [a.id, b.id]);

    const c = await createCardWith(deck.id, "c", "C", { blockId: block });
    const r = await row(reader.id, c.id);
    assert.equal(r?.inactive, true);
    assert.equal(r.repetitions, "");
    assert.equal(await row(owner.id, c.id), null, "de eigenaar heeft niets uit");

    // Ook via de API (POST /cards).
    const res = await request(app).post("/v2/cards")
      .set("Authorization", `Bearer ${owner.token}`)
      .send({ deck_id: deck.id, question: "d", answer: "D", block_id: block });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal((await row(reader.id, res.body.id))?.inactive, true);
  });

  test("niet als er in het blok nog iets meedoet", async () => {
    const { reader, deck, block, a } = await setup();
    await setInactive(reader.token, [a.id]);
    const c = await createCardWith(deck.id, "c", "C", { blockId: block });
    assert.equal(await row(reader.id, c.id), null);
  });

  test("een nieuw blok doet gewoon mee, ook bij veel kaarten tegelijk", async () => {
    const { reader, deck } = await setup();
    const empty = await createBlock(deck.id, "Nieuw");
    const { rows } = await pool.query(
      `INSERT INTO cards (deck_id, question, answer, block_id)
       SELECT $1, 'q' || i, 'a' || i, $2 FROM generate_series(1, 3) i RETURNING id`,
      [deck.id, empty]
    );
    for (const r of rows) assert.equal(await row(reader.id, r.id), null);
  });

  test("veel kaarten tegelijk in een blok dat uit staat: alle uit", async () => {
    const { reader, deck, block, a, b } = await setup();
    await setInactive(reader.token, [a.id, b.id]);
    const { rows } = await pool.query(
      `INSERT INTO cards (deck_id, question, answer, block_id)
       SELECT $1, 'q' || i, 'a' || i, $2 FROM generate_series(1, 3) i RETURNING id`,
      [deck.id, block]
    );
    for (const r of rows) assert.equal((await row(reader.id, r.id))?.inactive, true);
  });

  test("verhuizen naar zo'n blok zet uit, met behoud van voortgang", async () => {
    const { reader, deck, block, a, b } = await setup();
    await setInactive(reader.token, [a.id, b.id]);
    const loose = await createCardWith(deck.id, "los", "LOS");
    await createProgressWith(reader.id, loose.id, { remote: 9 });
    await pool.query(`UPDATE cards SET block_id = $2 WHERE id = $1`, [loose.id, block]);
    const r = await row(reader.id, loose.id);
    assert.equal(r.inactive, true);
    assert.equal(r.remote_score, 9);
  });

  test("losse kaarten zijn samen één groep", async () => {
    const { reader, deck } = await setup();
    const x = await createCardWith(deck.id, "x", "X");
    await setInactive(reader.token, [x.id]);
    const y = await createCardWith(deck.id, "y", "Y");
    assert.equal((await row(reader.id, y.id))?.inactive, true);
  });

  test("een ex-ontvanger krijgt niets", async () => {
    const { reader, deck, block, a, b } = await setup();
    await setInactive(reader.token, [a.id, b.id]);
    await pool.query(`UPDATE deck_shares SET revoked_at = NOW() WHERE deck_id = $1`, [deck.id]);
    const c = await createCardWith(deck.id, "c", "C", { blockId: block });
    assert.equal(await row(reader.id, c.id), null);
  });
});
