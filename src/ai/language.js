// Taal van AI-uitvoer (inzichtvragen, beoordeling, antwoordcontrole, nieuwe
// kaarten). Kleinere modellen (Haiku) vallen snel terug op het Engels van de
// systeemprompt; daarom bepaalt de server zelf de taal, zet hij de regel in
// die taal als laatste in de opdracht, en controleert hij de uitvoer.
//
// Volgorde bij het bepalen (resolveLanguage):
//   1. de taal waarin het deck geleerd wordt (decks.language, een
//      deckinstelling; nieuwe decks krijgen de taal van de app),
//   2. de taal van de app — alleen nog voor decks van vóór die instelling,
//   3. Nederlands.
//
// Niet meer: de taal herkennen uit de kennistekst of de kaarten. Bij een deck
// waarmee je een taal leert staat de tekst vol lesstof in die taal, en dan
// kwamen de vragen in de geleerde taal in plaats van in die van de leerling.
//
// De herkenning (detectLanguage) telt veelvoorkomende functiewoorden en dient
// nu alleen nog voor de controle achteraf (isWrongLanguage) en voor oude
// sessies zonder opgeslagen taal.

export const LANGUAGES = Object.freeze({
  nl: { name: "Dutch", native: "Nederlands" },
  en: { name: "English", native: "English" },
  de: { name: "German", native: "Deutsch" },
  fr: { name: "French", native: "français" },
  es: { name: "Spanish", native: "español" },
});

export const LANGUAGE_CODES = Object.freeze(Object.keys(LANGUAGES));

const STOPWORDS = {
  nl: "de het een en van is dat niet je ik wat er op te zijn met voor als ook maar bij nog wel naar dan om hoe waarom welke wordt worden kun deze die dit heeft hebben geen uit zo",
  en: "the a an and of is that not you i what on to are with for as also but at still then how why which this these those does do can has have no from it be was were would",
  de: "der die das und ist nicht ich du ein eine zu mit für auf auch aber noch wie warum welche wird werden kann diese dieser hat haben kein aus sind den dem des im",
  fr: "le la les et est que ne pas je tu un une des du de pour avec sur aussi mais encore comment pourquoi quel quelle cette ces il elle sont a ont dans au aux qui",
  es: "el la los las y es que no yo tú un una de del para con por también pero todavía cómo por qué cuál esta este estos tiene tienen ningún son en al se lo",
};

const WORDS = Object.fromEntries(
  Object.entries(STOPWORDS).map(([code, list]) => [code, new Set(list.split(" "))])
);

export function normalizeLanguage(code) {
  if (typeof code !== "string") return null;
  const c = code.trim().toLowerCase().slice(0, 2);
  return LANGUAGES[c] ? c : null;
}

// Telt per taal de treffers. { counts, total } — total = alle treffers samen.
export function languageCounts(text) {
  const counts = Object.fromEntries(LANGUAGE_CODES.map((c) => [c, 0]));
  let total = 0;
  const tokens = String(text ?? "").toLowerCase().match(/[\p{L}']+/gu) ?? [];
  for (const t of tokens) {
    let hit = false;
    for (const c of LANGUAGE_CODES) {
      if (WORDS[c].has(t)) {
        counts[c] += 1;
        hit = true;
      }
    }
    if (hit) total += 1;
  }
  return { counts, total };
}

// De taal van een tekst, of null als er te weinig houvast is.
export function detectLanguage(text, { minHits = 6 } = {}) {
  const { counts, total } = languageCounts(text);
  if (total < minHits) return null;
  const [best, second] = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  // Duidelijk winnen: anders (gedeelde woorden als "de", "is") geen oordeel.
  if (best[1] < minHits / 2 || best[1] < second[1] * 1.5) return null;
  return best[0];
}

// Of een tekst duidelijk in een ándere taal staat dan `expected`. Voorzichtig:
// alleen ja bij een duidelijke meerderheid voor één andere taal, zodat
// geciteerde lesstof (bijv. Spaanse zinnen in een Nederlandse vraag) niet
// tot een herkansing leidt.
export function isWrongLanguage(text, expected) {
  const { counts, total } = languageCounts(text);
  if (total < 8) return false;
  const own = counts[expected] ?? 0;
  const [best, bestCount] = Object.entries(counts)
    .filter(([c]) => c !== expected)
    .sort((a, b) => b[1] - a[1])[0];
  return Boolean(best) && bestCount >= 6 && bestCount > own * 2;
}

// explicit: per deck de gekozen taal (of null); appLanguage: de taal van de
// app. Decks zonder keuze stemmen voor de app-taal: dat is ook wat een nieuw
// deck als standaard krijgt.
export function resolveLanguage({ explicit = [], appLanguage = null } = {}) {
  const app = normalizeLanguage(appLanguage);
  const votes = new Map();
  const vote = (c) => c && votes.set(c, (votes.get(c) ?? 0) + 1);

  explicit.map((c) => normalizeLanguage(c) ?? app).forEach(vote);
  if (votes.size > 0) {
    // Meeste stemmen; bij gelijkspel wint de app-taal, anders de eerste.
    const max = Math.max(...votes.values());
    const tied = [...votes.entries()].filter(([, n]) => n === max).map(([c]) => c);
    return tied.includes(app) ? app : tied[0];
  }
  return normalizeLanguage(appLanguage) ?? "nl";
}

// De taalregel, in de doeltaal zelf: een model volgt een regel in de taal
// die hij moet schrijven beter dan "write in Dutch" in een Engelse prompt.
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

const RETRY = {
  nl: "Je vorige antwoord stond niet in het Nederlands. Doe het opnieuw, nu volledig in het Nederlands.",
  en: "Your previous answer was not in English. Do it again, now entirely in English.",
  de: "Deine vorige Antwort war nicht auf Deutsch. Mach es noch einmal, jetzt vollständig auf Deutsch.",
  fr: "Ta réponse précédente n'était pas en français. Recommence, entièrement en français cette fois.",
  es: "Tu respuesta anterior no estaba en español. Hazlo de nuevo, ahora completamente en español.",
};

export function languageRule(kind, code) {
  const c = normalizeLanguage(code) ?? "nl";
  return RULES[kind][c];
}

export function retryRule(code) {
  return RETRY[normalizeLanguage(code) ?? "nl"];
}
