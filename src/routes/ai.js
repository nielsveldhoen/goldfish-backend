// AI-functies (AI_PLAN.md §2–§4): verbruik, jobs en voorstellen.
//
//   GET  /ai/usage?since=                       verbruik + dagcap (iedereen)
//   POST /ai/jobs                               start een job → 202 { job }
//   GET  /ai/jobs?deck_id=                      recente jobs van een deck
//   GET  /ai/jobs/:id                           status + tellers
//   GET  /ai/jobs/:id/proposals                 de voorstellen
//   POST /ai/jobs/:id/accept-all { keep_scores }
//   POST /ai/jobs/:id/reject-all
//   POST /ai/proposals/:id/accept { keep_scores, payload? }
//   POST /ai/proposals/:id/reject
//
// AI doet nooit zelf een mutatie: een job levert rijen in ai_proposals, pas
// `accept` voert uit. Alles is online-only (geen write-queue).
//
// Rechten: een job starten = bewerkrecht op het deck + entitlement
// ai_authoring; het verbruik komt op naam van wie de job start. Voorstellen
// bekijken en beslissen = bewerkrecht op het deck (ook zonder entitlement:
// een voorstel accepteren kost geen AI-call).
import express from "express";
import { pool } from "../db.js";
import { authMiddleware } from "../middleware/auth.js";
import { requireEntitlement } from "../middleware/entitlements.js";
import { aiLimiter } from "../middleware/limiters.js";
import { ENTITLEMENTS } from "../config/products.js";
import { AI_LIMITS, PURPOSES, aiEnabled, aiIsLocal, aiProviderName, modelFor, modelChoices, isModelChoice } from "../config/ai.js";
import { PRICING_DATE, pricingFor } from "../config/aiPricing.js";
import { canReadDeckSql, canEditDeckSql } from "../utils/deckAccess.js";
import { invalidString, invalidBoolean } from "../utils/validate.js";
import { AiError } from "../utils/aiProvider.js";
import { capStatus, usageSummary, assertWithinCap } from "../utils/aiUsage.js";
import { JOB_COLUMNS, enqueueJob, fetchJob } from "../ai/jobs.js";
import { acceptProposal, rejectProposal, ProposalError } from "../ai/proposals.js";
import { normalizeLanguage } from "../ai/language.js";

const router = express.Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Gelijktijdig actieve jobs (queued + running) per gebruiker.
const MAX_ACTIVE_JOBS_PER_USER = 2;

const KINDS = ["edit", "generate", "split", "merge", "dependencies", "knowledge"];
// Soorten die op een selectie kaarten werken.
const NEEDS_CARDS = new Set(["edit", "split", "merge", "dependencies"]);
// Soorten die niet zonder opdracht kunnen.
const NEEDS_PROMPT = new Set(["edit", "generate"]);

// Eenduidige foutvorm voor alles wat uit de AI-laag komt.
export function sendAiError(res, err) {
  if (err instanceof AiError) {
    return res.status(err.status).json({ error: err.message, code: err.code });
  }
  if (err instanceof ProposalError) {
    return res.status(err.status).json({ error: err.message, code: err.code });
  }
  console.error(err);
  return res.status(500).json({ error: "Server error" });
}

// 503 als er geen aanbieder is ingesteld: de client verbergt dan de knoppen.
export function requireAi(req, res, next) {
  if (!aiEnabled()) {
    return res.status(503).json({ error: "AI is not available on this server", code: "ai_unavailable" });
  }
  next();
}

// Toegang tot een deck: { can_read, can_edit } of null als het niet bestaat.
async function deckAccess(deckId, userId) {
  const { rows } = await pool.query(
    `SELECT ${canReadDeckSql("d", "$2")} AS can_read,
            ${canEditDeckSql("d", "$2")} AS can_edit
     FROM decks d WHERE d.id = $1 AND d.deleted_at IS NULL`,
    [deckId, userId]
  );
  return rows[0] ?? null;
}

// 404 zonder leestoegang (het deck bestaat dan niet voor jou), 403 zonder
// bewerkrecht. Geeft true als de aanvrager mag bewerken.
async function assertCanEdit(res, deckId, userId) {
  const access = await deckAccess(deckId, userId);
  if (!access || !access.can_read) {
    res.status(404).json({ error: "Deck not found" });
    return false;
  }
  if (!access.can_edit) {
    res.status(403).json({ error: "Not allowed" });
    return false;
  }
  return true;
}


