// AI-functies (AI_PLAN.md §2–§4): verbruik, jobs en voorstellen.
//
//   GET  /ai/usage?since=                       verbruik + dagcap (iedereen)
//   POST /ai/jobs                               start een job → 202 { job }
//        (generate mag een foto meekrijgen: image { media_type, data };
//         die wordt nergens opgeslagen, zie ai/jobImages.js)
//   GET  /ai/jobs?deck_id=                      recente jobs van een deck
//   GET  /ai/jobs/:id                           status + tellers
//   GET  /ai/jobs/:id/proposals                 de voorstellen
//   POST /ai/jobs/:id/refine { prompt, model?, rejected_card_ids? }
//        bijsturen na edit/generate/blocks → 202 { job }: een nieuwe job op
//        dezelfde kaarten, met de vorige voorstellen als context; die worden
//        vervangen als hij klaar is. rejected_card_ids (alleen blocks): kaarten
//        waarvan je de voorgestelde plek wegklikte
//   POST /ai/jobs/:id/accept-all { keep_scores }
//   POST /ai/jobs/:id/reject-all
//   POST /ai/proposals/:id/accept { keep_scores, payload? }
//   POST /ai/proposals/:id/reject
//   POST /ai/suggest-description { deck_id, title?, tags?, description?, language?, model? }
//        voorstel voor de beschrijving van een eigen deck → { description }
//        (er wordt niets bewaard; dat doet de eigenaar bij opslaan)
//   POST /ai/suggest-tags { deck_id, title?, description?, tags?, existing_tags?, language?, model? }
//        tags voorstellen → { existing, new } (bestaande tags eerst; niets bewaard)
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
import { canReadDeckSql, canEditDeckSql, isDeckOwnerSql } from "../utils/deckAccess.js";
import { invalidString, invalidBoolean, invalidTags, LIMITS } from "../utils/validate.js";
import { AiError, complete } from "../utils/aiProvider.js";
import { TASKS, buildInput } from "../ai/prompts.js";
import { aiLanguage, languageRule } from "../ai/language.js";
import { plainCardText } from "../utils/cardText.js";
import { capStatus, usageSummary, assertWithinCap } from "../utils/aiUsage.js";
import { JOB_COLUMNS, enqueueJob, fetchJob, setRefineParent } from "../ai/jobs.js";
import { acceptProposal, rejectProposal, ProposalError } from "../ai/proposals.js";
import { normalizeLanguage } from "../ai/language.js";
import { parseImage, putJobImages } from "../ai/jobImages.js";

const router = express.Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Gelijktijdig actieve jobs (queued + running) per gebruiker.
const MAX_ACTIVE_JOBS_PER_USER = 2;

const KINDS = ["edit", "languages", "check", "generate", "split", "dependencies", "knowledge", "blocks"];
// Soorten die op een selectie kaarten werken.
const NEEDS_CARDS = new Set(["edit", "languages", "check", "split", "dependencies", "blocks"]);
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


