// Spraakinstellingen (decks.speech en cards.speech, migratie 044):
//
//   {
//     "question_languages": ["nl-NL", "sr-RS"], // 1..MAX talen, BCP-47
//     "answer_language":    "nl-NL",            // precies één taal, BCP-47
//     "unsuitable":         true                // niet via spraak bevragen
//   }
//
// Alle velden optioneel. Op een kaart is een aanwezig veld leidend boven het
// deck; een ontbrekend veld neemt het deck over. Dezelfde regels staan in de
// app (models/speech_settings.dart); houd ze gelijk.

export const SPEECH_LIMITS = Object.freeze({ QUESTION_LANGUAGES_MAX: 5 });

// BCP-47 zoals de browser ze kent: "nl", "nl-NL", "sr-Latn-RS".
const LANG_RE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8}){0,2}$/;

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export function isSpeechLanguage(v) {
  return typeof v === "string" && LANG_RE.test(v);
}

// Foutmelding of null. null/undefined zelf is geldig (niets ingesteld).
export function invalidSpeech(value, field = "speech") {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) return `${field} must be an object or null`;
  const { question_languages: q, answer_language: a, unsuitable: u, ...rest } = value;
  if (Object.keys(rest).length > 0) return `${field} has unknown fields: ${Object.keys(rest).join(", ")}`;
  if (q !== undefined) {
    if (!Array.isArray(q) || q.length === 0 || q.length > SPEECH_LIMITS.QUESTION_LANGUAGES_MAX
        || !q.every(isSpeechLanguage) || new Set(q).size !== q.length) {
      return `${field}.question_languages must be 1 to ${SPEECH_LIMITS.QUESTION_LANGUAGES_MAX} different language tags (like "nl-NL")`;
    }
  }
  if (a !== undefined && !isSpeechLanguage(a)) {
    return `${field}.answer_language must be a language tag (like "nl-NL")`;
  }
  if (u !== undefined && typeof u !== "boolean") return `${field}.unsuitable must be a boolean`;
  return null;
}

// Alleen de bekende, ingevulde velden; null als er niets overblijft.
export function cleanSpeech(value) {
  if (!isPlainObject(value)) return null;
  const out = {};
  if (Array.isArray(value.question_languages)) out.question_languages = value.question_languages;
  if (typeof value.answer_language === "string") out.answer_language = value.answer_language;
  if (typeof value.unsuitable === "boolean") out.unsuitable = value.unsuitable;
  return Object.keys(out).length > 0 ? out : null;
}

// Wat er voor een kaart geldt: de kaart is leidend, anders het deck.
// suitable = false als de kaart of het deck "ongeschikt" zegt, of als er geen
// vraag- of antwoordtaal is (nooit zelf raden).
export function effectiveSpeech(deckSpeech, cardSpeech) {
  const d = isPlainObject(deckSpeech) ? deckSpeech : {};
  const c = isPlainObject(cardSpeech) ? cardSpeech : {};
  const questionLanguages = c.question_languages ?? d.question_languages ?? [];
  const answerLanguage = c.answer_language ?? d.answer_language ?? null;
  const unsuitable = c.unsuitable ?? d.unsuitable ?? false;
  return {
    question_languages: questionLanguages,
    answer_language: answerLanguage,
    unsuitable,
    suitable: !unsuitable && questionLanguages.length > 0 && answerLanguage !== null,
  };
}
