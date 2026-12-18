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
import { broadcast, broadcastDeck } from "../ws.js";
import { dependsOnSql } from "../utils/cardDeps.js";
import { complete, AiError } from "../utils/aiProvider.js";
import { assertWithinCap } from "../utils/aiUsage.js";
import { AI_LIMITS, PURPOSES } from "../config/ai.js";
import { LIMITS } from "../utils/validate.js";
import { TASKS, buildInput } from "./prompts.js";
import { aiLanguage, languageRule, normalizeDeckLanguage, isDeckLanguage, DECK_LANGUAGES } from "./language.js";
import { repairCardText, plainCardText } from "../utils/cardText.js";
import { cleanSpeech } from "../utils/speech.js";
import { mediaForAi, mediaFromRefs } from "./splitMedia.js";
import {
  ANSWER_CHECK_LIMITS, cleanAnswerCheck, isLongAnswer, matchesAccepted, normalizeAnswer, DEFAULT_IGNORE,
} from "../utils/answerCheck.js";
import { randomUUID } from "node:crypto";
import { MAX_BLOCKS_PER_DECK, MAX_BLOCK_NAME, hasCycle } from "../utils/deckBlocks.js";
import { getJobImages, dropJobImages } from "./jobImages.js";
import {
  cleanCardTranslation, cardForPrompt, keepKnowledgeFresh, keptSides, keepsForeignTags, needsNoAi,
} from "../utils/translations.js";

const queue = [];
let running = 0;

// Bijsturen (routes/ai.js, POST /jobs/:id/refine): nieuwe job → de job die hij
// verfijnt. Alleen in het geheugen, net als de foto's: een herstart breekt de
// job toch af (failInterruptedJobs).
// Waarde: { parentId, rejectedCardIds } — rejectedCardIds alleen bij blocks:
// kaarten waarvan de gebruiker de voorgestelde plek wegklikte.
const refineParents = new Map();

export function setRefineParent(jobId, parentId, { rejectedCardIds = [] } = {}) {
  refineParents.set(jobId, { parentId, rejectedCardIds });
}

// De voorstellen van de vorige ronde die nog meetellen: alles behalve wat
// geaccepteerd is.
async function previousProposals(parentId) {
  if (!parentId) return [];
  const { rows } = await pool.query(
    `SELECT kind, source_card_ids, payload FROM ai_proposals
     WHERE job_id = $1 AND status <> 'accepted' ORDER BY position, created_at`,
    [parentId]
  );
  return rows;
}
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
    const refine = refineParents.get(jobId);
    ctx.parentId = refine?.parentId ?? null;
    ctx.rejectedCardIds = refine?.rejectedCardIds ?? [];
    await RUNNERS[job.kind](job, ctx);
    // Bijgestuurd en gelukt: de open voorstellen van de vorige ronde zijn
    // vervangen door deze.
    if (ctx.parentId) {
      await pool.query(
        `UPDATE ai_proposals SET status = 'rejected', decided_by = $2, decided_at = NOW()
         WHERE job_id = $1 AND status = 'pending'`,
        [ctx.parentId, job.user_id]
      );
      await notify(ctx.parentId);
    }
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
  } finally {
    // Een foto bij de job is alleen voor deze ene run; weg, wat er ook
    // gebeurde.
    dropJobImages(jobId);
    refineParents.delete(jobId);
  }
  await notify(jobId);
}

// ── Context ──────────────────────────────────────────────────────────────────

const CARD_SELECT = `c.id, c.deck_id, c.question, c.answer, c.speech, c.answer_check, c.block_id, c.media, c.updated_at::text AS version`;

