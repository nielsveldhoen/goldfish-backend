// Todo #128: tijdens het doorvragen over een antwoordcontrole kan de AI een
// verbeterde kaart voorstellen. De AI schrijft zelf niets: de app bewaart het
// voorstel pas na "Accepteren", via de gewone kaartbewerking (PUT /cards/:id)
// en eventueel de reset van de statistieken (DELETE /review/progress/:id).
// Draait met AI_PROVIDER=fake.
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import app from "../src/app.js";
import { pool } from "../src/db.js";
import { resetFake, setFakeHandler, fakeCalls } from "../src/ai/drivers/fake.js";
import { parseCardProposal } from "../src/ai/cardProposal.js";
import {
  tokenFor, createUser, createDeck, createCardWith, createProgress, createAcceptedShare,
  grantProduct, cleanupUser, closePool,
} from "./helpers.js";

describe("parseCardProposal", () => {
  const current = { question: "Hoofdstad van Australië?", expected: "Sydney" };

  test("geen voorstel: propose false, ontbrekend of onzin", () => {
    assert.equal(parseCardProposal(undefined, current), null);
    assert.equal(parseCardProposal(null, current), null);
    assert.equal(parseCardProposal("ja", current), null);
    assert.equal(parseCardProposal({ propose: false, question: "", answer: "Canberra", reason: "" }, current), null);
    // "true" als tekst telt niet.
    assert.equal(parseCardProposal({ propose: "true", answer: "Canberra" }, current), null);
  });

  test("alleen wat echt verandert", () => {
    const p = parseCardProposal(
      { propose: true, question: "", answer: " Canberra ", reason: " Sydney is niet de hoofdstad. " }, current);
    assert.deepEqual(p, { question: null, answer: "Canberra", reason: "Sydney is niet de hoofdstad." });

    // Hetzelfde als nu (op witruimte na): geen voorstel.
    assert.equal(parseCardProposal(
      { propose: true, question: "Hoofdstad  van Australië? ", answer: "Sydney", reason: "x" }, current), null);

    const both = parseCardProposal(
      { propose: true, question: "Wat is de hoofdstad van Australië?", answer: "Canberra", reason: "" }, current);
    assert.equal(both.question, "Wat is de hoofdstad van Australië?");
    assert.equal(both.answer, "Canberra");
    assert.equal(both.reason, "");
  });

  test("taaltags: blijven staan; losse accolades worden ge-escaped", () => {
    const tagged = { question: "Wat betekent {sr:bile}?", expected: "waren" };
    // Dezelfde tekst zonder tags is geen wijziging.
    assert.equal(parseCardProposal({ propose: true, question: "Wat betekent bile?", answer: "", reason: "" }, tagged), null);
    const p = parseCardProposal(
      { propose: true, question: "Wat betekent {sr:bile} {meervoud}?", answer: "", reason: "" }, tagged);
    assert.equal(p.question, "Wat betekent {sr:bile} \\{meervoud\\}?");
  });

  test("te lang: dat deel valt weg; reden ingekort", () => {
    const p = parseCardProposal(
      { propose: true, question: "x".repeat(4001), answer: "Canberra", reason: "r".repeat(900) }, current);
    assert.equal(p.question, null);
    assert.equal(p.answer, "Canberra");
    assert.equal(p.reason.length, 500);
  });
});

let owner, ownerToken, reader, readerToken, editor, editorToken, deck, card;
const auth = (t) => ({ Authorization: `Bearer ${t}` });
const chat = (t, body) => request(app).post("/v2/ai/check-answer/chat").set(auth(t)).send(body);
const base = () => ({
  deck_id: deck.id, question: card.question, expected: card.answer, answer: "Canberra",
  verdict: "wrong", feedback: "Volgens de kaart is het Sydney.",
  messages: [{ role: "learner", text: "Maar Canberra is toch de hoofdstad?" }],
});
const proposing = ({ task }) => (task === "answer_chat"
  ? {
    reply: "Je hebt gelijk: de kaart klopt niet.",
    proposal: { propose: true, question: "", answer: "Canberra", reason: "Sydney is niet de hoofdstad." },
  }
  : undefined);

before(async () => {
  owner = await createUser();
  ownerToken = tokenFor(owner.id);
  reader = await createUser();
  readerToken = tokenFor(reader.id);
  editor = await createUser();
  editorToken = tokenFor(editor.id);
  for (const u of [owner, reader, editor]) await grantProduct(u.id);
  deck = await createDeck(owner.id, "Hoofdsteden");
  await pool.query(`UPDATE decks SET language = 'nl' WHERE id = $1`, [deck.id]);
  card = await createCardWith(deck.id, "Hoofdstad van Australië?", "Sydney");
  await createAcceptedShare(deck.id, owner.id, reader.id);
  await createAcceptedShare(deck.id, owner.id, editor.id, { canEdit: true });
});

