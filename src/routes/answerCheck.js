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
//   POST /ai/check-answer/chat { question, expected, answer, verdict, feedback?,
//                               answer_check?, messages, deck_id, language?, model? }
//     → { reply, model, language, cost }
//
// Doorpraten over een gecontroleerd antwoord ("waarom is dit fout?"). Het
// gesprek wordt niet bewaard: de client stuurt het tot nu toe mee (oud →
// nieuw, het laatste bericht is van de leerling). Zelfde entitlement, dagcap
// en leesrecht op het deck als de controle zelf.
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
import { TASKS, buildInput, answerCheckSchema } from "../ai/prompts.js";
import { complete } from "../utils/aiProvider.js";
import { aiLanguage, languageRule } from "../ai/language.js";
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

// Taal: die waarin het deck geleerd wordt (deckinstelling); heeft het deck
// er geen, die van de app (appLanguage). null als het deck niet bestaat of
// niet leesbaar is.
async function languageFor({ deckId, userId, appLanguage }) {
  const { rows } = await pool.query(
    `SELECT d.language FROM decks d
     WHERE d.id = $1 AND d.deleted_at IS NULL AND ${canReadDeckSql("d", "$2")}`,
    [deckId, userId]
  );
  return rows[0] ? aiLanguage([rows[0].language], appLanguage) : null;
}

function invalidCommon({ deck_id, model }) {
  if (typeof deck_id !== "string" || !UUID_RE.test(deck_id)) {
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
    const { question, expected, answer, answer_check, deck_id, model, language } = req.body ?? {};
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

      const lang = await languageFor({ deckId: deck_id, userId: req.user.id, appLanguage: language });
      if (!lang) return res.status(404).json({ error: "Deck not found" });
      await assertWithinCap(req.user.id, PURPOSES.ANSWER_CHECK);
      const result = await complete({
        purpose: PURPOSES.ANSWER_CHECK,
        system: TASKS.answer_check.system,
        input: buildInput("answer_check", {
          question, expected, answer,
          ...(rules?.notes ? { check_points: rules.notes } : {}),
        }, "", languageRule("feedback", lang)),
        schema: answerCheckSchema(lang),
        userId: req.user.id,
        model: model ?? null,
      });

      const verdict = VERDICTS.includes(result.json?.verdict) ? result.json.verdict : null;
      if (!verdict) {
        return res.status(502).json({ error: "AI returned no verdict", code: "ai_bad_output" });
      }
      const feedback = typeof result.json.feedback === "string"
        ? result.json.feedback.slice(0, 1000) : "";
      res.json({ verdict, feedback, matched: false, model: result.model, language: lang, cost: costOf(result) });
    } catch (err) {
      sendAiError(res, err);
    }
  }
);

// Doorpraten: het gesprek tot nu toe, oud → nieuw; het laatste bericht is
// van de leerling.
const CHAT_ROLES = new Set(["learner", "tutor"]);

function invalidChat(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return "messages is required";
  if (messages.length > AI_LIMITS.ANSWER_CHAT_MAX_MESSAGES) {
    return `messages may hold at most ${AI_LIMITS.ANSWER_CHAT_MAX_MESSAGES} items`;
  }
  for (const m of messages) {
    if (!m || typeof m !== "object" || !CHAT_ROLES.has(m.role)) {
      return "each message needs a role (learner or tutor)";
    }
    const invalid = invalidString(m.text, "text", AI_LIMITS.ANSWER_CHAT_MESSAGE_MAX, { required: true });
    if (invalid) return invalid;
  }
  const last = messages[messages.length - 1];
  if (last.role !== "learner" || last.text.trim() === "") {
    return "the last message must be a non-empty learner message";
  }
  return null;
}

router.post(
  "/check-answer/chat",
  authMiddleware,
  requireAi,
  requireEntitlement(ENTITLEMENTS.AI_ANSWER_CHECK),
  aiLimiter,
  async (req, res) => {
    const {
      question, expected, answer, verdict, feedback, answer_check, messages, deck_id, model, language,
    } = req.body ?? {};
    const max = AI_LIMITS.ANSWER_CHECK_FIELD_MAX;
    for (const [value, name] of [[question, "question"], [expected, "expected"], [answer, "answer"]]) {
      const invalid = invalidString(value, name, max, { required: true });
      if (invalid) return res.status(400).json({ error: invalid });
    }
    if (!VERDICTS.includes(verdict)) {
      return res.status(400).json({ error: "verdict must be correct or wrong" });
    }
    const invalid = invalidString(feedback, "feedback", max)
      ?? invalidChat(messages)
      ?? invalidAnswerCheck(answer_check)
      ?? invalidCommon(req.body ?? {});
    if (invalid) {
      return res.status(400).json(invalid === "Unknown model"
        ? { error: invalid, code: "model_not_allowed" } : { error: invalid });
    }
    const rules = cleanAnswerCheck(answer_check);

    try {
      const lang = await languageFor({ deckId: deck_id, userId: req.user.id, appLanguage: language });
      if (!lang) return res.status(404).json({ error: "Deck not found" });
      await assertWithinCap(req.user.id, PURPOSES.ANSWER_CHAT);
      const result = await complete({
        purpose: PURPOSES.ANSWER_CHAT,
        system: TASKS.answer_chat.system,
        input: buildInput("answer_chat", {
          question, expected, answer, verdict,
          feedback: feedback ?? "",
          ...(rules?.notes ? { check_points: rules.notes } : {}),
          messages: messages.map((m) => ({ role: m.role, text: m.text })),
        }, "", languageRule("chat", lang)),
        schema: TASKS.answer_chat.schema,
        userId: req.user.id,
        model: model ?? null,
      });

      const reply = typeof result.json?.reply === "string"
        ? result.json.reply.trim().slice(0, AI_LIMITS.ANSWER_CHAT_MESSAGE_MAX) : "";
      if (!reply) return res.status(502).json({ error: "AI returned no reply", code: "ai_bad_output" });
      res.json({ reply, model: result.model, language: lang, cost: costOf(result) });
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
    const { question, answer, deck_id, model, language } = req.body ?? {};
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
      const lang = await languageFor({ deckId: deck_id, userId: req.user.id, appLanguage: language });
      if (!lang) return res.status(404).json({ error: "Deck not found" });
      await assertWithinCap(req.user.id, PURPOSES.CHECK_SUGGEST);
      const result = await complete({
        purpose: PURPOSES.CHECK_SUGGEST,
        system: TASKS.check_suggest.system,
        input: buildInput("check_suggest", { question, answer }, "",
          languageRule("checkNotes", lang)),
        schema: TASKS.check_suggest.schema,
        userId: req.user.id,
        model: model ?? null,
      });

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
