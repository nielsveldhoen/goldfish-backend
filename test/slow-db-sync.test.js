// De delta-sync als een schrijver lang op zijn beurt moest wachten
// (zie slow-db.js). De overlap staat hier op 1 s in plaats van 5 s, dan hoeft de
// test niet zo lang te wachten; daarom pas daarna importeren.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";

process.env.SYNC_WATERMARK_OVERLAP_SECONDS = "1";
const { default: app } = await import("../src/app.js");
const { slowDb, sleep } = await import("./slow-db.js");
const {
  tokenFor, createUser, createDeck, createCard, createAcceptedShare, cleanupUser,
} = await import("./helpers.js");

let db, owner, editor, card;
const api = (user, method, path, body) =>
  request(app)[method](`/v2${path}`).set({ Authorization: `Bearer ${tokenFor(user.id)}` }).send(body);
const sync = async (since) =>
  (await api(owner, "get", `/sync/changes?since=${encodeURIComponent(since)}`)).body;

// De editor bewerkt een kaart die [ms] lang bezet is; de eigenaar synct vlak
// voordat die wijziging erdoor komt, en daarna nog een keer.
async function editWhileBusy(question, ms) {
  const release = await db.hold(`SELECT 1 FROM cards WHERE id = $1 FOR UPDATE`, [card.id]);
  const edit = api(editor, "put", `/cards/${card.id}`, { question }).then((r) => r);
  await db.waiting(1);
  await sleep(ms);
  const { server_time: cursor } = await sync(new Date(Date.now() - 60_000).toISOString());
  await release();
  assert.equal((await edit).status, 200);
  return (await sync(cursor)).cards.map((c) => c.question);
}

before(async () => {
  db = await slowDb({ seed: 31 });
  [owner, editor] = [await createUser(), await createUser()];
  const deck = await createDeck(owner.id, "sync");
  await createAcceptedShare(deck.id, owner.id, editor.id, { canEdit: true });
  card = await createCard(deck.id);
});
after(async () => {
  for (const u of [owner, editor]) await cleanupUser(u.id);
  await db.close();
});

test("korter gewacht dan de overlap: de wijziging komt bij de ander aan", async () => {
  assert.deepEqual(await editWhileBusy("even gewacht", 200), ["even gewacht"]);
});

// Vraagt migratie 072: met NOW() in set_updated_at() valt zo'n wijziging vóór de
// cursor van de eigenaar en komt ze nooit mee.
test("langer gewacht dan de overlap: de wijziging komt toch aan", async () => {
  assert.deepEqual(await editWhileBusy("lang gewacht", 1500), ["lang gewacht"]);
});

test("van twee wijzigingen aan dezelfde kaart heeft de laatste het nieuwste tijdstip", async () => {
  const at = async () => (await db.direct.query(
    `SELECT updated_at::text AS at, question FROM cards WHERE id = $1`, [card.id])).rows[0];
  // De eerste begint later, maar is eerder klaar.
  const early = await db.direct.connect();
  await early.query("BEGIN");
  await early.query("SELECT now()");
  await sleep(20);
  assert.equal((await api(editor, "put", `/cards/${card.id}`, { question: "eerst" })).status, 200);
  const first = await at();
  await early.query(`UPDATE cards SET question = 'daarna' WHERE id = $1`, [card.id]);
  await early.query("COMMIT");
  early.release();
  const second = await at();
  assert.equal(second.question, "daarna");
  assert.ok(new Date(second.at) > new Date(first.at), `${first.at} → ${second.at}`);
});

test("een kaart toevoegen hoeft niet te wachten op wie het deck herschikt", async () => {
  // De editor houdt het deck vast en wacht zelf op een bezette kaart.
  const release = await db.hold(`SELECT 1 FROM cards WHERE id = $1 FOR UPDATE`, [card.id]);
  const busy = api(editor, "post", `/decks/${card.deck_id}/arrange`,
    { cards: [{ id: card.id, sort_key: "V" }] }).then((r) => r);
  await db.waiting(1);
  const added = api(owner, "post", "/cards", { deck_id: card.deck_id, question: "nieuw", answer: "a" });
  const status = await Promise.race([added.then((r) => r.status), sleep(1500).then(() => "wacht")]);
  await release();
  assert.equal((await busy).status, 200);
  assert.equal(status, 201);
});
