// AI-configuratie (AI_PLAN.md §2): welke driver, welk model per doel, en de
// grenzen van een job. Overstappen naar een andere aanbieder of een ander
// model is een env-variabele — geen codewijziging:
//
//   AI_PROVIDER      claude-cli | anthropic-api | openai-compatible | fake
//                    (leeg = AI uit: de routes antwoorden 503 ai_unavailable)
//   AI_MODEL         één model voor alle doelen (overschrijft de tabel)
//   AI_MODEL_<DOEL>  model voor één doel, bijv. AI_MODEL_EDIT=claude-haiku-5-5
//   AI_API_KEY       sleutel voor anthropic-api (anders ANTHROPIC_API_KEY) en
//                    voor openai-compatible
//   AI_BASE_URL      basis-URL voor openai-compatible (bijv. een eigen
//                    Ollama of een andere aanbieder met dezelfde API-vorm)
//
// Een nieuwe aanbieder toevoegen = één bestand in src/ai/drivers/ en één
// regel in src/utils/aiProvider.js.
import "./env.js";

// De doelen waarvoor een AI-call gedaan wordt. Het doel bepaalt het model,
// de entitlement (zie products.js) en de rubriek in het verbruiksoverzicht.
export const PURPOSES = Object.freeze({
  EDIT: "edit",                 // kaarten aanpassen volgens een prompt
  GENERATE: "generate",         // nieuwe kaarten uit een beschrijving of tekst
  SPLIT: "split",
  MERGE: "merge",               // vervallen (2026-12-13); alleen nog voor oud verbruik
  DEPENDENCIES: "dependencies", // afhankelijkheden voorstellen
  BLOCKS: "blocks",             // een blokindeling voorstellen (AI_PLAN §1b)
  KNOWLEDGE: "knowledge",       // kennistekst maken of bijwerken
  INSIGHT_GENERATE: "insight_generate",
  INSIGHT_GRADE: "insight_grade",
  INSIGHT_CHAT: "insight_chat",  // doorpraten over een beoordeelde inzichtvraag
  INSIGHT_COMBINE: "insight_combine", // combinatietekst voor meerdere decks
  QUIZ_GENERATE: "quiz_generate", // meerkeuzevragen om te oefenen, uit de kennistekst
  ANSWER_CHECK: "answer_check",  // getypt antwoord in een gewone reviewsessie
  ANSWER_CHAT: "answer_chat",    // doorpraten over een antwoordcontrole
  CHECK_SUGGEST: "check_suggest", // controlepunten voor één kaart voorstellen
  DESCRIPTION_SUGGEST: "description_suggest", // beschrijving van een deck voorstellen
  TAG_SUGGEST: "tag_suggest",    // tags voor een deck voorstellen (bestaande + nieuwe)
  SPEECH_LAB: "speech_lab",      // spraak-testlab, alleen het developer-account
  TRANSLATE: "translate",        // deck vertalen (TRANSLATIONS_PLAN.md), tegoed van de aanvrager
});

// Alleen Haiku, voor alle doelen en alle gebruikers (niels, 2026-11-20).
// Sonnet/Opus/Fable zijn niet meer kiesbaar; zie DEFAULT_MODEL_CHOICES.
const BULK_MODEL = "claude-haiku-5-5";
const FAST_MODEL = "claude-haiku-5-5";

const DEFAULT_MODELS = {
  [PURPOSES.EDIT]: BULK_MODEL,
  [PURPOSES.GENERATE]: BULK_MODEL,
  [PURPOSES.SPLIT]: BULK_MODEL,
  [PURPOSES.MERGE]: BULK_MODEL,
  [PURPOSES.DEPENDENCIES]: BULK_MODEL,
  [PURPOSES.BLOCKS]: BULK_MODEL,
  [PURPOSES.KNOWLEDGE]: BULK_MODEL,
  [PURPOSES.TRANSLATE]: BULK_MODEL,
  [PURPOSES.INSIGHT_GENERATE]: FAST_MODEL,
  [PURPOSES.INSIGHT_GRADE]: FAST_MODEL,
  [PURPOSES.INSIGHT_CHAT]: FAST_MODEL,
  // Eén keer per combinatie, en alle vragen leunen erop: net als de
  // kennistekst het grotere model.
  [PURPOSES.INSIGHT_COMBINE]: BULK_MODEL,
  [PURPOSES.ANSWER_CHECK]: FAST_MODEL,
  [PURPOSES.ANSWER_CHAT]: FAST_MODEL,
  [PURPOSES.QUIZ_GENERATE]: FAST_MODEL,
  [PURPOSES.DESCRIPTION_SUGGEST]: FAST_MODEL,
  [PURPOSES.TAG_SUGGEST]: FAST_MODEL,
  [PURPOSES.SPEECH_LAB]: FAST_MODEL,
};

export function aiProviderName() {
  return (process.env.AI_PROVIDER || "").trim();
}

export function aiEnabled() {
  return aiProviderName() !== "";
}

