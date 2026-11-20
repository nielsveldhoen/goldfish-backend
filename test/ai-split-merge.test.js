// Splitsen en samenvoegen met scorekopie (AI_PLAN.md §4): de bewerker kiest,
// de server past het toe op de voortgang van álle gebruikers van het deck.
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import app from "../src/app.js";
import { pool } from "../src/db.js";
import { waitForJob } from "../src/ai/jobs.js";
import { resetFake, setFakeHandler } from "../src/ai/drivers/fake.js";
import {
  tokenFor, createUser, createDeck, createCardWith, createProgressWith, createBlock,
  createAcceptedShare, grantProduct, liveProgress, cleanupUser, closePool,
} from "./helpers.js";

let owner, ownerToken, reader;
let deck, block;

const auth = (token) => ({ Authorization: `Bearer ${token}` });

async function runJob(body) {
  const start = await request(app).post("/v2/ai/jobs").set(auth(ownerToken)).send(body);
  assert.equal(start.status, 202, JSON.stringify(start.body));
  await waitForJob(start.body.job.id);
  return (await request(app).get(`/v2/ai/jobs/${start.body.job.id}/proposals`).set(auth(ownerToken))).body;
}

const accept = (id, body = {}) =>
  request(app).post(`/v2/ai/proposals/${id}/accept`).set(auth(ownerToken)).send(body);

const setDeps = (id, dependsOn) =>
  request(app).put(`/v2/cards/${id}/dependencies`).set(auth(ownerToken)).send({ depends_on: dependsOn });

async function depsOf(id) {
  const { rows } = await pool.query(
    `SELECT depends_on_card_id FROM card_dependencies WHERE card_id = $1 ORDER BY 1`, [id]);
  return rows.map((r) => r.depends_on_card_id).sort();
}

const splitInTwo = ({ data }) => ({
  splits: data.cards.map((c) => ({
    ref: c.ref,
    cards: [{ question: "deel 1", answer: "a" }, { question: "deel 2", answer: "b" }],
    note: "twee feiten",
  })),
});

before(async () => {
  owner = await createUser();
  ownerToken = tokenFor(owner.id);
  await grantProduct(owner.id);
  reader = await createUser();
  deck = await createDeck(owner.id, "Geschiedenis");
  // Afhankelijkheden bestaan alleen binnen een blok (migratie 039).
  block = await createBlock(deck.id);
  await createAcceptedShare(deck.id, owner.id, reader.id);
});

beforeEach(() => resetFake());

after(async () => {
  for (const u of [owner, reader]) await cleanupUser(u.id);
  await closePool();
});

