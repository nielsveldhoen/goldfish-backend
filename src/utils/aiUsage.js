// Verbruik en dagcap (AI_PLAN.md §2). ai_usage is de enige bron: elke call
// schrijft er een rij in (aiProvider.complete), de cap telt de schaduwkosten
// van vandaag (UTC) op.
import { pool } from "../db.js";
import { ENTITLEMENTS, dailyCapUsd } from "../config/products.js";
import { PURPOSES, aiIsLocal } from "../config/ai.js";
import { AiError } from "./aiProvider.js";

// "Leren met AI": inzicht en de antwoordcontrole in een reviewsessie delen
// één dagcap (die van ai_insight). De antwoordcontrole heeft wel een eigen
// entitlement (ai_answer_check) om de functie aan te zetten.
const INSIGHT_PURPOSES = [
  PURPOSES.INSIGHT_GENERATE, PURPOSES.INSIGHT_GRADE, PURPOSES.INSIGHT_CHAT,
  PURPOSES.INSIGHT_COMBINE,
  PURPOSES.ANSWER_CHECK,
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

export async function capStatus(userId, entitlement) {
  const cap = capFor(entitlement);
  const used = await usedTodayUsd(userId, entitlement);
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
