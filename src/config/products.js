// Productcatalogus: welke abonnementen bestaan er en welke features
// (entitlements) ontgrendelt elk product. Eén plek, in code — een nieuw
// product of een bundel toevoegen is een regel hier, geen migratie
// (subscriptions.product_key is vrije tekst, zie migratie 022).
//
// Product ≠ feature: routes checken altijd op een ENTITLEMENT (via
// requireEntitlement), nooit op een product_key. Zo kan later een bundel
// ("pro_all") of een actie-product dezelfde features ontgrendelen zonder dat
// er één route-check hoeft te veranderen.

export const ENTITLEMENTS = Object.freeze({
  SPEECH_RECOGNITION: "speech_recognition", // spraakherkenning in alle talen
  AI_ANSWER_CHECK: "ai_answer_check",       // AI-gestuurde antwoordcontrole
  EXAM_PLANNING: "exam_planning",           // examens inplannen + examentraining
  GROUP_MANAGEMENT: "group_management",     // groepen aanmaken/beheren + catalogus
  AI_AUTHORING: "ai_authoring",             // AI: kaarten maken/aanpassen, splitsen, kennistekst
  AI_INSIGHT: "ai_insight",                 // AI: inzichtsessies + inzichtscore
  MEDIA_LARGE: "media_large",               // grotere foto's/geluiden en 1 GB opslag (config/media.js)
});

// Tier-opzet (EXAM_PLAN.md, besluit 2026-07-19): `pro` ontgrendelt alle
// features zónder externe API-kosten; daarboven komen t.z.t. `pro_plus` en
// `pro_max` voor de features mét API-kosten (spraak, AI-check) — hogere tiers
// als superset van de lagere. De getoonde namen ("Pro+"/"Pro Max") zijn puur
// frontend; de keys hier zijn definitief.
export const PRODUCTS = Object.freeze({
  pro: {
    entitlements: [
      ENTITLEMENTS.EXAM_PLANNING,
      ENTITLEMENTS.GROUP_MANAGEMENT,
      ENTITLEMENTS.MEDIA_LARGE,
    ],
  },
  // pro_plus: { entitlements: [...pro, ENTITLEMENTS.SPEECH_RECOGNITION] },
  // pro_max: superset van pro met de AI-functies uit AI_PLAN.md, inclusief
  // de AI-antwoordcontrole in reviewsessies. Spraak komt erbij zodra het
  // gebouwd is.
  pro_max: {
    entitlements: [
      ENTITLEMENTS.EXAM_PLANNING,
      ENTITLEMENTS.GROUP_MANAGEMENT,
      ENTITLEMENTS.AI_AUTHORING,
      ENTITLEMENTS.AI_INSIGHT,
      ENTITLEMENTS.AI_ANSWER_CHECK,
      ENTITLEMENTS.MEDIA_LARGE,
    ],
  },
});

// Dagcap per entitlement voor features met externe kosten (AI_PLAN.md §2,
// PRO_FEATURES_PLAN "Gebruiksmeting"): het bedrag aan schaduwkosten (USD,
// uit ai_usage) dat een gebruiker per dag (UTC) mag verbruiken. Daarboven
// antwoordt de server 429 met code "ai_daily_cap_reached". Overschrijfbaar
// per omgeving met AI_DAILY_CAP_USD_<ENTITLEMENT> (bijv. …_AI_AUTHORING=2.5).
const DEFAULT_DAILY_CAPS_USD = {
  [ENTITLEMENTS.AI_AUTHORING]: 5,
  [ENTITLEMENTS.AI_INSIGHT]: 2,
};

export function dailyCapUsd(entitlement) {
  const raw = Number(process.env[`AI_DAILY_CAP_USD_${entitlement.toUpperCase()}`]);
  if (Number.isFinite(raw) && raw >= 0) return raw;
  return DEFAULT_DAILY_CAPS_USD[entitlement] ?? null;
}

// Entitlements die een lijst product_keys samen ontgrendelen. Onbekende keys
// (product uit de catalogus gehaald, of typefout in een handmatige DML-insert)
// tellen niet mee maar breken niets — de rij blijft gewoon staan.
export function entitlementsFor(productKeys) {
  const out = new Set();
  for (const key of productKeys) {
    const product = PRODUCTS[key];
    if (!product) {
      console.warn(`products: onbekende product_key genegeerd: ${key}`);
      continue;
    }
    for (const ent of product.entitlements) out.add(ent);
  }
  return out;
}