describe("splitsen 1 → N", () => {
  test("met behoud: ieders rij naar elk deel, bron krijgt een tombstone", async () => {
    const card = await createCardWith(deck.id, "wanneer en waar?", "1648, Münster", { blockId: block });
    await createProgressWith(owner.id, card.id, { stable: 7, remote: 5, core: true, repetitions: "log-owner" });
    await createProgressWith(reader.id, card.id, { stable: 3, repetitions: "log-reader" });

    setFakeHandler(splitInTwo);
    const { proposals } = await runJob({ deck_id: deck.id, kind: "split", card_ids: [card.id] });
    assert.equal(proposals.length, 1);
    assert.equal(proposals[0].kind, "split");
    assert.equal(proposals[0].payload.cards.length, 2);

    const res = await accept(proposals[0].id, { keep_scores: true });
    assert.equal(res.status, 200);
    assert.equal(res.body.cards.length, 2);
    assert.deepEqual(res.body.deleted_card_ids, [card.id]);

    for (const part of res.body.cards) {
      // De response draagt de eigen (gekopieerde) voortgang.
      assert.equal(part.repetitions, "log-owner");
      assert.equal(part.stable_score, 7);
      assert.equal(part.is_core, true);
      const rows = await liveProgress(part.id);
      assert.equal(rows.length, 2);
      const r = rows.find((x) => x.user_id === reader.id);
      assert.equal(r.repetitions, "log-reader");
      assert.equal(r.stable_score, 3);
      assert.equal(r.is_core, false);
    }

    const source = (await pool.query(`SELECT deleted_at FROM cards WHERE id = $1`, [card.id])).rows[0];
    assert.ok(source.deleted_at);
    assert.equal((await liveProgress(card.id)).length, 0);
  });

  test("zonder behoud: delen beginnen nieuw", async () => {
    const card = await createCardWith(deck.id, "wie en wat?", "x, y", { blockId: block });
    await createProgressWith(owner.id, card.id);
    setFakeHandler(splitInTwo);
    const { proposals } = await runJob({ deck_id: deck.id, kind: "split", card_ids: [card.id] });
    const res = await accept(proposals[0].id, { keep_scores: false });
    assert.equal(res.status, 200);
    for (const part of res.body.cards) {
      assert.equal((await liveProgress(part.id)).length, 0);
      assert.equal(part.repetitions, null);
    }
  });

  test("delen erven de inkomende en uitgaande randen", async () => {
    const base = await createCardWith(deck.id, "basis", "b", { blockId: block });
    const middle = await createCardWith(deck.id, "midden (twee feiten)", "m", { blockId: block });
    const top = await createCardWith(deck.id, "top", "t", { blockId: block });
    await setDeps(middle.id, [base.id]);
    await setDeps(top.id, [middle.id]);

    setFakeHandler(splitInTwo);
    const { proposals } = await runJob({ deck_id: deck.id, kind: "split", card_ids: [middle.id] });
    const res = await accept(proposals[0].id);
    assert.equal(res.status, 200);

    const parts = res.body.cards.filter((c) => c.question.startsWith("deel"));
    assert.equal(parts.length, 2);
    for (const part of parts) assert.deepEqual(part.depends_on, [base.id]);
    assert.deepEqual(await depsOf(top.id), parts.map((p) => p.id).sort());
    // De afhankelijke kaart reist mee in de response (zijn depends_on wijzigde).
    const topRow = res.body.cards.find((c) => c.id === top.id);
    assert.deepEqual([...topRow.depends_on].sort(), parts.map((p) => p.id).sort());
  });

  test("eigen delen meegeven bij accepteren; één deel is geen splitsing", async () => {
    const card = await createCardWith(deck.id, "drie dingen", "a, b, c", { blockId: block });
    setFakeHandler(splitInTwo);
    const { proposals } = await runJob({ deck_id: deck.id, kind: "split", card_ids: [card.id] });

    const bad = await accept(proposals[0].id, { payload: { cards: [{ question: "q", answer: "a" }] } });
    assert.equal(bad.status, 400);

    const res = await accept(proposals[0].id, {
      payload: { cards: [1, 2, 3].map((n) => ({ question: `q${n}`, answer: `a${n}` })) },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.cards.length, 3);
  });
});

describe("samenvoegen N → 1", () => {
  const mergeAll = ({ data }) => ({
    merges: [{ refs: data.cards.map((c) => c.ref), question: "samen", answer: "geheel", note: "dubbel" }],
  });

  test("met behoud: de zwakste bron per gebruiker, alleen bij voortgang op alle bronnen", async () => {
    const a = await createCardWith(deck.id, "a", "1", { blockId: block });
    const b = await createCardWith(deck.id, "b", "2", { blockId: block });
    // Eigenaar: voortgang op beide; b is het zwakst en a is kern.
    await createProgressWith(owner.id, a.id, { stable: 8, core: true, repetitions: "sterk" });
    await createProgressWith(owner.id, b.id, { stable: 2, repetitions: "zwak" });
    // Lezer: alleen op a → begint nieuw op de samengevoegde kaart.
    await createProgressWith(reader.id, a.id, { stable: 9 });

    setFakeHandler(mergeAll);
    const { proposals } = await runJob({ deck_id: deck.id, kind: "merge", card_ids: [a.id, b.id] });
    assert.equal(proposals[0].kind, "merge");
    assert.deepEqual(proposals[0].source_card_ids, [a.id, b.id]);

    const res = await accept(proposals[0].id, { keep_scores: true });
    assert.equal(res.status, 200);
    const merged = res.body.cards[0];
    assert.equal(merged.question, "samen");
    assert.equal(merged.repetitions, "zwak");
    assert.equal(merged.stable_score, 2);
    assert.equal(merged.is_core, true); // kern als één bron kern was
    assert.deepEqual([...res.body.deleted_card_ids].sort(), [a.id, b.id].sort());

    const rows = await liveProgress(merged.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].user_id, owner.id);
  });

  test("bij gelijke score wint de vroegste due_date; zonder behoud geen voortgang", async () => {
    const a = await createCardWith(deck.id, "c", "1", { blockId: block });
    const b = await createCardWith(deck.id, "d", "2", { blockId: block });
    await createProgressWith(owner.id, a.id, { stable: 4, due: "2026-03-01", repetitions: "later" });
    await createProgressWith(owner.id, b.id, { stable: 4, due: "2026-02-01", repetitions: "eerder" });
    setFakeHandler(mergeAll);
    let { proposals } = await runJob({ deck_id: deck.id, kind: "merge", card_ids: [a.id, b.id] });
    let res = await accept(proposals[0].id, { keep_scores: true });
    assert.equal(res.body.cards[0].repetitions, "eerder");

    const c = await createCardWith(deck.id, "e", "1", { blockId: block });
    const d = await createCardWith(deck.id, "f", "2", { blockId: block });
    await createProgressWith(owner.id, c.id);
    await createProgressWith(owner.id, d.id);
    ({ proposals } = await runJob({ deck_id: deck.id, kind: "merge", card_ids: [c.id, d.id] }));
    res = await accept(proposals[0].id, { keep_scores: false });
    assert.equal((await liveProgress(res.body.cards[0].id)).length, 0);
  });

  test("randen: vereniging zonder zelfverwijzing, en geen cyclus", async () => {
    const base = await createCardWith(deck.id, "basis2", "b", { blockId: block });
    const a = await createCardWith(deck.id, "g", "1", { blockId: block });
    const b = await createCardWith(deck.id, "h", "2", { blockId: block });
    const top = await createCardWith(deck.id, "top2", "t", { blockId: block });
    await setDeps(a.id, [base.id]);
    await setDeps(b.id, [a.id]); // onderlinge rand: mag geen zelfverwijzing worden
    await setDeps(top.id, [b.id]);

    setFakeHandler(mergeAll);
    const { proposals } = await runJob({ deck_id: deck.id, kind: "merge", card_ids: [a.id, b.id] });
    const res = await accept(proposals[0].id);
    assert.equal(res.status, 200);
    const merged = res.body.cards.find((c) => c.question === "samen");
    assert.deepEqual(merged.depends_on, [base.id]);
    assert.deepEqual(await depsOf(top.id), [merged.id]);

    // A→B en B→X; A en X samenvoegen zou N→B→N geven: één rand valt weg.
    const x = await createCardWith(deck.id, "x", "1", { blockId: block });
    const mid = await createCardWith(deck.id, "mid", "2", { blockId: block });
    const y = await createCardWith(deck.id, "y", "3", { blockId: block });
    await setDeps(mid.id, [x.id]);
    await setDeps(y.id, [mid.id]);
    const second = await runJob({ deck_id: deck.id, kind: "merge", card_ids: [x.id, y.id] });
    const res2 = await accept(second.proposals[0].id);
    assert.equal(res2.status, 200);
    const cycle = await pool.query(
      `SELECT 1 FROM card_dependencies a JOIN card_dependencies b
         ON a.card_id = b.depends_on_card_id AND a.depends_on_card_id = b.card_id`);
    assert.equal(cycle.rowCount, 0);
  });

  test("een model dat een kaart in twee samenvoegingen stopt: alleen de eerste telt", async () => {
    const a = await createCardWith(deck.id, "i", "1", { blockId: block });
    const b = await createCardWith(deck.id, "j", "2", { blockId: block });
    const c = await createCardWith(deck.id, "k", "3", { blockId: block });
    setFakeHandler(() => ({
      merges: [
        { refs: ["k1", "k2"], question: "ij", answer: "12", note: "" },
        { refs: ["k2", "k3"], question: "jk", answer: "23", note: "" },
        { refs: ["k3"], question: "alleen", answer: "3", note: "" },
      ],
    }));
    const { job, proposals } = await runJob({ deck_id: deck.id, kind: "merge", card_ids: [a.id, b.id, c.id] });
    assert.equal(proposals.length, 1);
    assert.equal(job.unchanged_count, 1);
  });
});
