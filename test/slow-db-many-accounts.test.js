// Meerdere accounts schrijven tegelijk naar één deck, over een trage lijn naar
// de database (zie slow-db.js).
import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import request from "supertest";
import app from "../src/app.js";
import { loadDeckGraph, deckGraphHasCycle, parentMap } from "../src/utils/deckBlocks.js";
import { slowDb, seeded, sleep } from "./slow-db.js";
import {
  tokenFor, createUser, createDeck, createCardWith, createAcceptedShare,
  createProgressWith, cleanupUser,
} from "./helpers.js";

// Meer rondes: SLOW_DB_SEEDS=2,3,4 (± 7 s per seed)
const SEEDS = (process.env.SLOW_DB_SEEDS ?? "1").split(",").map(Number);

let db, owner, ann, bob, reader, deck, cards;
const api = (user, method, path, body) =>
  request(app)[method](`/v2${path}`).set({ Authorization: `Bearer ${tokenFor(user.id)}` }).send(body);
const all = (list) => Promise.all(list);
const statuses = (list) => list.map((r) => r.status).sort();
const rows = async (sql, params) => (await db.direct.query(sql, params)).rows;
const card = async (id) => (await rows(`SELECT * FROM cards WHERE id = $1`, [id]))[0];
const stats = async () => Object.fromEntries((await rows(
  `SELECT user_id, cards_added, cards_removed FROM deck_stats WHERE deck_id = $1`, [deck.id]))
  .map((r) => [r.user_id, [r.cards_added, r.cards_removed]]));
const arrange = (user, list, blocks) => api(user, "post", `/decks/${deck.id}/arrange`, { cards: list, ...(blocks ? { blocks } : {}) });

// Wat altijd moet kloppen, hoe de verzoeken ook door elkaar liepen.
async function assertSoundDeck() {
  const graph = await loadDeckGraph(db.direct, deck.id);
  assert.equal(deckGraphHasCycle(graph), false, "geen cirkel");
  const parents = parentMap(graph.blocks);
  for (const [a, b] of graph.cardDeps) {
    assert.ok(graph.cards.has(a) && graph.cards.has(b), "rand naar een kaart die er niet is");
    assert.equal(graph.cards.get(a), graph.cards.get(b), "rand over een blokgrens");
  }
  for (const [c, b] of graph.cardBlockDeps) assert.equal(graph.cards.get(c), parents.get(b));
  // Voortgang bij een net verwijderde kaart mag: niets telt hem mee, en komt de
  // kaart terug dan hoort hij er weer bij.
  for (const place of graph.cards.values()) assert.ok(place === null || parents.has(place), "kaart in een blok dat er niet is");
}

before(async () => {
  db = await slowDb({ seed: 23 });
  [owner, ann, bob, reader] = [await createUser(), await createUser(), await createUser(), await createUser()];
});
beforeEach(async () => {
  deck = await createDeck(owner.id, "samen");
  await createAcceptedShare(deck.id, owner.id, ann.id, { canEdit: true });
  await createAcceptedShare(deck.id, owner.id, bob.id, { canEdit: true });
  await createAcceptedShare(deck.id, owner.id, reader.id);
  cards = [];
  for (let i = 0; i < 9; i++) cards.push((await createCardWith(deck.id, `v${i}`, `a${i}`)).id);
  await db.direct.query(`DELETE FROM deck_stats WHERE deck_id = $1`, [deck.id]);
  db.slow([2, 12], [2, 12]);
});
afterEach(() => db.fast());
after(async () => {
  for (const u of [owner, ann, bob, reader]) await cleanupUser(u.id);
  await db.close();
});

test("ieder verplaatst zijn eigen kaarten: niets gaat verloren", async () => {
  const jobs = [owner, ann, bob].flatMap((u, n) =>
    [0, 1, 2].map((i) => [u, cards[n * 3 + i], `${"abc"[n]}${i + 1}`]));
  const res = await all(jobs.map(([u, id, key]) => arrange(u, [{ id, sort_key: key }])));
  assert.deepEqual(statuses(res), Array(9).fill(200));
  for (const [, id, key] of jobs) assert.equal((await card(id)).sort_key, key);
});

test("dezelfde kaarten in een andere volgorde aangeboden: geen deadlock, geen mengsel", async () => {
  const send = (user, key, reverse) => {
    const list = cards.map((id) => ({ id, sort_key: key }));
    return arrange(user, reverse ? list.reverse() : list);
  };
  const res = await all([send(owner, "a1", false), send(ann, "b1", true), send(bob, "c1", false), send(ann, "d1", true)]);
  assert.deepEqual(statuses(res), [200, 200, 200, 200]);
  const keys = new Set((await rows(`SELECT sort_key FROM cards WHERE deck_id = $1`, [deck.id])).map((r) => r.sort_key));
  assert.equal(keys.size, 1);
});

