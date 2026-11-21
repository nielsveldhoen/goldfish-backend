// Opvuldecks (migraties 040/041): POST /decks/filler maakt het eerste
// opvuldeck één keer in de taal van de app. Elk eigen deck kan opvuldeck
// worden (PUT kind), mits het niet openbaar, gedeeld, in een groep of examen
// is. Er blijft altijd minstens één opvuldeck met samen minstens 3 kaarten.
// Opvuldecks zijn niet te delen, openbaar, inactief of alleen-kern te maken,
// niet in groepen of examens, zonder kennistekst; AI alleen nieuwe vragen.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import app from "../src/app.js";
import { pool } from "../src/db.js";
import { FILLER_DECKS, FILLER_MIN_CARDS } from "../src/content/fillerDeck.js";
import {
  tokenFor, createUser, createContact, createDeck, createCardWith,
  createAcceptedShare, cleanupUser, closePool, grantProduct,
} from "./helpers.js";

let user, token, friend, filler;
const auth = (t) => ({ Authorization: `Bearer ${t}` });
const put = (id, body) => request(app).put(`/v2/decks/${id}`).set(auth(token)).send(body);

before(async () => {
  user = await createUser();
  token = tokenFor(user.id);
  friend = await createUser();
  await createContact(user.id, friend.id);
});

after(async () => {
  for (const u of [user, friend]) await cleanupUser(u.id);
  await closePool();
});

const liveCards = async (deckId) => (await pool.query(
  "SELECT id FROM cards WHERE deck_id = $1 AND deleted_at IS NULL ORDER BY created_at, id",
  [deckId])).rows.map((r) => r.id);
const isDeleted = async (deckId) => (await pool.query(
  "SELECT deleted_at FROM decks WHERE id = $1", [deckId])).rows[0].deleted_at !== null;

test("elke taal heeft 100 vragen met een antwoord", () => {
  for (const [lang, deck] of Object.entries(FILLER_DECKS)) {
    assert.equal(deck.cards.length, 100, lang);
    for (const [q, a] of deck.cards) assert.ok(q.trim() && a.trim(), `${lang}: ${q}`);
  }
});

test("POST /decks/filler maakt het eerste opvuldeck één keer, in de gevraagde taal", async () => {
  const bad = await request(app).post("/v2/decks/filler").set(auth(token)).send({ language: "it" });
  assert.equal(bad.status, 400);

  const res = await request(app).post("/v2/decks/filler").set(auth(token)).send({ language: "de" });
  assert.equal(res.status, 201);
  filler = res.body.deck;
  assert.equal(filler.kind, "filler");
  assert.equal(filler.language, "de");
  assert.equal(filler.title, FILLER_DECKS.de.title);
  assert.equal((await liveCards(filler.id)).length, 100);

  const again = await request(app).post("/v2/decks/filler").set(auth(token)).send({ language: "nl" });
  assert.equal(again.status, 200);
  assert.equal(again.body.created, false);
  assert.equal(again.body.deck.id, filler.id);

  const list = await request(app).get("/v2/decks").set(auth(token));
  assert.equal(list.body.find((d) => d.id === filler.id)?.kind, "filler");
});

test("gelijktijdige aanvragen geven samen één deck", async () => {
  const other = await createUser();
  const t = tokenFor(other.id);
  const [a, b] = await Promise.all([
    request(app).post("/v2/decks/filler").set(auth(t)).send({ language: "en" }),
    request(app).post("/v2/decks/filler").set(auth(t)).send({ language: "en" }),
  ]);
  assert.equal(a.body.deck.id, b.body.deck.id);
  const n = await pool.query(
    "SELECT COUNT(*)::int AS n FROM decks WHERE user_id = $1 AND kind = 'filler' AND deleted_at IS NULL",
    [other.id]);
  assert.equal(n.rows[0].n, 1);
  await cleanupUser(other.id);
});

test("het enige opvuldeck kan niet weg en niet weer gewoon worden", async () => {
  const del = await request(app).delete(`/v2/decks/${filler.id}`).set(auth(token));
  assert.equal(del.status, 409);
  assert.equal(del.body.code, "filler_minimum");
  const bulk = await request(app).post("/v2/decks/bulk-delete").set(auth(token))
    .send({ deck_ids: [filler.id] });
  assert.equal(bulk.status, 409);
  assert.equal(await isDeleted(filler.id), false);

  const normal = await put(filler.id, { kind: "normal" });
  assert.equal(normal.status, 409);
  assert.equal(normal.body.code, "filler_minimum");
});

test("een gewoon deck wordt opvuldeck; dan mag het eerste weg", async () => {
  const deck = await createDeck(user.id, "Eigen opvul");
  for (let i = 0; i < 3; i++) await createCardWith(deck.id, `v${i}`, `a${i}`);
  await put(deck.id, { inactive: true, core_only: true });

  const res = await put(deck.id, { kind: "filler" });
  assert.equal(res.status, 200);
  assert.equal(res.body.kind, "filler");
  assert.equal(res.body.inactive, false, "een opvuldeck is altijd actief");
  assert.equal(res.body.core_only, false);

  // Nu zijn er twee: het startdeck mag weg.
  const del = await request(app).delete(`/v2/decks/${filler.id}`).set(auth(token));
  assert.equal(del.status, 200);
  assert.equal(await isDeleted(filler.id), true);
  filler = res.body;
});

