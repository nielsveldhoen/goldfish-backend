// AI-fundament (AI_PLAN.md §2): provider-laag, schaduwkosten uit tokens,
// verbruiksoverzicht en de dagcap.
import { test, describe, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import app from "../src/app.js";
import { pool } from "../src/db.js";
import { complete, assertAiConfig } from "../src/utils/aiProvider.js";
import { shadowCostUsd, pricingFor } from "../src/config/aiPricing.js";
import { modelFor, PURPOSES } from "../src/config/ai.js";
import { getEntitlements } from "../src/utils/entitlements.js";
import { resetFake, setFakeHandler } from "../src/ai/drivers/fake.js";
import { tokenFor, createUser, cleanupUser, closePool } from "./helpers.js";

const users = [];
async function freshUser() {
  const user = await createUser();
  users.push(user);
  return { user, token: tokenFor(user.id) };
}

beforeEach(() => resetFake());

after(async () => {
  for (const u of users) await cleanupUser(u.id);
  await closePool();
});

const SCHEMA = { type: "object", properties: {}, required: [], additionalProperties: false };

describe("schaduwkosten", () => {
  test("tokens × prijstabel, per soort", () => {
    // 1M invoer + 1M uitvoer op Opus 5.5 = $4 + $20.
    assert.equal(shadowCostUsd("claude-opus-5-5", { input: 1e6, output: 1e6, cacheRead: 0, cacheWrite: 0 }), 24);
    // Cache-lezen is goedkoper dan invoer, cache-schrijven duurder.
    const p = pricingFor("claude-sonnet-5-5");
    assert.ok(p.cacheRead < p.input && p.cacheWrite > p.input);
    assert.equal(shadowCostUsd("claude-sonnet-5-5", { input: 0, output: 0, cacheRead: 1e6, cacheWrite: 0 }), 0.1);
  });

  test("onbekend model: 0 in plaats van een fout", () => {
    assert.equal(shadowCostUsd("een-ander-model", { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 }), 0);
  });

  test("model per doel is per env te overschrijven", () => {
    assert.equal(modelFor(PURPOSES.KNOWLEDGE), "claude-sonnet-5-5");
    assert.equal(modelFor(PURPOSES.INSIGHT_GENERATE), "claude-haiku-5-5");
    assert.equal(modelFor(PURPOSES.INSIGHT_GRADE), "claude-haiku-5-5");
    assert.equal(modelFor(PURPOSES.ANSWER_CHECK), "claude-haiku-5-5");
    process.env.AI_MODEL_EDIT = "claude-haiku-5-5";
    assert.equal(modelFor(PURPOSES.EDIT), "claude-haiku-5-5");
    delete process.env.AI_MODEL_EDIT;
  });
});

describe("provider-laag", () => {
  test("complete schrijft een rij in ai_usage, billed = false bij een lokale driver", async () => {
    const { user } = await freshUser();
    setFakeHandler(() => ({ ok: true }));
    const out = await complete({
      purpose: PURPOSES.EDIT, system: "s", input: "<data>\n{}\n</data>", schema: SCHEMA, userId: user.id,
    });
    assert.deepEqual(out.json, { ok: true });
    assert.equal(out.provider, "fake");

    const { rows } = await pool.query(`SELECT * FROM ai_usage WHERE user_id = $1`, [user.id]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].purpose, "edit");
    assert.equal(rows[0].model, "fake");
    assert.equal(rows[0].billed, false);
    assert.ok(rows[0].input_tokens > 0);
  });

  test("een fout in de driver wordt een AiError en schrijft geen verbruik", async () => {
    const { user } = await freshUser();
    setFakeHandler(() => { throw new Error("kapot"); });
    await assert.rejects(
      complete({ purpose: PURPOSES.EDIT, system: "s", input: "<data>\n{}\n</data>", schema: SCHEMA, userId: user.id }),
      (err) => err.code === "ai_failed"
    );
    const { rows } = await pool.query(`SELECT 1 FROM ai_usage WHERE user_id = $1`, [user.id]);
    assert.equal(rows.length, 0);
  });

  test("claude-cli weigert in productie; onbekende driver ook", () => {
    const saved = { p: process.env.AI_PROVIDER, n: process.env.NODE_ENV };
    try {
      process.env.AI_PROVIDER = "claude-cli";
      process.env.NODE_ENV = "production";
      assert.throws(() => assertAiConfig(), /claude-cli/);
      process.env.NODE_ENV = "development";
      assert.doesNotThrow(() => assertAiConfig());
      process.env.AI_PROVIDER = "bestaat-niet";
      assert.throws(() => assertAiConfig(), /bestaat niet/);
    } finally {
      process.env.AI_PROVIDER = saved.p;
      process.env.NODE_ENV = saved.n;
    }
  });

  test("op het eigen abonnement (claude-cli) heeft iedereen Pro Max", async () => {
    const { user } = await freshUser();
    const before = await getEntitlements(user.id);
    assert.equal(before.has("ai_authoring"), false);
    assert.equal(before.has("group_management"), false);
    const saved = process.env.AI_PROVIDER;
    try {
      process.env.AI_PROVIDER = "claude-cli";
      const ents = await getEntitlements(user.id);
      for (const e of ["ai_authoring", "ai_insight", "ai_answer_check", "exam_planning", "group_management"]) {
        assert.ok(ents.has(e), e);
      }
    } finally {
      process.env.AI_PROVIDER = saved;
    }
  });
});

