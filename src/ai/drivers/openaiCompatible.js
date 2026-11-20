// Driver "openai-compatible": elke aanbieder die de chat-completions-vorm
// spreekt (veel aanbieders en lokale servers zoals Ollama doen dat). Bedoeld
// als uitweg naar "andere modellen" zonder nieuwe code:
//
//   AI_PROVIDER=openai-compatible
//   AI_BASE_URL=https://…/v1        (zonder /chat/completions)
//   AI_API_KEY=…
//   AI_MODEL=<modelnaam bij die aanbieder>
//
// Gestructureerde uitvoer via response_format json_schema. Een aanbieder die
// dat niet ondersteunt geeft hier een fout; schrijf dan een eigen driver.
// Schaduwkosten: zet de prijs van het model in src/config/aiPricing.js.
const TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS) || 10 * 60 * 1000;

export async function complete({ model, system, input, schema, images = [] }) {
  const base = (process.env.AI_BASE_URL || "").replace(/\/+$/, "");
  if (!base) throw new Error("openai-compatible: AI_BASE_URL ontbreekt");

  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(process.env.AI_API_KEY ? { Authorization: `Bearer ${process.env.AI_API_KEY}` } : {}),
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: system },
        {
          role: "user",
          content: images.length === 0
            ? input
            : [
                ...images.map((img) => ({
                  type: "image_url",
                  image_url: { url: `data:${img.mediaType};base64,${img.data}` },
                })),
                { type: "text", text: input },
              ],
        },
      ],
      response_format: {
        type: "json_schema",
        json_schema: { name: "result", strict: true, schema },
      },
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`openai-compatible: HTTP ${res.status} ${body.slice(0, 300)}`);
  }

  const data = await res.json();
  const text = data.choices?.[0]?.message?.content;
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error("openai-compatible: antwoord is geen geldige JSON");
  }

  const u = data.usage || {};
  const cached = u.prompt_tokens_details?.cached_tokens || 0;
  return {
    json,
    model: data.model || model,
    usage: {
      input: Math.max(0, (u.prompt_tokens || 0) - cached),
      output: u.completion_tokens,
      cacheRead: cached,
      cacheWrite: 0,
    },
  };
}
