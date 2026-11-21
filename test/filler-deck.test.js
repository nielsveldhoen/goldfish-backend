// Het opvuldeck (migratie 040): POST /decks/filler maakt het één keer in de
// taal van de app; daarna is het niet te verwijderen, te delen, openbaar,
// inactief of alleen-kern te maken, niet aan groepen of examens te hangen en
// houdt het minstens 3 kaarten. Op AI alleen nieuwe vragen maken.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import app from "../src/app.js";
import { pool } from "../src/db.js";
import { FILLER_DECKS, FILLER_MIN_CARDS } from "../src/content/fillerDeck.js";
import {
  tokenFor, createUser, createContact, cleanupUser, closePool, grantProduct,
} from "./helpers.js";

let user, token, friend, filler;
const auth = (t) => ({ Authorization: `Bearer ${t}` });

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

test("elke taal heeft 100 vragen met een antwoord", () => {
  for (const [lang, deck] of Object.entries(FILLER_DECKS)) {
    assert.equal(deck.cards.length, 100, lang);
    for (const [q, a] of deck.cards) {
      assert.ok(q.trim() && a.trim(), `${lang}: ${q}`);
    }
  }
});

test("POST /decks/filler maakt het deck één keer, in de gevraagde taal", async () => {
  const bad = await request(app).post("/v2/decks/filler").set(auth(token)).send({ language: "it" });
  assert.equal(bad.status, 400);

  const res = await request(app).post("/v2/decks/filler").set(auth(token)).send({ language: "de" });
  assert.equal(res.status, 201);
  assert.equal(res.body.created, true);
  filler = res.body.deck;
  assert.equal(filler.kind, "filler");
  assert.equal(filler.language, "de");
  assert.equal(filler.title, FILLER_DECKS.de.title);
  assert.equal((await liveCards(filler.id)).length, 100);

  // Nog een keer (ook in een andere taal): hetzelfde deck terug.
  const again = await request(app).post("/v2/decks/filler").set(auth(token)).send({ language: "nl" });
  assert.equal(again.status, 200);
  assert.equal(again.body.created, false);
  assert.equal(again.body.deck.id, filler.id);

  // Het deck staat in de decklijst met kind.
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

test("niet te verwijderen, ook niet in bulk", async () => {
  const del = await request(app).delete(`/v2/decks/${filler.id}`).set(auth(token));
  assert.equal(del.status, 403);
  assert.equal(del.body.code, "filler_deck_locked");

  const bulk = await request(app).post("/v2/decks/bulk-delete").set(auth(token))
    .send({ deck_ids: [filler.id] });
  assert.equal(bulk.status, 200);
  const row = await pool.query("SELECT deleted_at FROM decks WHERE id = $1", [filler.id]);
  assert.equal(row.rows[0].deleted_at, null);
});

test("titel en omschrijving mogen, openbaar/inactief/alleen-kern niet", async () => {
  const ok = await request(app).put(`/v2/decks/${filler.id}`).set(auth(token))
    .send({ title: "Mijn opvulvragen", language: "nl" });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.title, "Mijn opvulvragen");

  for (const body of [{ is_public: true }, { inactive: true }, { core_only: true }]) {
    const res = await request(app).put(`/v2/decks/${filler.id}`).set(auth(token)).send(body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.code, "filler_deck_locked");
  }
});

test("niet te delen, niet in een groep, niet in een examen", async () => {
  const share = await request(app).post(`/v2/decks/${filler.id}/share`).set(auth(token))
    .send({ recipient_id: friend.id });
  assert.equal(share.status, 403);

  await grantProduct(user.id);
  const group = await request(app).post("/v2/groups").set(auth(token)).send({ name: "Groep", password: "geheim-wachtwoord" });
  assert.equal(group.status, 201);
  const add = await request(app).post(`/v2/groups/${group.body.id}/decks`).set(auth(token))
    .send({ deck_id: filler.id });
  assert.equal(add.status, 404);

  const exam = await request(app).post("/v2/exams").set(auth(token))
    .send({ name: "Toets", exam_date: new Date(Date.now() + 864e5).toISOString(), deck_ids: [filler.id] });
  assert.equal(exam.status, 400);
});

test("geen kennistekst (en dus geen inzichtvragen)", async () => {
  const res = await request(app).put(`/v2/decks/${filler.id}/knowledge`).set(auth(token))
    .send({ content: "iets" });
  assert.equal(res.status, 403);
});

test("kaarten bewerken en verwijderen mag, tot er 3 over zijn", async () => {
  let ids = await liveCards(filler.id);
  const edit = await request(app).put(`/v2/cards/${ids[0]}`).set(auth(token))
    .send({ question: "Eigen vraag?", answer: "Eigen antwoord" });
  assert.equal(edit.status, 200);

  // In bulk naar precies 3.
  const bulk = await request(app).post("/v2/cards/bulk-delete").set(auth(token))
    .send({ card_ids: ids.slice(FILLER_MIN_CARDS) });
  assert.equal(bulk.status, 200);
  ids = await liveCards(filler.id);
  assert.equal(ids.length, FILLER_MIN_CARDS);

  // Eén meer weg: geweigerd, en er verdwijnt niets.
  const one = await request(app).delete(`/v2/cards/${ids[0]}`).set(auth(token));
  assert.equal(one.status, 409);
  assert.equal(one.body.code, "filler_min_cards");
  const more = await request(app).post("/v2/cards/bulk-delete").set(auth(token))
    .send({ card_ids: ids });
  assert.equal(more.status, 409);
  assert.equal((await liveCards(filler.id)).length, FILLER_MIN_CARDS);

  // Een kaart toevoegen kan altijd.
  const add = await request(app).post("/v2/cards").set(auth(token))
    .send({ deck_id: filler.id, question: "Nieuw?", answer: "Ja" });
  assert.equal(add.status, 201);
});
