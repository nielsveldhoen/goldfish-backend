// Vertalingen van decks (TRANSLATIONS_PLAN.md, migratie 056).
//
//   POST   /translations/estimate         { deck_id, languages?, card_ids?, missing?, cards? }
//            → { estimate_usd, remaining_usd, cap_usd, affordable, cards }
//   POST   /translations                  { deck_id, language }        nieuwe taal (lezer, eigen tegoed)
//   POST   /translations/fill             { deck_id, language }        ontbrekende kaarten (lezer, eigen tegoed)
//   POST   /translations/cards            { deck_id, card_ids, languages? }
//            "Ja" na een bewerking: deze kaarten opnieuw in alle (of de gegeven) talen (schrijver, eigen tegoed)
//   GET    /translations/decks/:deckId    talen met status, ontbrekend, bronnen, meldingen
//   PUT    /translations/decks/:deckId/:lang  { title?, description?, blocks? }   (schrijver)
//   DELETE /translations/decks/:deckId/:lang                                   (schrijver)
//   PUT    /translations/cards/:cardId/:lang  { question, answer, accepted?, notes? } (schrijver)
//   PUT    /translations/choice/:deckId   { language | null }          eigen taalkeuze (lezer)
//   POST   /translations/report           { card_id, language, text }  vertaalfout melden (lezer)
//   POST   /translations/reports/:id/resolve                            (schrijver)
//
// Een taal bestaat zodra hij in decks.translations staat; een kaart zonder
// die taal in cards.translations ontbreekt in die taal. Wie kan lezen ziet
// alle talen; alleen schrijvers bewerken. Een tekstwijziging van een kaart
// haalt zijn vertalingen weg (trigger in 056); "Ja" = POST /cards hierna.
import express from "express";
import { pool } from "../db.js";
import { authMiddleware } from "../middleware/auth.js";
import { requireEntitlement } from "../middleware/entitlements.js";
import { aiLimiter } from "../middleware/limiters.js";
import { ENTITLEMENTS } from "../config/products.js";
import { canReadDeckSql, canEditDeckSql } from "../utils/deckAccess.js";
import { capStatus } from "../utils/aiUsage.js";
import { enqueueJob, fetchJob } from "../ai/jobs.js";
import { isDeckLanguage, normalizeDeckLanguage } from "../ai/language.js";
import { cleanSpeech } from "../utils/speech.js";
import { aiEnabled } from "../config/ai.js";
import { broadcastDeck } from "../ws.js";
import { dependsOnSql } from "../utils/cardDeps.js";
import { LIMITS, invalidString, invalidTags, cleanTags } from "../utils/validate.js";
import { MAX_BLOCK_NAME } from "../utils/deckBlocks.js";
import {
  cleanCardTranslation, estimateTranslationUsd, keepKnowledgeFresh, setLanguageChoice,
} from "../utils/translations.js";

const router = express.Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Vertaaljobs tegelijk per gebruiker (los van de gewone AI-jobs: een
// schrijver die kaart na kaart bewerkt start er snel een paar).
const MAX_ACTIVE_TRANSLATE_JOBS = 6;
const MAX_CARD_IDS = 500;
const REPORT_MAX = 1_000;

function requireAi(req, res, next) {
  if (!aiEnabled()) {
    return res.status(503).json({ error: "AI is not available on this server", code: "ai_unavailable" });
  }
  next();
}

const isLang = (l) => typeof l === "string" && isDeckLanguage(l);
const needsUpdate = (card, lang) => !card.translations?.[lang] || card.translations[lang].stale === true;

async function loadDeck(deckId, userId, db = pool) {
  if (typeof deckId !== "string" || !UUID_RE.test(deckId)) return null;
  const { rows } = await db.query(
    `SELECT d.id, d.language, d.speech, d.translatable, d.translations, d.blocks, d.title,
            ${canEditDeckSql("d", "$2")} AS can_edit
     FROM decks d
     WHERE d.id = $1 AND d.deleted_at IS NULL AND ${canReadDeckSql("d", "$2")}`,
    [deckId, userId]
  );
  return rows[0] ?? null;
}

function cardIdsFrom(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_CARD_IDS
      || raw.some((id) => typeof id !== "string" || !UUID_RE.test(id))) return null;
  return [...new Set(raw.map((id) => id.toLowerCase()))];
}

