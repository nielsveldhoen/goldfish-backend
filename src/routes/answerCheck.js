// AI-antwoordcontrole in een gewone reviewsessie: het getypte antwoord naast
// de achterkant van de kaart. Het oordeel is een voorstel; de gebruiker kiest
// zelf goed of fout.
//
//   POST /ai/check-answer { question, expected, answer, answer_check?, deck_id?, language?, model? }
//     → { verdict: "correct" | "wrong", feedback, matched, model, language, cost }
//
// cost: { reference_model, reference_usd, input_tokens, output_tokens, calls }
// — wat deze controle via de Claude-API met Haiku gekost zou hebben (zonder
// caching), ongeacht via welke driver hij liep. null zonder AI-call.
//
// Goed of fout, niets ertussen. `answer_check` zijn de controle-instellingen
// van de kaart (zie utils/answerCheck.js): komt het antwoord na normaliseren
// overeen met de achterkant of een van de goede antwoorden, dan is het goed
// zonder AI-call (matched: true). Anders krijgt de AI de controlepunten mee.
//
//   POST /ai/suggest-check { question, answer, deck_id?, language?, model? }
//     → { notes, accepted }
//
// Stelt controlepunten en goede varianten voor één kaart voor. Alleen een
// voorstel: de bewerker past het aan en bewaart het zelf bij de kaart.
// Entitlement: ai_authoring.
//
// De kaarttekst komt van de client (kaarten zijn lokaal-eerst en hoeven nog
// niet gesynchroniseerd te zijn). Er wordt niets opgeslagen behalve de
// verbruiksregel die elke AI-call heeft (ai_usage: tokens en kosten, geen
// inhoud). Entitlement: ai_answer_check; dagcap: die van ai_insight.
import express from "express";
import { pool } from "../db.js";
import { authMiddleware } from "../middleware/auth.js";
import { requireEntitlement } from "../middleware/entitlements.js";
import { aiLimiter } from "../middleware/limiters.js";
import { ENTITLEMENTS } from "../config/products.js";
import { AI_LIMITS, PURPOSES, isModelChoice } from "../config/ai.js";
import { canReadDeckSql } from "../utils/deckAccess.js";
import { invalidString } from "../utils/validate.js";
import { assertWithinCap } from "../utils/aiUsage.js";
import { TASKS, buildInput } from "../ai/prompts.js";
import { completeInLanguage } from "../ai/inLanguage.js";
import { languageRule, resolveLanguage } from "../ai/language.js";
import {
  ANSWER_CHECK_LIMITS, cleanAnswerCheck, invalidAnswerCheck, matchesAccepted,
} from "../utils/answerCheck.js";
import { requireAi, sendAiError } from "./ai.js";
import { apiCostUsd } from "../config/aiPricing.js";

// Het model waartegen de kosten per antwoord getoond worden: "wat had dit
// gekost via de Claude-API met Haiku", ook als de call via claude-cli of
// een ander model liep.
const COST_REFERENCE_MODEL = "claude-haiku-5-5";

function costOf(result) {
  const u = result.usage || {};
  return {
    reference_model: COST_REFERENCE_MODEL,
    reference_usd: apiCostUsd(COST_REFERENCE_MODEL, u),
    input_tokens: (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0),
    output_tokens: u.output || 0,
    calls: result.calls ?? 1,
  };
}

const router = express.Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERDICTS = ["correct", "wrong"];

// Taal: die waarin het deck geleerd wordt (deckinstelling), anders die van
// de app.
async function languageFor({ deckId, userId, appLanguage }) {
  let deckLanguage = null;
  if (deckId) {
    const { rows } = await pool.query(
      `SELECT d.language FROM decks d
       WHERE d.id = $1 AND d.deleted_at IS NULL AND ${canReadDeckSql("d", "$2")}`,
      [deckId, userId]
    );
    deckLanguage = rows[0]?.language ?? null;
  }
  return resolveLanguage({ explicit: [deckLanguage], appLanguage });
}

function invalidCommon({ deck_id, model }) {
  if (deck_id !== undefined && deck_id !== null
      && (typeof deck_id !== "string" || !UUID_RE.test(deck_id))) {
    return "deck_id must be a deck id";
  }
  if (model !== undefined && model !== null && !isModelChoice(model)) return "Unknown model";
  return null;
}

