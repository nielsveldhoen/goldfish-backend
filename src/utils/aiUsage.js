// Verbruik en dagcap (AI_PLAN.md §2). ai_usage is de enige bron: elke call
// schrijft er een rij in (aiProvider.complete), de cap telt de schaduwkosten
// van vandaag (UTC) op.
import { pool } from "../db.js";
import { ENTITLEMENTS, dailyCapUsd } from "../config/products.js";
import { PURPOSES, aiIsLocal } from "../config/ai.js";
import { AiError } from "./aiProvider.js";
import { pricingFor } from "../config/aiPricing.js";

// "Leren met AI": inzicht en de antwoordcontrole in een reviewsessie delen
// één dagcap (die van ai_insight). De antwoordcontrole heeft wel een eigen
// entitlement (ai_answer_check) om de functie aan te zetten.
const INSIGHT_PURPOSES = [
  PURPOSES.INSIGHT_GENERATE, PURPOSES.INSIGHT_GRADE, PURPOSES.INSIGHT_CHAT,
  PURPOSES.INSIGHT_COMBINE,
  PURPOSES.QUIZ_GENERATE,
  PURPOSES.ANSWER_CHECK,
  PURPOSES.ANSWER_CHAT,
];

export function entitlementForPurpose(purpose) {
  return INSIGHT_PURPOSES.includes(purpose) ? ENTITLEMENTS.AI_INSIGHT : ENTITLEMENTS.AI_AUTHORING;
}

// Lokaal (eigen abonnement) is de cap ruim: hij beschermt daar alleen tegen
// een op hol geslagen job, niet tegen kosten.
function capFor(entitlement) {
  const cap = dailyCapUsd(entitlement);
  if (cap === null) return null;
  return aiIsLocal() ? cap * 10 : cap;
}

export async function usedTodayUsd(userId, entitlement) {
  const insight = entitlement === ENTITLEMENTS.AI_INSIGHT;
  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(shadow_cost_usd), 0)::float AS used
     FROM ai_usage
     WHERE user_id = $1
       AND created_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
       AND (purpose = ANY($2::text[])) = $3`,
    [userId, INSIGHT_PURPOSES, insight]
  );
  return rows[0].used;
}

// ── Lopende calls ──────────────────────────────────────────────────────────
// De cap telt ai_usage, en die rij komt pas ná de call. Zonder meer kunnen
// parallelle calls dus allemaal "nog onder de cap" zien en er samen ver
// overheen gaan. Daarom reserveert elke call vooraf een geschatte prijs; de
// cap telt die reserveringen mee tot de echte rij er staat. In-memory: AI
// draait in dit ene proces (zie ai/jobs.js).
const MAX_INFLIGHT_PER_USER = 4;
// Geschatte uitvoer per call. Ruim boven een typische inzicht- of
// bewerkcall; een lange kennistekst kan meer zijn, dan corrigeert de echte
// rij het achteraf.
const ESTIMATED_OUTPUT_TOKENS = 4000;

const inflight = new Map(); // userId → { count, usd: Map<entitlement, number> }

export function estimateCallUsd(model, chars) {
  const p = model ? pricingFor(model) : null;
  if (!p) return 0;
  const inputTokens = Math.ceil(chars / 3);
  return (inputTokens * p.input + ESTIMATED_OUTPUT_TOKENS * p.output) / 1_000_000;
}

function reservedUsd(userId, entitlement) {
  return inflight.get(userId)?.usd.get(entitlement) ?? 0;
}

// Reserveert een plek en een bedrag vóór een AI-call; geeft een release-
// functie terug die na de call (en na het wegschrijven van ai_usage) moet
// draaien. Gooit AiError 429 bij te veel gelijktijdige calls of een bereikte
// cap. De reservering gaat er synchroon in vóór de DB-lookup, zodat twee
// gelijktijdige calls elkaar altijd zien.
export async function reserveAiCall(userId, purpose, estimateUsd) {
  const entitlement = entitlementForPurpose(purpose);
  const entry = inflight.get(userId) ?? { count: 0, usd: new Map() };
  if (entry.count >= MAX_INFLIGHT_PER_USER) {
    throw new AiError("ai_busy", "Too many AI requests in progress", { status: 429 });
  }
  entry.count++;
  entry.usd.set(entitlement, (entry.usd.get(entitlement) ?? 0) + estimateUsd);
  inflight.set(userId, entry);

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    entry.count--;
    entry.usd.set(entitlement, Math.max(0, (entry.usd.get(entitlement) ?? 0) - estimateUsd));
    if (entry.count <= 0) inflight.delete(userId);
  };

  try {
    const cap = capFor(entitlement);
    if (cap !== null) {
      const used = await usedTodayUsd(userId, entitlement);
      const others = reservedUsd(userId, entitlement) - estimateUsd;
      if (used + Math.max(0, others) >= cap) {
        throw new AiError("ai_daily_cap_reached", "Daily AI limit reached", { status: 429 });
      }
    }
  } catch (err) {
    release();
    throw err;
  }
  return release;
}

export async function capStatus(userId, entitlement) {
  const cap = capFor(entitlement);
  const used = (await usedTodayUsd(userId, entitlement)) + reservedUsd(userId, entitlement);
  return { entitlement, cap_usd: cap, used_usd: used, reached: cap !== null && used >= cap };
}

// Gooit AiError(429) als de dagcap bereikt is. Vóór elke AI-call.
export async function assertWithinCap(userId, purpose) {
  const status = await capStatus(userId, entitlementForPurpose(purpose));
  if (status.reached) {
    throw new AiError("ai_daily_cap_reached", "Daily AI limit reached", { status: 429 });
  }
}

const SUM_COLUMNS = `
  COUNT(*)::int AS calls,
  COALESCE(SUM(input_tokens), 0)::int AS input_tokens,
  COALESCE(SUM(output_tokens), 0)::int AS output_tokens,
  COALESCE(SUM(cache_read_tokens), 0)::int AS cache_read_tokens,
  COALESCE(SUM(cache_write_tokens), 0)::int AS cache_write_tokens,
  COALESCE(SUM(shadow_cost_usd), 0)::float AS shadow_cost_usd,
  COALESCE(SUM(shadow_cost_usd) FILTER (WHERE billed), 0)::float AS billed_cost_usd,
  COALESCE(SUM(reported_cost_usd), 0)::float AS reported_cost_usd`;

// Totalen sinds `since`, plus uitsplitsing per dag, per doel en per model.
export async function usageSummary(userId, since) {
  const args = [userId, since];
  const where = `WHERE user_id = $1 AND created_at >= $2`;
  const [totals, byDay, byPurpose, byModel] = await Promise.all([
    pool.query(`SELECT ${SUM_COLUMNS} FROM ai_usage ${where}`, args),
    pool.query(
      `SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, ${SUM_COLUMNS}
       FROM ai_usage ${where} GROUP BY 1 ORDER BY 1 DESC`, args),
    pool.query(
      `SELECT purpose, ${SUM_COLUMNS} FROM ai_usage ${where}
       GROUP BY 1 ORDER BY shadow_cost_usd DESC, purpose`, args),
    pool.query(
      `SELECT model, provider, ${SUM_COLUMNS} FROM ai_usage ${where}
       GROUP BY 1, 2 ORDER BY shadow_cost_usd DESC, model`, args),
  ]);
  return {
    totals: totals.rows[0],
    by_day: byDay.rows,
    by_purpose: byPurpose.rows,
    by_model: byModel.rows,
  };
}
