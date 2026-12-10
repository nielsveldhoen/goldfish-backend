// Spraakinstellingen (decks.speech en cards.speech, migratie 044):
//
//   {
//     "question_language": "sr",        // alleen op een kaart: de vraag in deze taal
//     "answer_languages":  ["sr"],      // de taal (talen) waarin het antwoord verwacht wordt
//     "unsuitable":        true         // niet via spraak bevragen
//   }
//
// Alle velden optioneel. Op een kaart is een aanwezig veld leidend boven het
// deck; een ontbrekend veld neemt het deck over. Dezelfde regels staan in de
// app (models/speech_settings.dart); houd ze gelijk.
//
// De vraag wordt voorgelezen in de vraagtaal: die van de kaart, anders de
// taal waarin je leert (decks.language). Stukken in een andere taal staan in
// de kaarttekst als taaltag ({sr:bile}, zie stripLangMarkers in
// ai/language.js).
//
// Het antwoord: de antwoordtalen van de kaart, anders die van het deck,
// anders de decktaal. Meer dan één antwoordtaal mag (een antwoord dat
// talen mengt), maar zolang de herkenner maar één taal tegelijk verstaat,
// slaat live mode zo'n kaart over.
//
// Oud (tot 2026-12-08): "answer_language" (één taal) wordt nog gelezen en
// bij opslaan "answer_languages"; "question_languages" (tot 2026-12-07)
// wordt geaccepteerd maar niet bewaard.

// BCP-47 zoals de browser ze kent: "nl", "nl-NL", "sr-Latn-RS".
const LANG_RE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8}){0,2}$/;

/** Hoeveel antwoordtalen een kaart of deck mag hebben. */
export const MAX_ANSWER_LANGUAGES = 4;

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export function isSpeechLanguage(v) {
  return typeof v === "string" && LANG_RE.test(v);
}

// Foutmelding of null. null/undefined zelf is geldig (niets ingesteld).
export function invalidSpeech(value, field = "speech") {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) return `${field} must be an object or null`;
  const {
    question_languages: qs, question_language: q, answer_language: a, answer_languages: as,
    unsuitable: u, ...rest
  } = value;
  if (Object.keys(rest).length > 0) return `${field} has unknown fields: ${Object.keys(rest).join(", ")}`;
  if (qs !== undefined && (!Array.isArray(qs) || !qs.every(isSpeechLanguage))) {
    return `${field}.question_languages must be a list of language tags (ignored)`;
  }
  if (q !== undefined && q !== null && !isSpeechLanguage(q)) {
    return `${field}.question_language must be a language tag (like "sr" or "nl-NL")`;
  }
  if (a !== undefined && a !== null && !isSpeechLanguage(a)) {
    return `${field}.answer_language must be a language tag (like "sr" or "nl-NL")`;
  }
  if (as !== undefined && as !== null && (!Array.isArray(as) || as.length > MAX_ANSWER_LANGUAGES
      || !as.every(isSpeechLanguage))) {
    return `${field}.answer_languages must be a list of at most ${MAX_ANSWER_LANGUAGES} language tags`;
  }
  if (u !== undefined && typeof u !== "boolean") return `${field}.unsuitable must be a boolean`;
  return null;
}

// De antwoordtalen uit een (oude of nieuwe) vorm; null = niets ingesteld.
function answerLanguagesOf(v) {
  if (Array.isArray(v.answer_languages)) {
    const list = [...new Set(v.answer_languages.filter(isSpeechLanguage))];
    return list.length > 0 ? list : null;
  }
  return isSpeechLanguage(v.answer_language) ? [v.answer_language] : null;
}

// Alleen de bekende, ingevulde velden; null als er niets overblijft.
export function cleanSpeech(value) {
  if (!isPlainObject(value)) return null;
  const out = {};
  if (isSpeechLanguage(value.question_language)) out.question_language = value.question_language;
  const answers = answerLanguagesOf(value);
  if (answers) out.answer_languages = answers;
  if (typeof value.unsuitable === "boolean") out.unsuitable = value.unsuitable;
  return Object.keys(out).length > 0 ? out : null;
}

// Wat er voor een kaart geldt: de kaart is leidend, anders het deck, anders
// de decktaal (deckLanguage = decks.language, of de app-taal voor een deck
// zonder taal). suitable = false als de kaart of het deck "ongeschikt" zegt,
// als er geen vraag- of antwoordtaal is (nooit zelf raden), of als er meer
// dan één antwoordtaal is.
export function effectiveSpeech(deckSpeech, cardSpeech, deckLanguage = null) {
  const d = isPlainObject(deckSpeech) ? deckSpeech : {};
  const c = isPlainObject(cardSpeech) ? cardSpeech : {};
  const base = typeof deckLanguage === "string" && deckLanguage ? deckLanguage : null;
  const questionLanguage = isSpeechLanguage(c.question_language) ? c.question_language : base;
  const answerLanguages = answerLanguagesOf(c) ?? answerLanguagesOf(d) ?? (base ? [base] : []);
  const unsuitable = c.unsuitable ?? d.unsuitable ?? false;
  return {
    question_language: questionLanguage,
    answer_languages: answerLanguages,
    // De ene antwoordtaal waarin geluisterd wordt; null bij geen of meer dan één.
    answer_language: answerLanguages.length === 1 ? answerLanguages[0] : null,
    unsuitable,
    suitable: !unsuitable && questionLanguage !== null && answerLanguages.length === 1,
  };
}
