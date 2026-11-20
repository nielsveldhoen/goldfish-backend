// Opslagquota (utils/quota.js): decks per gebruiker, kaarten per eigenaar —
// ook als een bewerker met can_edit de kaarten toevoegt.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import "../src/config/env.js";

// Kleine quota, gezet vóór quota.js geladen wordt.
process.env.QUOTA_DECKS_PER_USER = "2";
process.env.QUOTA_CARDS_PER_USER = "3";
const { default: request } = await import("supertest");
const { default: app } = await import("../src/app.js");
const { tokenFor, createUser, createDeck, createAcceptedShare, cleanupUser, closePool } =
  await import("./helpers.js");

const auth = (token) => ({ Authorization: `Bearer ${token}` });
let owner, editor;

before(async () => {
  owner = await createUser();
  editor = await createUser();
});

after(async () => {
  await cleanupUser(editor.id);
  await cleanupUser(owner.id);
  await closePool();
});

describe("quota", () => {
  test("decks: de derde levende deck → 403 quota_exceeded", async () => {
    const t = auth(tokenFor(owner.id));
    assert.equal((await request(app).post("/v2/decks").set(t).send({ title: "A", language: "nl" })).status, 201);
    assert.equal((await request(app).post("/v2/decks").set(t).send({ title: "B", language: "nl" })).status, 201);
    const res = await request(app).post("/v2/decks").set(t).send({ title: "C", language: "nl" });
    assert.equal(res.status, 403);
    assert.equal(res.body.code, "quota_exceeded");
    assert.equal(res.body.quota, "decks");
  });

  test("kaarten: bulk boven de quota → 403; tellen bij de eigenaar, ook via een bewerker", async () => {
    const deck = await createDeck(editor.id, "Eigen deck van editor");
    // editor is eigenaar van dít deck; eigen quota (3 kaarten).
    const t = auth(tokenFor(editor.id));
    const tooMany = await request(app).post("/v2/cards/bulk").set(t).send({
      deck_id: deck.id,
      cards: [1, 2, 3, 4].map((i) => ({ question: `v${i}`, answer: `a${i}` })),
    });
    assert.equal(tooMany.status, 403);
    assert.equal(tooMany.body.code, "quota_exceeded");

    // Op het deck van owner telt owner's quota, ook als editor toevoegt.
    const ownerDeck = await createDeck(owner.id, "Gedeeld");
    await createAcceptedShare(ownerDeck.id, owner.id, editor.id, { canEdit: true });
    const ok = await request(app).post("/v2/cards/bulk").set(t).send({
      deck_id: ownerDeck.id,
      cards: [1, 2, 3].map((i) => ({ question: `v${i}`, answer: `a${i}` })),
    });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    const one = await request(app).post("/v2/cards").set(t)
      .send({ deck_id: ownerDeck.id, question: "v4", answer: "a4" });
    assert.equal(one.status, 403);
    assert.equal(one.body.code, "quota_exceeded");
  });
});