router.post(
  "/check-answer",
  authMiddleware,
  requireAi,
  requireEntitlement(ENTITLEMENTS.AI_ANSWER_CHECK),
  aiLimiter,
  async (req, res) => {
    const { question, expected, answer, answer_check, deck_id, language, model } = req.body ?? {};
    const max = AI_LIMITS.ANSWER_CHECK_FIELD_MAX;
    for (const [value, name] of [[question, "question"], [expected, "expected"], [answer, "answer"]]) {
      const invalid = invalidString(value, name, max, { required: true });
      if (invalid) return res.status(400).json({ error: invalid });
    }
    const invalid = invalidAnswerCheck(answer_check) ?? invalidCommon(req.body ?? {});
    if (invalid) {
      return res.status(400).json(invalid === "Unknown model"
        ? { error: invalid, code: "model_not_allowed" } : { error: invalid });
    }
    const rules = cleanAnswerCheck(answer_check);

    try {
      // Leeg antwoord: fout, zonder AI. Goed volgens de kaart zelf (na
      // normaliseren): goed, zonder AI.
      if (answer.trim() === "") {
        return res.json({ verdict: "wrong", feedback: "", matched: false, model: null, language: null, cost: null });
      }
      if (matchesAccepted(answer, expected, rules)) {
        return res.json({ verdict: "correct", feedback: "", matched: true, model: null, language: null, cost: null });
      }

      const lang = await languageFor({
        deckId: deck_id, userId: req.user.id, appLanguage: language,
      });
      await assertWithinCap(req.user.id, PURPOSES.ANSWER_CHECK);
      const result = await completeInLanguage({
        purpose: PURPOSES.ANSWER_CHECK,
        system: TASKS.answer_check.system,
        input: buildInput("answer_check", {
          question, expected, answer,
          ...(rules?.notes ? { check_points: rules.notes } : {}),
        }, "", languageRule("feedback", lang)),
        schema: TASKS.answer_check.schema,
        userId: req.user.id,
        model: model ?? null,
      }, lang, (j) => j?.feedback ?? "");

      const verdict = VERDICTS.includes(result.json?.verdict) ? result.json.verdict : null;
      if (!verdict) {
        return res.status(502).json({ error: "AI returned no verdict", code: "ai_bad_output" });
      }
      const feedback = typeof result.json.feedback === "string" ? result.json.feedback.slice(0, 1000) : "";
      res.json({ verdict, feedback, matched: false, model: result.model, language: lang, cost: costOf(result) });
    } catch (err) {
      sendAiError(res, err);
    }
  }
);

router.post(
  "/suggest-check",
  authMiddleware,
  requireAi,
  requireEntitlement(ENTITLEMENTS.AI_AUTHORING),
  aiLimiter,
  async (req, res) => {
    const { question, answer, deck_id, language, model } = req.body ?? {};
    const max = AI_LIMITS.ANSWER_CHECK_FIELD_MAX;
    for (const [value, name] of [[question, "question"], [answer, "answer"]]) {
      const invalid = invalidString(value, name, max, { required: true });
      if (invalid) return res.status(400).json({ error: invalid });
      if (value.trim() === "") return res.status(400).json({ error: `${name} is required` });
    }
    const invalid = invalidCommon(req.body ?? {});
    if (invalid) {
      return res.status(400).json(invalid === "Unknown model"
        ? { error: invalid, code: "model_not_allowed" } : { error: invalid });
    }

    try {
      const lang = await languageFor({
        deckId: deck_id, userId: req.user.id, appLanguage: language,
      });
      await assertWithinCap(req.user.id, PURPOSES.CHECK_SUGGEST);
      const result = await completeInLanguage({
        purpose: PURPOSES.CHECK_SUGGEST,
        system: TASKS.check_suggest.system,
        input: buildInput("check_suggest", { question, answer }, "",
          languageRule("checkNotes", lang)),
        schema: TASKS.check_suggest.schema,
        userId: req.user.id,
        model: model ?? null,
      }, lang, (j) => j?.notes ?? "");

      const notes = typeof result.json?.notes === "string"
        ? result.json.notes.slice(0, ANSWER_CHECK_LIMITS.NOTES_MAX) : "";
      const accepted = (Array.isArray(result.json?.accepted) ? result.json.accepted : [])
        .filter((a) => typeof a === "string" && a.trim() !== "")
        .map((a) => a.trim().slice(0, ANSWER_CHECK_LIMITS.ACCEPTED_ITEM_MAX))
        // De eigen achterkant hoeft er niet nog eens in.
        .filter((a) => !matchesAccepted(a, answer, null))
        .slice(0, ANSWER_CHECK_LIMITS.ACCEPTED_MAX);
      res.json({ notes, accepted, model: result.model, language: lang, cost: costOf(result) });
    } catch (err) {
      sendAiError(res, err);
    }
  }
);

export default router;
