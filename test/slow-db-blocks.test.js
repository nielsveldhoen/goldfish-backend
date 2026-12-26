// Meerdere bewerkers wijzigen tegelijk de blokken van één deck, over een trage
// lijn naar de database (slow-db.js). Ieder stuurt alleen zijn eigen wijziging
// (`block_changes`): niets van een ander mag verdwijnen.
import { test, before, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import request from "supertest";
import app from "../src/app.js";
import { slowDb, seeded } from "./slow-db.js";
import {
  tokenFor, createUser, createDeck, createCardWith, createAcceptedShare, cleanupUser,
} from "./helpers.js";

let db, owner, ann, bob, deck, A, B, C;
const block = (id, name, more = {}) => ({ id, name, depends_on: [], ...more });
const send = (user, method, path, body) =>
  request(app)[method](`/v2/decks/${deck.id}${path}`)
    .set({ Authorization: `Bearer ${tokenFor(user.id)}` }).send(body).then((r) => r);
const change = (user, changes) => send(user, "put", "/blocks", { block_changes: changes });
const now = async () =>
  (await db.direct.query(`SELECT blocks FROM decks WHERE id = $1`, [deck.id])).rows[0].blocks;
const get = async (id) => (await now()).find((b) => b.id === id);
const statuses = (res) => res.map((r) => r.status);

// Beide wijzigingen, tegelijk en in een vaste volgorde achter het slot: eerst
// [first], dan [second], en daarna andersom op een vers deck.
async function bothOrders(first, second, check) {
  for (const [x, y] of [[first, second], [second, first]]) {
    await fresh();
    const release = await db.hold(`SELECT 1 FROM decks WHERE id = $1 FOR UPDATE`, [deck.id]);
    const one = x();
    await db.waiting(1);
    const two = y();
    await db.waiting(2);
    await release();
    assert.deepEqual(statuses(await Promise.all([one, two])), [200, 200]);
    await check(x === first);
  }
}

async function fresh() {
  [A, B, C] = [randomUUID(), randomUUID(), randomUUID()];
  deck = await createDeck(owner.id, "samen");
  for (const u of [ann, bob]) await createAcceptedShare(deck.id, owner.id, u.id, { canEdit: true });
  await db.direct.query(`UPDATE decks SET blocks = $2::jsonb WHERE id = $1`,
    [deck.id, JSON.stringify([block(A, "A"), block(B, "B"), block(C, "C")])]);
}

before(async () => {
  db = await slowDb({ seed: 41 });
  [owner, ann, bob] = [await createUser(), await createUser(), await createUser()];
});
beforeEach(async () => { await fresh(); db.slow([2, 12], [2, 12]); });
afterEach(() => db.fast());
after(async () => {
  for (const u of [owner, ann, bob]) await cleanupUser(u.id);
  await db.close();
});

test("drie bewerkers voegen tegelijk blokken toe: ze staan er allemaal", async () => {
  const jobs = [owner, ann, bob].flatMap((u) => [1, 2, 3, 4].map((i) => [u, randomUUID(), `${u.id}-${i}`]));
  const res = await Promise.all(jobs.map(([u, id, name]) => change(u, { added: [block(id, name)] })));
  assert.deepEqual(statuses(res), Array(12).fill(200));
  const list = await now();
  assert.equal(list.length, 15);
  for (const [, id, name] of jobs) assert.equal(list.find((b) => b.id === id)?.name, name);
});

test("de één hernoemt, de ander verplaatst een ander blok", async () => {
  await bothOrders(
    () => change(ann, { changed: [{ id: A, name: "Nieuw" }] }),
    () => send(bob, "post", "/arrange", { cards: [], block_changes: { changed: [{ id: C, parent_id: B, sort_key: "V" }] } }),
    async () => assert.deepEqual(await now(),
      [block(A, "Nieuw"), block(B, "B"), block(C, "C", { parent_id: B, sort_key: "V" })]));
});

test("de één hernoemt, de ander verplaatst hetzelfde blok", async () => {
  await bothOrders(
    () => change(ann, { changed: [{ id: C, name: "Nieuw" }] }),
    () => change(bob, { changed: [{ id: C, parent_id: B, sort_key: "V" }] }),
    async () => assert.deepEqual(await get(C), block(C, "Nieuw", { parent_id: B, sort_key: "V" })));
});

test("beiden hernoemen hetzelfde blok: de laatste wint", async () => {
  await bothOrders(
    () => change(ann, { changed: [{ id: A, name: "Ann" }] }),
    () => change(bob, { changed: [{ id: A, name: "Bob" }] }),
    async (annFirst) => assert.equal((await get(A)).name, annFirst ? "Bob" : "Ann"));
});

test("de één verwijdert een blok, de ander hernoemt het: het blijft weg", async () => {
  await bothOrders(
    () => change(ann, { removed: [A] }),
    () => change(bob, { changed: [{ id: A, name: "toch" }] }),
    async () => assert.deepEqual((await now()).map((b) => b.id), [B, C]));
});

test("de één verwijdert een blok, de ander zet er een blok en een kaart in", async () => {
  let inner, card;
  await bothOrders(
    () => change(ann, { removed: [A] }),
    () => {
      inner = randomUUID();
      return send(bob, "post", "/arrange", {
        cards: [], block_changes: { added: [block(inner, "binnen", { parent_id: A })] },
      });
    },
    async () => assert.deepEqual(await get(inner), block(inner, "binnen")));
  card = await createCardWith(deck.id, "v", "a");
  const res = await Promise.all([
    change(ann, { removed: [B] }),
    send(bob, "post", "/arrange", {
      cards: [{ id: card.id, block_id: B, sort_key: "V" }], block_changes: { changed: [{ id: C, sort_key: "k" }] },
    }),
  ]);
  assert.deepEqual(statuses(res), [200, 200]);
  const { rows } = await db.direct.query(`SELECT block_id FROM cards WHERE id = $1`, [card.id]);
  assert.equal(rows[0].block_id, null);
  assert.equal((await get(C)).sort_key, "k");
});

test("beiden geven hetzelfde blok een voorwaarde: allebei blijven", async () => {
  await bothOrders(
    () => change(ann, { changed: [{ id: C, depends_on: { add: [A] } }] }),
    () => change(bob, { changed: [{ id: C, depends_on: { add: [B] } }] }),
    async () => assert.deepEqual((await get(C)).depends_on.sort(), [A, B].sort()));
});

test("A in B en B in A, tegelijk: precies één mag, de ander krijgt de echte lijst", async () => {
  for (let i = 0; i < 4; i++) {
    await fresh();
    const res = await Promise.all([
      change(ann, { changed: [{ id: A, parent_id: B }] }),
      change(bob, { changed: [{ id: B, parent_id: A }] }),
    ]);
    assert.deepEqual(statuses(res).sort(), [200, 400]);
    assert.deepEqual(res.find((r) => r.status === 400).body.blocks, await now());
  }
});

test("van alles door elkaar: elk blok staat er precies als het hoort te bestaan", async () => {
  const random = seeded(7);
  const pick = (list) => list[Math.floor(random() * list.length)];
  // Ieder verwijdert en hernoemt alleen zijn eigen blokken; verplaatsen mag
  // iedereen alles. Dan is de uitkomst per blok te voorspellen.
  const expected = new Map();
  const everyone = [];
  const session = async (user) => {
    const mine = [];
    for (let i = 0; i < 12; i++) {
      const roll = random();
      let changes;
      if (mine.length === 0 || roll < 0.4) {
        const id = randomUUID();
        mine.push(id); everyone.push(id); expected.set(id, `n${i}`);
        changes = { added: [block(id, `n${i}`)] };
      } else if (roll < 0.55) {
        const id = mine.splice(Math.floor(random() * mine.length), 1)[0];
        expected.delete(id);
        changes = { removed: [id] };
      } else if (roll < 0.75) {
        const id = pick(mine);
        expected.set(id, `h${i}`);
        changes = { changed: [{ id, name: `h${i}` }] };
      } else {
        changes = {
          changed: [{ id: pick(everyone), sort_key: pick(["a1", "k", null]) }],
          order: [[pick(everyone), pick(everyone)]],
        };
      }
      assert.equal((await change(user, changes)).status, 200);
    }
  };
  await Promise.all([owner, ann, ann, bob, bob].map(session));
  const list = (await now()).filter((b) => ![A, B, C].includes(b.id));
  assert.deepEqual(new Map(list.map((b) => [b.id, b.name]).sort()), new Map([...expected].sort()));
  assert.ok(await get(A) && await get(B) && await get(C));
});