// ========================
// VERBRUIK
// ========================
router.get("/usage", authMiddleware, async (req, res) => {
  // Default: de laatste 30 dagen.
  let since = new Date(Date.now() - 30 * 864e5);
  if (req.query.since !== undefined && req.query.since !== "") {
    since = new Date(req.query.since);
    if (Number.isNaN(since.getTime())) {
      return res.status(400).json({ error: "Invalid since format — use ISO 8601" });
    }
  }

  try {
    const [summary, authoring, insight] = await Promise.all([
      usageSummary(req.user.id, since),
      capStatus(req.user.id, ENTITLEMENTS.AI_AUTHORING),
      capStatus(req.user.id, ENTITLEMENTS.AI_INSIGHT),
    ]);
    res.json({
      enabled: aiEnabled(),
      provider: aiProviderName() || null,
      // local = via het eigen abonnement: niets wordt afgerekend, de
      // schaduwkosten laten zien wat het via de API gekost zou hebben.
      local: aiIsLocal(),
      pricing_date: PRICING_DATE,
      models: Object.fromEntries(Object.values(PURPOSES).map((p) => [p, modelFor(p)])),
      // Wat de gebruiker per opdracht mag kiezen, met de prijs per miljoen
      // tokens (null = onbekend), zodat de app het verschil kan tonen.
      model_choices: modelChoices().map((id) => {
        const p = pricingFor(id);
        return {
          id,
          input_usd_per_mtok: p ? p.input : null,
          output_usd_per_mtok: p ? p.output : null,
        };
      }),
      since: since.toISOString(),
      ...summary,
      caps: [authoring, insight],
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});


// ========================
// JOB STARTEN
// ========================
router.post(
  "/jobs",
  authMiddleware,
  requireAi,
  requireEntitlement(ENTITLEMENTS.AI_AUTHORING),
  aiLimiter,
  async (req, res) => {
    const { deck_id, kind, prompt, card_ids, source_deck_id, model, language, rebuild } = req.body ?? {};

    if (typeof deck_id !== "string" || !UUID_RE.test(deck_id)) {
      return res.status(404).json({ error: "Deck not found" });
    }
    if (!KINDS.includes(kind)) {
      return res.status(400).json({ error: `kind must be one of: ${KINDS.join(", ")}` });
    }

    const promptError = invalidString(prompt, "prompt", AI_LIMITS.PROMPT_MAX, {
      required: NEEDS_PROMPT.has(kind),
    });
    if (promptError) return res.status(400).json({ error: promptError });
    if (NEEDS_PROMPT.has(kind) && prompt.trim() === "") {
      return res.status(400).json({ error: "prompt is required" });
    }

    let ids = [];
    if (NEEDS_CARDS.has(kind)) {
      if (!Array.isArray(card_ids) || card_ids.length === 0) {
        return res.status(400).json({ error: "card_ids is required" });
      }
      if (card_ids.some((id) => typeof id !== "string" || !UUID_RE.test(id))) {
        return res.status(400).json({ error: "card_ids must be an array of card ids" });
      }
      ids = [...new Set(card_ids.map((id) => id.toLowerCase()))];
      const max = kind === "merge" ? AI_LIMITS.MAX_MERGE_CARDS : AI_LIMITS.MAX_JOB_CARDS;
      if (ids.length > max) {
        return res.status(400).json({ error: `Too many cards (max ${max})`, code: "too_many_cards", max });
      }
      if (kind === "merge" && ids.length < 2) {
        return res.status(400).json({ error: "Merging needs at least two cards" });
      }
    }

    // Een gekozen model moet in de lijst staan; leeg = de standaard per doel.
    if (model !== undefined && model !== null && !isModelChoice(model)) {
      return res.status(400).json({ error: "Unknown model", code: "model_not_allowed" });
    }

    // Afhankelijkheden blijven binnen het deck: een ander brondeck kan niet.
    if (source_deck_id !== undefined && source_deck_id !== null
        && String(source_deck_id).toLowerCase() !== deck_id.toLowerCase()) {
      return res.status(400).json({ error: "Dependencies stay within one deck", code: "dependency_other_deck" });
    }

    try {
      if (!(await assertCanEdit(res, deck_id, req.user.id))) return;

      // De voorwaarden mogen uit een ander deck komen, mits leesbaar.
      if (ids.length > 0) {
        const found = await pool.query(
          `SELECT COUNT(*)::int AS n FROM cards
           WHERE id = ANY($1::uuid[]) AND deck_id = $2 AND deleted_at IS NULL`,
          [ids, deck_id]
        );
        if (found.rows[0].n !== ids.length) {
          return res.status(400).json({ error: "card_ids contains cards that are not in this deck" });
        }
      }

      // Cap vóór het aanmaken: een job die meteen zou stranden hoeft er niet
      // te komen. (De runner controleert opnieuw vóór elke call.)
      await assertWithinCap(req.user.id, PURPOSES.EDIT);

      // Kennistekst helemaal opnieuw (bijv. in een nieuw formaat) in plaats
      // van alleen bij te werken: het ijkpunt los, dan maakt de runner hem uit
      // alle kaarten. Tot het voorstel is geaccepteerd telt de tekst als
      // verouderd.
      if (kind === "knowledge" && rebuild === true) {
        await pool.query(
          `UPDATE deck_knowledge SET based_on_cards_at = NULL WHERE deck_id = $1`,
          [deck_id]
        );
      }

      // Hooguit MAX_ACTIVE_JOBS_PER_USER jobs tegelijk per gebruiker: de
      // wachtrij is gedeeld (JOB_CONCURRENCY voor de hele server), dus zonder
      // deze grens kan één account iedereen laten wachten. Telling en insert
      // onder een advisory lock per gebruiker, zodat parallelle requests niet
      // allebei "nog ruimte" zien.
      const client = await pool.connect();
      let jobId;
      try {
        await client.query("BEGIN");
        await client.query(`SELECT pg_advisory_xact_lock(hashtext('ai_jobs:' || $1))`, [req.user.id]);
        const active = await client.query(
          `SELECT COUNT(*)::int AS n FROM ai_jobs
           WHERE user_id = $1 AND status IN ('queued', 'running')`,
          [req.user.id]
        );
        if (active.rows[0].n >= MAX_ACTIVE_JOBS_PER_USER) {
          await client.query("ROLLBACK");
          return res.status(429).json({
            error: "Too many AI jobs in progress",
            code: "ai_jobs_busy",
            max: MAX_ACTIVE_JOBS_PER_USER,
          });
        }
        const { rows } = await client.query(
          `INSERT INTO ai_jobs (user_id, deck_id, kind, prompt, card_ids, source_deck_id, model, language)
           VALUES ($1, $2, $3, $4, $5::uuid[], $6, $7, $8) RETURNING id`,
          // language: de taal van de app, alleen als terugval (zie language.js).
          [req.user.id, deck_id, kind, prompt ?? "", ids, null, model ?? null, normalizeLanguage(language)]
        );
        await client.query("COMMIT");
        jobId = rows[0].id;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
      const job = await fetchJob(jobId);
      enqueueJob(job.id);
      res.status(202).json({ job });
    } catch (err) {
      sendAiError(res, err);
    }
  }
);


// ========================
// JOBS LEZEN
// ========================
router.get("/jobs", authMiddleware, async (req, res) => {
  const { deck_id } = req.query;
  if (typeof deck_id !== "string" || !UUID_RE.test(deck_id)) return res.json({ jobs: [] });

  try {
    const access = await deckAccess(deck_id, req.user.id);
    if (!access || !access.can_edit) return res.json({ jobs: [] });

    const { rows } = await pool.query(
      `SELECT ${JOB_COLUMNS} FROM ai_jobs j
       WHERE j.deck_id = $1 ORDER BY j.created_at DESC LIMIT 30`,
      [deck_id]
    );
    res.json({ jobs: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

// Laadt een job en controleert bewerkrecht op zijn deck. Antwoordt zelf bij
// een fout en geeft dan null.
async function loadJob(req, res) {
  const { id } = req.params;
  if (!UUID_RE.test(id)) {
    res.status(404).json({ error: "Job not found" });
    return null;
  }
  const job = await fetchJob(id);
  if (!job) {
    res.status(404).json({ error: "Job not found" });
    return null;
  }
  const access = await deckAccess(job.deck_id, req.user.id);
  if (!access || !access.can_edit) {
    // Geen bewerkrecht (meer): de job bestaat niet voor jou.
    res.status(404).json({ error: "Job not found" });
    return null;
  }
  return job;
}

router.get("/jobs/:id", authMiddleware, async (req, res) => {
  try {
    const job = await loadJob(req, res);
    if (job) res.json({ job });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

router.get("/jobs/:id/proposals", authMiddleware, async (req, res) => {
  try {
    const job = await loadJob(req, res);
    if (!job) return;
    const { rows } = await pool.query(
      `SELECT id, job_id, deck_id, kind, source_card_ids, payload, status,
              keep_scores, decided_at, created_at
       FROM ai_proposals WHERE job_id = $1 ORDER BY position, created_at`,
      [job.id]
    );
    res.json({ job, proposals: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});


// ========================
// VOORSTELLEN BESLISSEN
// ========================
async function loadProposalDeck(req, res) {
  const { id } = req.params;
  if (!UUID_RE.test(id)) {
    res.status(404).json({ error: "Proposal not found" });
    return null;
  }
  const { rows } = await pool.query(`SELECT id, deck_id FROM ai_proposals WHERE id = $1`, [id]);
  if (rows.length === 0) {
    res.status(404).json({ error: "Proposal not found" });
    return null;
  }
  const access = await deckAccess(rows[0].deck_id, req.user.id);
  if (!access || !access.can_edit) {
    res.status(404).json({ error: "Proposal not found" });
    return null;
  }
  return rows[0];
}

router.post("/proposals/:id/accept", authMiddleware, async (req, res) => {
  const { keep_scores, payload } = req.body ?? {};
  const invalid = invalidBoolean(keep_scores, "keep_scores");
  if (invalid) return res.status(400).json({ error: invalid });

  try {
    const proposal = await loadProposalDeck(req, res);
    if (!proposal) return;
    const result = await acceptProposal(proposal.id, req.user.id, {
      keepScores: keep_scores ?? true,
      payload,
    });
    res.json(result);
  } catch (err) {
    sendAiError(res, err);
  }
});

router.post("/proposals/:id/reject", authMiddleware, async (req, res) => {
  try {
    const proposal = await loadProposalDeck(req, res);
    if (!proposal) return;
    const rejected = await rejectProposal(proposal.id, req.user.id);
    if (!rejected) {
      return res.status(409).json({ error: "Proposal is already decided", code: "proposal_not_pending" });
    }
    res.json({ proposal_id: proposal.id, status: "rejected" });
  } catch (err) {
    sendAiError(res, err);
  }
});

// Alles in één keer. Elk voorstel in zijn eigen transactie: één verouderd
// voorstel houdt de rest niet tegen.
router.post("/jobs/:id/accept-all", authMiddleware, async (req, res) => {
  const { keep_scores } = req.body ?? {};
  const invalid = invalidBoolean(keep_scores, "keep_scores");
  if (invalid) return res.status(400).json({ error: invalid });

  try {
    const job = await loadJob(req, res);
    if (!job) return;

    const pending = await pool.query(
      `SELECT id FROM ai_proposals WHERE job_id = $1 AND status = 'pending'
       ORDER BY position, created_at`,
      [job.id]
    );

    const cards = new Map();
    const deletedIds = new Set();
    let accepted = 0;
    let stale = 0;
    let failed = 0;
    let knowledgeUpdated = false;

    for (const row of pending.rows) {
      try {
        const r = await acceptProposal(row.id, req.user.id, { keepScores: keep_scores ?? true });
        accepted++;
        for (const c of r.cards) cards.set(c.id, c);
        for (const id of r.deleted_card_ids) deletedIds.add(id);
        knowledgeUpdated ||= r.knowledge_updated;
      } catch (err) {
        if (err instanceof ProposalError && err.code === "proposal_stale") stale++;
        else if (err instanceof ProposalError && err.code === "proposal_not_pending") continue;
        else {
          failed++;
          console.error("[ai] accept-all: voorstel mislukt:", err);
        }
      }
    }

    // Een kaart die door een later voorstel alweer verdween hoort niet in de
    // lijst met levende kaarten.
    for (const id of deletedIds) cards.delete(id);

    res.json({
      accepted, stale, failed,
      cards: [...cards.values()],
      deleted_card_ids: [...deletedIds],
      knowledge_updated: knowledgeUpdated,
      job: await fetchJob(job.id),
    });
  } catch (err) {
    sendAiError(res, err);
  }
});

router.post("/jobs/:id/reject-all", authMiddleware, async (req, res) => {
  try {
    const job = await loadJob(req, res);
    if (!job) return;
    const { rowCount } = await pool.query(
      `UPDATE ai_proposals SET status = 'rejected', decided_by = $2, decided_at = NOW()
       WHERE job_id = $1 AND status = 'pending'`,
      [job.id, req.user.id]
    );
    res.json({ rejected: rowCount, job: await fetchJob(job.id) });
  } catch (err) {
    sendAiError(res, err);
  }
});

export default router;
