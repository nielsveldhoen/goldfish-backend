// Vertalingen van decks (TRANSLATIONS_PLAN.md, migratie 056): gedeelde
// stukjes voor de routes (routes/translations.js), de job (ai/jobs.js) en de
// AI-routes die de taal van de gebruiker nodig hebben.
import { modelFor, PURPOSES, AI_LIMITS } from "../config/ai.js";
import { pricingFor } from "../config/aiPricing.js";
import { TASKS } from "../ai/prompts.js";
import { LIMITS } from "./validate.js";
import { ANSWER_CHECK_LIMITS } from "./answerCheck.js";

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

// Wat een kaart aan de AI meegeeft (ook de basis van de kostenschatting).
export function cardForPrompt(card, ref, deckSpeech) {
  const own = card.speech ?? {};
  const check = card.answer_check ?? {};
  return {
    ref,
    question: card.question,
    answer: card.answer,
    accepted: Array.isArray(check.accepted) ? check.accepted : [],
    notes: typeof check.notes === "string" ? check.notes : "",
    question_language: own.question_language ?? null,
    answer_languages: own.answer_languages ?? deckSpeech?.answer_languages ?? null,
  };
}

/**
 * Geschatte kosten (USD) om [cards] naar [languageCount] talen te vertalen,
 * inclusief de decktekst per taal. Ruim: uitvoer ≈ 1,3 × invoer.
 */
export function estimateTranslationUsd(cards, languageCount, { withDeck = true } = {}) {
  const p = pricingFor(modelFor(PURPOSES.TRANSLATE));
  if (!p || languageCount === 0) return 0;
  const system = TASKS.translate.system.length;
  const calls = Math.max(1, Math.ceil(cards.length / AI_LIMITS.TRANSLATE_CHUNK_CARDS));
  const dataChars = cards.reduce((n, c, i) => n + JSON.stringify(cardForPrompt(c, `k${i + 1}`)).length, 0);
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