// Maakt de job-rij aan, met hooguit MAX_ACTIVE_JOBS_PER_USER jobs tegelijk
// per gebruiker: de wachtrij is gedeeld (JOB_CONCURRENCY voor de hele
// server), dus zonder deze grens kan één account iedereen laten wachten.
// Telling en insert onder een advisory lock per gebruiker, zodat parallelle
// requests niet allebei "nog ruimte" zien. Geeft het id, of null nadat er al
// een 429 is gestuurd.
async function insertJob(res, { userId, deckId, kind, prompt, ids, model, language }) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('ai_jobs:' || $1))`, [userId]);
    const active = await client.query(
      `SELECT COUNT(*)::int AS n FROM ai_jobs
       WHERE user_id = $1 AND status IN ('queued', 'running')`,
      [userId]
    );
    if (active.rows[0].n >= MAX_ACTIVE_JOBS_PER_USER) {
      await client.query("ROLLBACK");
      res.status(429).json({
        error: "Too many AI jobs in progress",
        code: "ai_jobs_busy",
        max: MAX_ACTIVE_JOBS_PER_USER,
      });
      return null;
    }
    const { rows } = await client.query(
      `INSERT INTO ai_jobs (user_id, deck_id, kind, prompt, card_ids, source_deck_id, model, language)
       VALUES ($1, $2, $3, $4, $5::uuid[], $6, $7, $8) RETURNING id`,
      [userId, deckId, kind, prompt, ids, null, model, language]
    );
    await client.query("COMMIT");
    return rows[0].id;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// Wat bijgestuurd kan worden: de soorten met een opdracht in gewone tekst.
const REFINABLE = new Set(["edit", "generate", "blocks"]);

// Teken waarmee een bijsturing in de opdracht van de nieuwe job staat. De
// systeemprompt (prompts.js) legt het model uit wat het betekent.
export const REFINE_MARK = "↳ ";


// ========================
// JOB STARTEN
// ========================
router.post(
  "/jobs",
  authMiddleware,
  // De body pas hier: een foto maakt hem groot (zie app.js).
  express.json({ limit: "8mb" }),
  requireAi,
  requireEntitlement(ENTITLEMENTS.AI_AUTHORING),
  aiLimiter,
  async (req, res) => {
    const { deck_id, kind, prompt, card_ids, source_deck_id, model, language, rebuild, image: rawImage } = req.body ?? {};

    if (typeof deck_id !== "string" || !UUID_RE.test(deck_id)) {
      return res.status(404).json({ error: "Deck not found" });
    }
    if (!KINDS.includes(kind)) {
      return res.status(400).json({ error: `kind must be one of: ${KINDS.join(", ")}` });
    }

    // Een foto kan alleen bij nieuwe kaarten maken; dan is de foto zelf de
    // opdracht en mag de tekst leeg blijven.
    const parsed = parseImage(rawImage);
    if (parsed.error) {
      return res.status(400).json({ error: parsed.error, ...(parsed.code ? { code: parsed.code } : {}) });
    }
    const image = parsed.image;
    if (image && kind !== "generate") {
      return res.status(400).json({ error: "image is only supported for kind generate" });
    }
    const promptNeeded = NEEDS_PROMPT.has(kind) && !image;

    const promptError = invalidString(prompt, "prompt", AI_LIMITS.PROMPT_MAX, {
      required: promptNeeded,
    });
    if (promptError) return res.status(400).json({ error: promptError });
    if (promptNeeded && prompt.trim() === "") {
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
      const max = AI_LIMITS.MAX_JOB_CARDS;
      if (ids.length > max) {
        return res.status(400).json({ error: `Too many cards (max ${max})`, code: "too_many_cards", max });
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

      // Eén kennistekst-voorstel tegelijk: wacht er nog een AI-versie op
      // accepteren of afwijzen (of wordt er al een gemaakt), dan eerst die.
      // Anders vergelijk je twee voorstellen met dezelfde oude tekst.
      if (kind === "knowledge") {
        const busy = await pool.query(
          `SELECT
             EXISTS (SELECT 1 FROM ai_proposals p
                      WHERE p.deck_id = $1 AND p.kind = 'knowledge' AND p.status = 'pending') AS pending,
             EXISTS (SELECT 1 FROM ai_jobs
                      WHERE deck_id = $1 AND kind = 'knowledge' AND status IN ('queued', 'running')) AS running`,
          [deck_id]
        );
        const { pending, running } = busy.rows[0];
        if (pending || running) {
          return res.status(409).json({
            error: pending ? "A knowledge proposal is waiting" : "The knowledge text is already being made",
            code: pending ? "knowledge_proposal_pending" : "knowledge_job_running",
          });
        }
      }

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
      const jobId = await insertJob(res, {
        userId: req.user.id,
        deckId: deck_id,
        kind,
        prompt: prompt ?? "",
        ids,
        model: model ?? null,
        // De taal van de app; alleen gebruikt als het deck geen taal heeft.
        language: normalizeLanguage(language),
      });
      if (!jobId) return;
      // Alleen in het geheugen, tot de job klaar is (zie ai/jobImages.js).
      if (image) putJobImages(jobId, [image]);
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

// Bijsturen: na een edit of generate nog een opdracht geven om de voorstellen
// te verfijnen ("korter", "laat de lidwoorden staan"). Er komt een nieuwe job
// op dezelfde kaarten; het model krijgt zijn vorige voorstellen mee en de
// opdracht groeit met de bijsturing. De open voorstellen van de oude job
// worden afgewezen zodra de nieuwe klaar is (niet eerder: mislukt hij, dan
// heb je ze nog).
router.post(
  "/jobs/:id/refine",
  authMiddleware,
  requireAi,
  requireEntitlement(ENTITLEMENTS.AI_AUTHORING),
  aiLimiter,
  async (req, res) => {
    const { prompt, model, rejected_card_ids: rejected } = req.body ?? {};
    if (rejected !== undefined && (!Array.isArray(rejected)
        || rejected.length > AI_LIMITS.MAX_JOB_CARDS
        || rejected.some((id) => typeof id !== "string" || !UUID_RE.test(id)))) {
      return res.status(400).json({ error: "rejected_card_ids must be an array of card ids" });
    }
    const promptError = invalidString(prompt, "prompt", AI_LIMITS.PROMPT_MAX, { required: true });
    if (promptError) return res.status(400).json({ error: promptError });
    if (prompt.trim() === "") return res.status(400).json({ error: "prompt is required" });
    if (model !== undefined && model !== null && !isModelChoice(model)) {
      return res.status(400).json({ error: "Unknown model", code: "model_not_allowed" });
    }

    try {
      const parent = await loadJob(req, res);
      if (!parent) return;
      if (!REFINABLE.has(parent.kind)) {
        return res.status(400).json({ error: "Only edit, generate and blocks jobs can be refined", code: "not_refinable" });
      }
      if (parent.status !== "done") {
        return res.status(409).json({ error: "Job is not done yet", code: "job_not_done" });
      }

      // De kaarten: die van de vorige job, behalve wat je al accepteerde (die
      // kaart is inmiddels veranderd en hoort bij een nieuwe opdracht) en wat
      // er niet meer is.
      let ids = [];
      if (parent.kind === "edit") {
        const { rows } = await pool.query(
          `SELECT c.id FROM ai_jobs j
           CROSS JOIN LATERAL unnest(j.card_ids) WITH ORDINALITY AS t(id, ord)
           JOIN cards c ON c.id = t.id AND c.deck_id = j.deck_id AND c.deleted_at IS NULL
           WHERE j.id = $1
             AND NOT EXISTS (
               SELECT 1 FROM ai_proposals p
               WHERE p.job_id = j.id AND p.status = 'accepted' AND c.id = ANY(p.source_card_ids))
           ORDER BY t.ord`,
          [parent.id]
        );
        ids = rows.map((r) => r.id);
        if (ids.length === 0) {
          return res.status(409).json({ error: "Nothing left to refine", code: "nothing_to_refine" });
        }
      } else if (parent.kind === "blocks") {
        // Een blokindeling is één voorstel: bijsturen kan zolang dat nog
        // openstaat. Weer op dezelfde kaarten, zoals ze nu zijn.
        const { rows } = await pool.query(
          `SELECT c.id FROM ai_jobs j
           CROSS JOIN LATERAL unnest(j.card_ids) WITH ORDINALITY AS t(id, ord)
           JOIN cards c ON c.id = t.id AND c.deck_id = j.deck_id AND c.deleted_at IS NULL
           WHERE j.id = $1
             AND EXISTS (SELECT 1 FROM ai_proposals p WHERE p.job_id = j.id AND p.status = 'pending')
           ORDER BY t.ord`,
          [parent.id]
        );
        ids = rows.map((r) => r.id);
        if (ids.length === 0) {
          return res.status(409).json({ error: "Nothing left to refine", code: "nothing_to_refine" });
        }
      }

      await assertWithinCap(req.user.id, PURPOSES.EDIT);

      const lang = await pool.query(`SELECT language FROM ai_jobs WHERE id = $1`, [parent.id]);
      const fullPrompt = [parent.prompt.trim(), `${REFINE_MARK}${prompt.trim()}`]
        .filter((p) => p !== "")
        .join("\n\n")
        .slice(0, AI_LIMITS.PROMPT_MAX);
      const jobId = await insertJob(res, {
        userId: req.user.id,
        deckId: parent.deck_id,
        kind: parent.kind,
        prompt: fullPrompt,
        ids,
        model: model ?? parent.model ?? null,
        language: lang.rows[0]?.language ?? null,
      });
      if (!jobId) return;
      setRefineParent(jobId, parent.id, {
        rejectedCardIds: parent.kind === "blocks" ? (rejected ?? []).map((id) => id.toLowerCase()) : [],
      });
      const job = await fetchJob(jobId);
      enqueueJob(job.id);
      res.status(202).json({ job });
    } catch (err) {
      sendAiError(res, err);
    }
  }
);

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
    const createdIds = new Set();
    let accepted = 0;
    let stale = 0;
    let failed = 0;
    let knowledgeUpdated = false;
    let deckBlocks = null;

    for (const row of pending.rows) {
      try {
        const r = await acceptProposal(row.id, req.user.id, { keepScores: keep_scores ?? true });
        accepted++;
        for (const c of r.cards) cards.set(c.id, c);
        for (const id of r.deleted_card_ids) deletedIds.add(id);
        for (const id of r.created_card_ids) createdIds.add(id);
        knowledgeUpdated ||= r.knowledge_updated;
        if (r.deck_blocks) deckBlocks = r.deck_blocks;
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
      created_card_ids: [...createdIds],
      deck_id: job.deck_id,
      knowledge_updated: knowledgeUpdated,
      ...(deckBlocks ? { deck_blocks: deckBlocks } : {}),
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

// ========================
// BESCHRIJVING VOORSTELLEN
// ========================
// Een voorstel voor de beschrijving van een eigen deck (deckinstellingen), op
// basis van naam, tags, een steekproef van de kaarten en de kennistekst. De
// app stuurt de naam/tags/beschrijving mee zoals ze nu in het paneel staan
// (nog niet opgeslagen); ontbreken ze, dan die van het deck. Er wordt niets
// bewaard. Alleen de eigenaar: de beschrijving is deck-metadata.
const DESCRIPTION_SAMPLE_CARDS = 60;
const DESCRIPTION_CARD_CHARS = 200;
const DESCRIPTION_KNOWLEDGE_CHARS = 4000;
// De prompt vraagt om hooguit 400; dit is de harde grens voor wat terugkomt.
const DESCRIPTION_SUGGEST_MAX = 1000;

// Een gelijkmatige steekproef over het hele deck, niet alleen het begin;
// vraag en antwoord als platte tekst, ingekort.
async function cardSample(deckId) {
  const { rows } = await pool.query(
    `WITH c AS (
       SELECT question, answer, created_at, id,
              NTILE(${DESCRIPTION_SAMPLE_CARDS}) OVER (ORDER BY created_at, id) AS bucket
       FROM cards WHERE deck_id = $1 AND deleted_at IS NULL),
     r AS (
       SELECT *, ROW_NUMBER() OVER (PARTITION BY bucket ORDER BY created_at, id) AS rn FROM c)
     SELECT question, answer FROM r WHERE rn = 1 ORDER BY created_at, id`,
    [deckId]
  );
  return rows.map((c) => ({
    question: plainCardText(c.question).slice(0, DESCRIPTION_CARD_CHARS),
    answer: plainCardText(c.answer).slice(0, DESCRIPTION_CARD_CHARS),
  }));
}

router.post(
  "/suggest-description",
  authMiddleware,
  requireAi,
  requireEntitlement(ENTITLEMENTS.AI_AUTHORING),
  aiLimiter,
  async (req, res) => {
    const { deck_id, title, tags, description, language, model } = req.body ?? {};
    if (typeof deck_id !== "string" || !UUID_RE.test(deck_id)) {
      return res.status(404).json({ error: "Deck not found" });
    }
    const invalid = invalidString(title, "title", LIMITS.TITLE_MAX)
      ?? invalidString(description, "description", LIMITS.DESCRIPTION_MAX)
      ?? invalidTags(tags);
    if (invalid) return res.status(400).json({ error: invalid });
    if (model !== undefined && model !== null && !isModelChoice(model)) {
      return res.status(400).json({ error: "Unknown model", code: "model_not_allowed" });
    }

    try {
      const { rows } = await pool.query(
        `SELECT d.title, d.tags, d.description, d.language,
                (SELECT COUNT(*)::int FROM cards c
                 WHERE c.deck_id = d.id AND c.deleted_at IS NULL) AS card_count,
                (SELECT LEFT(k.content, ${DESCRIPTION_KNOWLEDGE_CHARS}) FROM deck_knowledge k
                 WHERE k.deck_id = d.id) AS knowledge
         FROM decks d
         WHERE d.id = $1 AND d.deleted_at IS NULL AND ${isDeckOwnerSql("d", "$2")}`,
        [deck_id, req.user.id]
      );
      const deck = rows[0];
      if (!deck) return res.status(404).json({ error: "Deck not found" });

      const cards = await cardSample(deck_id);

      const lang = aiLanguage([deck.language], language);
      await assertWithinCap(req.user.id, PURPOSES.DESCRIPTION_SUGGEST);
      const result = await complete({
        purpose: PURPOSES.DESCRIPTION_SUGGEST,
        system: TASKS.description_suggest.system,
        input: buildInput("description_suggest", {
          title: typeof title === "string" ? title.trim() : deck.title,
          tags: Array.isArray(tags) ? tags : deck.tags ?? [],
          description: typeof description === "string" ? description.trim() : deck.description ?? "",
          card_count: deck.card_count,
          cards,
          ...(deck.knowledge ? { knowledge: deck.knowledge } : {}),
        }, "", languageRule("description", lang)),
        schema: TASKS.description_suggest.schema,
        userId: req.user.id,
        model: model ?? null,
      });

      const suggestion = typeof result.json?.description === "string"
        ? result.json.description.trim().slice(0, DESCRIPTION_SUGGEST_MAX) : "";
      if (!suggestion) {
        return res.status(502).json({ error: "AI returned no description", code: "ai_bad_output" });
      }
      res.json({ description: suggestion, model: result.model, language: lang });
    } catch (err) {
      sendAiError(res, err);
    }
  }
);

// ===============
// TAGS VOORSTELLEN
// ===============
// Tags voor een deck (deckinstellingen): eerst passende tags die de gebruiker
// al op zijn decks heeft, dan een paar nieuwe voor wat die nog niet dekken.
// Op basis van naam, beschrijving, een steekproef van de kaarten en de
// kennistekst. Er wordt niets bewaard: de app toont de voorstellen en de
// gebruiker tikt aan wat hij wil. Ook voor een deck van een ander dat je mag
// lezen: tags zijn daar je eigen tags (migratie 059).
//
// De bestaande tags stuurt de app mee (die kent ze al, ook van decks die
// alleen lokaal staan); de server houdt van "existing" alleen wat daar echt
// in staat, en wat als "nieuw" binnenkomt maar al bestaat, schuift door.
const TAG_SUGGEST_EXISTING_INPUT_MAX = 500;
const TAG_SUGGEST_EXISTING_MAX = 8;
const TAG_SUGGEST_NEW_MAX = 4;
// Nieuwe tags zijn een tot drie woorden; langer is geen tag meer.
const TAG_SUGGEST_NEW_CHARS = 40;

const normTag = (t) => t.trim().toLowerCase();

router.post(
  "/suggest-tags",
  authMiddleware,
  requireAi,
  requireEntitlement(ENTITLEMENTS.AI_AUTHORING),
  aiLimiter,
  async (req, res) => {
    const { deck_id, title, description, tags, existing_tags, language, model } = req.body ?? {};
    if (typeof deck_id !== "string" || !UUID_RE.test(deck_id)) {
      return res.status(404).json({ error: "Deck not found" });
    }
    let invalid = invalidString(title, "title", LIMITS.TITLE_MAX)
      ?? invalidString(description, "description", LIMITS.DESCRIPTION_MAX)
      ?? invalidTags(tags);
    if (!invalid && existing_tags !== undefined && existing_tags !== null) {
      if (!Array.isArray(existing_tags) || existing_tags.length > TAG_SUGGEST_EXISTING_INPUT_MAX) {
        invalid = `existing_tags must be an array of at most ${TAG_SUGGEST_EXISTING_INPUT_MAX} strings`;
      } else {
        // Dezelfde regels per tag als bij tags zelf, zonder de grens van 50.
        invalid = existing_tags.some((t) => typeof t !== "string" || t.length > LIMITS.TAG_MAX || t.includes("\0"))
          ? "existing_tags must be an array of strings" : null;
      }
    }
    if (invalid) return res.status(400).json({ error: invalid });
    if (model !== undefined && model !== null && !isModelChoice(model)) {
      return res.status(400).json({ error: "Unknown model", code: "model_not_allowed" });
    }

    try {
      const { rows } = await pool.query(
        `SELECT d.title, d.tags, d.description, d.language,
                (SELECT COUNT(*)::int FROM cards c
                 WHERE c.deck_id = d.id AND c.deleted_at IS NULL) AS card_count,
                (SELECT LEFT(k.content, ${DESCRIPTION_KNOWLEDGE_CHARS}) FROM deck_knowledge k
                 WHERE k.deck_id = d.id) AS knowledge
         FROM decks d
         WHERE d.id = $1 AND d.deleted_at IS NULL AND ${canReadDeckSql("d", "$2")}`,
        [deck_id, req.user.id]
      );
      const deck = rows[0];
      if (!deck) return res.status(404).json({ error: "Deck not found" });

      const current = (Array.isArray(tags) ? tags : deck.tags ?? [])
        .map(normTag).filter(Boolean);
      const currentSet = new Set(current);
      // Uniek, zonder wat het deck al heeft: die hoeft de AI niet te kiezen.
      const existing = [...new Set((existing_tags ?? []).map(normTag).filter(Boolean))]
        .filter((t) => !currentSet.has(t));
      const existingSet = new Set(existing);

      const cards = await cardSample(deck_id);
      const lang = aiLanguage([deck.language], language);
      await assertWithinCap(req.user.id, PURPOSES.TAG_SUGGEST);
      const result = await complete({
        purpose: PURPOSES.TAG_SUGGEST,
        system: TASKS.tag_suggest.system,
        input: buildInput("tag_suggest", {
          title: typeof title === "string" ? title.trim() : deck.title,
          description: typeof description === "string" ? description.trim() : deck.description ?? "",
          current_tags: current,
          existing_tags: existing,
          card_count: deck.card_count,
          cards,
          ...(deck.knowledge ? { knowledge: deck.knowledge } : {}),
        }, "", languageRule("tags", lang)),
        schema: TASKS.tag_suggest.schema,
        userId: req.user.id,
        model: model ?? null,
      });

      const strings = (v) => (Array.isArray(v) ? v.filter((t) => typeof t === "string") : []);
      const seen = new Set(currentSet);
      const outExisting = [];
      const outNew = [];
      // Een "nieuwe" tag die al bestaat telt als bestaande: dan schuift hij door.
      for (const raw of [...strings(result.json?.existing), ...strings(result.json?.new)]) {
        const t = normTag(raw);
        if (!t || seen.has(t) || !existingSet.has(t)) continue;
        if (outExisting.length >= TAG_SUGGEST_EXISTING_MAX) break;
        seen.add(t);
        outExisting.push(t);
      }
      for (const raw of strings(result.json?.new)) {
        const t = normTag(raw).replace(/^#+/, "").replace(/[.,;:!?]+$/, "").trim();
        if (!t || seen.has(t) || t.length > TAG_SUGGEST_NEW_CHARS) continue;
        if (outNew.length >= TAG_SUGGEST_NEW_MAX) break;
        seen.add(t);
        outNew.push(t);
      }
      if (outExisting.length === 0 && outNew.length === 0) {
        return res.status(502).json({ error: "AI returned no tags", code: "ai_bad_output" });
      }
      res.json({ existing: outExisting, new: outNew, model: result.model, language: lang });
    } catch (err) {
      sendAiError(res, err);
    }
  }
);

export default router;
