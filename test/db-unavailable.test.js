// Database even onbereikbaar (haperende tunnel in dev.sh, herstart van
// Postgres): inloggen geeft dan 503 + code db_unavailable + wachttijd, zodat
// de app "probeer het over 45 s opnieuw" kan tonen in plaats van "Server error".
import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import app from "../src/app.js";
import { pool, isDbUnavailable, DB_RETRY_AFTER_S } from "../src/db.js";

const realQuery = pool.query.bind(pool);
afterEach(() => { pool.query = realQuery; });

function failDbWith(err) {
  pool.query = async () => { throw err; };
}

describe("db onbereikbaar bij inloggen", () => {
  test("ECONNREFUSED → 503 db_unavailable met Retry-After", async () => {
    failDbWith(Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5433"), { code: "ECONNREFUSED" }));
    const res = await request(app)
      .post("/v2/auth/login")
      .send({ identifier: "iemand@example.com", password: "geheim123" });
    assert.equal(res.status, 503);
    assert.equal(res.body.code, "db_unavailable");
    assert.equal(res.body.retry_after_s, DB_RETRY_AFTER_S);
    assert.equal(res.headers["retry-after"], String(DB_RETRY_AFTER_S));
  });

  test("gewone queryfout blijft 500", async () => {
    failDbWith(Object.assign(new Error("syntax error"), { code: "42601" }));
    const res = await request(app)
      .post("/v2/auth/login")
      .send({ identifier: "iemand@example.com", password: "geheim123" });
    assert.equal(res.status, 500);
    assert.equal(res.body.code, undefined);
  });

  test("herkent wegvallende verbindingen", () => {
    assert.ok(isDbUnavailable({ code: "ECONNRESET" }));
    assert.ok(isDbUnavailable({ code: "57P01" }));
    assert.ok(isDbUnavailable(new Error("Connection terminated unexpectedly")));
    assert.ok(!isDbUnavailable({ code: "23505" }));
    assert.ok(!isDbUnavailable(null));
  });
});
