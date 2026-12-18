// Kennistekst (AI_PLAN.md §5): lezen/bewerken, AI-afleiding in één of twee
// stappen, de berekende vlag "verouderd", bijwerken met alleen de gewijzigde
// kaarten, en het voorstel-pad zodra de tekst met de hand bewerkt is.
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import app from "../src/app.js";
import { pool } from "../src/db.js";
import { waitForJob } from "../src/ai/jobs.js";
import { resetFake, setFakeHandler, fakeCalls } from "../src/ai/drivers/fake.js";
import {
  tokenFor, createUser, createDeck, createCardWith, createAcceptedShare,
  grantProduct, cleanupUser, closePool,
} from "./helpers.js";

let owner, ownerToken, reader, readerToken, stranger, strangerToken;

const auth = (token) => ({ Authorization: `Bearer ${token}` });
const get = (token, deckId) => request(app).get(`/v2/decks/${deckId}/knowledge`).set(auth(token));
const put = (token, deckId, content) =>
  request(app).put(`/v2/decks/${deckId}/knowledge`).set(auth(token)).send({ content });

async function knowledgeJob(deckId, prompt) {
  const start = await request(app).post("/v2/ai/jobs").set(auth(ownerToken))
    .send({ deck_id: deckId, kind: "knowledge", ...(prompt ? { prompt } : {}) });
  assert.equal(start.status, 202, JSON.stringify(start.body));
  await waitForJob(start.body.job.id);
  return (await request(app).get(`/v2/ai/jobs/${start.body.job.id}/proposals`).set(auth(ownerToken))).body;
}

before(async () => {
  owner = await createUser();
  ownerToken = tokenFor(owner.id);
  await grantProduct(owner.id);
  reader = await createUser();
  readerToken = tokenFor(reader.id);
  stranger = await createUser();
  strangerToken = tokenFor(stranger.id);
});

beforeEach(() => resetFake());

after(async () => {
  for (const u of [owner, reader, stranger]) await cleanupUser(u.id);
  await closePool();
});

describe("GET/PUT /decks/:id/knowledge", () => {
  test("zonder tekst: exists false; lezer mag lezen, niet schrijven; vreemde 404", async () => {
    const deck = await createDeck(owner.id);
    await createCardWith(deck.id, "q", "a");
    await createAcceptedShare(deck.id, owner.id, reader.id);

    const empty = await get(ownerToken, deck.id);
    assert.equal(empty.status, 200);
    assert.equal(empty.body.exists, false);
    assert.equal(empty.body.content, "");
    assert.equal(empty.body.stale, false);
    assert.equal(empty.body.card_count, 1);
    assert.equal(empty.body.can_edit, true);

    assert.equal((await get(strangerToken, deck.id)).status, 404);
    assert.equal((await put(readerToken, deck.id, "x")).status, 403);
    assert.equal((await put(ownerToken, deck.id, "")).status, 400);

    const saved = await put(ownerToken, deck.id, "## Afbakening\nmijn tekst");
    assert.equal(saved.status, 200);
    assert.equal(saved.body.exists, true);
    assert.equal(saved.body.edited_by_user, true);
    assert.equal(saved.body.stale, false);

    const asReader = await get(readerToken, deck.id);
    assert.equal(asReader.body.content, "## Afbakening\nmijn tekst");
    assert.equal(asReader.body.can_edit, false);
  });
});

