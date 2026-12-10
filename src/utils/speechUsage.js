// Verbruik van cloudspraak per gebruiker (migratie 049, PRO_FEATURES_PLAN.md
// "Kostenafbakening spraak"). Elk verzoek aan de spraakdienst gaat zo:
//
//   const id = await reserveSpeech(userId, { kind, source, chars, … });
//   try { …call…; await settleSpeech(id, { chars, … }); }
//   catch (e) { await failSpeech(id, code); throw e; }
//
// De reservering gebeurt in een transactie onder een slot per gebruiker,
// zodat straks een limiet gelijktijdige verzoeken na elkaar ziet (ook over
// meerdere processen en na een herstart). Lukt het boeken niet, dan gaat de
// call niet door: geen spraak zonder boekhouding.
import { pool } from "../db.js";
import { AZURE_FREE_TIER } from "../config/speechPricing.js";

// Wat telt: afgerekend én gereserveerd. Een reservering die nooit
// afgerekend werd (crash, of het afrekenen mislukte nadat Azure al leverde)
// blijft meetellen met de schatting: liever iets te hoog dan te laag.
// Alleen 'failed' (Azure leverde aantoonbaar niets) telt niet.
const COUNTS = `(status IN ('settled', 'reserved'))`;

/**
 * Boekt een verzoek vooraf. `checkCap(tx, userId)` (optioneel) draait onder
 * het slot en mag een fout gooien om het verzoek te weigeren; daar komen
 * straks de limieten.
 */
export async function reserveSpeech(userId, {
  kind, provider = "azure", source, voice = null, cardId = null,
  chars = 0, audioSeconds = 0, costUsd = 0,
}, { checkCap = null } = {}) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`speech:${userId}`]);
    if (checkCap) await checkCap(client, userId);
    const { rows } = await client.query(
      `INSERT INTO speech_usage (user_id, kind, provider, source, voice, card_id, chars, audio_seconds, cost_usd)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [userId, kind, provider, source, voice, cardId, chars, audioSeconds, costUsd]
    );
    await client.query("COMMIT");
    return rows[0].id;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Afrekenen met wat de server gemeten heeft. */
export async function settleSpeech(id, { chars, audioSeconds, costUsd, latencyMs = null }) {
  await pool.query(
    `UPDATE speech_usage
     SET status = 'settled', chars = COALESCE($2, chars), audio_seconds = COALESCE($3, audio_seconds),
         cost_usd = COALESCE($4, cost_usd), latency_ms = $5, settled_at = now()
     WHERE id = $1`,
    [id, chars ?? null, audioSeconds ?? null, costUsd ?? null, latencyMs]
  );
}

/** De dienst leverde niets: kost 0. Mag zelf niet falen (staat in een catch). */
export async function failSpeech(id, errorCode, latencyMs = null) {
  try {
    await pool.query(
      `UPDATE speech_usage
       SET status = 'failed', chars = 0, audio_seconds = 0, cost_usd = 0,
           error_code = $2, latency_ms = $3, settled_at = now()
       WHERE id = $1`,
      [id, String(errorCode || "unknown").slice(0, 60), latencyMs]
    );
  } catch (err) {
    console.error("speech_usage: failed-markering mislukt", err);
  }
}

function monthStartUtc(now = new Date()) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

async function totals(where, params) {
  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(chars) FILTER (WHERE ${COUNTS}), 0)::bigint AS chars,
            COALESCE(SUM(audio_seconds) FILTER (WHERE ${COUNTS}), 0)::bigint AS audio_seconds,
            COALESCE(SUM(cost_usd) FILTER (WHERE ${COUNTS}), 0)::float AS cost_usd,
            COUNT(*) FILTER (WHERE status = 'settled')::int AS calls,
            COUNT(*) FILTER (WHERE status = 'failed')::int AS failed
     FROM speech_usage WHERE ${where}`,
    params
  );
  const r = rows[0];
  return {
    chars: Number(r.chars),
    audio_seconds: Number(r.audio_seconds),
    cost_usd: Math.round(r.cost_usd * 1e6) / 1e6,
    calls: r.calls,
    failed: r.failed,
  };
}

/**
 * Verbruik deze kalendermaand (UTC): van de gebruiker zelf en van alle
 * gebruikers samen (de gratis tier geldt voor de hele Azure-resource).
 */
export async function speechUsageSummary(userId, now = new Date()) {
  const since = monthStartUtc(now);
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const [mine, all, today] = await Promise.all([
    totals("user_id = $1 AND created_at >= $2", [userId, since]),
    totals("created_at >= $1", [since]),
    // Vandaag (UTC, net als "vandaag" bij het AI-verbruik): voor het menu.
    totals("user_id = $1 AND created_at >= $2", [userId, dayStart]),
  ]);
  return {
    since: since.toISOString(),
    today,
    mine,
    all,
    free_tier: { chars: AZURE_FREE_TIER.chars, audio_seconds: AZURE_FREE_TIER.audioSeconds },
  };
}
