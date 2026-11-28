// Spraakinstellingen per deck en per kaart (migratie 044, src/utils/speech.js).
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import app from "../src/app.js";
import { invalidSpeech, cleanSpeech, effectiveSpeech } from "../src/utils/speech.js";
import {
  tokenFor, createUser, createDeck, createCard, createContact,
  createAcceptedShare, cleanupUser, closePool,
} from "./helpers.js";

let owner, reader, ownerToken, readerToken, deck, card;

before(async () => {
  owner = await createUser();
  reader = await createUser();
  ownerToken = tokenFor(owner.id);
  readerToken = tokenFor(reader.id);
  deck = await createDeck(owner.id);
  card = await createCard(deck.id);
  await createContact(owner.id, reader.id);
  await createAcceptedShare(deck.id, owner.id, reader.id, { canEdit: false });
});

after(async () => {
  await cleanupUser(reader.id);
  await cleanupUser(owner.id);
  await closePool();
});

const put = (path, token, body) =>
  request(app).put(`/v2${path}`).set("Authorization", `Bearer ${token}`).send(body);

describe("validatie", () => {
  test("geldige vormen", () => {
    assert.equal(invalidSpeech(undefined), null);
    assert.equal(invalidSpeech(null), null);
    assert.equal(invalidSpeech({}), null);
    assert.equal(invalidSpeech({ question_languages: ["nl-NL", "sr-RS"], answer_language: "sr-Latn-RS", unsuitable: false }), null);
    assert.equal(invalidSpeech({ answer_language: "nl" }), null);
  });

  test("ongeldige vormen", () => {
    for (const v of [
      "nl-NL", [], { question_languages: [] }, { question_languages: ["nl-NL", "nl-NL"] },
      { question_languages: ["a", "b", "c", "d", "e", "f"].map((x) => `n${x}`) },
      { question_languages: ["Nederlands"] }, { answer_language: ["nl-NL"] },
      { answer_language: "nl_NL" }, { unsuitable: "ja" }, { language: "nl-NL" },
    ]) {
      assert.ok(invalidSpeech(v), JSON.stringify(v));
    }
  });

  test("cleanSpeech: leeg wordt null", () => {
    assert.equal(cleanSpeech({}), null);
    assert.equal(cleanSpeech(null), null);
    assert.deepEqual(cleanSpeech({ unsuitable: false }), { unsuitable: false });
  });
});

describe("wat geldt voor een kaart", () => {
  const deckSpeech = { question_languages: ["nl-NL", "sr-RS"], answer_language: "sr-RS" };

  test("de kaart neemt over wat hij niet zelf zegt", () => {
    const e = effectiveSpeech(deckSpeech, { answer_language: "nl-NL" });
    assert.deepEqual(e.question_languages, ["nl-NL", "sr-RS"]);
    assert.equal(e.answer_language, "nl-NL");
    assert.equal(e.suitable, true);
  });

  test("ongeschikt op het deck, de kaart zegt geschikt: de kaart wint", () => {
    assert.equal(effectiveSpeech({ ...deckSpeech, unsuitable: true }, null).suitable, false);
    assert.equal(effectiveSpeech({ ...deckSpeech, unsuitable: true }, { unsuitable: false }).suitable, true);
    assert.equal(effectiveSpeech(deckSpeech, { unsuitable: true }).suitable, false);
  });

  test("zonder vraag- of antwoordtaal: ongeschikt", () => {
    assert.equal(effectiveSpeech(null, null).suitable, false);
    assert.equal(effectiveSpeech({ question_languages: ["nl-NL"] }, null).suitable, false);
    assert.equal(effectiveSpeech({ answer_language: "nl-NL" }, null).suitable, false);
  });
});