describe("kennistekst maken met AI", () => {
  test("instructies voor inzichtvragen: los op te slaan, ook zonder tekst", async () => {
    const deck = await createDeck(owner.id);
    await createCardWith(deck.id, "pas", "hond");
    const setInstr = (token, value) => request(app).put(`/v2/decks/${deck.id}/knowledge`)
      .set(auth(token)).send({ insight_instructions: value });

    // Zonder kennistekst: de instructies staan, maar er is nog geen tekst.
    let res = await setInstr(ownerToken, "  Servisch in het cyrillisch; nooit om cyrillisch vragen.  ");
    assert.equal(res.status, 200);
    assert.equal(res.body.insight_instructions, "Servisch in het cyrillisch; nooit om cyrillisch vragen.");
    assert.equal(res.body.exists, false);
    assert.equal(res.body.content, "");

    // Een tekst erbij laat de instructies staan en is niet meteen verouderd.
    res = await put(ownerToken, deck.id, "## Begrippen en feiten\n- pas = hond");
    assert.equal(res.status, 200);
    assert.equal(res.body.exists, true);
    assert.equal(res.body.stale, false);
    assert.equal(res.body.insight_instructions, "Servisch in het cyrillisch; nooit om cyrillisch vragen.");

    // Leegmaken mag; een lezer mag niet schrijven; niets meesturen is 400.
    res = await setInstr(ownerToken, "");
    assert.equal(res.body.insight_instructions, "");
    assert.equal(res.body.content, "## Begrippen en feiten\n- pas = hond");
    assert.equal((await request(app).put(`/v2/decks/${deck.id}/knowledge`).set(auth(ownerToken)).send({})).status, 400);
    assert.equal((await setInstr(ownerToken, "x".repeat(4001))).status, 400);
  });

  test("klein deck: één call, direct opgeslagen, niet verouderd", async () => {
    const deck = await createDeck(owner.id, "Hoofdsteden");
    await createCardWith(deck.id, "Frankrijk", "Parijs");
    await createCardWith(deck.id, "Spanje", "Madrid");

    const { job, proposals } = await knowledgeJob(deck.id);
    assert.equal(job.status, "done");
    assert.equal(proposals.length, 0);
    assert.equal(fakeCalls.length, 1);
    assert.equal(fakeCalls[0].task, "knowledge_chunk");
    assert.equal(fakeCalls[0].purpose, "knowledge");
    assert.match(fakeCalls[0].system, /## Veelgemaakte fouten/);

    const k = (await get(ownerToken, deck.id)).body;
    assert.equal(k.exists, true);
    assert.equal(k.edited_by_user, false);
    assert.equal(k.stale, false);
    assert.match(k.content, /Frankrijk: Parijs/);
  });

  test("groot deck: deelteksten per brok en daarna samenvoegen", async () => {
    const deck = await createDeck(owner.id, "Groot");
    const values = [];
    for (let i = 0; i < 160; i++) values.push(`('${deck.id}', 'v${i}', 'a${i}')`);
    await pool.query(`INSERT INTO cards (deck_id, question, answer) VALUES ${values.join(",")}`);

    const { job } = await knowledgeJob(deck.id);
    assert.equal(job.status, "done");
    assert.deepEqual(fakeCalls.map((c) => c.task), ["knowledge_chunk", "knowledge_chunk", "knowledge_merge"]);
    assert.equal(fakeCalls[2].data.parts.length, 2);
    assert.equal(job.progress_total, 3);
  });

  test("verouderd na een kaartwijziging; bijwerken stuurt alleen wat wijzigde", async () => {
    const deck = await createDeck(owner.id, "Talen");
    const blijft = await createCardWith(deck.id, "blijft", "ja");
    const weg = await createCardWith(deck.id, "weg", "straks");
    await knowledgeJob(deck.id);
    assert.equal((await get(ownerToken, deck.id)).body.stale, false);

    // Geen wijziging: bijwerken kost geen call.
    resetFake();
    await knowledgeJob(deck.id);
    assert.equal(fakeCalls.length, 0);

    await request(app).post("/v2/cards").set(auth(ownerToken))
      .send({ deck_id: deck.id, question: "nieuw", answer: "kaart" });
    await request(app).delete(`/v2/cards/${weg.id}`).set(auth(ownerToken));
    assert.equal((await get(ownerToken, deck.id)).body.stale, true);

    resetFake();
    const { proposals } = await knowledgeJob(deck.id);
    assert.equal(fakeCalls.length, 1);
    assert.equal(fakeCalls[0].task, "knowledge_update");
    assert.deepEqual(fakeCalls[0].data.changed_cards, [{ question: "nieuw", answer: "kaart" }]);
    assert.deepEqual(fakeCalls[0].data.removed_cards, [{ question: "weg", answer: "straks" }]);
    assert.match(fakeCalls[0].data.current, /blijft: ja/);

    // Er stond al een tekst: de bijgewerkte versie is een voorstel, met de
    // vorige erbij voor het verschil. Tot het accepteren blijft alles staan.
    assert.equal(proposals.length, 1);
    assert.match(proposals[0].payload.previous, /blijft: ja/);
    assert.match(proposals[0].payload.content, /nieuw: kaart/);
    assert.equal((await get(ownerToken, deck.id)).body.stale, true);

    await request(app).post(`/v2/ai/proposals/${proposals[0].id}/accept`).set(auth(ownerToken)).send({});
    const k = (await get(ownerToken, deck.id)).body;
    assert.equal(k.stale, false);
    assert.match(k.content, /nieuw: kaart/);
    assert.ok(blijft);
  });

  test("wachtend voorstel: zichtbaar in GET en geen nieuw voorstel tot het besluit", async () => {
    const deck = await createDeck(owner.id, "Wacht");
    await createCardWith(deck.id, "een", "1");
    await knowledgeJob(deck.id);
    assert.equal((await get(ownerToken, deck.id)).body.pending_proposal, null);
    await request(app).post("/v2/cards").set(auth(ownerToken))
      .send({ deck_id: deck.id, question: "twee", answer: "2" });

    const { job, proposals } = await knowledgeJob(deck.id);
    const k = (await get(ownerToken, deck.id)).body;
    assert.deepEqual(k.pending_proposal, { job_id: job.id, proposal_id: proposals[0].id });

    const again = await request(app).post("/v2/ai/jobs").set(auth(ownerToken))
      .send({ deck_id: deck.id, kind: "knowledge" });
    assert.equal(again.status, 409);
    assert.equal(again.body.code, "knowledge_proposal_pending");

    await request(app).post(`/v2/ai/proposals/${proposals[0].id}/reject`).set(auth(ownerToken)).send({});
    assert.equal((await get(ownerToken, deck.id)).body.pending_proposal, null);
    await request(app).post("/v2/cards").set(auth(ownerToken))
      .send({ deck_id: deck.id, question: "drie", answer: "3" });
    await knowledgeJob(deck.id);
  });

  test("met de hand bewerkt: de AI-versie is een voorstel en overschrijft niets", async () => {
    const deck = await createDeck(owner.id, "Eigen");
    await createCardWith(deck.id, "een", "1");
    await knowledgeJob(deck.id);
    await put(ownerToken, deck.id, "mijn eigen versie");
    await request(app).post("/v2/cards").set(auth(ownerToken))
      .send({ deck_id: deck.id, question: "twee", answer: "2" });

    const { proposals } = await knowledgeJob(deck.id);
    assert.equal(proposals.length, 1);
    assert.equal(proposals[0].kind, "knowledge");
    assert.equal(proposals[0].payload.previous, "mijn eigen versie");
    assert.equal((await get(ownerToken, deck.id)).body.content, "mijn eigen versie");

    const res = await request(app).post(`/v2/ai/proposals/${proposals[0].id}/accept`).set(auth(ownerToken)).send({});
    assert.equal(res.status, 200);
    assert.equal(res.body.knowledge_updated, true);
    const k = (await get(ownerToken, deck.id)).body;
    assert.match(k.content, /twee: 2/);
    assert.equal(k.edited_by_user, false);
    assert.equal(k.stale, false);
  });

  test("instructies bij het maken gaan mee naar de AI", async () => {
    const deck = await createDeck(owner.id, "Met wensen");
    await createCardWith(deck.id, "een", "1");
    await knowledgeJob(deck.id, "Leg de nadruk op uitzonderingen.");
    assert.equal(fakeCalls[0].task, "knowledge_chunk");
    assert.equal(fakeCalls[0].instruction, "Leg de nadruk op uitzonderingen.");
    assert.match(fakeCalls[0].input, /<instruction>\nLeg de nadruk op uitzonderingen\.\n<\/instruction>/);
    assert.match(fakeCalls[0].system, /The <instruction>, when present, comes from the deck's editor/);
  });

  test("opnieuw maken met dezelfde uitkomst: geen voorstel, wel weer bij", async () => {
    const deck = await createDeck(owner.id, "Zelfde");
    await createCardWith(deck.id, "een", "1");
    await knowledgeJob(deck.id);
    const start = await request(app).post("/v2/ai/jobs").set(auth(ownerToken))
      .send({ deck_id: deck.id, kind: "knowledge", rebuild: true });
    await waitForJob(start.body.job.id);
    const { proposals } = (await request(app)
      .get(`/v2/ai/jobs/${start.body.job.id}/proposals`).set(auth(ownerToken))).body;
    assert.equal(proposals.length, 0);
    assert.equal((await get(ownerToken, deck.id)).body.stale, false);
  });

  test("leeg deck: job mislukt met deck_empty", async () => {
    const deck = await createDeck(owner.id, "Leeg");
    const { job } = await knowledgeJob(deck.id);
    assert.equal(job.status, "failed");
    assert.equal(job.error, "deck_empty");
  });

  test("de kennistekst gaat als context mee bij een bewerk-job", async () => {
    const deck = await createDeck(owner.id, "Context");
    const card = await createCardWith(deck.id, "q", "a");
    await put(ownerToken, deck.id, "Dit deck is Spaans → Nederlands.");
    const start = await request(app).post("/v2/ai/jobs").set(auth(ownerToken))
      .send({ deck_id: deck.id, kind: "edit", prompt: "check op grammatica", card_ids: [card.id] });
    await waitForJob(start.body.job.id);
    assert.equal(fakeCalls[0].data.knowledge, "Dit deck is Spaans → Nederlands.");
  });
});
