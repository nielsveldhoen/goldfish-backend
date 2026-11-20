// Driver "anthropic-api": de Claude-API via de officiële SDK. Bedoeld voor de
// deploy (AI_PLAN.md fase H). Sleutel uit AI_API_KEY of ANTHROPIC_API_KEY.
//
// - Gestructureerde uitvoer via output_config.format (JSON-schema): het
//   antwoord is gegarandeerd één JSON-object volgens het schema.
// - Streaming + finalMessage(): een kennistekst kan lang zijn en een
//   niet-gestreamde call loopt dan tegen HTTP-timeouts aan.
// - Thinking staat op deze modellen altijd aan; de diepte regelt `effort`.
// - Weigert het model een verzoek (stop_reason "refusal"), dan neemt een
//   terugvalmodel het over binnen dezelfde call (server-side fallback).
import Anthropic from "@anthropic-ai/sdk";
import { PURPOSES } from "../../config/ai.js";

let client = null;
function getClient() {
  if (!client) {
    const apiKey = process.env.AI_API_KEY || undefined; // undefined → SDK leest ANTHROPIC_API_KEY
    client = new Anthropic({ apiKey });
  }
  return client;
}

// Bulkbewerkingen zijn routinewerk; kennistekst en inzicht vragen meer.
const EFFORT = {
  [PURPOSES.KNOWLEDGE]: "high",
  [PURPOSES.INSIGHT_GENERATE]: "high",
  [PURPOSES.INSIGHT_COMBINE]: "high",
  [PURPOSES.INSIGHT_GRADE]: "medium",
};

// Modellen die de fallbacks-parameter accepteren.
const FALLBACK_MODELS = /^claude-(fable-5|opus-5|sonnet-5-5)/;

export async function complete({ model, system, input, schema, purpose, images = [] }) {
  // Foto's vóór de tekst: zo leest het model de opdracht met de foto al
  // in gedachten.
  const content = images.length === 0
    ? input
    : [
        ...images.map((img) => ({
          type: "image",
          source: { type: "base64", media_type: img.mediaType, data: img.data },
        })),
        { type: "text", text: input },
      ];
  const params = {
    model,
    max_tokens: 32000,
    system,
    messages: [{ role: "user", content }],
    output_config: {
      effort: EFFORT[purpose] || "medium",
      format: { type: "json_schema", schema },
    },
  };

  let message;
  if (FALLBACK_MODELS.test(model)) {
    message = await getClient().beta.messages
      .stream({ ...params, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" })
      .finalMessage();
  } else {
    message = await getClient().messages.stream(params).finalMessage();
  }

  if (message.stop_reason === "refusal") {
    throw new Error("anthropic-api: het model weigerde dit verzoek");
  }
  if (message.stop_reason === "max_tokens") {
    throw new Error("anthropic-api: antwoord afgekapt (max_tokens)");
  }

  const text = message.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("");

  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error("anthropic-api: antwoord is geen geldige JSON");
  }

  const u = message.usage || {};
  return {
    json,
    model: message.model || model,
    usage: {
      input: u.input_tokens,
      output: u.output_tokens,
      cacheRead: u.cache_read_input_tokens,
      cacheWrite: u.cache_creation_input_tokens,
    },
  };
}