// De kaarten die een job zou vertalen, per taal (voor de schatting).
async function cardsToTranslate(deckId, languages, cardIds, { missing }) {
  const { rows } = await pool.query(
    `SELECT id, question, answer, answer_check, speech, translations FROM cards
     WHERE deck_id = $1 AND deleted_at IS NULL
       AND (cardinality($2::uuid[]) = 0 OR id = ANY($2::uuid[]))`,
    [deckId, cardIds]
  );
  // "Ontbreekt" = geen vertaling of een verouderde (bron aangepast, 057).
  return languages.map((l) => (missing ? rows.filter((c) => needsUpdate(c, l)) : rows));
}

// Wat de schatting over het deck moet weten: welke kanten in een andere taal
// blijven (die gaan niet naar de AI).
const estimateOpts = (deck) => ({
  deckSpeech: cleanSpeech(deck.speech) ?? {},
  source: normalizeDeckLanguage(deck.language),
});

async function estimateFor(userId, deck, languages, cardIds, { missing, withDeck }) {
  const perLang = await cardsToTranslate(deck.id, languages, cardIds, { missing });
  const estimate = perLang.reduce(
    (n, cards) => n + estimateTranslationUsd(cards, 1, { withDeck, ...estimateOpts(deck) }), 0);
  const cap = await capStatus(userId, ENTITLEMENTS.AI_AUTHORING);
  const remaining = cap.cap_usd === null ? null : Math.max(0, cap.cap_usd - cap.used_usd);
  return {
    estimate_usd: estimate,
    remaining_usd: remaining,
    cap_usd: cap.cap_usd,
    affordable: remaining === null || estimate <= remaining,
    cards: perLang.reduce((n, cards) => n + cards.length, 0),
  };
}

function capError(res, est) {
  return res.status(429).json({
    error: "Daily AI limit reached", code: "ai_daily_cap_reached",
    estimate_usd: est.estimate_usd, remaining_usd: est.remaining_usd,
  });
}

