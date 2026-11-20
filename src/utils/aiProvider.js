// Eén provider-laag voor alle AI-calls (AI_PLAN.md, kernbeslissing 3).
//
//   complete({ purpose, system, input, schema, userId, jobId })
//     → { json, usage, model, provider }
//
// De rest van de backend kent alleen deze functie. Welke aanbieder erachter
// zit bepaalt AI_PROVIDER; een driver is een module met één functie
//
//   complete({ model, system, input, schema, purpose })
//     → { json, usage: { input, output, cacheRead, cacheWrite },
//         model, reportedCostUsd? }
//
// Overstappen (abonnement → Claude-API → een ander model) raakt dus alleen
// de env en eventueel één driverbestand. Elke geslaagde call schrijft een rij
// in ai_usage met de schaduwkosten uit de tokens.
import { pool } from "../db.js";
import { aiProviderName, aiEnabled, aiIsLocal, modelFor } from "../config/ai.js";
import { shadowCostUsd } from "../config/aiPricing.js";
import { reserveAiCall, estimateCallUsd } from "./aiUsage.js";

// Lazy: een driver wordt pas geladen als hij gekozen is (de Anthropic-SDK
// hoeft niet mee te laden voor wie lokaal via de CLI werkt, en omgekeerd).
const DRIVERS = {
  "claude-cli": () => import("../ai/drivers/claudeCli.js"),
  "anthropic-api": () => import("../ai/drivers/anthropicApi.js"),
  "openai-compatible": () => import("../ai/drivers/openaiCompatible.js"),
  fake: () => import("../ai/drivers/fake.js"),
};

export class AiError extends Error {
  constructor(code, message, { status = 502 } = {}) {
    super(message);
    this.name = "AiError";
    this.code = code;
    this.status = status;
  }
}

let cachedDriver = null;
let cachedName = null;

async function driver() {
  const name = aiProviderName();
  if (!aiEnabled()) {
    throw new AiError("ai_unavailable", "AI is not configured on this server", { status: 503 });
  }
  if (cachedDriver && cachedName === name) return cachedDriver;
  const load = DRIVERS[name];
  if (!load) {
    throw new AiError("ai_unavailable", `Unknown AI_PROVIDER "${name}"`, { status: 503 });
  }
  cachedDriver = await load();
  cachedName = name;
  return cachedDriver;
}

// Het abonnement achter de CLI is voor eigen gebruik, niet om andere
// gebruikers te bedienen: in productie weigert de server ermee te starten.
// Aangeroepen vanuit app.js bij het laden.
export function assertAiConfig() {
  const name = aiProviderName();
  if (name && !DRIVERS[name]) {
    throw new Error(`AI_PROVIDER "${name}" bestaat niet (kies uit: ${Object.keys(DRIVERS).join(", ")})`);
  }
  if (name === "claude-cli" && process.env.NODE_ENV === "production") {
    throw new Error(
      "AI_PROVIDER=claude-cli is niet toegestaan bij NODE_ENV=production: " +
        "het Claude-abonnement is voor eigen gebruik. Gebruik anthropic-api."
    );
  }
}

function normalizeUsage(u = {}) {
  const n = (v) => (Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
  return {
    input: n(u.input),
    output: n(u.output),
    cacheRead: n(u.cacheRead),
    cacheWrite: n(u.cacheWrite),
  };
}

// `model`: een door de gebruiker gekozen model (al gecontroleerd tegen
// modelChoices); zonder gaat het om de standaard voor dit doel.
//
// `images`: foto's bij de vraag, [{ mediaType, data (base64) }]. Gaan alleen
// naar de driver en worden nergens bewaard of gelogd.
export async function complete({ purpose, system, input, schema, userId, jobId = null, model: chosenModel = null, images = [] }) {
  const d = await driver();
  const provider = aiProviderName();
  const requestedModel = chosenModel || modelFor(purpose);

  // Reservering vóór de call (gelijktijdigheid + cap, zie aiUsage.js);
  // vrijgeven pas nadat ai_usage is geschreven.
  const release = userId
    ? await reserveAiCall(userId, purpose,
        // Een foto telt grofweg als ~1600 tokens invoer (≈ 4800 tekens).
        estimateCallUsd(requestedModel,
          (system?.length ?? 0) + (input?.length ?? 0) + images.length * 4800))
    : () => {};
  try {
    return await callAndRecord({ d, provider, requestedModel, purpose, system, input, schema, userId, jobId, images });
  } finally {
    release();
  }
}

async function callAndRecord({ d, provider, requestedModel, purpose, system, input, schema, userId, jobId, images }) {
  let result;
  try {
    result = await d.complete({ model: requestedModel, system, input, schema, purpose, images });
  } catch (err) {
    if (err instanceof AiError) throw err;
    console.error(`[ai] ${provider}/${purpose} mislukt:`, err);
    throw new AiError("ai_failed", err.message || "AI call failed");
  }

  if (result.json === null || typeof result.json !== "object") {
    throw new AiError("ai_bad_output", "AI returned no structured output");
  }

  const usage = normalizeUsage(result.usage);
  const model = result.model || requestedModel;

  // Verbruik vastleggen mag de call zelf nooit laten mislukken.
  if (userId) {
    try {
      await pool.query(
        `INSERT INTO ai_usage
           (user_id, job_id, purpose, provider, model,
            input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
            shadow_cost_usd, reported_cost_usd, billed)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          userId, jobId, purpose, provider, model,
          usage.input, usage.output, usage.cacheRead, usage.cacheWrite,
          shadowCostUsd(model, usage),
          Number.isFinite(result.reportedCostUsd) ? result.reportedCostUsd : null,
          !aiIsLocal(),
        ]
      );
    } catch (err) {
      console.error("[ai] verbruik vastleggen mislukt:", err);
    }
  }

  return { json: result.json, usage, model, provider };
}