// Draait AI via het eigen abonnement van wie de backend start (claude-cli)
// of via de nep-driver, dan is dit een eigen/lokale installatie: de
// AI-entitlements gelden dan voor iedereen op deze server en de calls worden
// niet afgerekend (billed = false).
export function aiIsLocal() {
  const p = aiProviderName();
  return p === "claude-cli" || p === "fake";
}

// Modellen die een gebruiker per opdracht mag kiezen (in plaats van de
// standaard per doel hieronder). Een vaste lijst: zo kan niemand een duur of
// onbekend model opgeven. AI_MODELS (komma's) overschrijft hem per omgeving;
// bij openai-compatible is AI_MODEL standaard de enige keuze. Volgorde =
// volgorde in de app: goedkoop naar sterk.
const DEFAULT_MODEL_CHOICES = [
  "claude-haiku-5-5",
];

export function modelChoices() {
  const fromEnv = (process.env.AI_MODELS || "")
    .split(",").map((m) => m.trim()).filter(Boolean);
  if (fromEnv.length > 0) return fromEnv;
  if (aiProviderName() === "openai-compatible") {
    return process.env.AI_MODEL ? [process.env.AI_MODEL] : [];
  }
  return DEFAULT_MODEL_CHOICES;
}

export function isModelChoice(model) {
  return typeof model === "string" && modelChoices().includes(model);
}

export function modelFor(purpose) {
  const specific = process.env[`AI_MODEL_${purpose.toUpperCase()}`];
  return specific || process.env.AI_MODEL || DEFAULT_MODELS[purpose] || BULK_MODEL;
}

function intFromEnv(name, def) {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : def;
}

export const AI_LIMITS = Object.freeze({
  // Maximaal aantal kaarten per job, en de brokgrootte per AI-call.
  MAX_JOB_CARDS: intFromEnv("AI_MAX_JOB_CARDS", 500),
  CHUNK_CARDS: intFromEnv("AI_CHUNK_CARDS", 30),
  // Vertalen: kaarten per call.
  TRANSLATE_CHUNK_CARDS: intFromEnv("AI_TRANSLATE_CHUNK_CARDS", 25),
  // Afhankelijkheden hebben het overzicht nodig: één call.
  MAX_DEPENDENCY_SOURCE_CARDS: 600,
  // Blokindeling: per bestaand blok zoveel kaarten als voorbeeld van wat erin
  // hoort.
  BLOCK_EXAMPLE_CARDS: 12,
  // Kennistekst: kaarten per deeltekst, en vanaf hoeveel gewijzigde kaarten
  // bijwerken duurder is dan opnieuw maken.
  KNOWLEDGE_CHUNK_CARDS: 150,
  KNOWLEDGE_UPDATE_MAX_CHANGED: 150,
  PROMPT_MAX: 20_000,
  KNOWLEDGE_MAX: 200_000,
  INSIGHT_INSTRUCTIONS_MAX: 4_000,   // per deck en per sessie
  // Gelijktijdige jobs in dit proces.
  JOB_CONCURRENCY: intFromEnv("AI_JOB_CONCURRENCY", 2),
  // Inzicht.
  INSIGHT_MAX_DECKS: 10,
  INSIGHT_MAX_QUESTIONS: 10,
  INSIGHT_ANSWER_MAX: 8_000,
  INSIGHT_HISTORY: 30,
  // Combinatietekst (zonder de kennisteksten zelf) en de ideeën erbij.
  COMBINATION_MAX: 50_000,
  COMBINATION_IDEAS_MAX: 4_000,
  // Doorpraten over één vraag: per bericht, en hoeveel berichten meegaan.
  INSIGHT_CHAT_MESSAGE_MAX: 4_000,
  INSIGHT_CHAT_MAX_MESSAGES: 40,
  // Meerkeuzevragen (oefenen). De client mag veel decks sturen (de play-knop
  // zonder selectie = alles wat in beeld staat); per ronde kiest de server er
  // hooguit QUIZ_MAX_DECKS, binnen een budget aan kennistekst.
  QUIZ_MAX_REQUEST_DECKS: 500,
  QUIZ_MAX_DECKS: 10,
  QUIZ_KNOWLEDGE_BUDGET: 150_000,
  QUIZ_MAX_QUESTIONS: 10,
  QUIZ_HISTORY: 60,
  QUIZ_HISTORY_ITEM_MAX: 1_000,
  // Antwoordcontrole in een reviewsessie: één kaart per call.
  ANSWER_CHECK_FIELD_MAX: 4_000,
  // Doorpraten over een antwoordcontrole: per bericht, en hoeveel berichten
  // meegaan (het gesprek wordt niet bewaard; de client stuurt het mee).
  ANSWER_CHAT_MESSAGE_MAX: 2_000,
  ANSWER_CHAT_MAX_MESSAGES: 20,
  // Bewaarde instructies per gebruiker.
  SAVED_INSTRUCTIONS_MAX: 200,
  // Bewaartermijn van afgehandelde voorstellen (dagen).
  PROPOSAL_RETENTION_DAYS: intFromEnv("AI_PROPOSAL_RETENTION_DAYS", 30),
});
