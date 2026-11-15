// AI-jobs (AI_PLAN.md §3, §5): een opdracht op een deck die in dit proces
// draait en voorstellen oplevert. De job muteert zelf nooit kaarten — dat
// doet pas het accepteren van een voorstel (proposals.js). Enige uitzondering
// is de kennistekst: die wordt direct opgeslagen zolang niemand hem met de
// hand bewerkt heeft (er valt dan niets te overschrijven dat iemand schreef).
//
// Geen aparte worker in v1: een kleine wachtrij met begrensde gelijktijdigheid.
// Status en tellers staan in ai_jobs; voortgang gaat via WS (ai_job_updated).
// Bij een herstart worden lopende jobs 'failed' (failInterruptedJobs).
import { pool } from "../db.js";
import { broadcast } from "../ws.js";
import { complete, AiError } from "../utils/aiProvider.js";
import { assertWithinCap } from "../utils/aiUsage.js";
import { AI_LIMITS, PURPOSES } from "../config/ai.js";
import { LIMITS } from "../utils/validate.js";
import { TASKS, buildInput } from "./prompts.js";
import { languageRule, resolveLanguage } from "./language.js";

const queue = [];
let running = 0;
// jobId → Promise; voor tests (waitForJob) en om dubbel starten te voorkomen.
const inFlight = new Map();

export const JOB_COLUMNS = `
  j.id, j.user_id, j.deck_id, j.kind, j.prompt, j.source_deck_id, j.model, j.status, j.error,
  j.progress_total, j.progress_done, j.proposal_count, j.unchanged_count,
  cardinality(j.card_ids) AS card_count, j.created_at, j.finished_at,
  (SELECT COUNT(*)::int FROM ai_proposals p
    WHERE p.job_id = j.id AND p.status = 'pending') AS pending_count`;

export async function fetchJob(jobId) {
  const { rows } = await pool.query(
    `SELECT ${JOB_COLUMNS} FROM ai_jobs j WHERE j.id = $1`,
    [jobId]
  );
  return rows[0] ?? null;
}

async function notify(jobId) {
  try {
    const job = await fetchJob(jobId);
    if (job) broadcast(job.user_id, "ai_job_updated", job);
  } catch (err) {
    console.error("[ai-jobs] notify mislukt:", err);
  }
}

export function enqueueJob(jobId) {
  if (inFlight.has(jobId)) return inFlight.get(jobId);
  const promise = new Promise((resolve) => {
    queue.push({ jobId, resolve });
    pump();
  });
  inFlight.set(jobId, promise);
  return promise;
}

// Wacht tot een job klaar of mislukt is (tests).
export function waitForJob(jobId) {
  return inFlight.get(jobId) ?? Promise.resolve();
}

function pump() {
  while (running < AI_LIMITS.JOB_CONCURRENCY && queue.length > 0) {
    const { jobId, resolve } = queue.shift();
    running++;
    runJob(jobId)
      .catch((err) => console.error("[ai-jobs] onverwachte fout:", err))
      .finally(() => {
        running--;
        inFlight.delete(jobId);
        resolve();
        pump();
      });
  }
}

// Bij opstart: wat nog 'queued' of 'running' stond is door de herstart
// afgebroken.
export async function failInterruptedJobs() {
  const { rowCount } = await pool.query(
    `UPDATE ai_jobs SET status = 'failed', error = 'interrupted', finished_at = NOW()
     WHERE status IN ('queued', 'running')`
  );
  if (rowCount > 0) console.log(`[ai-jobs] ${rowCount} onderbroken job(s) op failed gezet`);
}

async function runJob(jobId) {
  const { rows } = await pool.query(
    `UPDATE ai_jobs SET status = 'running' WHERE id = $1 AND status = 'queued' RETURNING *`,
    [jobId]
  );
  const job = rows[0];
  if (!job) return;
  await notify(jobId);

  try {
    const ctx = await loadContext(job);
    await RUNNERS[job.kind](job, ctx);
    await pool.query(
      `UPDATE ai_jobs j SET status = 'done', finished_at = NOW(),
         proposal_count = (SELECT COUNT(*) FROM ai_proposals p WHERE p.job_id = j.id)
       WHERE j.id = $1`,
      [jobId]
    );
  } catch (err) {
    // De code (bijv. ai_daily_cap_reached) is wat de client toont; de
    // volledige melding staat in het serverlog.
    const code = err instanceof AiError ? err.code : "ai_failed";
    if (!(err instanceof AiError)) console.error(`[ai-jobs] job ${jobId} mislukt:`, err);
    await pool.query(
      `UPDATE ai_jobs j SET status = 'failed', error = $2, finished_at = NOW(),
         proposal_count = (SELECT COUNT(*) FROM ai_proposals p WHERE p.job_id = j.id)
       WHERE j.id = $1`,
      [jobId, code]
    );
  }
  await notify(jobId);
}

