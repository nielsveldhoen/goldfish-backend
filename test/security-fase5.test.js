// Security-ronde 2026-11-15 (SECURITY_PLAN.md fase 5):
//   5.1 WS-sockets dicht bij intrekking (direct én via de heartbeat)
//   5.2 per-adres-rem op forgot-password / resend-verification
//   5.3 niet-string e-mail → 400 i.p.v. 500
//   5.4 verificatielink: GET verbruikt het token niet, POST wel
//   5.5 wachtwoord-gewijzigd-mail na een reset
//   5.6 max. actieve AI-jobs per gebruiker
//   5.7 AI-reserveringen: gelijktijdigheid en cap tellen lopende calls mee
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "http";
import crypto from "crypto";
import WebSocket from "ws";
import request from "supertest";
import "../src/config/env.js";

process.env.WS_HEARTBEAT_INTERVAL_MS = "200";
const { createWsServer } = await import("../src/ws.js");
const { default: app } = await import("../src/app.js");
const { pool } = await import("../src/db.js");
const { mailer } = await import("../src/utils/sendVerificationEmail.js");
const { resetMailThrottle, MAIL_THROTTLE } = await import("../src/utils/mailThrottle.js");
const { reserveAiCall } = await import("../src/utils/aiUsage.js");
const { PURPOSES } = await import("../src/config/ai.js");
const { createUser, createDeck, cleanupUser, tokenFor, grantProduct, closePool } =
  await import("./helpers.js");

const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
const auth = (token) => ({ Authorization: `Bearer ${token}` });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const users = [];
async function trackUser() {
  const u = await createUser();
  users.push(u);
  return u;
}

let server, wss, port;

before(async () => {
  server = http.createServer();
  wss = createWsServer(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = server.address().port;
});

after(async () => {
  wss.close();
  await new Promise((resolve) => server.close(resolve));
  for (const u of users) await cleanupUser(u.id);
  await closePool();
});

beforeEach(() => resetMailThrottle());

// Open een geauthenticeerde socket en wacht tot de server hem geregistreerd
// heeft (de revocatie-lookup is async).
async function openSocket(token) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const closed = new Promise((resolve) => {
    socket.on("close", (code) => resolve(code));
    socket.on("error", () => {});
  });
  await new Promise((resolve, reject) => {
    socket.on("open", resolve);
    socket.on("error", reject);
  });
  socket.send(JSON.stringify({ type: "auth", token }));
  await sleep(150);
  return { socket, closed };
}

describe("5.1 WS dicht bij intrekking", () => {
  test("logout-all sluit open sockets met 4001", async () => {
    const user = await trackUser();
    const token = tokenFor(user.id);
    const { socket, closed } = await openSocket(token);
    assert.equal(socket.readyState, WebSocket.OPEN);

    // tokenFor zet geen iat_ms; dezelfde seconde telt dan als ingetrokken.
    const res = await request(app).post("/v2/auth/logout-all").set(auth(token));
    assert.equal(res.status, 200);
    assert.equal(await closed, 4001);
  });

  test("intrekking door een ander proces: de heartbeat sluit de socket", async () => {
    const user = await trackUser();
    const { closed } = await openSocket(tokenFor(user.id));
    // Rechtstreeks in de DB, zoals een tweede backend het zou doen.
    await pool.query(
      `UPDATE users SET tokens_valid_after = NOW() + interval '1 second' WHERE id = $1`,
      [user.id]
    );
    const code = await Promise.race([closed, sleep(2000).then(() => "timeout")]);
    assert.equal(code, 4001);
  });

  test("socket van een niet-ingetrokken gebruiker blijft open", async () => {
    const user = await trackUser();
    const { socket } = await openSocket(tokenFor(user.id));
    await sleep(500); // een paar heartbeats
    assert.equal(socket.readyState, WebSocket.OPEN);
    socket.close();
  });
});

describe("5.2/5.3 mail-endpoints", () => {
  test("forgot-password: na MAX_PER_WINDOW mails per adres geen mail meer, wel hetzelfde antwoord", async (t) => {
    const user = await trackUser();
    const mailMock = t.mock.method(mailer, "sendPasswordResetEmail", async () => {});
    const bodies = [];
    for (let i = 0; i < MAIL_THROTTLE.MAX_PER_WINDOW + 2; i++) {
      const res = await request(app).post("/v2/auth/forgot-password").send({ email: user.email });
      assert.equal(res.status, 200);
      bodies.push(JSON.stringify(res.body));
    }
    assert.equal(mailMock.mock.callCount(), MAIL_THROTTLE.MAX_PER_WINDOW);
    assert.equal(new Set(bodies).size, 1);
  });

  test("resend-verification: zelfde rem per adres", async (t) => {
    const user = await trackUser();
    await pool.query(`UPDATE users SET email_verified = false WHERE id = $1`, [user.id]);
    const mailMock = t.mock.method(mailer, "sendVerificationEmail", async () => {});
    for (let i = 0; i < MAIL_THROTTLE.MAX_PER_WINDOW + 1; i++) {
      const res = await request(app).post("/v2/auth/resend-verification").send({ email: user.email });
      assert.equal(res.status, 200);
    }
    assert.equal(mailMock.mock.callCount(), MAIL_THROTTLE.MAX_PER_WINDOW);
  });

  test("niet-string e-mail → 400, geen 500", async () => {
    for (const path of ["/v2/auth/forgot-password", "/v2/auth/resend-verification"]) {
      const res = await request(app).post(path).send({ email: ["a@b.c"] });
      assert.equal(res.status, 400, path);
    }
  });
});

