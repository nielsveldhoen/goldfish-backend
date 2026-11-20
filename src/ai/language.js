// Taal van AI-uitvoer (inzichtvragen, beoordeling, antwoordcontrole, nieuwe
// kaarten). Kleinere modellen (Haiku) vallen snel terug op het Engels van de
// systeemprompt; daarom zet de server de regel in de doeltaal als laatste in
// de opdracht.
//
// Welke taal (aiLanguage):
// - over één deck: de taal waarin dat deck geleerd wordt (decks.language);
// - over meerdere decks: de taal van de app (meegestuurd door de client).
// De server raadt nooit zelf een taal: geen herkenning uit de lesstof, de
// vragen of de uitvoer van het model.

export const LANGUAGES = Object.freeze({
  nl: { name: "Dutch", native: "Nederlands" },
  en: { name: "English", native: "English" },
  de: { name: "German", native: "Deutsch" },
  fr: { name: "French", native: "français" },
  es: { name: "Spanish", native: "español" },
});

export const LANGUAGE_CODES = Object.freeze(Object.keys(LANGUAGES));

export function normalizeLanguage(code) {
  if (typeof code !== "string") return null;
  const c = code.trim().toLowerCase().slice(0, 2);
  return LANGUAGES[c] ? c : null;
}

// De taal voor een AI-opdracht over deze decks. deckLanguages: per deck
// decks.language; appLanguage: de taal van de app, van de client. Een deck
// zonder taal (van vóór de deckinstelling) krijgt ook die van de app; een
// client die geen app-taal meestuurt, Nederlands.
export function aiLanguage(deckLanguages, appLanguage) {
  const app = normalizeLanguage(appLanguage) ?? "nl";
  if (deckLanguages.length === 1) return normalizeLanguage(deckLanguages[0]) ?? app;
  return app;
}

const RULES = {
  insight: {
    nl: "Schrijf elke vraag, elk modelantwoord en elk criterium in het Nederlands. Alleen woorden of zinnen uit de lesstof zelf mogen in een andere taal staan, met de Nederlandse vertaling erbij. Zet in elk veld \"language\" de waarde \"nl\".",
    en: "Write every question, model answer and criterion in English. Only words or sentences from the study material itself may be in another language, with the English translation next to them. Set every \"language\" field to \"en\".",
    de: "Schreibe jede Frage, jede Musterantwort und jedes Kriterium auf Deutsch. Nur Wörter oder Sätze aus dem Lernstoff selbst dürfen in einer anderen Sprache stehen, mit der deutschen Übersetzung daneben. Setze jedes Feld \"language\" auf \"de\".",
    fr: "Rédige chaque question, chaque réponse modèle et chaque critère en français. Seuls les mots ou phrases de la matière étudiée peuvent être dans une autre langue, avec la traduction française à côté. Mets chaque champ \"language\" à \"fr\".",
    es: "Escribe cada pregunta, cada respuesta modelo y cada criterio en español. Solo las palabras o frases del material de estudio pueden estar en otro idioma, con la traducción al español al lado. Pon cada campo \"language\" en \"es\".",
  },
  quiz: {
    nl: "Schrijf elke vraag, elk antwoord, elke afleider en elke uitleg in het Nederlands. Alleen woorden of zinnen uit de lesstof zelf mogen in een andere taal staan. Zet in elk veld \"language\" de waarde \"nl\".",
    en: "Write every question, answer, distractor and explanation in English. Only words or sentences from the study material itself may be in another language. Set every \"language\" field to \"en\".",
    de: "Schreibe jede Frage, jede Antwort, jeden Distraktor und jede Erklärung auf Deutsch. Nur Wörter oder Sätze aus dem Lernstoff selbst dürfen in einer anderen Sprache stehen. Setze jedes Feld \"language\" auf \"de\".",
    fr: "Rédige chaque question, chaque réponse, chaque distracteur et chaque explication en français. Seuls les mots ou phrases de la matière étudiée peuvent être dans une autre langue. Mets chaque champ \"language\" à \"fr\".",
    es: "Escribe cada pregunta, cada respuesta, cada distractor y cada explicación en español. Solo las palabras o frases del material de estudio pueden estar en otro idioma. Pon cada campo \"language\" en \"es\".",
  },
  feedback: {
    nl: "Schrijf de feedback in het Nederlands, gericht aan de leerling.",
    en: "Write the feedback in English, addressed to the learner.",
    de: "Schreibe das Feedback auf Deutsch, an den Lernenden gerichtet.",
    fr: "Rédige le retour en français, adressé à l'apprenant.",
    es: "Escribe la respuesta en español, dirigida al estudiante.",
  },
  chat: {
    nl: "Schrijf je antwoord in het Nederlands, gericht aan de leerling.",
    en: "Write your reply in English, addressed to the learner.",
    de: "Schreibe deine Antwort auf Deutsch, an den Lernenden gerichtet.",
    fr: "Rédige ta réponse en français, adressée à l'apprenant.",
    es: "Escribe tu respuesta en español, dirigida al estudiante.",
  },
  combination: {
    nl: "Schrijf de tekst onder de koppen in het Nederlands. Woorden en zinnen uit de lesstof zelf blijven in hun eigen taal.",
    en: "Write the text under the headings in English. Words and sentences from the study material itself stay in their own language.",
    de: "Schreibe den Text unter den Überschriften auf Deutsch. Wörter und Sätze aus dem Lernstoff selbst bleiben in ihrer eigenen Sprache.",
    fr: "Rédige le texte sous les titres en français. Les mots et phrases de la matière étudiée restent dans leur propre langue.",
    es: "Escribe el texto bajo los encabezados en español. Las palabras y frases del material de estudio se quedan en su propio idioma.",
  },
  checkNotes: {
    nl: "Schrijf de controlepunten in het Nederlands.",
    en: "Write the check points in English.",
    de: "Schreibe die Prüfpunkte auf Deutsch.",
    fr: "Rédige les points de contrôle en français.",
    es: "Escribe los puntos de control en español.",
  },
  cards: {
    nl: "Volg de taal van de bestaande kaarten. Zijn er geen, schrijf de kaarten dan in het Nederlands, tenzij de opdracht om een andere taal vraagt (bijvoorbeeld bij een taal die je leert).",
    en: "Follow the language of the existing cards. If there are none, write the cards in English unless the instruction asks for another language (for example when learning a language).",
    de: "Folge der Sprache der vorhandenen Karten. Gibt es keine, schreibe die Karten auf Deutsch, außer die Anweisung verlangt eine andere Sprache (zum Beispiel beim Sprachenlernen).",
    fr: "Suis la langue des cartes existantes. S'il n'y en a pas, rédige les cartes en français, sauf si l'instruction demande une autre langue (par exemple pour apprendre une langue).",
    es: "Sigue el idioma de las tarjetas existentes. Si no hay ninguna, escribe las tarjetas en español, salvo que la instrucción pida otro idioma (por ejemplo al aprender un idioma).",
  },
};

export function languageRule(kind, code) {
  const c = normalizeLanguage(code) ?? "nl";
  return RULES[kind][c];
}