// ── Context ──────────────────────────────────────────────────────────────────

const CARD_SELECT = `c.id, c.deck_id, c.question, c.answer, c.updated_at::text AS version`;

async function loadContext(job) {
  const deck = await pool.query(
    `SELECT d.id, d.title, k.content AS knowledge, d.language
     FROM decks d LEFT JOIN deck_knowledge k ON k.deck_id = d.id
     WHERE d.id = $1 AND d.deleted_at IS NULL`,
    [job.deck_id]
  );
  if (deck.rowCount === 0) throw new AiError("deck_not_found", "Deck not found");

  let cards = [];
  if (job.card_ids.length > 0) {
    // Volgorde van de aanvraag aanhouden (dat is de volgorde op het scherm).
    const res = await pool.query(
      `SELECT ${CARD_SELECT}
       FROM unnest($2::uuid[]) WITH ORDINALITY AS t(id, ord)
       JOIN cards c ON c.id = t.id
       WHERE c.deck_id = $1 AND c.deleted_at IS NULL
       ORDER BY t.ord`,
      [job.deck_id, job.card_ids]
    );
    cards = res.rows;
  }
  return { deck: deck.rows[0], cards };
}

function chunks(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

// Kaarten → { ref, question, answer } met een verwijzing-per-call, plus de
// map terug naar de kaartrij.
function withRefs(cards, prefix = "k") {
  const byRef = new Map();
  const items = cards.map((c, i) => {
    const ref = `${prefix}${i + 1}`;
    byRef.set(ref, c);
    return { ref, question: c.question, answer: c.answer };
  });
  return { items, byRef };
}

function deckData(ctx) {
  return {
    deck_title: ctx.deck.title,
    ...(ctx.deck.knowledge ? { knowledge: ctx.deck.knowledge } : {}),
  };
}

async function ask(job, purpose, task, data, instruction = job.prompt, closing = "") {
  await assertWithinCap(job.user_id, purpose);
  const { json } = await complete({
    purpose,
    system: TASKS[task].system,
    input: buildInput(task, data, instruction, closing),
    schema: TASKS[task].schema,
    userId: job.user_id,
    jobId: job.id,
    model: job.model,
  });
  return json;
}

function validText(value, max) {
  return typeof value === "string" && value.trim() !== "" && value.length <= max
    && !value.includes("\u0000");
}

function validCard(c) {
  return c && validText(c.question, LIMITS.QUESTION_MAX) && validText(c.answer, LIMITS.ANSWER_MAX);
}

const snapshot = (c) => ({ id: c.id, question: c.question, answer: c.answer });
const note = (v) => (typeof v === "string" ? v.slice(0, 1000) : "");

let positionCounter = 0;

async function addProposal(job, kind, sources, payload) {
  await pool.query(
    `INSERT INTO ai_proposals
       (job_id, deck_id, kind, source_card_ids, source_versions, payload, position)
     VALUES ($1, $2, $3, $4::uuid[], $5::timestamptz[], $6, $7)`,
    [
      job.id, job.deck_id, kind,
      sources.map((c) => c.id),
      sources.map((c) => c.version),
      JSON.stringify(payload),
      positionCounter++,
    ]
  );
}

async function progress(job, done, unchangedDelta = 0) {
  await pool.query(
    `UPDATE ai_jobs SET progress_done = $2, unchanged_count = unchanged_count + $3 WHERE id = $1`,
    [job.id, done, unchangedDelta]
  );
  await notify(job.id);
}

async function setTotal(job, total) {
  await pool.query(`UPDATE ai_jobs SET progress_total = $2 WHERE id = $1`, [job.id, total]);
}

// ── Runners per soort ────────────────────────────────────────────────────────

async function runEdit(job, ctx) {
  await setTotal(job, ctx.cards.length);
  let done = 0;
  for (const part of chunks(ctx.cards, AI_LIMITS.CHUNK_CARDS)) {
    const { items, byRef } = withRefs(part);
    const out = await ask(job, PURPOSES.EDIT, "edit", { ...deckData(ctx), cards: items });

    const seen = new Set();
    for (const change of Array.isArray(out.changes) ? out.changes : []) {
      const card = byRef.get(change?.ref);
      // Onbekende verwijzing of een tweede wijziging op dezelfde kaart: weg.
      if (!card || seen.has(card.id)) continue;

      if (change.action === "delete") {
        seen.add(card.id);
        await addProposal(job, "delete", [card], { note: note(change.note), before: [snapshot(card)] });
      } else if (validCard(change)) {
        // Geen wijziging nodig = geen voorstel.
        if (change.question === card.question && change.answer === card.answer) continue;
        seen.add(card.id);
        await addProposal(job, "update", [card], {
          question: change.question,
          answer: change.answer,
          note: note(change.note),
          before: [snapshot(card)],
        });
      }
    }
    done += part.length;
    await progress(job, done, part.length - seen.size);
  }
}

async function runGenerate(job, ctx) {
  await setTotal(job, 1);
  const existing = await pool.query(
    `SELECT question FROM cards WHERE deck_id = $1 AND deleted_at IS NULL
     ORDER BY created_at DESC LIMIT 300`,
    [job.deck_id]
  );
  // Taal: die waarin het deck geleerd wordt, anders die van de app.
  // Bestaande kaarten blijven leidend (zie de regel).
  const lang = resolveLanguage({ explicit: [ctx.deck.language], appLanguage: job.language });
  const out = await ask(job, PURPOSES.GENERATE, "generate", {
    ...deckData(ctx),
    existing_questions: existing.rows.map((r) => r.question),
  }, job.prompt, languageRule("cards", lang));
  for (const card of Array.isArray(out.cards) ? out.cards : []) {
    if (!validCard(card)) continue;
    await addProposal(job, "create", [], { question: card.question, answer: card.answer });
  }
  await progress(job, 1);
}

async function runSplit(job, ctx) {
  await setTotal(job, ctx.cards.length);
  let done = 0;
  for (const part of chunks(ctx.cards, AI_LIMITS.CHUNK_CARDS)) {
    const { items, byRef } = withRefs(part);
    const out = await ask(job, PURPOSES.SPLIT, "split", { ...deckData(ctx), cards: items });

    const seen = new Set();
    for (const split of Array.isArray(out.splits) ? out.splits : []) {
      const card = byRef.get(split?.ref);
      if (!card || seen.has(card.id)) continue;
      const parts = (Array.isArray(split.cards) ? split.cards : []).filter(validCard);
      if (parts.length < 2 || parts.length > 20) continue; // één deel is geen splitsing
      seen.add(card.id);
      await addProposal(job, "split", [card], {
        cards: parts.map((p) => ({ question: p.question, answer: p.answer })),
        note: note(split.note),
        before: [snapshot(card)],
      });
    }
    done += part.length;
    await progress(job, done, part.length - seen.size);
  }
}

async function runMerge(job, ctx) {
  await setTotal(job, ctx.cards.length);
  const { items, byRef } = withRefs(ctx.cards);
  const out = await ask(job, PURPOSES.MERGE, "merge", { ...deckData(ctx), cards: items });

  const used = new Set();
  for (const merge of Array.isArray(out.merges) ? out.merges : []) {
    const refs = Array.isArray(merge?.refs) ? [...new Set(merge.refs)] : [];
    const sources = refs.map((r) => byRef.get(r)).filter(Boolean);
    // Elke kaart in hoogstens één samenvoeging; minstens twee geldige bronnen.
    if (sources.length < 2 || sources.length !== refs.length) continue;
    if (sources.some((c) => used.has(c.id)) || !validCard(merge)) continue;
    sources.forEach((c) => used.add(c.id));
    await addProposal(job, "merge", sources, {
      question: merge.question,
      answer: merge.answer,
      note: note(merge.note),
      before: sources.map(snapshot),
    });
  }
  await progress(job, ctx.cards.length, ctx.cards.length - used.size);
}

async function runDependencies(job, ctx) {
  // Voorwaarden komen altijd uit hetzelfde deck (besluit 2026-11-14); een
  // oude job met een source_deck_id telt niet meer.
  const cand = await pool.query(
    `SELECT c.id, c.deck_id, c.question, c.answer FROM cards c
     WHERE c.deck_id = $1 AND c.deleted_at IS NULL
     ORDER BY c.created_at LIMIT $2`,
    [job.deck_id, AI_LIMITS.MAX_DEPENDENCY_SOURCE_CARDS]
  );
  const existing = await pool.query(
    `SELECT card_id, depends_on_card_id FROM card_dependencies WHERE card_id = ANY($1::uuid[])`,
    [ctx.cards.map((c) => c.id)]
  );
  const has = new Set(existing.rows.map((r) => `${r.card_id}>${r.depends_on_card_id}`));
  const candidates = withRefs(cand.rows, "s");

  await setTotal(job, ctx.cards.length);
  let done = 0;
  for (const part of chunks(ctx.cards, AI_LIMITS.CHUNK_CARDS)) {
    const { items, byRef } = withRefs(part);
    const out = await ask(job, PURPOSES.DEPENDENCIES, "dependencies", {
      deck_title: ctx.deck.title,
      cards: items,
      candidates: candidates.items,
    });

    const seen = new Set();
    for (const link of Array.isArray(out.links) ? out.links : []) {
      const card = byRef.get(link?.ref);
      if (!card || seen.has(card.id)) continue;
      const deps = [...new Set(Array.isArray(link.depends_on) ? link.depends_on : [])]
        .map((r) => candidates.byRef.get(r))
        .filter((d) => d && d.id !== card.id && !has.has(`${card.id}>${d.id}`));
      if (deps.length === 0) continue;
      seen.add(card.id);
      await addProposal(job, "dependency", [card], {
        depends_on: deps.map((d) => d.id),
        prerequisites: deps.map(snapshot),
        before: [snapshot(card)],
      });
    }
    done += part.length;
    await progress(job, done, part.length - seen.size);
  }
}

async function runKnowledge(job, ctx) {
  // Het ijkpunt éérst vastleggen: wat hierna wijzigt maakt de tekst (terecht)
  // weer verouderd. Verwijderde kaarten tellen mee — hun soft-delete tikt
  // updated_at.
  const mark = await pool.query(
    `SELECT MAX(updated_at)::text AS at FROM cards WHERE deck_id = $1`,
    [job.deck_id]
  );
  const basedOn = mark.rows[0].at;

  const existing = (await pool.query(
    `SELECT content, based_on_cards_at::text AS based_on, edited_by_user
     FROM deck_knowledge WHERE deck_id = $1`,
    [job.deck_id]
  )).rows[0];

  const all = await pool.query(
    `SELECT question, answer FROM cards
     WHERE deck_id = $1 AND deleted_at IS NULL ORDER BY created_at, id`,
    [job.deck_id]
  );
  if (all.rowCount === 0) throw new AiError("deck_empty", "Deck has no cards");

  let content = null;

  if (existing?.based_on) {
    const changed = await pool.query(
      `SELECT question, answer, deleted_at IS NOT NULL AS removed FROM cards
       WHERE deck_id = $1 AND updated_at > $2::timestamptz ORDER BY created_at, id`,
      [job.deck_id, existing.based_on]
    );
    if (changed.rowCount === 0) {
      // Niets gewijzigd sinds de vorige versie: klaar, zonder AI-call.
      await setTotal(job, 1);
      await progress(job, 1);
      return;
    }
    if (changed.rowCount <= AI_LIMITS.KNOWLEDGE_UPDATE_MAX_CHANGED) {
      await setTotal(job, 1);
      const out = await ask(job, PURPOSES.KNOWLEDGE, "knowledge_update", {
        deck_title: ctx.deck.title,
        current: existing.content,
        changed_cards: changed.rows.filter((r) => !r.removed).map(({ question, answer }) => ({ question, answer })),
        removed_cards: changed.rows.filter((r) => r.removed).map(({ question, answer }) => ({ question, answer })),
      });
      content = out.content;
      await progress(job, 1);
    }
  }

  if (content === null) {
    // Volledig: per brok een deeltekst, daarna samenvoegen en ontdubbelen.
    const parts = chunks(all.rows, AI_LIMITS.KNOWLEDGE_CHUNK_CARDS);
    await setTotal(job, parts.length + (parts.length > 1 ? 1 : 0));
    const texts = [];
    for (const part of parts) {
      const out = await ask(job, PURPOSES.KNOWLEDGE, "knowledge_chunk", {
        deck_title: ctx.deck.title,
        cards: part,
      });
      texts.push(String(out.content ?? ""));
      await progress(job, texts.length);
    }
    if (texts.length === 1) {
      content = texts[0];
    } else {
      const out = await ask(job, PURPOSES.KNOWLEDGE, "knowledge_merge", {
        deck_title: ctx.deck.title,
        parts: texts,
      });
      content = out.content;
      await progress(job, texts.length + 1);
    }
  }

  if (!validText(content, AI_LIMITS.KNOWLEDGE_MAX)) {
    throw new AiError("ai_bad_output", "AI returned no usable knowledge text");
  }

  if (existing?.edited_by_user) {
    // Met de hand bewerkt: de uitkomst is een voorstel en overschrijft niets.
    await addProposal(job, "knowledge", [], {
      content,
      previous: existing.content,
      based_on_cards_at: basedOn,
    });
    return;
  }

  await pool.query(
    `INSERT INTO deck_knowledge (deck_id, content, based_on_cards_at, edited_by_user)
     VALUES ($1, $2, $3::timestamptz, false)
     ON CONFLICT (deck_id) DO UPDATE
       SET content = EXCLUDED.content,
           based_on_cards_at = EXCLUDED.based_on_cards_at,
           edited_by_user = false`,
    [job.deck_id, content, basedOn]
  );
}

const RUNNERS = {
  edit: runEdit,
  generate: runGenerate,
  split: runSplit,
  merge: runMerge,
  dependencies: runDependencies,
  knowledge: runKnowledge,
};