beforeEach(() => resetFake());

after(async () => {
  for (const u of [reader, editor, owner]) await cleanupUser(u.id);
  await closePool();
});

describe("POST /ai/check-answer/chat — voorstel", () => {
  test("eigenaar krijgt het voorstel; er wordt niets opgeslagen", async () => {
    setFakeHandler(proposing);
    const res = await chat(ownerToken, base());
    assert.equal(res.status, 200);
    assert.equal(res.body.reply, "Je hebt gelijk: de kaart klopt niet.");
    assert.equal(res.body.can_edit, true);
    assert.deepEqual(res.body.proposal, {
      question: null, answer: "Canberra", reason: "Sydney is niet de hoofdstad.",
    });
    assert.equal(fakeCalls.at(-1).data.can_edit, true);
    const { rows } = await pool.query(`SELECT question, answer FROM cards WHERE id = $1`, [card.id]);
    assert.deepEqual(rows[0], { question: "Hoofdstad van Australië?", answer: "Sydney" });
  });

  test("zonder voorstel (of oud antwoord zonder proposal-veld): null", async () => {
    setFakeHandler(({ task }) => (task === "answer_chat" ? { reply: "Omdat." } : undefined));
    const res = await chat(ownerToken, base());
    assert.equal(res.status, 200);
    assert.equal(res.body.proposal, null);
  });

  test("editor (can_edit) krijgt het voorstel, lezer niet", async () => {
    setFakeHandler(proposing);
    const ed = await chat(editorToken, base());
    assert.equal(ed.status, 200);
    assert.equal(ed.body.can_edit, true);
    assert.equal(ed.body.proposal.answer, "Canberra");

    const rd = await chat(readerToken, base());
    assert.equal(rd.status, 200);
    assert.equal(rd.body.can_edit, false);
    assert.equal(rd.body.proposal, null);
    // De AI weet dat hij niets mag voorstellen.
    assert.equal(fakeCalls.at(-1).data.can_edit, false);
  });

  test("taaltags gaan alleen mee als ze er zijn", async () => {
    setFakeHandler(({ task }) => (task === "answer_chat" ? { reply: "ok" } : undefined));
    await chat(ownerToken, { ...base(), question: "Wat betekent {sr:bile}?", expected: "waren" });
    const data = fakeCalls.at(-1).data;
    assert.equal(data.question, "Wat betekent bile?");
    assert.equal(data.question_tagged, "Wat betekent {sr:bile}?");
    assert.equal(data.expected_tagged, undefined);

    await chat(ownerToken, base());
    assert.equal(fakeCalls.at(-1).data.question_tagged, undefined);
  });

  test("de nep-AI stelt iets voor als erom gevraagd wordt", async () => {
    const res = await chat(ownerToken, {
      ...base(), messages: [{ role: "learner", text: "Doe een voorstel" }],
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.proposal.answer, "Sydney (verbeterd)");
    assert.equal(res.body.proposal.question, null);
  });
});

describe("voorstel accepteren via de gewone kaartbewerking", () => {
  test("met statistieken resetten (eigenaar)", async () => {
    setFakeHandler(proposing);
    const { body } = await chat(ownerToken, base());
    await createProgress(owner.id, card.id);

    const put = await request(app).put(`/v2/cards/${card.id}`).set(auth(ownerToken))
      .send({ question: body.proposal.question ?? card.question, answer: body.proposal.answer });
    assert.equal(put.status, 200);
    assert.equal(put.body.answer, "Canberra");

    const reset = await request(app).delete(`/v2/review/progress/${card.id}`).set(auth(ownerToken));
    assert.equal(reset.status, 200);
    const { rows } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM user_card_progress
       WHERE user_id = $1 AND card_id = $2 AND deleted_at IS NULL`, [owner.id, card.id]);
    assert.equal(rows[0].n, 0);
  });

  test("een lezer kan het niet opslaan, ook niet met een zelfgemaakt voorstel", async () => {
    const put = await request(app).put(`/v2/cards/${card.id}`).set(auth(readerToken))
      .send({ question: card.question, answer: "Melbourne" });
    assert.equal(put.status, 404);
    const { rows } = await pool.query(`SELECT answer FROM cards WHERE id = $1`, [card.id]);
    assert.notEqual(rows[0].answer, "Melbourne");
  });
});