test("opvuldeck worden kan niet als het openbaar, gedeeld, in een groep of examen is", async () => {
  const shared = await createDeck(user.id, "Gedeeld");
  await createAcceptedShare(shared.id, user.id, friend.id);
  let res = await put(shared.id, { kind: "filler" });
  assert.equal(res.status, 409);
  assert.equal(res.body.reason, "shared");

  const pub = await createDeck(user.id, "Openbaar");
  await put(pub.id, { is_public: true });
  res = await put(pub.id, { kind: "filler" });
  assert.equal(res.body.reason, "public");

  await grantProduct(user.id);
  const inGroup = await createDeck(user.id, "Groep");
  const group = await request(app).post("/v2/groups").set(auth(token))
    .send({ name: "Groep", password: "geheim-wachtwoord" });
  await request(app).post(`/v2/groups/${group.body.id}/decks`).set(auth(token))
    .send({ deck_id: inGroup.id });
  res = await put(inGroup.id, { kind: "filler" });
  assert.equal(res.body.reason, "group");

  const inExam = await createDeck(user.id, "Examen");
  await request(app).post("/v2/exams").set(auth(token))
    .send({ name: "Toets", exam_date: new Date(Date.now() + 864e5).toISOString(), deck_ids: [inExam.id] });
  res = await put(inExam.id, { kind: "filler" });
  assert.equal(res.body.reason, "exam");

  res = await put(inExam.id, { kind: "iets" });
  assert.equal(res.status, 400);
});

test("een opvuldeck kan niet openbaar, inactief of alleen-kern", async () => {
  for (const body of [{ is_public: true }, { inactive: true }, { core_only: true }]) {
    const res = await put(filler.id, body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.code, "filler_deck_locked");
  }
  const ok = await put(filler.id, { title: "Mijn opvulvragen" });
  assert.equal(ok.status, 200);
});

test("niet te delen, niet in een groep, niet in een examen, geen kennistekst", async () => {
  const share = await request(app).post(`/v2/decks/${filler.id}/share`).set(auth(token))
    .send({ recipient_id: friend.id });
  assert.equal(share.status, 403);

  const group = await request(app).post("/v2/groups").set(auth(token))
    .send({ name: "Groep 2", password: "geheim-wachtwoord" });
  const add = await request(app).post(`/v2/groups/${group.body.id}/decks`).set(auth(token))
    .send({ deck_id: filler.id });
  assert.equal(add.status, 404);

  const exam = await request(app).post("/v2/exams").set(auth(token))
    .send({ name: "Toets 2", exam_date: new Date(Date.now() + 864e5).toISOString(), deck_ids: [filler.id] });
  assert.equal(exam.status, 400);

  const knowledge = await request(app).put(`/v2/decks/${filler.id}/knowledge`).set(auth(token))
    .send({ content: "iets" });
  assert.equal(knowledge.status, 403);
});

test("kaarten verwijderen mag tot er over alle opvuldecks samen 3 over zijn", async () => {
  // Een tweede opvuldeck met 2 kaarten: samen 5.
  const second = await createDeck(user.id, "Tweede opvul");
  await createCardWith(second.id, "x", "y");
  await createCardWith(second.id, "x2", "y2");
  assert.equal((await put(second.id, { kind: "filler" })).status, 200);

  const first = await liveCards(filler.id);
  assert.equal(first.length, 3);
  // Twee weg: samen 3, mag.
  const ok = await request(app).post("/v2/cards/bulk-delete").set(auth(token))
    .send({ card_ids: first.slice(0, 2) });
  assert.equal(ok.status, 200);

  // Nog één weg: samen 2, geweigerd en er verdwijnt niets.
  const [last] = await liveCards(filler.id);
  const one = await request(app).delete(`/v2/cards/${last}`).set(auth(token));
  assert.equal(one.status, 409);
  assert.equal(one.body.code, "filler_minimum");
  assert.equal((await liveCards(filler.id)).length, 1);

  // Het deck met 1 kaart weggooien laat er 2 over: ook geweigerd.
  const del = await request(app).delete(`/v2/decks/${second.id}`).set(auth(token));
  assert.equal(del.status, 409);

  // Een kaart toevoegen kan altijd; daarna mag het wel.
  const add = await request(app).post("/v2/cards").set(auth(token))
    .send({ deck_id: filler.id, question: "Nieuw?", answer: "Ja" });
  assert.equal(add.status, 201);
  const one2 = await request(app).delete(`/v2/cards/${last}`).set(auth(token));
  assert.equal(one2.status, 200);
});

test("zonder opvuldeck werkt verwijderen van gewone decks gewoon", async () => {
  const other = await createUser();
  const t = tokenFor(other.id);
  const deck = await createDeck(other.id, "Gewoon");
  const del = await request(app).post("/v2/decks/bulk-delete").set(auth(t))
    .send({ deck_ids: [deck.id] });
  assert.equal(del.status, 200);
  assert.equal(await isDeleted(deck.id), true);
  await cleanupUser(other.id);
});
