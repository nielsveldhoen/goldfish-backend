// POST /v2/stats/update — total_cards/total_core_cards op deck_stats (absolute
// overschrijfwaarden in deck_delta) + de vervallen daily-velden van oude clients.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import app from "../src/app.js";
import {
  tokenFor,
  createUser,
  createDeck,
  cleanupUser,
  closePool,
} from "./helpers.js";

const createdUserIds = [];
async function freshUserWithDeck() {
  const user = await createUser();
  const deck = await createDeck(user.id);
  createdUserIds.push(user.id);
  return { user, token: tokenFor(user.id), deck };
}

function postUpdate(token, body) {
  return request(app)
    .post("/v2/stats/update")
    .set("Authorization", `Bearer ${token}`)
    .send(body);
}

// Minimale geldige body; deck_delta overrides.
function body(deckId, date, { deckDelta = {} } = {}) {
  return {
    date,
    deck_id: deckId,
    deck_delta: {
      cards_practiced: 1,
      cards_correct_first_try: 1,
      core_cards_practiced: 0,
      core_correct_first_try: 0,
      avg_remote_score: 3.0,
      avg_stable_score: 2.0,
      ...deckDelta,
    },
  };
}

after(async () => {
  for (const id of createdUserIds) await cleanupUser(id);
  await closePool();
});

describe("POST /v2/stats/update — deck_stats totals", () => {
  test("total_cards/total_core_cards worden opgeslagen en teruggegeven op deck_stats", async () => {
    const { token, deck } = await freshUserWithDeck();
    const res = await postUpdate(
      token,
      body(deck.id, "2026-07-01", {
        deckDelta: { total_cards: 42, total_core_cards: 18 },
      })
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.deck_stats.total_cards, 42);
    assert.equal(res.body.deck_stats.total_core_cards, 18);
  });

  test("weggelaten totals blijven null op een nieuwe rij; oudere clients breken niet", async () => {
    const { token, deck } = await freshUserWithDeck();
    const res = await postUpdate(
      token,
      body(deck.id, "2026-07-01")
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.deck_stats.total_cards, null);
    assert.equal(res.body.deck_stats.total_core_cards, null);
  });

  test("weggelaten totals bij een tweede write laten de bestaande waarde staan (overschrijven, geen delta)", async () => {
    const { token, deck } = await freshUserWithDeck();
    await postUpdate(
      token,
      body(deck.id, "2026-07-02", { deckDelta: { total_cards: 40, total_core_cards: 10 } })
    );

    // Tweede write zonder totals → onveranderd.
    const keep = await postUpdate(token, body(deck.id, "2026-07-02"));
    assert.equal(keep.body.deck_stats.total_cards, 40);
    assert.equal(keep.body.deck_stats.total_core_cards, 10);

    // Derde write met nieuwe absolute waarde → overschrijft (geen optelling).
    const overwrite = await postUpdate(
      token,
      body(deck.id, "2026-07-02", { deckDelta: { total_cards: 45 } })
    );
    assert.equal(overwrite.body.deck_stats.total_cards, 45);
    assert.equal(overwrite.body.deck_stats.total_core_cards, 10, "ongenoemde total_core_cards blijft staan");
  });

  test("het zetten van totals bumpt updated_at (voor /stats/changes)", async () => {
    const { token, deck } = await freshUserWithDeck();
    const first = await postUpdate(token, body(deck.id, "2026-07-03"));
    const before = first.body.deck_stats.updated_at;

    const second = await postUpdate(
      token,
      body(deck.id, "2026-07-03", { deckDelta: { total_cards: 99 } })
    );
    assert.ok(
      new Date(second.body.deck_stats.updated_at) > new Date(before),
      "updated_at moet vooruit zijn na het zetten van totals"
    );
  });
});

describe("POST /v2/stats/update — vervallen daily-velden (TODO 108)", () => {
  test("zonder daily-velden → deck_stats geschreven, response.daily_snapshot is null", async () => {
    const { token, deck } = await freshUserWithDeck();
    const res = await postUpdate(token, body(deck.id, "2026-07-04"));
    assert.equal(res.status, 200);
    assert.ok(res.body.deck_stats);
    assert.equal(res.body.daily_snapshot, null);
  });

  test("oude client stuurt ze nog mee → genegeerd, ook als de inhoud onzin is", async () => {
    const { token, deck } = await freshUserWithDeck();
    const valid = {
      daily_delta: { cards_practiced_today: 1, correct_first_try_today: 1 },
      daily_snapshot: { total_cards: 7, total_core_cards: 2, avg_remote_score: 3.0, avg_stable_score: 2.0 },
    };
    const invalid = { daily_delta: { cards_practiced_today: -5 }, daily_snapshot: "onzin" };
    for (const [i, daily] of [valid, invalid].entries()) {
      const res = await postUpdate(token, { ...body(deck.id, "2026-07-05"), ...daily });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.deck_stats.cards_practiced, i + 1, "deck_stats telt gewoon door");
      assert.equal(res.body.daily_snapshot, null);
    }
  });

  test("GET /stats/daily bestaat niet meer → 404", async () => {
    const { token } = await freshUserWithDeck();
    const res = await request(app).get("/v2/stats/daily").set("Authorization", `Bearer ${token}`);
    assert.equal(res.status, 404);
  });

  test("ontbrekende deck_delta → 400", async () => {
    const { token, deck } = await freshUserWithDeck();
    const res = await postUpdate(token, { date: "2026-07-06", deck_id: deck.id });
    assert.equal(res.status, 400);
  });
});