// Een vertaaljob starten, of kaarten bijvoegen bij een wachtende job van
// dezelfde gebruiker voor hetzelfde deck en dezelfde talen.
async function startJob(client, { userId, deckId, languages, cardIds }) {
  const prompt = [...languages].sort().join(",");
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('ai_jobs:' || $1))`, [userId]);
  if (cardIds.length > 0) {
    const merged = await client.query(
      `UPDATE ai_jobs SET card_ids = ARRAY(SELECT DISTINCT unnest(card_ids || $4::uuid[]))
       WHERE id = (SELECT id FROM ai_jobs
                   WHERE user_id = $1 AND deck_id = $2 AND kind = 'translate' AND prompt = $3
                     AND status = 'queued' AND cardinality(card_ids) > 0
                   ORDER BY created_at DESC LIMIT 1)
         AND status = 'queued'
       RETURNING id`,
      [userId, deckId, prompt, cardIds]
    );
    if (merged.rowCount > 0) return { id: merged.rows[0].id, merged: true };
  }
  const active = await client.query(
    `SELECT COUNT(*)::int AS n FROM ai_jobs
     WHERE user_id = $1 AND kind = 'translate' AND status IN ('queued', 'running')`,
    [userId]
  );
  if (active.rows[0].n >= MAX_ACTIVE_TRANSLATE_JOBS) return { busy: true };
  const { rows } = await client.query(
    `INSERT INTO ai_jobs (user_id, deck_id, kind, prompt, card_ids)
     VALUES ($1, $2, 'translate', $3, $4::uuid[]) RETURNING id`,
    [userId, deckId, prompt, cardIds]
  );
  return { id: rows[0].id, merged: false };
}

async function deckRow(deckId) {
  return (await pool.query(`SELECT * FROM decks WHERE id = $1`, [deckId])).rows[0];
}

async function notifyDeck(deckId) {
  const deck = await deckRow(deckId);
  if (deck) await broadcastDeck(deckId, "deck_updated", deck);
}

// Eén transactie: (eventueel) de taal claimen en de job aanmaken.
async function runStart(res, { userId, deck, languages, cardIds, claim }) {
  const client = await pool.connect();
  let job;
  try {
    await client.query("BEGIN");
    if (claim) {
      const claimed = await client.query(
        `UPDATE decks SET translations = COALESCE(translations, '{}'::jsonb)
           || jsonb_build_object($2::text, jsonb_build_object(
                'status', 'running', 'by', $3::text, 'at', NOW()))
         WHERE id = $1 AND deleted_at IS NULL AND translatable
           AND NOT (COALESCE(translations, '{}'::jsonb) ? $2)
         RETURNING id`,
        [deck.id, claim, userId]
      );
      if (claimed.rowCount === 0) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "Translation exists", code: "translation_exists" });
      }
    }
    job = await startJob(client, { userId, deckId: deck.id, languages, cardIds });
    if (job.busy) {
      await client.query("ROLLBACK");
      return res.status(429).json({ error: "Too many translations in progress", code: "ai_jobs_busy" });
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  if (claim) notifyDeck(deck.id).catch((err) => console.error("[translations] broadcast:", err));
  if (!job.merged) enqueueJob(job.id);
  res.status(202).json({ job: await fetchJob(job.id) });
}

// ========================
// SCHATTING
// ========================
router.post("/estimate", authMiddleware, async (req, res) => {
  const { deck_id, languages, card_ids, missing } = req.body ?? {};
  try {
    const deck = await loadDeck(deck_id, req.user.id);
    if (!deck) return res.status(404).json({ error: "Deck not found" });
    const ids = cardIdsFrom(card_ids);
    if (ids === null) return res.status(400).json({ error: "card_ids must be card ids" });
    const existing = Object.keys(deck.translations ?? {});
    const langs = languages === undefined ? existing : languages;
    if (!Array.isArray(langs) || langs.some((l) => !isLang(l))) {
      return res.status(400).json({ error: "languages must be language codes" });
    }
    // Losse teksten (kaarten die de app nog niet naar de server stuurde):
    // de schatting voor die teksten in alle gegeven talen.
    if (req.body.cards !== undefined) {
      const raw = req.body.cards;
      if (!Array.isArray(raw) || raw.length > MAX_CARD_IDS
          || raw.some((c) => !c || typeof c.question !== "string" || typeof c.answer !== "string")) {
        return res.status(400).json({ error: "cards must be {question, answer}" });
      }
      const cards = raw.map((c) => ({
        question: c.question, answer: c.answer, answer_check: c.answer_check ?? null,
        speech: cleanSpeech(c.speech) ?? null,
      }));
      const estimate = langs.length === 0 ? 0 : estimateTranslationUsd(cards, langs.length, { withDeck: false, ...estimateOpts(deck) });
      const cap = await capStatus(req.user.id, ENTITLEMENTS.AI_AUTHORING);
      const remaining = cap.cap_usd === null ? null : Math.max(0, cap.cap_usd - cap.used_usd);
      return res.json({
        estimate_usd: estimate, remaining_usd: remaining, cap_usd: cap.cap_usd,
        affordable: remaining === null || estimate <= remaining,
        cards: cards.length * langs.length, languages: langs,
      });
    }
    const est = await estimateFor(req.user.id, deck, langs, ids, {
      missing: missing === true,
      withDeck: langs.some((l) => !existing.includes(l)),
    });
    res.json({ ...est, languages: langs });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

// ========================
// NIEUWE TAAL
// ========================
router.post("/", authMiddleware, requireAi, requireEntitlement(ENTITLEMENTS.AI_AUTHORING), aiLimiter,
  async (req, res) => {
    const { deck_id, language } = req.body ?? {};
    if (!isLang(language)) return res.status(400).json({ error: "language must be a language code" });
    try {
      const deck = await loadDeck(deck_id, req.user.id);
      if (!deck) return res.status(404).json({ error: "Deck not found" });
      if (!deck.language) {
        return res.status(400).json({ error: "Deck has no language", code: "deck_language_missing" });
      }
      if (language === deck.language) {
        return res.status(400).json({ error: "That is the deck's own language", code: "source_language" });
      }
      if (!deck.translatable) {
        return res.status(403).json({ error: "Translating is turned off for this deck", code: "not_translatable" });
      }
      if (deck.translations?.[language]) {
        return res.status(409).json({ error: "Translation exists", code: "translation_exists" });
      }
      const est = await estimateFor(req.user.id, deck, [language], [], { missing: true, withDeck: true });
      if (!est.affordable) return capError(res, est);
      await runStart(res, { userId: req.user.id, deck, languages: [language], cardIds: [], claim: language });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: "Server error" });
    }
  });

// ========================
// ONTBREKENDE KAARTEN BIJWERKEN (volger, eigen tegoed)
// ========================
router.post("/fill", authMiddleware, requireAi, requireEntitlement(ENTITLEMENTS.AI_AUTHORING), aiLimiter,
  async (req, res) => {
    const { deck_id, language } = req.body ?? {};
    if (!isLang(language)) return res.status(400).json({ error: "language must be a language code" });
    try {
      const deck = await loadDeck(deck_id, req.user.id);
      if (!deck) return res.status(404).json({ error: "Deck not found" });
      if (!deck.translations?.[language]) {
        return res.status(404).json({ error: "No such translation", code: "translation_not_found" });
      }
      const est = await estimateFor(req.user.id, deck, [language], [], { missing: true, withDeck: false });
      if (est.cards === 0) return res.status(200).json({ job: null });
      if (!est.affordable) return capError(res, est);
      await runStart(res, { userId: req.user.id, deck, languages: [language], cardIds: [], claim: null });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: "Server error" });
    }
  });

// ========================
// "JA": KAARTEN OPNIEUW VERTALEN NA EEN BEWERKING (schrijver, eigen tegoed)
// ========================
router.post("/cards", authMiddleware, requireAi, requireEntitlement(ENTITLEMENTS.AI_AUTHORING), aiLimiter,
  async (req, res) => {
    const { deck_id, card_ids, languages } = req.body ?? {};
    const ids = cardIdsFrom(card_ids);
    if (!ids || ids.length === 0) return res.status(400).json({ error: "card_ids is required" });
    try {
      const deck = await loadDeck(deck_id, req.user.id);
      if (!deck) return res.status(404).json({ error: "Deck not found" });
      if (!deck.can_edit) return res.status(403).json({ error: "Not allowed" });
      const existing = Object.keys(deck.translations ?? {});
      const langs = languages === undefined ? existing : languages;
      if (!Array.isArray(langs) || langs.some((l) => !existing.includes(l))) {
        return res.status(400).json({ error: "languages must be translations of this deck" });
      }
      if (langs.length === 0) return res.status(200).json({ job: null });
      const found = await pool.query(
        `SELECT COUNT(*)::int AS n FROM cards WHERE id = ANY($1::uuid[]) AND deck_id = $2 AND deleted_at IS NULL`,
        [ids, deck.id]
      );
      if (found.rows[0].n !== ids.length) {
        return res.status(400).json({ error: "card_ids contains cards that are not in this deck" });
      }
      const est = await estimateFor(req.user.id, deck, langs, ids, { missing: false, withDeck: false });
      if (!est.affordable) return capError(res, est);
      await runStart(res, { userId: req.user.id, deck, languages: langs, cardIds: ids, claim: null });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: "Server error" });
    }
  });

// ========================
// OVERZICHT
// ========================
router.get("/decks/:deckId", authMiddleware, async (req, res) => {
  try {
    const deck = await loadDeck(req.params.deckId, req.user.id);
    if (!deck) return res.status(404).json({ error: "Deck not found" });
    const langs = Object.keys(deck.translations ?? {});
    const counts = await pool.query(
      `SELECT l.language,
              COUNT(c.id) FILTER (WHERE NOT (COALESCE(c.translations, '{}'::jsonb) ? l.language))::int AS missing,
              COUNT(c.id) FILTER (WHERE (c.translations->l.language->>'stale')::boolean IS TRUE)::int AS stale,
              COUNT(c.id) FILTER (WHERE c.translations->l.language->>'source' = 'ai')::int AS ai,
              COUNT(c.id) FILTER (WHERE c.translations->l.language->>'source' = 'reviewed')::int AS reviewed,
              COUNT(c.id) FILTER (WHERE c.translations->l.language->>'source' = 'human')::int AS human
       FROM unnest($2::text[]) AS l(language)
       LEFT JOIN cards c ON c.deck_id = $1 AND c.deleted_at IS NULL
       GROUP BY l.language`,
      [deck.id, langs]
    );
    const byLang = new Map(counts.rows.map((r) => [r.language, r]));
    const reports = deck.can_edit
      ? (await pool.query(
        `SELECT r.id, r.card_id, r.language, r.text, r.created_at, u.username
         FROM translation_reports r LEFT JOIN users u ON u.id = r.user_id
         WHERE r.deck_id = $1 AND r.resolved_at IS NULL
         ORDER BY r.created_at DESC LIMIT 200`,
        [deck.id]
      )).rows
      : [];
    res.json({
      source_language: deck.language,
      translatable: deck.translatable,
      can_edit: deck.can_edit,
      languages: langs.map((l) => ({
        language: l,
        status: deck.translations[l]?.status ?? "ready",
        title: deck.translations[l]?.title ?? null,
        // Voortgang van een lopende vertaling: { done, total } kaarten.
        progress: deck.translations[l]?.progress ?? null,
        created_at: deck.translations[l]?.at ?? null,
        missing: byLang.get(l)?.missing ?? 0,
        // Bron aangepast na het vertalen: wordt nog gevraagd, met waarschuwing.
        stale: byLang.get(l)?.stale ?? 0,
        sources: { ai: byLang.get(l)?.ai ?? 0, reviewed: byLang.get(l)?.reviewed ?? 0, human: byLang.get(l)?.human ?? 0 },
      })),
      reports,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

// ========================
// DE KAARTEN IN ÉÉN TAAL (lezer)
// ========================
// De app bewaart alleen de taal waarin je oefent; "Kaarten bekijken" voor
// een andere taal haalt ze hier op.
router.get("/decks/:deckId/cards/:lang", authMiddleware, async (req, res) => {
  const { lang } = req.params;
  if (!isLang(lang)) return res.status(400).json({ error: "language must be a language code" });
  try {
    const deck = await loadDeck(req.params.deckId, req.user.id);
    if (!deck) return res.status(404).json({ error: "Deck not found" });
    if (!deck.translations?.[lang]) {
      return res.status(404).json({ error: "No such translation", code: "translation_not_found" });
    }
    const { rows } = await pool.query(
      `SELECT id, question, answer, sort_key, translations->$2 AS translation
       FROM cards WHERE deck_id = $1 AND deleted_at IS NULL
       ORDER BY sort_key NULLS LAST, created_at, id`,
      [deck.id, lang]
    );
    res.json({ language: lang, can_edit: deck.can_edit, cards: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

// ========================
// DECKTEKST VAN EEN VERTALING (schrijver)
// ========================
router.put("/decks/:deckId/:lang", authMiddleware, async (req, res) => {
  const { lang } = req.params;
  const { title, description, blocks, tags } = req.body ?? {};
  const invalid = invalidTags(tags) ?? invalidString(title, "title", LIMITS.TITLE_MAX)
    ?? (description !== undefined && description !== null
      ? invalidString(description, "description", LIMITS.DESCRIPTION_MAX) : null);
  if (invalid) return res.status(400).json({ error: invalid });
  if (blocks !== undefined && (blocks === null || typeof blocks !== "object" || Array.isArray(blocks)
      || Object.values(blocks).some((v) => typeof v !== "string" || v.trim() === "" || v.length > MAX_BLOCK_NAME))) {
    return res.status(400).json({ error: "blocks must map block ids to names" });
  }
  try {
    const deck = await loadDeck(req.params.deckId, req.user.id);
    if (!deck) return res.status(404).json({ error: "Deck not found" });
    if (!deck.can_edit) return res.status(403).json({ error: "Not allowed" });
    if (!deck.translations?.[lang]) return res.status(404).json({ error: "No such translation" });
    const patch = {};
    if (typeof title === "string" && title.trim()) patch.title = title.trim();
    if (description !== undefined) patch.description = description ?? "";
    if (blocks !== undefined) patch.blocks = Object.fromEntries(Object.entries(blocks).map(([k, v]) => [k, v.trim()]));
    if (Array.isArray(tags)) patch.tags = cleanTags(tags);
    await pool.query(
      `UPDATE decks SET translations = jsonb_set(translations, ARRAY[$2::text],
         (translations->$2) || $3::jsonb)
       WHERE id = $1 AND translations ? $2`,
      [deck.id, lang, JSON.stringify(patch)]
    );
    const row = await deckRow(deck.id);
    broadcastDeck(deck.id, "deck_updated", row).catch((err) => console.error("[translations] broadcast:", err));
    res.json(row);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

// ========================
// TAAL VERWIJDEREN (schrijver)
// ========================
router.delete("/decks/:deckId/:lang", authMiddleware, async (req, res) => {
  const { lang } = req.params;
  const client = await pool.connect();
  try {
    const deck = await loadDeck(req.params.deckId, req.user.id, client);
    if (!deck) return res.status(404).json({ error: "Deck not found" });
    if (!deck.can_edit) return res.status(403).json({ error: "Not allowed" });
    if (!deck.translations?.[lang]) return res.status(404).json({ error: "No such translation" });
    await client.query("BEGIN");
    await client.query(`UPDATE decks SET translations = NULLIF(translations - $2, '{}'::jsonb) WHERE id = $1`,
      [deck.id, lang]);
    const cards = await keepKnowledgeFresh(client, deck.id, () => client.query(
      `UPDATE cards c SET translations = NULLIF(c.translations - $2, '{}'::jsonb)
       WHERE c.deck_id = $1 AND c.translations ? $2
       RETURNING c.*, ${dependsOnSql("c")}`,
      [deck.id, lang]
    ));
    // Wie in die taal oefende gaat terug naar de brontaal.
    await client.query(
      `UPDATE deck_language_choice SET language = NULL, updated_at = NOW()
       WHERE deck_id = $1 AND language = $2`,
      [deck.id, lang]
    );
    await client.query("COMMIT");
    notifyDeck(deck.id).catch((err) => console.error("[translations] broadcast:", err));
    for (const card of cards.rows) {
      broadcastDeck(deck.id, "card_updated", card).catch(() => {});
    }
    res.json({ ok: true });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error(err);
    res.status(500).json({ error: "Server error" });
  } finally {
    client.release();
  }
});

// ========================
// KAARTVERTALING BEWERKEN (schrijver)
// ========================
router.put("/cards/:cardId/:lang", authMiddleware, async (req, res) => {
  const { cardId, lang } = req.params;
  if (!UUID_RE.test(cardId)) return res.status(404).json({ error: "Card not found" });
  const clean = cleanCardTranslation(req.body ?? {});
  if (!clean) return res.status(400).json({ error: "question and answer are required" });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const current = await client.query(
      `SELECT c.translations, c.deck_id, d.translations AS deck_translations
       FROM cards c JOIN decks d ON d.id = c.deck_id
       WHERE c.id = $1 AND c.deleted_at IS NULL AND d.deleted_at IS NULL
         AND ${canEditDeckSql("d", "$2")}
       FOR UPDATE OF c`,
      [cardId, req.user.id]
    );
    if (current.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Card not found" });
    }
    if (!current.rows[0].deck_translations?.[lang]) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "No such translation" });
    }
    const before = current.rows[0].translations?.[lang];
    const source = before && (before.source === "ai" || before.source === "reviewed") ? "reviewed" : "human";
    const value = { ...clean, source, by: req.user.id, at: new Date().toISOString() };
    const { rows } = await keepKnowledgeFresh(client, current.rows[0].deck_id, () => client.query(
      `UPDATE cards c SET translations = jsonb_set(COALESCE(c.translations, '{}'::jsonb),
         ARRAY[$2::text], $3::jsonb)
       WHERE c.id = $1
       RETURNING c.*, ${dependsOnSql("c")}`,
      [cardId, lang, JSON.stringify(value)]
    ));
    await client.query("COMMIT");
    broadcastDeck(rows[0].deck_id, "card_updated", rows[0]).catch(() => {});
    res.json(rows[0]);
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error(err);
    res.status(500).json({ error: "Server error" });
  } finally {
    client.release();
  }
});

// ========================
// EIGEN TAALKEUZE
// ========================
router.put("/choice/:deckId", authMiddleware, async (req, res) => {
  const { language } = req.body ?? {};
  if (language !== null && !isLang(language)) {
    return res.status(400).json({ error: "language must be a language code or null" });
  }
  try {
    const deck = await loadDeck(req.params.deckId, req.user.id);
    if (!deck) return res.status(404).json({ error: "Deck not found" });
    const value = language === null || language === deck.language ? null : language;
    if (value !== null && !deck.translations?.[value]) {
      return res.status(404).json({ error: "No such translation", code: "translation_not_found" });
    }
    await setLanguageChoice(pool, req.user.id, deck.id, value);
    // Een ontvanger heeft nu misschien tags in die taal (migratie 059).
    const { rows: [ch] } = await pool.query(
      `SELECT tags FROM deck_language_choice WHERE user_id = $1 AND deck_id = $2`,
      [req.user.id, deck.id]
    );
    res.json({ deck_id: deck.id, chosen_language: value, ...(ch?.tags ? { tags: ch.tags } : {}) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

// ========================
// VERTAALFOUT MELDEN
// ========================
router.post("/report", authMiddleware, async (req, res) => {
  const { card_id, language, text } = req.body ?? {};
  if (typeof card_id !== "string" || !UUID_RE.test(card_id)) return res.status(404).json({ error: "Card not found" });
  if (!isLang(language)) return res.status(400).json({ error: "language must be a language code" });
  if (text !== undefined && (typeof text !== "string" || text.length > REPORT_MAX)) {
    return res.status(400).json({ error: `text must be at most ${REPORT_MAX} characters` });
  }
  try {
    const { rows } = await pool.query(
      `SELECT c.deck_id FROM cards c JOIN decks d ON d.id = c.deck_id
       WHERE c.id = $1 AND c.deleted_at IS NULL AND d.deleted_at IS NULL
         AND ${canReadDeckSql("d", "$2")} AND d.translations ? $3`,
      [card_id, req.user.id, language]
    );
    if (!rows[0]) return res.status(404).json({ error: "Card not found" });
    const report = await pool.query(
      `INSERT INTO translation_reports (deck_id, card_id, language, user_id, text)
       VALUES ($1, $2, $3, $4, $5) RETURNING id, created_at`,
      [rows[0].deck_id, card_id, language, req.user.id, (text ?? "").trim()]
    );
    broadcastDeck(rows[0].deck_id, "translation_reported",
      { deck_id: rows[0].deck_id, card_id, language }).catch(() => {});
    res.status(201).json(report.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

router.post("/reports/:id/resolve", authMiddleware, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: "Report not found" });
  try {
    const { rowCount } = await pool.query(
      `UPDATE translation_reports r SET resolved_at = NOW()
       FROM decks d
       WHERE r.id = $1 AND d.id = r.deck_id AND r.resolved_at IS NULL
         AND ${canEditDeckSql("d", "$2")}`,
      [req.params.id, req.user.id]
    );
    if (rowCount === 0) return res.status(404).json({ error: "Report not found" });
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

export default router;