async function loadContext(job) {
  const deck = await pool.query(
    `SELECT d.id, d.title, k.content AS knowledge, d.language, d.speech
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
  const lang = normalizeDeckLanguage(ctx.deck.language);
  return {
    deck_title: ctx.deck.title,
    // De taal waarin je leert: daarin wordt de vraag voorgelezen (taaltags,
    // zie LANG_TAG_RULES in prompts.js).
    ...(lang ? { deck_language: `${lang} (${DECK_LANGUAGES[lang]})` } : {}),
    ...(ctx.deck.knowledge ? { knowledge: ctx.deck.knowledge } : {}),
  };
}

async function ask(job, purpose, task, data, instruction = job.prompt, closing = "", images = []) {
  await assertWithinCap(job.user_id, purpose);
  const { json } = await complete({
    purpose,
    system: TASKS[task].system,
    input: buildInput(task, data, instruction, closing),
    schema: TASKS[task].schema,
    userId: job.user_id,
    jobId: job.id,
    model: job.model,
    images,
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

// Kaarttekst van de AI geldig maken (taaltags; losse accolades ge-escaped),
// zodat een voorstel altijd toe te passen is. Zie utils/cardText.js.
function repairTexts(payload) {
  const fix = (c) => ({
    ...c,
    ...(typeof c.question === "string" ? { question: repairCardText(c.question) } : {}),
    ...(typeof c.answer === "string" ? { answer: repairCardText(c.answer) } : {}),
  });
  const out = fix(payload);
  if (Array.isArray(payload.cards)) out.cards = payload.cards.map(fix);
  return out;
}

async function addProposal(job, kind, sources, payload) {
  payload = repairTexts(payload);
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
  // Bijsturen: per kaart wat de vorige ronde voorstelde.
  const previous = new Map();
  for (const p of await previousProposals(ctx.parentId)) {
    if (p.kind !== "update" && p.kind !== "delete") continue;
    const id = p.source_card_ids[0];
    previous.set(id, p.kind === "delete"
      ? { action: "delete" }
      : { action: "update", question: p.payload.question, answer: p.payload.answer });
  }
  await setTotal(job, ctx.cards.length);
  let done = 0;
  for (const part of chunks(ctx.cards, AI_LIMITS.CHUNK_CARDS)) {
    const { items, byRef } = withRefs(part);
    const cards = ctx.parentId
      ? items.map((it) => ({
          ...it,
          previous_suggestion: previous.get(byRef.get(it.ref).id) ?? { action: "none" },
        }))
      : items;
    const out = await ask(job, PURPOSES.EDIT, "edit", {
      ...deckData(ctx),
      cards,
      ...(ctx.parentId ? { refining: true } : {}),
    });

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

// Snelkeuze "Talen voor spraak": per kaart taaltags in de vraag, een eigen
// vraagtaal als die afwijkt van het deck, en de antwoordtaal (talen). Eén
// "update"-voorstel per kaart met de nieuwe tekst plus `speech`; de tekst
// mag alleen in zijn tags verschillen (anders blijft de oude staan), plus
// eventueel "(in het Servisch)" erachter als de antwoordtaal niet uit de
// vraag blijkt; precies één antwoordtaal. Dus
// accepteren houdt de scores altijd (tags_only).
async function runLanguages(job, ctx) {
  // Deck zonder taal: de app-taal bij het starten (ai_jobs.language).
  const deckLang = aiLanguage([ctx.deck.language], job.language);
  const deckSpeech = cleanSpeech(ctx.deck.speech) ?? {};
  const deckAnswers = deckSpeech.answer_languages ?? [deckLang];
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const norm = (t) => plainCardText(t).replace(/\s+/g, " ").trim();

  await setTotal(job, ctx.cards.length);
  let done = 0;
  for (const part of chunks(ctx.cards, AI_LIMITS.CHUNK_CARDS)) {
    const byRef = new Map();
    const cards = part.map((c, i) => {
      const ref = `k${i + 1}`;
      byRef.set(ref, c);
      const own = cleanSpeech(c.speech) ?? {};
      return {
        ref, question: c.question, answer: c.answer,
        question_language: own.question_language ?? null,
        answer_languages: own.answer_languages ?? null,
      };
    });
    const out = await ask(job, PURPOSES.EDIT, "languages", {
      ...deckData(ctx),
      deck_language: `${deckLang} (${DECK_LANGUAGES[deckLang] ?? deckLang})`,
      deck_answer_languages: deckAnswers,
      allowed_languages: Object.keys(DECK_LANGUAGES),
      cards,
    });

    const seen = new Set();
    for (const change of Array.isArray(out.changes) ? out.changes : []) {
      const card = byRef.get(change?.ref);
      if (!card || seen.has(card.id)) continue;

      // Alleen tags erbij of eraf: dezelfde tekst zonder tags, anders niet.
      let question = card.question;
      if (validText(change.question, LIMITS.QUESTION_MAX)) {
        const fixed = repairCardText(change.question.trim());
        if (norm(fixed) === norm(card.question)) question = fixed;
      }
      // Blijkt de antwoordtaal niet uit de vraag, dan noemt de AI hem
      // (niels 2026-12-15): "(in het Servisch)" achter de vraag. Kort en
      // zonder accolades; niet als het er al staat.
      const hint = typeof change.answer_hint === "string"
        ? change.answer_hint.replace(/[{}()\[\]\n]/g, "").replace(/\s+/g, " ").trim() : "";
      if (hint && hint.length <= 40 && !norm(question).toLowerCase().includes(hint.toLowerCase())
          && question.length + hint.length + 3 <= LIMITS.QUESTION_MAX) {
        question = `${question.trimEnd()} (${hint})`;
      }

      const own = cleanSpeech(card.speech) ?? {};
      const next = { ...own };
      const q = normalizeDeckLanguage(change.question_language);
      if (q && isDeckLanguage(q)) {
        if (q === deckLang) delete next.question_language;
        else next.question_language = q;
      }
      // Eén antwoordtaal: de leerling antwoordt in één taal (niels 2026-12-15).
      const answers = [...new Set((Array.isArray(change.answer_languages) ? change.answer_languages : [])
        .map(normalizeDeckLanguage).filter((l) => l && isDeckLanguage(l)))].slice(0, 1);
      if (answers.length > 0) {
        if (same(answers, deckAnswers)) delete next.answer_languages;
        else next.answer_languages = answers;
      }
      const speech = cleanSpeech(next);
      if (question === card.question && same(speech, cleanSpeech(card.speech))) continue;

      seen.add(card.id);
      await addProposal(job, "update", [card], {
        question,
        answer: card.answer,
        speech,
        tags_only: true,
        note: note(change.note),
        before: [{ ...snapshot(card), speech: cleanSpeech(card.speech) }],
      });
    }
    done += part.length;
    await progress(job, done, part.length - seen.size);
  }
}

// "Controle instellen" voor een reeks kaarten: per kaart controlepunten en
// goede varianten. Eén "update"-voorstel per kaart met de complete nieuwe
// `answer_check`; de tekst blijft gelijk, dus de scores blijven altijd
// (check_only). Wat de kaart al had blijft: de varianten worden aangevuld,
// de punten zijn de bijgewerkte lijst (de AI houdt de goede eigen punten).
// Bij een lang antwoord geen varianten (isLongAnswer).
async function runCheck(job, ctx) {
  const lang = aiLanguage([ctx.deck.language], job.language);
  await setTotal(job, ctx.cards.length);
  let done = 0;
  for (const part of chunks(ctx.cards, AI_LIMITS.CHUNK_CARDS)) {
    const byRef = new Map();
    const cards = part.map((c, i) => {
      const ref = `k${i + 1}`;
      byRef.set(ref, c);
      const own = cleanAnswerCheck(c.answer_check);
      return {
        ref, question: plainCardText(c.question), answer: plainCardText(c.answer),
        notes: own?.notes ?? "", accepted: own?.accepted ?? [],
      };
    });
    const out = await ask(job, PURPOSES.CHECK_SUGGEST, "check", { ...deckData(ctx), cards },
      job.prompt, languageRule("checkNotes", lang));

    const seen = new Set();
    for (const change of Array.isArray(out.checks) ? out.checks : []) {
      const card = byRef.get(change?.ref);
      if (!card || seen.has(card.id)) continue;
      const old = cleanAnswerCheck(card.answer_check);
      const ignore = old?.ignore ?? { ...DEFAULT_IGNORE };
      const notes = typeof change.notes === "string" && change.notes.trim() !== ""
        ? change.notes.trim().slice(0, ANSWER_CHECK_LIMITS.NOTES_MAX)
        : (old?.notes ?? "");
      const accepted = [...(old?.accepted ?? [])];
      if (!isLongAnswer(card.answer)) {
        for (const a of Array.isArray(change.accepted) ? change.accepted : []) {
          if (typeof a !== "string" || a.trim() === "") continue;
          const item = a.trim().slice(0, ANSWER_CHECK_LIMITS.ACCEPTED_ITEM_MAX);
          // De eigen achterkant en wat er al staat niet nog eens.
          if (matchesAccepted(item, card.answer, { ignore })) continue;
          if (accepted.some((h) => normalizeAnswer(h, ignore) === normalizeAnswer(item, ignore))) continue;
          accepted.push(item);
        }
      }
      const next = cleanAnswerCheck({
        notes, accepted: accepted.slice(0, ANSWER_CHECK_LIMITS.ACCEPTED_MAX), ignore,
      });
      if (JSON.stringify(next) === JSON.stringify(old)) continue;

      seen.add(card.id);
      await addProposal(job, "update", [card], {
        question: card.question,
        answer: card.answer,
        answer_check: next,
        check_only: true,
        before: [{ ...snapshot(card), answer_check: old }],
      });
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
  // Taal: die waarin het deck geleerd wordt; heeft het deck er geen, die
  // van de app bij het starten (ai_jobs.language). Bestaande kaarten blijven
  // leidend (zie de regel).
  const lang = aiLanguage([ctx.deck.language], job.language);
  // Een foto bij de opdracht (alleen in het geheugen, zie jobImages.js).
  const images = getJobImages(job.id);
  // Bijsturen: de kaarten die de vorige ronde voorstelde en die nog niet
  // geaccepteerd zijn.
  const previous = (await previousProposals(ctx.parentId))
    .filter((p) => p.kind === "create")
    .map((p) => ({ question: p.payload.question, answer: p.payload.answer }));
  const out = await ask(job, PURPOSES.GENERATE, "generate", {
    ...deckData(ctx),
    existing_questions: existing.rows.map((r) => r.question),
    ...(images.length > 0 ? { photo_attached: true } : {}),
    ...(ctx.parentId ? { refining: true, previous_suggestions: previous } : {}),
  }, job.prompt, languageRule("cards", lang), images);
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
    // Foto's en geluid: de AI kiest per deel welke mee gaan (splitMedia.js).
    const mediaOf = new Map();
    for (const item of items) {
      const m = mediaForAi(byRef.get(item.ref).media);
      mediaOf.set(item.ref, m.byRef);
      if (m.items.length > 0) item.media = m.items;
    }
    const out = await ask(job, PURPOSES.SPLIT, "split", { ...deckData(ctx), cards: items });

    const seen = new Set();
    for (const split of Array.isArray(out.splits) ? out.splits : []) {
      const card = byRef.get(split?.ref);
      if (!card || seen.has(card.id)) continue;
      const parts = (Array.isArray(split.cards) ? split.cards : []).filter(validCard);
      if (parts.length < 2 || parts.length > 20) continue; // één deel is geen splitsing
      seen.add(card.id);
      const byMediaRef = mediaOf.get(split.ref);
      await addProposal(job, "split", [card], {
        cards: parts.map((p) => ({
          question: p.question,
          answer: p.answer,
          media: mediaFromRefs(p.media, byMediaRef),
        })),
        note: note(split.note),
        before: [{ ...snapshot(card), media: card.media ?? null }],
      });
    }
    done += part.length;
    await progress(job, done, part.length - seen.size);
  }
}

async function runDependencies(job, ctx) {
  // Voorwaarden komen altijd uit hetzelfde deck (besluit 2026-11-14); een
  // oude job met een source_deck_id telt niet meer.
  const cand = await pool.query(
    `SELECT c.id, c.deck_id, c.question, c.answer, c.block_id FROM cards c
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
      // Alleen binnen het eigen blok; een losse kaart krijgt er geen
      // (besluit 2026-11-18).
      if (card.block_id === null) continue;
      const deps = [...new Set(Array.isArray(link.depends_on) ? link.depends_on : [])]
        .map((r) => candidates.byRef.get(r))
        .filter((d) => d && d.id !== card.id && d.block_id === card.block_id
          && !has.has(`${card.id}>${d.id}`));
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

// Een blokindeling voorstellen (AI_PLAN §1b). Eén call over alle gekozen
// kaarten: een indeling vraagt om overzicht over het geheel. Levert één
// voorstel 'blocks' op met de complete indeling; bestaande blokken die het
// model aanhoudt behouden hun id. Kaarten die het model nergens plaatst
// blijven waar ze staan.
//
// Het model ziet per bestaand blok een greep uit de kaarten die er al in
// zitten (en niet meedoen): zo kan het nieuwe kaarten eerst bij een passend
// bestaand blok zetten in plaats van er een nieuw blok voor te verzinnen.
async function runBlocks(job, ctx) {
  await setTotal(job, 1);
  const deckRow = await pool.query(`SELECT blocks FROM decks WHERE id = $1`, [job.deck_id]);
  const current = Array.isArray(deckRow.rows[0]?.blocks) ? deckRow.rows[0].blocks : [];
  const refOfBlock = new Map(current.map((b, i) => [b.id, `b${i + 1}`]));
  const blockOfRef = new Map(current.map((b, i) => [`b${i + 1}`, b]));

  const examples = new Map();
  if (current.length > 0) {
    const { rows } = await pool.query(
      `SELECT block_id, question, answer FROM (
         SELECT c.block_id, c.question, c.answer,
                ROW_NUMBER() OVER (PARTITION BY c.block_id ORDER BY c.created_at, c.id) AS n
         FROM cards c
         WHERE c.deck_id = $1 AND c.deleted_at IS NULL AND c.block_id IS NOT NULL
           AND NOT (c.id = ANY($2::uuid[]))
       ) t WHERE n <= $3`,
      [job.deck_id, ctx.cards.map((c) => c.id), AI_LIMITS.BLOCK_EXAMPLE_CARDS]
    );
    for (const r of rows) {
      if (!examples.has(r.block_id)) examples.set(r.block_id, []);
      examples.get(r.block_id).push({ question: r.question, answer: r.answer });
    }
  }

  const { items, byRef } = withRefs(ctx.cards);
  const refOfCard = new Map([...byRef].map(([ref, c]) => [c.id, ref]));

  // Bijsturen: de vorige indeling (in keys die dit model kent) en welke
  // plaatsingen de gebruiker wegklikte.
  let refining = {};
  if (ctx.parentId) {
    const prev = (await previousProposals(ctx.parentId)).find((p) => p.kind === "blocks");
    const rejected = new Set(ctx.rejectedCardIds ?? []);
    const prevBlocks = Array.isArray(prev?.payload?.blocks) ? prev.payload.blocks : [];
    const keyOfPrev = new Map(prevBlocks.map((b, i) => [b.id, refOfBlock.get(b.id) ?? `p${i + 1}`]));
    refining = {
      refining: true,
      previous_division: prevBlocks.map((b) => ({
        key: keyOfPrev.get(b.id),
        name: b.name,
        depends_on: (b.depends_on ?? []).map((d) => keyOfPrev.get(d) ?? refOfBlock.get(d)).filter(Boolean),
        cards: (b.card_ids ?? []).map((id) => refOfCard.get(id)).filter(Boolean),
      })),
      rejected_placements: [...rejected].map((id) => refOfCard.get(id)).filter(Boolean),
    };
  }

  const out = await ask(job, PURPOSES.BLOCKS, "blocks", {
    ...deckData(ctx),
    blocks: current.map((b) => ({
      ref: refOfBlock.get(b.id),
      name: b.name,
      depends_on: b.depends_on.map((d) => refOfBlock.get(d)).filter(Boolean),
      example_cards: examples.get(b.id) ?? [],
    })),
    cards: items.map((it) => ({
      ...it,
      block: refOfBlock.get(byRef.get(it.ref).block_id) ?? null,
    })),
    ...refining,
  });

  // Sleutel → blok. Een bestaande ref houdt zijn id; al het andere wordt nieuw.
  const raw = (Array.isArray(out.blocks) ? out.blocks : []).slice(0, MAX_BLOCKS_PER_DECK);
  const keyToId = new Map();
  const blocks = [];
  const usedCards = new Set();
  for (const b of raw) {
    const key = typeof b?.key === "string" ? b.key : "";
    const name = typeof b?.name === "string" ? b.name.trim().slice(0, MAX_BLOCK_NAME) : "";
    if (!name || keyToId.has(key)) continue;
    const existing = blockOfRef.get(key);
    const id = existing && !blocks.some((x) => x.id === existing.id) ? existing.id : randomUUID();
    if (key) keyToId.set(key, id);
    const cards = [];
    for (const ref of Array.isArray(b.cards) ? b.cards : []) {
      const card = byRef.get(ref);
      if (!card || usedCards.has(card.id)) continue;
      usedCards.add(card.id);
      cards.push(card);
    }
    blocks.push({ id, name, existing: !!existing, rawDeps: b.depends_on, cards });
  }
  // Voorwaarden vertalen. Rand voor rand toevoegen; een rand die een cirkel
  // zou sluiten valt weg.
  const finalDeps = new Map(blocks.map((b) => [b.id, []]));
  const graph = () => blocks.map((b) => ({ id: b.id, depends_on: finalDeps.get(b.id) }));
  for (const b of blocks) {
    for (const k of Array.isArray(b.rawDeps) ? b.rawDeps : []) {
      const d = keyToId.get(k);
      const deps = finalDeps.get(b.id);
      if (!d || d === b.id || deps.includes(d)) continue;
      deps.push(d);
      if (hasCycle(graph())) deps.pop();
    }
  }

  const proposed = blocks
    .map((b) => ({
      id: b.id,
      name: b.name,
      existing: b.existing,
      depends_on: finalDeps.get(b.id) ?? [],
      card_ids: b.cards.map((c) => c.id),
      cards: b.cards.map(snapshot),
    }));
  if (proposed.length > 0) {
    await addProposal(job, "blocks", [], {
      blocks: proposed,
      before: current.map((b) => ({ id: b.id, name: b.name, depends_on: b.depends_on })),
      note: note(out.note),
    });
  }
  await progress(job, 1, ctx.cards.length - usedCards.size);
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

  if (existing?.content && existing.content.trim() === content.trim()) {
    // De AI kwam op precies dezelfde tekst uit: niets te beoordelen, alleen het
    // ijkpunt verschuift (de tekst is weer bij).
    await pool.query(
      `UPDATE deck_knowledge SET based_on_cards_at = $2::timestamptz WHERE deck_id = $1`,
      [job.deck_id, basedOn]
    );
    return;
  }

  if (existing?.content) {
    // Er is al een tekst: de uitkomst is een voorstel en overschrijft niets.
    // De app toont het verschil (rood weg, groen erbij) en de eigenaar
    // accepteert, past aan of weigert. Ook als de AI de vorige versie maakte:
    // bijwerken kan dingen weglaten die er wel in hoorden.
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

// ── Vertalen (TRANSLATIONS_PLAN.md) ─────────────────────────────────────────
//
// job.prompt = de doeltalen ("fr" of "fr,de"); job.card_ids = welke kaarten
// (leeg = alle kaarten die in die taal ontbreken). Slaat direct op, net als
// de kennistekst: er valt niets te overschrijven, want een kaart wordt alleen
// bijgewerkt zolang zijn brontekst niet veranderde sinds het inlezen.
// Kosten: de aanvrager (job.user_id), purpose translate.

const langLabel = (code) => `${code} (${DECK_LANGUAGES[code] ?? code})`;

async function setDeckTranslation(deckId, lang, patch) {
  const { rows } = await pool.query(
    `UPDATE decks SET translations = jsonb_set(translations, ARRAY[$2::text],
       (translations->$2) || $3::jsonb)
     WHERE id = $1 AND translations ? $2
     RETURNING *`,
    [deckId, lang, JSON.stringify(patch)]
  );
  if (rows[0]) broadcastDeck(deckId, "deck_updated", rows[0]).catch(() => {});
}

async function translateDeckText(job, deck, source, lang) {
  const current = deck.translations?.[lang] ?? {};
  const names = current.blocks ?? {};
  const blocks = (Array.isArray(deck.blocks) ? deck.blocks : []).filter((b) => b?.id && !names[b.id]);
  // De tags gaan mee (migratie 059); een vertaling van vóór die tijd krijgt
  // ze bij de eerstvolgende ronde alsnog.
  const sourceTags = Array.isArray(deck.tags) ? deck.tags : [];
  const needTags = !Array.isArray(current.tags) && sourceTags.length > 0;
  if (current.title && blocks.length === 0 && !needTags) return;
  const refs = new Map(blocks.map((b, i) => [`b${i + 1}`, b]));
  const out = await ask(job, PURPOSES.TRANSLATE, "translate_deck", {
    source_language: langLabel(source),
    target_language: langLabel(lang),
    title: deck.title,
    description: deck.description ?? "",
    blocks: [...refs].map(([ref, b]) => ({ ref, name: b.name })),
    tags: needTags ? sourceTags : [],
  });
  const patch = {};
  if (needTags) {
    // Eén op één: precies zoveel tags terug, anders de bron (liever
    // onvertaald dan kwijt).
    const got = Array.isArray(out.tags) ? out.tags : [];
    const ok = got.length === sourceTags.length
      && got.every((t) => validText(t, LIMITS.TAG_MAX));
    patch.tags = ok ? [...new Set(got.map((t) => t.trim().toLowerCase()))] : sourceTags;
  }
  if (!current.title) {
    patch.title = validText(out.title, LIMITS.TITLE_MAX) ? out.title.trim() : deck.title;
    if (validText(out.description, LIMITS.DESCRIPTION_MAX)) patch.description = out.description.trim();
  }
  const nextNames = { ...names };
  for (const b of Array.isArray(out.blocks) ? out.blocks : []) {
    const block = refs.get(b?.ref);
    if (block && validText(b.name, MAX_BLOCK_NAME)) nextNames[block.id] = b.name.trim();
  }
  patch.blocks = nextNames;
  await setDeckTranslation(deck.id, lang, patch);
  if (patch.tags) {
    // Wie het deck al in deze taal had, kreeg toen de brontags: nu de
    // vertaalde, zolang hij ze niet zelf aanpaste. Eén keer — latere
    // wijzigingen van de eigenaar komen niet meer door.
    await pool.query(
      `UPDATE deck_language_choice ch SET tags = $3, updated_at = NOW()
       FROM decks d
       WHERE ch.deck_id = $1 AND ch.language = $2 AND NOT ch.tags_edited
         AND d.id = ch.deck_id AND d.user_id IS DISTINCT FROM ch.user_id`,
      [deck.id, lang, patch.tags]
    );
  }
}

// Eén kaartvertaling opslaan — alleen als de brontekst nog dezelfde is en de
// taal nog bestaat. True = opgeslagen.
async function saveCardTranslation(job, card, lang, clean) {
  const value = { ...clean, source: "ai", by: job.user_id, at: new Date().toISOString() };
  const saved = await pool.query(
    `UPDATE cards c SET translations = jsonb_set(COALESCE(c.translations, '{}'::jsonb),
       ARRAY[$2::text], $3::jsonb)
     WHERE c.id = $1 AND c.deleted_at IS NULL
       AND c.question = $4 AND c.answer = $5
       AND c.answer_check IS NOT DISTINCT FROM $6::jsonb
       AND EXISTS (SELECT 1 FROM decks d WHERE d.id = c.deck_id AND d.translations ? $2)
     RETURNING c.*, ${dependsOnSql("c")}`,
    [card.id, lang, JSON.stringify(value), card.question, card.answer,
      card.answer_check ? JSON.stringify(card.answer_check) : null]
  );
  if (saved.rows[0]) broadcastDeck(job.deck_id, "card_updated", saved.rows[0]).catch(() => {});
  return saved.rowCount > 0;
}

// De vertaling van één kaart uit de AI-uitvoer, met wat in een andere taal
// staat letterlijk overgenomen (keptSides) en taaltags gecontroleerd. Null =
// onbruikbaar; de kaart blijft dan onvertaald.
function translatedCard(card, item, deckSpeech, source) {
  const keep = keptSides(card, deckSpeech, source);
  const check = card.answer_check ?? {};
  const raw = { ...(item ?? {}) };
  if (keep.question) raw.question = card.question;
  if (keep.answer) {
    raw.answer = card.answer;
    raw.accepted = Array.isArray(check.accepted) ? check.accepted : [];
  }
  if (typeof raw.question === "string") raw.question = repairCardText(raw.question.trim());
  if (typeof raw.answer === "string") raw.answer = repairCardText(raw.answer.trim());
  const clean = cleanCardTranslation(raw);
  if (!clean) return null;
  if (!keepsForeignTags(card.question, clean.question, source)
      || !keepsForeignTags(card.answer, clean.answer, source)) return null;
  return clean;
}

// Vertaalt in batches. Loopt een batch vast (fout of onbruikbare uitvoer),
// dan blijven die kaarten onvertaald en gaat de rest door — geen herkansing,
// die zou opnieuw tegoed kosten; "Bijwerken" doet ze later alsnog. De
// voortgang staat per taal in decks.translations[lang].progress.
async function runTranslate(job, ctx) {
  const deckRow = (await pool.query(
    `SELECT id, title, description, tags, language, speech, blocks, translations FROM decks WHERE id = $1`,
    [job.deck_id]
  )).rows[0];
  const source = normalizeDeckLanguage(deckRow.language);
  const langs = [...new Set(job.prompt.split(",").map((l) => normalizeDeckLanguage(l.trim())))]
    .filter((l) => l && isDeckLanguage(l) && l !== source && deckRow.translations?.[l]);
  if (!source) throw new AiError("deck_language_missing", "Deck has no language");

  const all = (await pool.query(
    `SELECT id, question, answer, answer_check, speech, translations FROM cards
     WHERE deck_id = $1 AND deleted_at IS NULL
       AND (cardinality($2::uuid[]) = 0 OR id = ANY($2::uuid[]))
     ORDER BY created_at, id`,
    [job.deck_id, job.card_ids]
  )).rows;
  // Opgegeven kaarten: altijd (opnieuw); anders alleen wat ontbreekt.
  // Ontbrekend of verouderd (bron aangepast na het vertalen, 057).
  const todo = new Map(langs.map((l) => [l,
    job.card_ids.length ? all
      : all.filter((c) => !c.translations?.[l] || c.translations[l].stale === true)]));
  await setTotal(job, [...todo.values()].reduce((n, l) => n + l.length, 0));

  const deckSpeech = cleanSpeech(deckRow.speech) ?? {};
  let done = 0;
  let failure = null;
  let saved = 0;
  for (const lang of langs) {
    const cards = todo.get(lang);
    let langDone = 0;
    let langSaved = 0;
    const report = async (skipped = 0) => {
      await setDeckTranslation(job.deck_id, lang, { progress: { done: langDone, total: cards.length } });
      await progress(job, done, skipped);
    };
    await report();
    try {
      await translateDeckText(job, deckRow, source, lang);
    } catch (err) {
      // Zonder vertaalde titel toont de app de oorspronkelijke.
      failure ??= err;
    }
    // Kaarten waarvan alles in een andere taal staat: zonder AI.
    const direct = cards.filter((c) => needsNoAi(c, deckSpeech, source));
    const sent = cards.filter((c) => !needsNoAi(c, deckSpeech, source));
    if (direct.length) {
      await keepKnowledgeFresh(pool, job.deck_id, async () => {
        for (const card of direct) {
          const clean = translatedCard(card, {}, deckSpeech, source);
          if (clean && await saveCardTranslation(job, card, lang, clean)) langSaved++;
        }
      });
      langDone += direct.length;
      done += direct.length;
      await report();
    }
    for (const part of chunks(sent, AI_LIMITS.TRANSLATE_CHUNK_CARDS)) {
      let seen = 0;
      try {
        const byRef = new Map(part.map((c, i) => [`k${i + 1}`, c]));
        const out = await ask(job, PURPOSES.TRANSLATE, "translate", {
          source_language: langLabel(source),
          target_language: langLabel(lang),
          deck_title: deckRow.title,
          cards: [...byRef].map(([ref, c]) => cardForPrompt(c, ref, deckSpeech, source)),
        });
        const handled = new Set();
        await keepKnowledgeFresh(pool, job.deck_id, async () => {
          for (const item of Array.isArray(out.cards) ? out.cards : []) {
            const card = byRef.get(item?.ref);
            if (!card || handled.has(card.id)) continue;
            handled.add(card.id);
            const clean = translatedCard(card, item, deckSpeech, source);
            if (clean && await saveCardTranslation(job, card, lang, clean)) seen++;
          }
        });
      } catch (err) {
        // Deze batch blijft onvertaald; door met de volgende.
        failure ??= err;
        console.warn(`[ai] translate ${job.deck_id} ${lang}: batch overgeslagen:`, err.code ?? err.message);
      }
      langSaved += seen;
      langDone += part.length;
      done += part.length;
      await report(part.length - seen);
    }
    saved += langSaved;
    const title = (await pool.query(
      `SELECT translations->$2->>'title' AS title FROM decks WHERE id = $1`,
      [job.deck_id, lang]
    )).rows[0]?.title;
    // Bruikbaar zodra er iets vertaald is; wat ontbreekt kan later bij.
    await setDeckTranslation(job.deck_id, lang, {
      status: langSaved > 0 || title || cards.length === 0 ? "ready" : "failed",
      progress: null,
    });
  }
  // Alleen een fout als er niets gelukt is.
  if (failure && saved === 0) throw failure;
}

const RUNNERS = {
  translate: runTranslate,
  edit: runEdit,
  languages: runLanguages,
  check: runCheck,
  generate: runGenerate,
  split: runSplit,
  dependencies: runDependencies,
  blocks: runBlocks,
  knowledge: runKnowledge,
};
