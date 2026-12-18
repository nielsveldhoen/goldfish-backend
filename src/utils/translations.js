// Vertalingen van decks (TRANSLATIONS_PLAN.md, migratie 056): gedeelde
// stukjes voor de routes (routes/translations.js), de job (ai/jobs.js) en de
// AI-routes die de taal van de gebruiker nodig hebben.
import { modelFor, PURPOSES, AI_LIMITS } from "../config/ai.js";
import { pricingFor } from "../config/aiPricing.js";
import { TASKS } from "../ai/prompts.js";
import { LIMITS } from "./validate.js";
import { ANSWER_CHECK_LIMITS } from "./answerCheck.js";
import { parseCardText } from "./cardText.js";

/** Bron van een kaartvertaling: AI, AI nagekeken door een schrijver, of door een schrijver zelf. */
export const TRANSLATION_SOURCES = ["ai", "reviewed", "human"];

/**
 * SQL: de taal waarin [userParam] deck [alias] oefent — zijn keuze, of de
 * brontaal. Voor de AI-routes (uitleg en beoordeling in die taal).
 */
export function deckLanguageSql(alias, userParam) {
  return `COALESCE((SELECT ch.language FROM deck_language_choice ch
                     WHERE ch.deck_id = ${alias}.id AND ch.user_id = ${userParam}
                       AND ${alias}.translations ? ch.language),
                   ${alias}.language)`;
}

const str = (v, max) => typeof v === "string" && v.trim() !== "" && v.length <= max && !v.includes("\u0000");

/**
 * Een kaartvertaling (van de AI of van een schrijver) schoon maken:
 * { question, answer, accepted?, notes? } of null als hij onbruikbaar is.
 */
export function cleanCardTranslation(raw, answer) {
  if (!raw || typeof raw !== "object") return null;
  if (!str(raw.question, LIMITS.QUESTION_MAX) || !str(raw.answer, LIMITS.ANSWER_MAX)) return null;
  const out = { question: raw.question.trim(), answer: raw.answer.trim() };
  const accepted = [...new Set((Array.isArray(raw.accepted) ? raw.accepted : [])
    .filter((a) => str(a, ANSWER_CHECK_LIMITS.ACCEPTED_ITEM_MAX))
    .map((a) => a.trim())
    .filter((a) => a !== (answer ?? out.answer)))]
    .slice(0, ANSWER_CHECK_LIMITS.ACCEPTED_MAX);
  if (accepted.length) out.accepted = accepted;
  if (str(raw.notes, ANSWER_CHECK_LIMITS.NOTES_MAX)) out.notes = raw.notes.trim();
  return out;
}

const baseLang = (l) => (typeof l === "string" ? l.split("-")[0].toLowerCase() : null);

/**
 * Welke kant van een kaart in een andere taal dan de brontaal staat en dus
 * letterlijk blijft (besluit Niels 2026-12-11): de vraagtaal van de kaart,
 * en de antwoordtalen van kaart of deck (spraakinstellingen). Een
 * Nederlands–Servisch deck met leertaal nl: het Servische antwoord blijft.
 */
export function keptSides(card, deckSpeech, source) {
  const own = card.speech ?? {};
  const q = own.question_language ?? null;
  const a = own.answer_languages ?? deckSpeech?.answer_languages ?? null;
  return {
    question: q != null && baseLang(q) !== source,
    answer: Array.isArray(a) && a.length > 0 && !a.some((l) => baseLang(l) === source),
  };
}

/** De taaltags van [text] in een andere taal dan [source], als "lang:tekst". */
function foreignTags(text, source) {
  const { segments } = parseCardText(text ?? "");
  return (segments ?? [])
    .filter((s) => s.lang && baseLang(s.lang) !== source)
    .map((s) => `${s.lang.toLowerCase()}:${s.text}`)
    .sort();
}

/** Staan alle taaltags (andere taal dan de bron) van [src] ongewijzigd in [out]? */
export function keepsForeignTags(src, out, source) {
  const a = foreignTags(src, source);
  if (a.length === 0) return true;
  const b = foreignTags(out, source);
  return a.length === b.length && a.every((t, i) => t === b[i]);
}

// Wat een kaart aan de AI meegeeft (ook de basis van de kostenschatting).
export function cardForPrompt(card, ref, deckSpeech, source) {
  const own = card.speech ?? {};
  const check = card.answer_check ?? {};
  const keep = keptSides(card, deckSpeech, source);
  return {
    ref,
    question: card.question,
    answer: card.answer,
    accepted: Array.isArray(check.accepted) ? check.accepted : [],
    notes: typeof check.notes === "string" ? check.notes : "",
    question_language: own.question_language ?? null,
    answer_languages: own.answer_languages ?? deckSpeech?.answer_languages ?? null,
    ...(keep.question ? { keep_question: true } : {}),
    ...(keep.answer ? { keep_answer: true } : {}),
  };
}

