// Prijstabel voor de schaduwkosten (AI_PLAN.md, kernbeslissing 4): wat een
// call via de API gekost zou hebben, berekend uit de tokens — ongeacht via
// welke driver hij liep. Zo is lokaal (Claude-abonnement) al te zien wat een
// gebruiker straks op de website kost.
//
// Prijzen in USD per miljoen tokens, Anthropic first-party API.
// Overgenomen op 2026-11-11 (prijslijst van 2026-11-03). Bijwerken = alleen
// deze tabel; oude ai_usage-rijen houden de kosten van het moment van de call.
//
// cacheRead/cacheWrite: tokens die uit de prompt-cache kwamen resp. erin
// geschreven werden. Waar de prijslijst geen los cachetarief noemt, geldt de
// vuistregel 0,1× (lezen) en 1,25× (schrijven) van het invoertarief.
export const PRICING_DATE = "2026-11-11";

const M = 1_000_000;

function price(input, output, cacheRead = input * 0.1, cacheWrite = input * 1.25) {
  return { input, output, cacheRead, cacheWrite };
}

export const PRICING = Object.freeze({
  "claude-fable-5-2": price(8, 40, 0.2),
  "claude-opus-5-5": price(4, 20, 0.2),
  "claude-opus-5": price(5, 25),
  "claude-sonnet-5-5": price(2, 10, 0.1),
  "claude-sonnet-5": price(2, 10),
  "claude-haiku-5-5": price(0.1, 0.5),
  "claude-haiku-4-5": price(1, 5),
  // De nep-driver (tests, demo): gratis.
  fake: price(0, 0),
});

// Onbekend model (een andere aanbieder, of een nieuw model dat nog niet in de
// tabel staat): de prefix-match vangt gedateerde varianten; anders null, en
// de schaduwkosten van die call zijn dan 0 met een waarschuwing in het log.
export function pricingFor(model) {
  if (PRICING[model]) return PRICING[model];
  const key = Object.keys(PRICING).find((k) => model.startsWith(k));
  return key ? PRICING[key] : null;
}

// usage: { input, output, cacheRead, cacheWrite } in tokens.
export function shadowCostUsd(model, usage) {
  const p = pricingFor(model);
  if (!p) {
    console.warn(`aiPricing: geen prijs bekend voor model "${model}" — schaduwkosten 0`);
    return 0;
  }
  const cost =
    (usage.input * p.input +
      usage.output * p.output +
      usage.cacheRead * p.cacheRead +
      usage.cacheWrite * p.cacheWrite) / M;
  return Math.round(cost * 1e6) / 1e6;
}

// Wat dezelfde tokens via de Claude-API zouden kosten met `model`, zoals de
// anthropic-api-driver hem aanroept: zonder prompt-caching, dus alle invoer
// (ook wat de CLI uit zijn cache las of erin schreef) tegen de gewone
// invoerprijs. Voor "wat had dit gekost met Haiku" bij claude-cli.
export function apiCostUsd(model, usage) {
  const p = pricingFor(model);
  if (!p) return null;
  const input = (usage.input || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0);
  const cost = (input * p.input + (usage.output || 0) * p.output) / M;
  return Math.round(cost * 1e8) / 1e8;
}
