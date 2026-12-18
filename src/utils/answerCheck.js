// Controle-instellingen per kaart (cards.answer_check, migratie 035):
//
//   {
//     "notes":    "Moet het lidwoord bevatten.",   // punten waarop AI let
//     "accepted": ["de hond", "een hond"],          // goed zonder AI
//     "ignore":   { "case": true, "spaces": true, "newlines": true,
//                   "punctuation": true, "accents": false }
//   }
//
// "accepted" en de achterkant van de kaart worden vergeleken na het
// normaliseren volgens "ignore". Komt het antwoord overeen, dan is het goed
// zonder AI-call. Dezelfde regels staan in de app (models/card_check.dart),
// zodat het ook offline werkt; houd ze gelijk.

export const ANSWER_CHECK_LIMITS = Object.freeze({
  NOTES_MAX: 2_000,
  ACCEPTED_MAX: 50,
  ACCEPTED_ITEM_MAX: 1_000,
});

export const IGNORE_KEYS = ["case", "spaces", "newlines", "punctuation", "accents"];

export const DEFAULT_IGNORE = Object.freeze({
  case: true, spaces: true, newlines: true, punctuation: true, accents: false,
});

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// Foutmelding of null. null/undefined zelf is geldig (geen controle).
export function invalidAnswerCheck(value) {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) return "answer_check must be an object or null";
  const { notes, accepted, ignore, ...rest } = value;
  if (Object.keys(rest).length > 0) return `answer_check has unknown fields: ${Object.keys(rest).join(", ")}`;
  if (notes !== undefined && (typeof notes !== "string" || notes.length > ANSWER_CHECK_LIMITS.NOTES_MAX)) {
    return `answer_check.notes must be a string of at most ${ANSWER_CHECK_LIMITS.NOTES_MAX} characters`;
  }
  if (accepted !== undefined) {
    if (!Array.isArray(accepted) || accepted.length > ANSWER_CHECK_LIMITS.ACCEPTED_MAX
        || accepted.some((a) => typeof a !== "string" || a.length > ANSWER_CHECK_LIMITS.ACCEPTED_ITEM_MAX)) {
      return `answer_check.accepted must be at most ${ANSWER_CHECK_LIMITS.ACCEPTED_MAX} strings`;
    }
  }
  if (ignore !== undefined) {
    if (!isPlainObject(ignore)) return "answer_check.ignore must be an object";
    for (const [k, v] of Object.entries(ignore)) {
      if (!IGNORE_KEYS.includes(k)) return `answer_check.ignore has unknown key: ${k}`;
      if (typeof v !== "boolean") return `answer_check.ignore.${k} must be a boolean`;
    }
  }
  return null;
}

// Opgeschoonde vorm; null als er niets in staat.
export function cleanAnswerCheck(value) {
  if (!value) return null;
  const notes = (value.notes ?? "").trim();
  const accepted = [...new Set((value.accepted ?? []).map((a) => a.trim()).filter(Boolean))];
  const ignore = { ...DEFAULT_IGNORE, ...(value.ignore ?? {}) };
  const defaultIgnore = IGNORE_KEYS.every((k) => ignore[k] === DEFAULT_IGNORE[k]);
  if (!notes && accepted.length === 0 && defaultIgnore) return null;
  return { notes, accepted, ignore };
}

export function normalizeAnswer(text, ignore = DEFAULT_IGNORE) {
  let t = String(text ?? "");
  if (ignore.accents) t = t.normalize("NFD").replace(/\p{M}/gu, "");
  if (ignore.case) t = t.toLocaleLowerCase();
  if (ignore.punctuation) t = t.replace(/[\p{P}\p{S}]/gu, " ");
  if (ignore.newlines) t = t.replace(/[\r\n]+/g, " ");
  if (ignore.spaces) t = t.replace(/[^\S\r\n]+/g, "");
  else t = t.replace(/[^\S\r\n]+/g, " ");
  return t.trim();
}

// Komt het antwoord overeen met de achterkant of een van de goede antwoorden?
export function matchesAccepted(answer, expected, check) {
  const ignore = { ...DEFAULT_IGNORE, ...(check?.ignore ?? {}) };
  const a = normalizeAnswer(answer, ignore);
  if (a === "") return false;
  return [expected, ...(check?.accepted ?? [])].some((x) => normalizeAnswer(x, ignore) === a);
}

// Een lang antwoord (een zin, een uitleg, een opsomming) typt niemand ooit
// letterlijk zoals het op de kaart staat. Daar hebben "goed zonder AI"-
// varianten geen zin: de AI-controle met punten doet het werk. Grens in
// woorden, na het weghalen van taaltags; dezelfde grens noemt de prompt.
export const LONG_ANSWER_WORDS = 8;

export function isLongAnswer(text) {
  const plain = String(text ?? "").replace(/\{[a-z]{2,3}:([^}]*)\}/gi, "$1");
  return plain.split(/\s+/).filter(Boolean).length > LONG_ANSWER_WORDS;
}