/** Hoeft deze kaart niet naar de AI: beide kanten blijven en er zijn geen controlepunten. */
export function needsNoAi(card, deckSpeech, source) {
  const keep = keptSides(card, deckSpeech, source);
  const notes = card.answer_check?.notes;
  return keep.question && keep.answer && !(typeof notes === "string" && notes.trim());
}

/**
 * Geschatte kosten (USD) om [cards] naar [languageCount] talen te vertalen,
 * inclusief de decktekst per taal. Ruim: uitvoer ≈ 1,3 × invoer.
 */
export function estimateTranslationUsd(cards, languageCount, { withDeck = true, deckSpeech = null, source = null } = {}) {
  const p = pricingFor(modelFor(PURPOSES.TRANSLATE));
  if (!p || languageCount === 0) return 0;
  const sent = cards.filter((c) => !needsNoAi(c, deckSpeech, source));
  const system = TASKS.translate.system.length;
  const calls = sent.length === 0 ? 0 : Math.ceil(sent.length / AI_LIMITS.TRANSLATE_CHUNK_CARDS);
  const dataChars = sent.reduce((n, c, i) => n + JSON.stringify(cardForPrompt(c, `k${i + 1}`, deckSpeech, source)).length, 0);
  const inputTokens = (calls * system + dataChars) / 3 + (withDeck ? TASKS.translate_deck.system.length / 3 + 300 : 0);
  const outputTokens = (dataChars / 3) * 1.3 + (withDeck ? 300 : 0);
  const perLanguage = (inputTokens * p.input + outputTokens * p.output) / 1_000_000;
  return Math.round(perLanguage * languageCount * 1e6) / 1e6;
}

/**
 * Een vertaling schrijven tikt cards.updated_at (voor de sync), maar de
 * kennistekst gaat over de brontekst. Was die tekst vóór [fn] actueel, dan
 * schuift zijn ijkpunt mee, zodat hij niet onterecht verouderd lijkt.
 */
export async function keepKnowledgeFresh(db, deckId, fn) {
  const { rows } = await db.query(
    `SELECT k.based_on_cards_at >= COALESCE((SELECT MAX(c.updated_at) FROM cards c WHERE c.deck_id = $1),
                                           k.based_on_cards_at) AS fresh
     FROM deck_knowledge k WHERE k.deck_id = $1`,
    [deckId]
  );
  const result = await fn();
  if (rows[0]?.fresh) {
    await db.query(
      `UPDATE deck_knowledge SET based_on_cards_at =
         GREATEST(based_on_cards_at, (SELECT MAX(c.updated_at) FROM cards c WHERE c.deck_id = $1))
       WHERE deck_id = $1`,
      [deckId]
    );
  }
  return result;
}

/**
 * SQL-voorwaarde: kaart [c] doet mee voor [userParam] in deck [d] — oefent
 * hij het deck in een vertaling, dan alleen als de kaart in die taal bestaat.
 * Voor de tellers (dashboard, sync).
 */
export function cardInChosenLanguageSql(c, d, userParam) {
  return `NOT EXISTS (SELECT 1 FROM deck_language_choice ch
                       WHERE ch.deck_id = ${d}.id AND ch.user_id = ${userParam}
                         AND ch.language IS NOT NULL
                         AND ${d}.translations ? ch.language
                         AND NOT (COALESCE(${c}.translations, '{}'::jsonb) ? ch.language))`;
}

// De taalkeuze van een gebruiker vastleggen (null = brontaal). Een ontvanger
// krijgt er de tags in die taal bij (migratie 059, deck_tags_in) — behalve
// als hij zijn tags zelf koos (tags_edited). De eigenaar heeft de tags van
// het deck zelf: daar blijft tags NULL.
export async function setLanguageChoice(db, userId, deckId, language) {
  await db.query(
    `INSERT INTO deck_language_choice (user_id, deck_id, language, tags)
     SELECT $1, d.id, $3::text,
            CASE WHEN d.user_id = $1 THEN NULL ELSE deck_tags_in(d, $3::text) END
       FROM decks d WHERE d.id = $2
     ON CONFLICT (user_id, deck_id) DO UPDATE SET
       language = EXCLUDED.language,
       tags = CASE WHEN deck_language_choice.tags_edited THEN deck_language_choice.tags
                   ELSE EXCLUDED.tags END,
       updated_at = NOW()`,
    [userId, deckId, language]
  );
}

// SELECT-kolom `translations` voor kaartrijen naar de app: alleen de taal
// waarin [userParam] het deck oefent (de app bewaart niet meer), NULL als hij
// het deck in de bron oefent of de kaart in die taal niet bestaat. Zonder
// deze kolom overschreef het ophalen van een deck de vertalingen op het
// toestel met niets (gezien 11-12 bij het Servische vogeldeck).
export function studiedTranslationSql(c, userParam) {
  return `(SELECT jsonb_build_object(ch.language, ${c}.translations->ch.language)
             FROM deck_language_choice ch
            WHERE ch.deck_id = ${c}.deck_id AND ch.user_id = ${userParam}
              AND ch.language IS NOT NULL AND ${c}.translations ? ch.language)`;
}