describe("5.4 verificatielink in twee stappen", () => {
  test("GET toont een knop en verbruikt het token niet; POST bevestigt één keer", async () => {
    const user = await trackUser();
    await pool.query(`UPDATE users SET email_verified = false WHERE id = $1`, [user.id]);
    const raw = crypto.randomBytes(32).toString("hex");
    await pool.query(
      `INSERT INTO email_verification_tokens (user_id, token, expires_at)
       VALUES ($1, $2, NOW() + interval '1 hour')`,
      [user.id, sha256(raw)]
    );

    // Twee keer GET (mailscanner + mens): token blijft staan.
    for (let i = 0; i < 2; i++) {
      const get = await request(app).get(`/auth/verify-email?token=${raw}`);
      assert.equal(get.status, 200);
      assert.match(get.text, /<form method="POST"/);
    }
    let row = (await pool.query(`SELECT email_verified FROM users WHERE id = $1`, [user.id])).rows[0];
    assert.equal(row.email_verified, false);

    const post = await request(app).post("/auth/verify-email").type("form").send({ token: raw });
    assert.equal(post.status, 200);
    row = (await pool.query(`SELECT email_verified FROM users WHERE id = $1`, [user.id])).rows[0];
    assert.equal(row.email_verified, true);

    const again = await request(app).post("/auth/verify-email").type("form").send({ token: raw });
    assert.equal(again.status, 400);
  });

  test("GET met onbekend token → foutpagina", async () => {
    const res = await request(app).get(`/auth/verify-email?token=${"0".repeat(64)}`);
    assert.equal(res.status, 400);
  });
});

describe("5.5 melding na wachtwoordreset", () => {
  test("geslaagde reset stuurt een wachtwoord-gewijzigd-mail naar de eigenaar", async (t) => {
    const user = await trackUser();
    const raw = crypto.randomBytes(32).toString("hex");
    await pool.query(
      `INSERT INTO password_reset_tokens (user_id, token, expires_at)
       VALUES ($1, $2, NOW() + interval '1 hour')`,
      [user.id, sha256(raw)]
    );
    const mailMock = t.mock.method(mailer, "sendPasswordChangedEmail", async () => {});
    const res = await request(app)
      .post("/auth/reset-password")
      .send({ token: raw, password: "een-heel-nieuw-wachtwoord" });
    assert.equal(res.status, 200);
    assert.equal(mailMock.mock.callCount(), 1);
    assert.equal(mailMock.mock.calls[0].arguments[0], user.email);
  });
});

describe("5.6 actieve AI-jobs per gebruiker", () => {
  test("derde job terwijl er twee lopen → 429 ai_jobs_busy", async () => {
    const user = await trackUser();
    await grantProduct(user.id);
    const deck = await createDeck(user.id, "Jobs");
    await pool.query(
      `INSERT INTO ai_jobs (user_id, deck_id, kind, prompt, card_ids, status)
       VALUES ($1, $2, 'generate', 'x', '{}', 'running'), ($1, $2, 'generate', 'x', '{}', 'queued')`,
      [user.id, deck.id]
    );
    const res = await request(app).post("/v2/ai/jobs").set(auth(tokenFor(user.id)))
      .send({ deck_id: deck.id, kind: "generate", prompt: "maak kaarten" });
    assert.equal(res.status, 429);
    assert.equal(res.body.code, "ai_jobs_busy");
    await pool.query(`UPDATE ai_jobs SET status = 'failed' WHERE user_id = $1`, [user.id]);
  });
});

describe("5.7 AI-reserveringen", () => {
  test("hooguit 4 gelijktijdige calls per gebruiker", async () => {
    const user = await trackUser();
    const releases = [];
    for (let i = 0; i < 4; i++) releases.push(await reserveAiCall(user.id, PURPOSES.EDIT, 0));
    await assert.rejects(() => reserveAiCall(user.id, PURPOSES.EDIT, 0), { code: "ai_busy" });
    releases.forEach((r) => r());
    const again = await reserveAiCall(user.id, PURPOSES.EDIT, 0);
    again();
  });

  test("de cap telt lopende reserveringen mee", async (t) => {
    const user = await trackUser();
    // fake = lokaal → cap × 10; 0,1 USD wordt dus 1 USD.
    const prev = process.env.AI_DAILY_CAP_USD_AI_INSIGHT;
    process.env.AI_DAILY_CAP_USD_AI_INSIGHT = "0.1";
    t.after(() => {
      if (prev === undefined) delete process.env.AI_DAILY_CAP_USD_AI_INSIGHT;
      else process.env.AI_DAILY_CAP_USD_AI_INSIGHT = prev;
    });
    const a = await reserveAiCall(user.id, PURPOSES.INSIGHT_GRADE, 0.6);
    const b = await reserveAiCall(user.id, PURPOSES.INSIGHT_GRADE, 0.6);
    await assert.rejects(
      () => reserveAiCall(user.id, PURPOSES.INSIGHT_GRADE, 0.1),
      { code: "ai_daily_cap_reached" }
    );
    // Andere entitlement (authoring) heeft een eigen budget.
    const c = await reserveAiCall(user.id, PURPOSES.EDIT, 0.6);
    a(); b(); c();
    const d = await reserveAiCall(user.id, PURPOSES.INSIGHT_GRADE, 0.1);
    d();
  });
});
