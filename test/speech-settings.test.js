// Spraakinstellingen per deck en per kaart (migratie 044, src/utils/speech.js).
// Sinds 2026-12-07: de vraag in de decktaal (taaltags voor andere talen), geen
// lijst vraagtalen meer.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import app from "../src/app.js";
import { pool } from "../src/db.js";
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
    assert.equal(invalidSpeech({ answer_language: "sr-Latn-RS", unsuitable: false }), null);
    // Oudere apps sturen nog vraagtalen mee: geaccepteerd, niet bewaard.
    assert.equal(invalidSpeech({ question_languages: ["nl-NL", "sr-RS"], answer_language: "sr" }), null);
    assert.equal(invalidSpeech({ answer_language: "nl" }), null);
  });

  test("ongeldige vormen", () => {
    for (const v of [
      "nl-NL", [], { question_languages: "nl-NL" }, { question_languages: ["Nederlands"] },
      { answer_language: ["nl-NL"] },
      { answer_language: "nl_NL" }, { unsuitable: "ja" }, { language: "nl-NL" },
    ]) {
      assert.ok(invalidSpeech(v), JSON.stringify(v));
    }
  });

  test("cleanSpeech: leeg wordt null; vraagtalen (oud) vallen weg", () => {
    assert.equal(cleanSpeech({}), null);
    assert.equal(cleanSpeech(null), null);
    assert.deepEqual(cleanSpeech({ unsuitable: false }), { unsuitable: false });
    assert.equal(cleanSpeech({ question_languages: ["nl-NL"] }), null);
    assert.deepEqual(cleanSpeech({ question_languages: ["nl-NL"], answer_language: "sr" }), { answer_languages: ["sr"] });
  });

  test("antwoordtalen en vraagtaal", () => {
    assert.equal(invalidSpeech({ answer_languages: ["sr", "nl"], question_language: "nl" }), null);
    assert.ok(invalidSpeech({ answer_languages: "sr" }));
    assert.ok(invalidSpeech({ answer_languages: ["sr", "nl", "de", "en", "fr"] }));
    assert.ok(invalidSpeech({ question_language: "Servisch" }));
    assert.deepEqual(cleanSpeech({ answer_languages: ["sr", "sr", "nl"], question_language: "sr" }),
      { question_language: "sr", answer_languages: ["sr", "nl"] });
    assert.equal(cleanSpeech({ answer_languages: [] }), null);
  });
});

describe("wat geldt voor een kaart", () => {
  const deckSpeech = { answer_language: "sr" };

  test("vraag in de decktaal; de kaart neemt over wat hij niet zelf zegt", () => {
    const e = effectiveSpeech(deckSpeech, { answer_language: "nl" }, "nl");
    assert.equal(e.question_language, "nl");
    assert.equal(e.answer_language, "nl");
    assert.equal(e.suitable, true);
    assert.equal(effectiveSpeech(deckSpeech, null, "nl").answer_language, "sr");
  });

  test("ongeschikt op het deck, de kaart zegt geschikt: de kaart wint", () => {
    assert.equal(effectiveSpeech({ ...deckSpeech, unsuitable: true }, null, "nl").suitable, false);
    assert.equal(effectiveSpeech({ ...deckSpeech, unsuitable: true }, { unsuitable: false }, "nl").suitable, true);
    assert.equal(effectiveSpeech(deckSpeech, { unsuitable: true }, "nl").suitable, false);
  });

  test("zonder antwoordtaal: de decktaal; zonder decktaal: ongeschikt", () => {
    const e = effectiveSpeech(null, null, "nl");
    assert.equal(e.suitable, true);
    assert.deepEqual(e.answer_languages, ["nl"]);
    assert.equal(effectiveSpeech({ answer_language: "nl" }, null, null).suitable, false);
    assert.equal(effectiveSpeech({ answer_language: "nl" }, null).suitable, false);
  });

  test("vraagtaal op de kaart gaat voor de decktaal", () => {
    const e = effectiveSpeech(deckSpeech, { question_language: "sr" }, "nl");
    assert.equal(e.question_language, "sr");
    assert.equal(e.suitable, true);
  });

  test("meer dan één antwoordtaal: ongeschikt voor live mode", () => {
    const e = effectiveSpeech(deckSpeech, { answer_languages: ["sr", "nl"] }, "nl");
    assert.deepEqual(e.answer_languages, ["sr", "nl"]);
    assert.equal(e.answer_language, null);
    assert.equal(e.suitable, false);
  });
});

describe("PUT /decks/:id speech", () => {
  test("opslaan, laten staan, wissen", async () => {
    let res = await put(`/decks/${deck.id}`, ownerToken, { speech: { answer_language: "sr" } });
    assert.equal(res.status, 200);
    const speech = { answer_languages: ["sr"] };
    assert.deepEqual(res.body.speech, speech, "oude vorm wordt answer_languages");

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
    assert.deepEqual(res.body.speech, { answer_languages: ["de-DE"], unsuitable: true });
  });
});

describe("PUT /cards/:id speech", () => {
  test("opslaan (ook unsuitable: false), laten staan, wissen", async () => {
    let res = await put(`/cards/${card.id}`, ownerToken, { speech: { unsuitable: false, answer_language: "nl-NL" } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.speech, { answer_languages: ["nl-NL"], unsuitable: false });

    res = await put(`/cards/${card.id}`, ownerToken, { question: "nieuw" });
    assert.deepEqual(res.body.speech, { answer_languages: ["nl-NL"], unsuitable: false });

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
    assert.deepEqual(d.speech, { answer_languages: ["sr-RS"] });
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
    assert.deepEqual(c.speech, { answer_languages: ["nl-NL"] });
    assert.equal(c.answer_check.notes, "let op het lidwoord");
  });

  // Zonder sort_key staat een vers geladen deck op aanmaakdatum, en springt
  // een kaart naar zijn eigen plek zodra je hem bewerkt.
  test("en sort_key (de eigen volgorde)", async () => {
    await pool.query(`UPDATE cards SET sort_key = 'V' WHERE id = $1`, [card.id]);
    const res = await request(app).get(`/v2/review/deck/${deck.id}`).set("Authorization", `Bearer ${ownerToken}`);
    assert.equal(res.body.find((x) => x.id === card.id).sort_key, "V");
  });
});