describe("PUT /decks/:id speech", () => {
  test("opslaan, laten staan, wissen", async () => {
    const speech = { question_languages: ["nl-NL", "sr-RS"], answer_language: "sr-RS" };
    let res = await put(`/decks/${deck.id}`, ownerToken, { speech });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.speech, speech);

    res = await put(`/decks/${deck.id}`, ownerToken, { title: "Ander" });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.speech, speech, "zonder speech in de body blijft hij staan");

    res = await put(`/decks/${deck.id}`, ownerToken, { speech: {} });
    assert.equal(res.status, 200);
    assert.equal(res.body.speech, null);
  });

  test("ongeldig → 400", async () => {
    const res = await put(`/decks/${deck.id}`, ownerToken, { speech: { answer_language: 5 } });
    assert.equal(res.status, 400);
  });

  test("ontvanger mag de deckinstelling niet zetten", async () => {
    const res = await put(`/decks/${deck.id}`, readerToken, { speech: { unsuitable: true } });
    assert.equal(res.status, 404);
  });

  test("POST /decks neemt speech mee", async () => {
    const res = await request(app).post("/v2/decks").set("Authorization", `Bearer ${ownerToken}`)
      .send({ title: "Spraakdeck", language: "nl", speech: { answer_language: "de-DE", unsuitable: true } });
    assert.equal(res.status, 201);
    assert.deepEqual(res.body.speech, { answer_language: "de-DE", unsuitable: true });
  });
});

describe("PUT /cards/:id speech", () => {
  test("opslaan (ook unsuitable: false), laten staan, wissen", async () => {
    let res = await put(`/cards/${card.id}`, ownerToken, { speech: { unsuitable: false, answer_language: "nl-NL" } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.speech, { answer_language: "nl-NL", unsuitable: false });

    res = await put(`/cards/${card.id}`, ownerToken, { question: "nieuw" });
    assert.deepEqual(res.body.speech, { answer_language: "nl-NL", unsuitable: false });

    res = await put(`/cards/${card.id}`, ownerToken, { speech: null });
    assert.equal(res.body.speech, null);
  });

  test("ongeldig → 400; zonder bewerkrecht → 404", async () => {
    assert.equal((await put(`/cards/${card.id}`, ownerToken, { speech: { question_languages: "nl-NL" } })).status, 400);
    assert.equal((await put(`/cards/${card.id}`, readerToken, { speech: { unsuitable: true } })).status, 404);
  });

  test("de sync stuurt speech mee", async () => {
    await put(`/decks/${deck.id}`, ownerToken, { speech: { answer_language: "sr-RS" } });
    await put(`/cards/${card.id}`, ownerToken, { speech: { unsuitable: true } });
    const res = await request(app).get(`/v2/sync/changes?since=${encodeURIComponent(new Date(Date.now() - 60_000).toISOString())}`).set("Authorization", `Bearer ${ownerToken}`);
    assert.equal(res.status, 200);
    const d = res.body.decks.find((x) => x.id === deck.id);
    assert.deepEqual(d.speech, { answer_language: "sr-RS" });
    const c = res.body.cards.find((x) => x.id === card.id);
    assert.deepEqual(c.speech, { unsuitable: true });
  });
});

// De app laadt een deck via /review/deck/:id (en kaarten via /review/due,
// /review/progress/:id en /review/core): die kaartrijen moeten speech en answer_check dragen, anders
// valt elke kaart terug op het deck (Servische vraag met Servisch antwoord).
describe("review-kaartrijen dragen speech en answer_check", () => {
  test("GET /review/deck/:id", async () => {
    await put(`/cards/${card.id}`, ownerToken, {
      speech: { answer_language: "nl-NL" },
      answer_check: { notes: "let op het lidwoord" },
    });
    const res = await request(app).get(`/v2/review/deck/${deck.id}`).set("Authorization", `Bearer ${ownerToken}`);
    assert.equal(res.status, 200);
    const c = res.body.find((x) => x.id === card.id);
    assert.deepEqual(c.speech, { answer_language: "nl-NL" });
    assert.equal(c.answer_check.notes, "let op het lidwoord");
  });
});