test("twee bewerkers met dezelfde kaart open: één wint, de ander krijgt de nieuwe tekst", async () => {
  const seen = new Date((await card(cards[0])).updated_at.getTime() + 1).toISOString();
  const res = await all([owner, ann, bob].map((u) =>
    api(u, "put", `/cards/${cards[0]}`, { question: `van ${u.username}`, client_updated_at: seen })));
  assert.deepEqual(statuses(res), [200, 409, 409]);
  const { question } = await card(cards[0]);
  assert.equal(res.find((r) => r.status === 200).body.question, question);
  for (const r of res.filter((x) => x.status === 409)) assert.equal(r.body.current.question, question);
});

test("A wacht op B en B wacht op A, tegelijk gevraagd: hooguit één mag", async () => {
  for (let i = 0; i < 4; i++) {
    const [a, b] = [cards[i * 2], cards[i * 2 + 1]];
    const res = await all([
      api(ann, "put", `/cards/${a}/dependencies`, { depends_on: [b] }),
      api(bob, "put", `/cards/${b}/dependencies`, { depends_on: [a] }),
    ]);
    assert.deepEqual(statuses(res), [200, 400]);
    assert.equal(res.find((r) => r.status === 400).body.code, "dependency_cycle");
  }
  await assertSoundDeck();
});

test("overlappende verwijderingen, elk in een andere volgorde: alles één keer geteld", async () => {
  for (const u of [owner, reader]) for (const id of cards) await createProgressWith(u.id, id);
  const res = await all([
    api(owner, "post", "/cards/bulk-delete", { card_ids: cards.slice(0, 6) }),
    api(ann, "post", "/cards/bulk-delete", { card_ids: cards.slice(3).reverse() }),
    api(bob, "delete", `/cards/${cards[4]}`),
  ]);
  assert.ok(res.every((r) => r.status === 200 || r.status === 404), String(statuses(res)));
  assert.equal(res[0].body.deleted + res[1].body.deleted + (res[2].status === 200 ? 1 : 0), 9);
  // De lezer deed niets zelf en ziet ze alle negen verdwijnen.
  assert.deepEqual((await stats())[reader.id], [0, 9]);
  await assertSoundDeck();
});

test("de één bewerkt of leert een kaart terwijl de ander hem verwijdert", async () => {
  const res = await all(cards.flatMap((id, i) => [
    api(ann, "put", `/cards/${id}`, { question: `nieuw ${i}` }),
    api(reader, "post", "/review/progress", { card_id: id, remote_score: 1, stable_score: 1, due_date: "2026-07-01" }),
    api(bob, "delete", `/cards/${id}`),
  ]));
  for (let i = 0; i < res.length; i += 3) {
    assert.ok([200, 404].includes(res[i].status), `bewerken: ${res[i].status}`);
    assert.ok([200, 403].includes(res[i + 1].status), `leren: ${res[i + 1].status}`);
    assert.equal(res[i + 2].status, 200);
  }
  const { rows: live } = await db.direct.query(`SELECT 1 FROM cards WHERE deck_id = $1 AND deleted_at IS NULL`, [deck.id]);
  assert.equal(live.length, 0);
});

test("allemaal tegelijk kaarten toevoegen: ieder ziet precies die van de anderen", async () => {
  const add = (u, i) => (i % 2
    ? api(u, "post", "/cards", { deck_id: deck.id, question: `n${i}`, answer: "a" })
    : api(u, "post", "/cards/bulk", { deck_id: deck.id, cards: [{ question: "x", answer: "a" }, { question: "y", answer: "a" }] }));
  const res = await all([owner, ann, bob].flatMap((u) => [0, 1, 2, 3].map((i) => add(u, i))));
  assert.deepEqual(statuses(res), Array(12).fill(201));
  const seen = await stats();
  for (const u of [owner, ann, bob]) assert.deepEqual(seen[u.id], [12, 0]);
  assert.deepEqual(seen[reader.id], [18, 0]);
});

test("blok verwijderen terwijl een ander er kaarten in zet", async () => {
  for (let i = 0; i < 2; i++) {
    const block = randomUUID();
    await api(owner, "put", `/decks/${deck.id}/blocks`, { blocks: [{ id: block, name: "B", depends_on: [] }] });
    const res = await all([
      api(owner, "put", `/decks/${deck.id}/blocks`, { blocks: [] }),
      api(ann, "post", "/cards/set-block", { card_ids: cards.slice(0, 4), block_id: block }),
      arrange(bob, cards.slice(3, 7).map((id) => ({ id, block_id: block, sort_key: "V" }))),
    ]);
    assert.equal(res[0].status, 200);
    for (const r of res.slice(1)) assert.ok([200, 400].includes(r.status), String(r.status));
    await assertSoundDeck();
  }
});

