// Foto's en geluid op kaarten (migratie 053, WIKIDATA_DECKS_PLAN.md Deel A):
// cards.media reist mee in de sync, en /media/<sha>.<ext> serveert het bestand.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import request from "supertest";
import app, { MEDIA_DIR } from "../src/app.js";
import { pool } from "../src/db.js";
import {
  tokenFor, createUser, createDeck, createCardWith, createAcceptedShare,
  cleanupUser, closePool,
} from "./helpers.js";

const ID = "ab".repeat(32);
const FILE = path.join(MEDIA_DIR, `${ID}.webp`);
const MEDIA = {
  question: [{ id: ID, ext: "webp", kind: "image", w: 4, h: 3,
    credit: { author: "Iemand", license: "CC BY-SA 4.0", source: "https://commons.wikimedia.org/wiki/File:X.jpg" } }],
  answer: [],
};
let owner, reader, deck, card, createdFile = false;

before(async () => {
  owner = await createUser();
  reader = await createUser();
  deck = await createDeck(owner.id);
  card = await createCardWith(deck.id, "Welke vogel is dit?", "Merel");
  await pool.query(`UPDATE cards SET media = $2::jsonb WHERE id = $1`, [card.id, JSON.stringify(MEDIA)]);
  await createAcceptedShare(deck.id, owner.id, reader.id, { kind: "subscribed" });
  await fs.mkdir(MEDIA_DIR, { recursive: true });
  try { await fs.access(FILE); } catch { await fs.writeFile(FILE, "RIFF-test"); createdFile = true; }
});

after(async () => {
  if (createdFile) await fs.unlink(FILE).catch(() => {});
  await cleanupUser(reader.id);
  await cleanupUser(owner.id);
  await closePool();
});

describe("sync", () => {
  test("een volger krijgt cards.media mee", async () => {
    const res = await request(app)
      .get(`/v2/sync/changes?since=${encodeURIComponent(new Date(Date.now() - 60_000).toISOString())}`)
      .set("Authorization", `Bearer ${tokenFor(reader.id)}`)
      .set("X-Client-Build", "999999");
    assert.equal(res.status, 200);
    const c = res.body.cards.find((x) => x.id === card.id);
    assert.ok(c, "kaart zit in de sync");
    assert.deepEqual(c.media, MEDIA);
  });
});

describe("/media", () => {
  test("serveert een bestaand bestand, eeuwig cachebaar en cross-origin", async () => {
    const res = await request(app).get(`/media/${ID}.webp`);
    assert.equal(res.status, 200);
    assert.match(res.headers["cache-control"], /immutable/);
    assert.equal(res.headers["cross-origin-resource-policy"], "cross-origin");
    assert.equal(res.headers["content-type"], "image/webp");
  });

  test("onbekend of verkeerd gevormd → 404", async () => {
    assert.equal((await request(app).get(`/media/${"cd".repeat(32)}.webp`)).status, 404);
    assert.equal((await request(app).get(`/media/${ID}.jpg`)).status, 404);
    assert.equal((await request(app).get(`/media/../package.json`)).status, 404);
    assert.equal((await request(app).get(`/media/${ID}.webp/x`)).status, 404);
  });

  test("alleen lezen", async () => {
    assert.equal((await request(app).post(`/media/${ID}.webp`)).status, 405);
  });
});