describe("GET /ai/usage", () => {
  test("totalen per dag, doel en model, plus de caps", async () => {
    const { user, token } = await freshUser();
    await pool.query(
      `INSERT INTO ai_usage (user_id, purpose, provider, model, input_tokens, output_tokens, shadow_cost_usd, billed)
       VALUES ($1, 'edit', 'claude-cli', 'claude-sonnet-5-5', 1000, 500, 0.007, false),
              ($1, 'edit', 'claude-cli', 'claude-sonnet-5-5', 2000, 100, 0.005, false),
              ($1, 'insight_grade', 'anthropic-api', 'claude-opus-5-5', 100, 100, 0.0024, true)`,
      [user.id]
    );

    const res = await request(app).get("/v2/ai/usage").set("Authorization", `Bearer ${token}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.enabled, true);
    assert.equal(res.body.local, true);
    assert.equal(res.body.totals.calls, 3);
    assert.equal(res.body.totals.input_tokens, 3100);
    assert.ok(Math.abs(res.body.totals.shadow_cost_usd - 0.0144) < 1e-9);
    assert.ok(Math.abs(res.body.totals.billed_cost_usd - 0.0024) < 1e-9);
    assert.equal(res.body.by_day.length, 1);
    assert.equal(res.body.by_purpose.find((p) => p.purpose === "edit").calls, 2);
    assert.equal(res.body.by_model.length, 2);

    const authoring = res.body.caps.find((c) => c.entitlement === "ai_authoring");
    const insight = res.body.caps.find((c) => c.entitlement === "ai_insight");
    assert.ok(Math.abs(authoring.used_usd - 0.012) < 1e-9);
    assert.ok(Math.abs(insight.used_usd - 0.0024) < 1e-9);
    assert.equal(authoring.reached, false);

    // De kiesbare modellen, goedkoop naar sterk, met hun prijs.
    assert.deepEqual(res.body.model_choices.map((m) => m.id),
      ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5", "claude-fable-5-2"]);
    assert.equal(res.body.model_choices[1].output_usd_per_mtok, 10);
  });

  test("ongeldige since geeft 400; zonder token 401", async () => {
    const { token } = await freshUser();
    assert.equal((await request(app).get("/v2/ai/usage?since=gisteren").set("Authorization", `Bearer ${token}`)).status, 400);
    assert.equal((await request(app).get("/v2/ai/usage")).status, 401);
  });
});