test("een wijziging die op een ander moest wachten wordt pas daarna nagekeken", async () => {
  // Ann haalt kaart 1 weg; Bob vroeg intussen al of kaart 0 erop mag wachten.
  const release = await db.hold(`SELECT 1 FROM decks WHERE id = $1 FOR UPDATE`, [deck.id]);
  const gone = api(ann, "delete", `/cards/${cards[1]}`).then((r) => r);
  await db.waiting(1);
  const late = api(bob, "put", `/cards/${cards[0]}/dependencies`, { depends_on: [cards[1]] }).then((r) => r);
  await db.waiting(2);
  await release();
  assert.equal((await gone).status, 200);
  assert.equal((await late).status, 400);
  await assertSoundDeck();
});

test("een druk deck houdt een ander deck niet op", async () => {
  const other = await createDeck(bob.id, "rustig");
  const c = await createCardWith(other.id, "v", "a");
  const release = await db.hold(`SELECT 1 FROM decks WHERE id = $1 FOR UPDATE`, [deck.id]);
  const waiting = [0, 1, 2].map((i) => arrange(ann, [{ id: cards[i], sort_key: "V" }]).then((r) => r));
  await db.waiting(3);
  const quick = await Promise.race([
    api(bob, "post", `/decks/${other.id}/arrange`, { cards: [{ id: c.id, sort_key: "V" }] }).then((r) => r.status),
    sleep(3000).then(() => "bleef wachten"),
  ]);
  await release();
  assert.equal(quick, 200);
  assert.deepEqual(statuses(await all(waiting)), [200, 200, 200]);
});

test("van alles door elkaar, met drie bewerkers en een lezer: nooit een serverfout", async (t) => {
  for (const seed of SEEDS) {
    const random = seeded(seed);
    const pick = (list) => list[Math.floor(random() * list.length)];
    const some = () => [...new Set(Array.from({ length: 1 + Math.floor(random() * 4) }, () => pick(cards)))];
    const blocks = [randomUUID(), randomUUID()];
    const ops = {
      arrange: (u) => arrange(u, some().map((id) => ({ id, sort_key: pick(["a1", "b1", "c1", null]) }))),
      move: (u) => arrange(u, some().map((id) => ({ id, block_id: pick([...blocks, null]), sort_key: "V" }))),
      blocks: (u) => arrange(u, [], blocks.filter(() => random() < 0.8).map((id) => ({ id, name: "B", depends_on: [] }))),
      setBlock: (u) => api(u, "post", "/cards/set-block", { card_ids: some(), block_id: pick([...blocks, null]) }),
      depends: (u) => api(u, "put", `/cards/${pick(cards)}/dependencies`, { depends_on: some() }),
      edit: (u) => api(u, "put", `/cards/${pick(cards)}`, { question: `q${random()}` }),
      remove: (u) => api(u, "post", "/cards/bulk-delete", { card_ids: some() }),
      restore: (u) => api(u, "post", "/cards/restore", { card_ids: some() }),
      split: async (u) => {
        const id = pick(cards);
        const c = await card(id);
        return api(u, "post", `/cards/${id}/split`, {
          base: { question: c.question, answer: c.answer, media: [] },
          parts: [{ question: "d1", answer: "a", media: [] }, { question: "d2", answer: "a", media: [] }],
        });
      },
      off: (u) => api(u, "post", "/review/progress/inactive", { card_ids: some(), inactive: random() < 0.5 }),
      learn: (u) => api(u, "post", "/review/progress", {
        card_id: pick(cards), remote_score: 1, stable_score: 1, due_date: "2026-07-01", repetitions: "x",
      }),
    };
    const done = {};
    const session = async (user, names) => {
      for (let i = 0; i < 10; i++) {
        const name = pick(names);
        const res = await ops[name](user);
        assert.ok(res.status < 500, `seed ${seed}: ${name} gaf ${res.status}`);
        done[name] = [...(done[name] ?? []), res.status];
      }
    };
    await db.direct.query(`UPDATE cards SET deleted_at = NULL WHERE id = ANY($1::uuid[])`, [cards]);
    // Elke bewerker op twee toestellen.
    await all([
      ...[owner, owner, ann, ann, bob, bob].map((u) => session(u, Object.keys(ops))),
      session(reader, ["off", "learn"]),
    ]);
    t.diagnostic(`seed ${seed}: ${JSON.stringify(done)}`);
    await assertSoundDeck();
  }
});
