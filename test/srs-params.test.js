// SRS v5: parameterblok per gebruiker en logs voor de fit (migratie 047, src/routes/srs.js).
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import app from "../src/app.js";
import { invalidSrsBlock } from "../src/routes/srs.js";
import {
  tokenFor, createUser, createDeck, createCard, createProgressWith, cleanupUser, closePool,
} from "./helpers.js";

let user, other, token, otherToken;

before(async () => {
  user = await createUser();
  other = await createUser();
  token = tokenFor(user.id);
  otherToken = tokenFor(other.id);
});

after(async () => {
  await cleanupUser(user.id);
  await cleanupUser(other.id);
  await closePool();
});

const block = (over = {}) => ({
  format: 1, version: 0, common: "common-2026-12-05",
  params: { w0: 0.2, w1: 1.1, h3: 0.25 }, checkedAt: null, ...over,
});
const get = (path, t = token) => request(app).get(`/v2${path}`).set("Authorization", `Bearer ${t}`);
const put = (b, t = token) =>
  request(app).put("/v2/srs/params").set("Authorization", `Bearer ${t}`).send({ block: b });

describe("validatie", () => {
  test("geldig", () => {
    assert.equal(invalidSrsBlock(block()), null);
    assert.equal(invalidSrsBlock(block({ checkedAt: "2026-12-05T10:00:00.000Z", switchedAt: null })), null);
  });
  test("ongeldig", () => {
    for (const b of [
      null, [], block({ format: 2 }), block({ version: -1 }), block({ version: 1.5 }),
      block({ common: "" }), block({ params: {} }), block({ params: { w0: "1" } }),
      block({ params: { w0: null } }), block({ params: { "w 0": 1 } }),
      block({ checkedAt: "gisteren" }), block({ pad: "x".repeat(20_000) }),
    ]) {
      assert.ok(invalidSrsBlock(b), JSON.stringify(b)?.slice(0, 80));
    }
  });
});

describe("GET/PUT /srs/params", () => {
  test("zonder login 401", async () => {
    assert.equal((await request(app).get("/v2/srs/params")).status, 401);
  });

  test("nog geen blok: null", async () => {
    const res = await get("/srs/params");
    assert.equal(res.status, 200);
    assert.equal(res.body.block, null);
  });

  test("eerste blok wordt aangenomen", async () => {
    const res = await put(block({ checkedAt: "2026-12-05T10:00:00.000Z" }));
    assert.equal(res.status, 200);
    assert.equal(res.body.block.version, 0);
    assert.equal((await get("/srs/params")).body.block.params.w1, 1.1);
  });

  test("zelfde versie met recentere controle: aangenomen", async () => {
    const res = await put(block({ checkedAt: "2026-12-06T10:00:00.000Z", trapCheck: { x: 1 } }));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.block.trapCheck, { x: 1 });
  });

  test("zelfde versie met oudere of gelijke controle: 409 met het blok van de server", async () => {
    for (const at of ["2026-12-05T12:00:00.000Z", "2026-12-06T10:00:00.000Z", null]) {
      const res = await put(block({ checkedAt: at, params: { w0: 9 } }));
      assert.equal(res.status, 409, String(at));
      assert.equal(res.body.block.params.w1, 1.1);
    }
  });

  test("hogere versie: aangenomen, ook met een oudere controle", async () => {
    const res = await put(block({ version: 1, checkedAt: "2026-12-01T00:00:00.000Z", params: { w0: 0.3 } }));
    assert.equal(res.status, 200);
    assert.equal(res.body.block.version, 1);
  });

  test("lagere versie: 409", async () => {
    const res = await put(block({ version: 0, checkedAt: "2027-01-01T00:00:00.000Z" }));
    assert.equal(res.status, 409);
    assert.equal(res.body.block.version, 1);
  });

  test("ongeldig blok: 400", async () => {
    assert.equal((await put(block({ format: 3 }))).status, 400);
    assert.equal((await put(undefined)).status, 400);
  });

  test("per gebruiker gescheiden", async () => {
    assert.equal((await get("/srs/params", otherToken)).body.block, null);
  });
});

describe("GET /srs/logs", () => {
  test("alleen eigen, niet-lege, niet-verwijderde logs", async () => {
    const deck = await createDeck(user.id);
    const a = await createCard(deck.id);
    const b = await createCard(deck.id);
    const c = await createCard(deck.id);
    await createProgressWith(user.id, a.id, { repetitions: "[3]2026*11#28&10B" });
    await createProgressWith(user.id, b.id, { repetitions: "" });
    await createProgressWith(other.id, c.id, { repetitions: "[3]2026*11#28&10A" });
    const res = await get("/srs/logs");
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.logs, [{ card_id: a.id, repetitions: "[3]2026*11#28&10B" }]);
  });
});
