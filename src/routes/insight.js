// Inzichtsessies (AI_PLAN.md §6, migratie 030): live gegenereerde open vragen
// over een willekeurige combinatie decks; de AI beoordeelt het vrije antwoord.
// Online-only, kost AI-calls per sessie. Entitlement: ai_insight.
//
//   POST /insight/sessions { deck_ids, count }     → { session, questions[] }
//     (meerdere decks: hun kennisteksten aan elkaar plus de combinatietekst;
//     elke vraag test één verbinding uit die tekst)
//   GET  /insight/combined?deck_ids=a,b            → samengevoegde kennistekst
//                                                     + de combinatie (of null)
//   POST /insight/combination { deck_ids, ideas }  → combinatietekst maken (AI)
//   PUT  /insight/combination { deck_ids, content?, ideas? } → met de hand
//   GET  /insight/sessions/:id                     → sessie + vragen (hervatten)
//   POST /insight/questions/:id/answer { answer }  → { score, feedback, … }
//   POST /insight/questions/:id/chat { messages }  → { reply }
//   GET  /insight/scores                           → per deck + totaal
//   GET  /insight/history?tz_offset=60             → per deck de score per dag
//   POST /insight/quiz { deck_ids, count }         → meerkeuzevragen om te
//                                                     oefenen (niets bewaard)
//   GET  /insight/prior-knowledge                  → { items } (migratie 060)
//   PUT  /insight/prior-knowledge { items }        → { items }
//
// De rubric (modelantwoord + criteria) blijft op de server tot het antwoord
// binnen is. De inzichtscore staat los van de SRS-scores en raakt ze niet.
import { deckLanguageSql } from "../utils/translations.js";
import express from "express";
import { pool } from "../db.js";
import { authMiddleware } from "../middleware/auth.js";
import { requireEntitlement } from "../middleware/entitlements.js";
import { aiLimiter } from "../middleware/limiters.js";
import { ENTITLEMENTS } from "../config/products.js";
import { AI_LIMITS, PURPOSES, isModelChoice } from "../config/ai.js";
import { canReadDeckSql } from "../utils/deckAccess.js";
import { invalidString } from "../utils/validate.js";
import { knownWords, repairCardText, tagKnownWords, tagUntaggedScripts, untaggedWords } from "../utils/cardText.js";
import { assertWithinCap } from "../utils/aiUsage.js";
import {
  TASKS, buildInput, insightClosing, insightSchema, CONNECTIONS_HEADING,
  quizClosing, quizSchema, QUIZ_KINDS,
} from "../ai/prompts.js";
import { complete } from "../utils/aiProvider.js";
import { aiLanguage, languageRule, normalizeDeckLanguage } from "../ai/language.js";
import { requireAi, sendAiError } from "./ai.js";

const router = express.Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Inzichtscore per deck: exponentieel gewogen gemiddelde over de beantwoorde
// vragen die op dat deck leunen, oud → nieuw (recent weegt zwaarder). Elke
// vraag telt mee naar zijn aandeel in dat deck (deck_shares, migratie 052).
// Pas een getal vanaf MIN_QUESTIONS hele vragen (opgeteld aandeel): één
// gelukstreffer is geen inzicht.
export const INSIGHT_ALPHA = 0.3;
export const INSIGHT_MIN_QUESTIONS = 3;

// items oud → nieuw: een score, of { score, share } (share 0..1).
export function insightScore(itemsOldToNew) {
  const items = itemsOldToNew.map((x) =>
    typeof x === "number" ? { score: x, share: 1 } : x);
  const total = items.reduce((sum, x) => sum + x.share, 0);
  if (total < INSIGHT_MIN_QUESTIONS - 1e-9) return null;
  // Genormaliseerde gewichten: de nieuwste vraag weegt zijn aandeel, en elke
  // oudere zakt met (1 − alpha) per hele vraag die erna kwam — een vraag die
  // maar voor 30% over het deck ging, duwt oudere ook maar voor 30% weg.
  // Zonder normalisatie zou de allereerste vraag als startwaarde blijvend te
  // zwaar meetellen.
  let sum = 0;
  let weights = 0;
  let after = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    const w = items[i].share * (1 - INSIGHT_ALPHA) ** after;
    sum += w * items[i].score;
    weights += w;
    after += items[i].share;
  }
  return weights > 0 ? Math.round(sum / weights) : null;
}

// Dekking (niels, 2026-12-10): de balk op de deckkaart groeit ook met hoeveel
// inzichtsvragen er over het deck gingen, afgezet tegen de grootte van het
// deck. Een klein deck vraagt één inzichtsvraag per kaart (10 kaarten → 10),
// een groter deck naar verhouding minder (200 → 50): een machtskromme door
// die twee punten, 10 × (kaarten / 10)^(ln 5 / ln 20). score = kwaliteit (het
// gewogen gemiddelde hierboven) × dekking. Geen verval in de tijd, net als
// bij de kaartscores: de score is hoe goed je het deed toen je het deed.
const COVERAGE_EXPONENT = Math.log(5) / Math.log(20);

export function coverageTarget(cards) {
  const n = Math.max(0, cards ?? 0);
  if (n <= 10) return Math.max(1, n);
  return Math.round(10 * (n / 10) ** COVERAGE_EXPONENT);
}

// items oud → nieuw als bij insightScore; cards = kaarten in het deck.
export function deckInsight(items, cards) {
  const weight = items.reduce((sum, x) => sum + (typeof x === "number" ? 1 : x.share), 0);
  const quality = insightScore(items);
  const coverage = Math.min(1, weight / coverageTarget(cards));
  return {
    score: quality === null ? null : Math.round(quality * coverage),
    quality,
    coverage: Math.round(coverage * 100) / 100,
    weight: Math.round(weight * 10) / 10,
  };
}

// Hoeveel een vraag over elk deck gaat: deck-id → 0..1, samen 1. Uit de
// percentages van het model (refs → ids); een deck waar de vraag op leunt maar
// dat het model geen percentage gaf, krijgt het gemiddelde van de gegeven
// percentages; geeft het model niets bruikbaars, dan gelijk verdeeld.
export function deckShares(deckIds, rawShares, refs) {
  const given = new Map();
  for (const s of Array.isArray(rawShares) ? rawShares : []) {
    const id = refs.get(s?.ref);
    const pct = Number(s?.percent);
    if (id && deckIds.includes(id) && Number.isFinite(pct) && pct > 0) {
      given.set(id, (given.get(id) ?? 0) + pct);
    }
  }
  const avg = given.size > 0
    ? [...given.values()].reduce((a, b) => a + b, 0) / given.size
    : 1;
  const raw = deckIds.map((id) => [id, given.get(id) ?? avg]);
  const total = raw.reduce((sum, [, v]) => sum + v, 0);
  return Object.fromEntries(raw.map(([id, v]) => [id, Math.round((v / total) * 1000) / 1000]));
}

// Vraag zoals de client hem ziet. De rubric gaat pas mee na het antwoord.
// De instructies voor één sessie: die van elk deck (de bewerker legde ze
// vast) en wat de gebruiker er voor deze sessie aan toevoegde. Gaan als
// <instruction> naar het model, bij het maken én het beoordelen.
// De taal staat hier niet in: die bepaalt de server per sessie
// (sessionLanguage) en gaat als laatste regel, in die taal, achter de
// opdracht — zie language.js.
export function insightInstructions(decks, extra, ideas = "") {
  const parts = [];
  for (const d of decks) {
    const text = (d.insight_instructions ?? "").trim();
    if (text) parts.push(`For questions about the deck "${d.title}":\n${text}`);
  }
  // De ideeën bij de combinatietekst: ook hier, zodat het beoordelen ze kent
  // ("kan geen cyrillisch typen" gaat net zo goed over het antwoord).
  const together = (ideas ?? "").trim();
  if (together) parts.push(`For questions about these decks together:\n${together}`);
  const own = (extra ?? "").trim();
  // Het eigen verzoek van de leerling; gaat voor alles (rangorde in
  // insight_generate, prompts.js). Het label leest aiInstructions.js terug.
  if (own) parts.push(`For this session:\n${own}`);
  return parts.join("\n\n");
}

// De taal van een sessie: bij één deck de taal waarin dat deck geleerd
// wordt, bij meerdere de taal van de app (appLanguage, van de client). Zie
// aiLanguage in language.js.
export function sessionLanguage(decks, appLanguage) {
  return aiLanguage(decks.map((d) => d.language), appLanguage);
}

// Beoordelen en doorpraten: in de taal van de sessie. Sessies van vóór
// migratie 034 hebben er geen; dan dezelfde regel als bij het starten, over
// de decks van die sessie.
function questionLanguage(question, appLanguage) {
  return normalizeDeckLanguage(question.session_language)
    ?? aiLanguage(question.session_deck_languages ?? [], appLanguage);
}

function shapeQuestion(q) {
  const answered = q.answered_at !== null;
  return {
    id: q.id,
    session_id: q.session_id,
    position: q.position,
    deck_ids: q.deck_ids,
    question: q.question,
    // Mag vóór het antwoord mee: het verklapt niets, en live mode luistert
    // erin. Null bij vragen van vóór deze regel.
    answer_language: q.rubric?.answer_language ?? null,
    answer: q.answer,
    score: q.score,
    feedback: q.feedback,
    answered_at: q.answered_at,
    ...(answered
      ? {
        model_answer: q.rubric?.model_answer ?? "",
        criteria: q.rubric?.criteria ?? [],
        // De verbinding staat er pas na het antwoord bij: met zijn voorbeeld
        // zou hij de vraag voorzeggen.
        connection: q.connection ?? null,
      }
      : {}),
  };
}

const guards = [authMiddleware, requireAi, requireEntitlement(ENTITLEMENTS.AI_INSIGHT)];

// De kennisteksten van meerdere decks als één tekst: gewoon aan elkaar, elk
// onder de titel van zijn deck, in de volgorde van kiezen. Zo gaat er niets
// verloren (een AI-samenvatting liet feiten weg), kost het niets, en is hij
// altijd bij: hij volgt de deckteksten vanzelf.
export function combinedKnowledgeText(decks) {
  return decks.map((d) => `# ${d.title}\n\n${(d.content ?? "").trim()}`).join("\n\n");
}

// Meerdere decks: per vraag het deck waar hij over gaat, om en om, zodat elk
// deck evenveel vragen krijgt (hooguit één verschil). Waar het niet precies
// uitkomt, begint de rij bij een willekeurig deck: niet steeds het eerste
// deck de extra vraag. Zonder plan liet het model één deck overheersen.
export function insightPlan(count, deckCount, start = Math.floor(Math.random() * deckCount)) {
  return Array.from({ length: count }, (_, i) => `d${((start + i) % deckCount) + 1}`);
}

// ── Combinatietekst ──────────────────────────────────────────────────────────
// Per gebruiker en per set decks (gesorteerd: de volgorde van kiezen doet er
// niet toe). Zie migratie 037.

const sortedIds = (ids) => [...ids].sort();

// De verbindingen: elke "- "-regel onder "## Verbindingen". Een regel die
// alleen een streep is ("geen verbindingen") telt niet.
export function parseConnections(content) {
  const out = [];
  let inside = false;
  for (const raw of String(content ?? "").split("\n")) {
    const line = raw.trim();
    if (/^#{1,6}\s/.test(line)) {
      inside = line.replace(/^#+\s*/, "").trim().toLowerCase() === CONNECTIONS_HEADING.toLowerCase();
      continue;
    }
    if (!inside) continue;
    const m = /^[-*•]\s+(.*)$/.exec(line);
    if (!m) continue;
    const text = m[1].trim();
    if (text && !/^[-–—]+$/.test(text)) out.push(text);
  }
  return out;
}

// Welke decks een verbinding noemt: op titel, zonder hoofdletters.
export function decksInConnection(connection, decks) {
  const line = connection.toLowerCase();
  return decks.filter((d) => d.title && line.includes(d.title.toLowerCase())).map((d) => d.id);
}

// Per vraag een verbinding: steeds de minst gevraagde (eerdere sessies via
// usage, plus wat in dit plan al gekozen is), bij gelijke stand willekeurig.
export function connectionPlan(count, connections, usage = new Map(), random = Math.random) {
  const used = new Map(connections.map((c) => [c, usage.get(c) ?? 0]));
  const tiebreak = new Map(connections.map((c) => [c, random()]));
  const plan = [];
  for (let i = 0; i < count; i++) {
    let best = null;
    for (const c of connections) {
      if (best === null || used.get(c) < used.get(best)
          || (used.get(c) === used.get(best) && tiebreak.get(c) < tiebreak.get(best))) {
        best = c;
      }
    }
    plan.push(best);
    used.set(best, used.get(best) + 1);
    // Een nieuwe ronde in een nieuwe volgorde.
    tiebreak.set(best, random());
  }
  return plan;
}

// De opgeslagen combinatie voor deze decks (rijen uit loadInsightDecks), of
// null. stale: een kennistekst is veranderd sinds de combinatie gemaakt werd.
async function fetchCombination(userId, decks) {
  const { rows } = await pool.query(
    `SELECT deck_ids, ideas, content, based_on, edited_by_user, model, updated_at
     FROM insight_combinations WHERE user_id = $1 AND deck_ids = $2::uuid[]`,
    [userId, sortedIds(decks.map((d) => d.id))]
  );
  const row = rows[0];
  if (!row) return null;
  const basedOn = row.based_on ?? {};
  return {
    deck_ids: row.deck_ids,
    ideas: row.ideas,
    content: row.content,
    connections: parseConnections(row.content),
    edited_by_user: row.edited_by_user,
    model: row.model,
    updated_at: row.updated_at,
    // Alleen ideeën, nog geen tekst: dan valt er niets te verouderen.
    exists: row.content.trim() !== "",
    stale: row.content.trim() !== "" && decks.some((d) => basedOn[d.id] !== d.knowledge_hash),
  };
}

const knowledgeHashes = (decks) => Object.fromEntries(decks.map((d) => [d.id, d.knowledge_hash]));

// deck_ids uit een verzoek: een lijst deck-id's, ontdubbeld. Geeft
// { ids } of { error }.
function parseDeckIds(deckIds) {
  if (!Array.isArray(deckIds) || deckIds.length === 0
      || deckIds.some((id) => typeof id !== "string" || !UUID_RE.test(id))) {
    return { error: "deck_ids must be a non-empty array of deck ids" };
  }
  const ids = [...new Set(deckIds.map((id) => id.toLowerCase()))];
  if (ids.length > AI_LIMITS.INSIGHT_MAX_DECKS) {
    return { error: `Too many decks (max ${AI_LIMITS.INSIGHT_MAX_DECKS})` };
  }
  return { ids };
}

// De gekozen decks met hun kennistekst, in de volgorde van kiezen, of null
// als er één ontbreekt of niet leesbaar is. stale: de kaarten zijn gewijzigd
// sinds de kennistekst.
async function loadInsightDecks(ids, userId) {
  const decks = await pool.query(
    `SELECT d.id, d.title, k.content, md5(COALESCE(k.content, '')) AS knowledge_hash,
            COALESCE(k.insight_instructions, '') AS insight_instructions,
            ${deckLanguageSql("d", "$2")} AS language,
            COALESCE(
              k.based_on_cards_at IS NULL
              OR (SELECT MAX(c.updated_at) FROM cards c WHERE c.deck_id = d.id) > k.based_on_cards_at,
              false) AS stale
     FROM unnest($1::uuid[]) WITH ORDINALITY AS t(id, ord)
     JOIN decks d ON d.id = t.id
     LEFT JOIN deck_knowledge k ON k.deck_id = d.id
     WHERE d.deleted_at IS NULL AND ${canReadDeckSql("d", "$2")}
     ORDER BY t.ord`,
    [ids, userId]
  );
  return decks.rowCount === ids.length ? decks.rows : null;
}

// Elk deck heeft een kennistekst nodig; de client biedt aan hem eerst te
// maken. Geeft het 409-antwoord, of null als alles er is.
function knowledgeMissing(decks) {
  const missing = decks.filter((d) => !d.content).map((d) => d.id);
  return missing.length === 0 ? null : {
    error: "Knowledge text missing", code: "knowledge_missing", deck_ids: missing,
  };
}

// ========================
// SAMENGEVOEGDE KENNISTEKST
// ========================
// Een inzichtsessie over meerdere decks maakt zijn vragen uit één tekst over
// al die decks samen (zie combinedKnowledgeText). Hier kan de gebruiker hem
// lezen. stale: een deck heeft kaarten die zijn kennistekst nog niet kent.
//
//   GET  /insight/combined?deck_ids=a,b → { deck_ids, content, stale }
// ── Voorkennis (migratie 060) ────────────────────────────────────────────────
// Wat de gebruiker al weet buiten zijn decks ("Engels A1"). Gaat mee naar het
// maken en beoordelen van inzichtvragen en naar meerkeuze; alleen als steun:
// de kern van elke vraag komt uit de kennistekst. Bewerken mag zonder
// AI-abonnement: het is gewoon een lijst.

export const PRIOR_KNOWLEDGE_MAX_ITEMS = 30;
// Per item: het onderwerp op de eerste regel, daaronder eventueel een
// omschrijving van wat de gebruiker ervan weet.
export const PRIOR_KNOWLEDGE_MAX_LENGTH = 2000;

function cleanPriorItem(raw) {
  return raw.replace(/\r\n?/g, "\n")
    .split("\n").map((line) => line.trim().replace(/[ \t]+/g, " ")).join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function priorKnowledgeOf(userId) {
  const { rows } = await pool.query(
    `SELECT items FROM user_prior_knowledge WHERE user_id = $1`, [userId]);
  return rows[0]?.items ?? [];
}

router.get("/prior-knowledge", authMiddleware, async (req, res) => {
  try {
    res.json({ items: await priorKnowledgeOf(req.user.id) });
  } catch (err) {
    console.error("[insight] voorkennis lezen mislukt:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.put("/prior-knowledge", authMiddleware, async (req, res) => {
  const items = req.body?.items;
  if (!Array.isArray(items) || items.some((i) => typeof i !== "string" || i.includes("\u0000"))) {
    return res.status(400).json({ error: "items must be an array of strings" });
  }
  const clean = [];
  for (const raw of items) {
    const item = cleanPriorItem(raw);
    if (item === "") continue;
    if (item.length > PRIOR_KNOWLEDGE_MAX_LENGTH) {
      return res.status(400).json({ error: `items must be at most ${PRIOR_KNOWLEDGE_MAX_LENGTH} characters` });
    }
    if (!clean.some((c) => c.toLowerCase() === item.toLowerCase())) clean.push(item);
  }
  if (clean.length > PRIOR_KNOWLEDGE_MAX_ITEMS) {
    return res.status(400).json({ error: `At most ${PRIOR_KNOWLEDGE_MAX_ITEMS} items` });
  }
  try {
    await pool.query(
      `INSERT INTO user_prior_knowledge (user_id, items, updated_at) VALUES ($1, $2, NOW())
       ON CONFLICT (user_id) DO UPDATE SET items = EXCLUDED.items, updated_at = NOW()`,
      [req.user.id, clean]
    );
    res.json({ items: clean });
  } catch (err) {
    console.error("[insight] voorkennis opslaan mislukt:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/combined", authMiddleware, async (req, res) => {
  const raw = typeof req.query.deck_ids === "string" ? req.query.deck_ids.split(",") : null;
  const { ids, error } = parseDeckIds(raw);
  if (error) return res.status(400).json({ error });
  if (ids.length < 2) return res.status(400).json({ error: "deck_ids needs at least two decks" });
  try {
    const decks = await loadInsightDecks(ids, req.user.id);
    if (!decks) return res.status(404).json({ error: "Deck not found" });
    const missing = knowledgeMissing(decks);
    if (missing) return res.status(409).json(missing);
    res.json({
      deck_ids: decks.map((d) => d.id),
      content: combinedKnowledgeText(decks),
      stale: decks.some((d) => d.stale),
      combination: await fetchCombination(req.user.id, decks),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});


// ========================
// COMBINATIETEKST
// ========================
// Hoe meerdere decks samen bevraagd worden: één AI-call met de kennisteksten
// van alle decks (plus de vorige versie, als die er is), de ideeën van de
// gebruiker als instructie. Opgeslagen per gebruiker en set decks.

// Gemeenschappelijke controle voor POST en PUT: geeft { decks } of stuurt
// zelf het foutantwoord en geeft null.
async function combinationDecks(req, res) {
  const { ids, error } = parseDeckIds(req.body?.deck_ids);
  if (error) { res.status(400).json({ error }); return null; }
  if (ids.length < 2) { res.status(400).json({ error: "deck_ids needs at least two decks" }); return null; }
  const decks = await loadInsightDecks(ids, req.user.id);
  if (!decks) { res.status(404).json({ error: "Deck not found" }); return null; }
  return decks;
}

router.post("/combination", ...guards, aiLimiter, async (req, res) => {
  const { ideas, model, language } = req.body ?? {};
  const invalid = invalidString(ideas, "ideas", AI_LIMITS.COMBINATION_IDEAS_MAX);
  if (invalid) return res.status(400).json({ error: invalid });
  if (model !== undefined && model !== null && !isModelChoice(model)) {
    return res.status(400).json({ error: "Unknown model", code: "model_not_allowed" });
  }
  try {
    const decks = await combinationDecks(req, res);
    if (!decks) return;
    const missing = knowledgeMissing(decks);
    if (missing) return res.status(409).json(missing);

    await assertWithinCap(req.user.id, PURPOSES.INSIGHT_COMBINE);

    const existing = await fetchCombination(req.user.id, decks);
    // Niet meegegeven = de bewaarde ideeën houden.
    const newIdeas = (ideas ?? existing?.ideas ?? "").trim();
    const lang = sessionLanguage(decks, language);
    const { json } = await complete({
      purpose: PURPOSES.INSIGHT_COMBINE,
      system: TASKS.insight_combine.system,
      input: buildInput("insight_combine", {
        decks: decks.map((d, i) => ({ ref: `d${i + 1}`, title: d.title, knowledge: d.content })),
        ...(existing?.exists ? { current: existing.content } : {}),
      }, insightInstructions(decks, "", newIdeas), languageRule("combination", lang)),
      schema: TASKS.insight_combine.schema,
      userId: req.user.id,
      model: model ?? null,
    });

    const content = typeof json?.content === "string" ? json.content.trim() : "";
    if (!content || content.length > AI_LIMITS.COMBINATION_MAX) {
      return res.status(502).json({ error: "AI returned no usable text", code: "ai_bad_output" });
    }
    await pool.query(
      `INSERT INTO insight_combinations
         (user_id, deck_ids, ideas, content, based_on, edited_by_user, model)
       VALUES ($1, $2::uuid[], $3, $4, $5, false, $6)
       ON CONFLICT (user_id, deck_ids) DO UPDATE
         SET ideas = EXCLUDED.ideas, content = EXCLUDED.content,
             based_on = EXCLUDED.based_on, edited_by_user = false,
             model = EXCLUDED.model, updated_at = now()`,
      [req.user.id, sortedIds(decks.map((d) => d.id)), newIdeas, content,
        JSON.stringify(knowledgeHashes(decks)), model ?? null]
    );
    res.status(201).json(await fetchCombination(req.user.id, decks));
  } catch (err) {
    sendAiError(res, err);
  }
});

// Met de hand: de tekst en/of de ideeën. Gratis, geen AI. Een bewerkte tekst
// geldt als bij (based_on wordt de huidige stand): wie hem bijwerkt, kent de
// decks zoals ze nu zijn.
router.put("/combination", authMiddleware, async (req, res) => {
  const { content, ideas } = req.body ?? {};
  if (content === undefined && ideas === undefined) {
    return res.status(400).json({ error: "content or ideas is required" });
  }
  if (content !== undefined) {
    const invalid = invalidString(content, "content", AI_LIMITS.COMBINATION_MAX, { required: true });
    if (invalid) return res.status(400).json({ error: invalid });
  }
  const invalidIdeas = invalidString(ideas, "ideas", AI_LIMITS.COMBINATION_IDEAS_MAX);
  if (invalidIdeas) return res.status(400).json({ error: invalidIdeas });
  try {
    const decks = await combinationDecks(req, res);
    if (!decks) return;
    const ids = sortedIds(decks.map((d) => d.id));
    await pool.query(
      `INSERT INTO insight_combinations (user_id, deck_ids) VALUES ($1, $2::uuid[])
       ON CONFLICT (user_id, deck_ids) DO NOTHING`,
      [req.user.id, ids]
    );
    if (content !== undefined) {
      await pool.query(
        `UPDATE insight_combinations
         SET content = $3, based_on = $4, edited_by_user = true, updated_at = now()
         WHERE user_id = $1 AND deck_ids = $2::uuid[]`,
        [req.user.id, ids, content.trim(), JSON.stringify(knowledgeHashes(decks))]
      );
    }
    if (ideas !== undefined) {
      await pool.query(
        `UPDATE insight_combinations SET ideas = $3, updated_at = now()
         WHERE user_id = $1 AND deck_ids = $2::uuid[]`,
        [req.user.id, ids, (ideas ?? "").trim()]
      );
    }
    res.json(await fetchCombination(req.user.id, decks));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});


// ========================
// SESSIE STARTEN
// ========================
router.post("/sessions", ...guards, aiLimiter, async (req, res) => {
  const { deck_ids, count, model, instructions, language } = req.body ?? {};

  const { ids, error } = parseDeckIds(deck_ids);
  if (error) return res.status(400).json({ error });
  // Extra aanwijzingen voor deze sessie (naast die van de decks).
  const instructionsError = invalidString(instructions, "instructions", AI_LIMITS.INSIGHT_INSTRUCTIONS_MAX);
  if (instructionsError) return res.status(400).json({ error: instructionsError });

  // Een gekozen model geldt voor de hele sessie: vragen maken én beoordelen.
  if (model !== undefined && model !== null && !isModelChoice(model)) {
    return res.status(400).json({ error: "Unknown model", code: "model_not_allowed" });
  }
  const n = count ?? 5;
  if (!Number.isInteger(n) || n < 1 || n > AI_LIMITS.INSIGHT_MAX_QUESTIONS) {
    return res.status(400).json({
      error: `count must be an integer between 1 and ${AI_LIMITS.INSIGHT_MAX_QUESTIONS}`,
    });
  }

  try {
    const rows = await loadInsightDecks(ids, req.user.id);
    if (!rows) return res.status(404).json({ error: "Deck not found" });
    // Een verouderde tekst is een waarschuwing, geen blokkade.
    const missing = knowledgeMissing(rows);
    if (missing) return res.status(409).json(missing);
    const decks = { rows };

    // Meerdere decks: eerst de combinatietekst. De client biedt aan hem te
    // maken; een verouderde is net als een verouderde kennistekst een
    // waarschuwing.
    const combination = rows.length > 1 ? await fetchCombination(req.user.id, rows) : null;
    if (rows.length > 1 && !combination?.exists) {
      return res.status(409).json({ error: "Combination text missing", code: "combination_missing" });
    }

    await assertWithinCap(req.user.id, PURPOSES.INSIGHT_GENERATE);

    // De laatste vragen voor precies deze combinatie: niet herhalen.
    const previous = await pool.query(
      `SELECT q.question FROM insight_questions q
       JOIN insight_sessions s ON s.id = q.session_id
       WHERE s.user_id = $1
         AND s.deck_ids @> $2::uuid[] AND s.deck_ids <@ $2::uuid[]
       ORDER BY q.created_at DESC LIMIT $3`,
      [req.user.id, ids, AI_LIMITS.INSIGHT_HISTORY]
    );

    const refs = new Map(decks.rows.map((d, i) => [`d${i + 1}`, d.id]));
    const sessionInstructions = insightInstructions(decks.rows, instructions, combination?.ideas);
    const lang = sessionLanguage(decks.rows, language);
    // Eén deck: zijn eigen tekst. Meerdere: hun samengevoegde tekst, plus de
    // combinatietekst.
    const knowledge = rows.length > 1
      ? { knowledge: combinedKnowledgeText(rows), combination: combination.content }
      : {};

    // Het plan bij meerdere decks: per vraag een verbinding, de minst
    // gevraagde eerst. Zonder verbindingen (de decks hebben niets gemeen):
    // om de beurt een deck, zoals vroeger.
    let plan = null;
    if (rows.length > 1 && combination.connections.length > 0) {
      const asked = await pool.query(
        `SELECT q.connection, COUNT(*)::int AS n FROM insight_questions q
         JOIN insight_sessions s ON s.id = q.session_id
         WHERE s.user_id = $1 AND q.connection IS NOT NULL
           AND s.deck_ids @> $2::uuid[] AND s.deck_ids <@ $2::uuid[]
         GROUP BY q.connection`,
        [req.user.id, ids]
      );
      const usage = new Map(asked.rows.map((r) => [r.connection, r.n]));
      plan = connectionPlan(n, combination.connections, usage)
        .map((connection) => ({ connection }));
    } else if (rows.length > 1) {
      plan = insightPlan(n, rows.length).map((focus) => ({ focus }));
    }
    const prior = await priorKnowledgeOf(req.user.id);
    const { json } = await complete({
      purpose: PURPOSES.INSIGHT_GENERATE,
      system: TASKS.insight_generate.system,
      input: buildInput("insight_generate", {
        count: n,
        ...(prior.length > 0 ? { prior_knowledge: prior } : {}),
        decks: decks.rows.map((d, i) => ({
          ref: `d${i + 1}`,
          title: d.title,
          ...(decks.rows.length > 1 ? {} : { knowledge: d.content }),
        })),
        ...knowledge,
        ...(plan ? { plan: plan.map((p, i) => ({ question: i + 1, ...p })) } : {}),
        previous_questions: previous.rows.map((r) => r.question),
      }, sessionInstructions,
      insightClosing(lang, languageRule("insight", lang), { prior: prior.length > 0 })),
      schema: insightSchema(lang),
      userId: req.user.id,
      model: model ?? null,
    });

    // Het deck uit het plan hoort bij de plek waar het model de vraag zette,
    // dus vastgelegd vóór er lege vragen afvallen.
    const generated = (Array.isArray(json.questions) ? json.questions : [])
      .map((q, i) => q && typeof q === "object"
        ? { ...q, focus: plan?.[i]?.focus, connection: plan?.[i]?.connection ?? null }
        : q)
      .filter((q) => q && typeof q.question === "string" && q.question.trim() !== ""
        && typeof q.model_answer === "string")
      .slice(0, n);
    if (generated.length === 0) {
      return res.status(502).json({ error: "AI returned no questions", code: "ai_bad_output" });
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const session = (await client.query(
        `INSERT INTO insight_sessions (user_id, deck_ids, model, instructions, language)
         VALUES ($1, $2::uuid[], $3, $4, $5) RETURNING *`,
        [req.user.id, ids, model ?? null, sessionInstructions, lang]
      )).rows[0];

      const questions = [];
      for (const [i, q] of generated.entries()) {
        // Onbekende verwijzingen vallen weg; leunt een vraag daardoor nergens
        // meer op, dan telt hij voor alle decks van de sessie.
        // Het deck uit het plan hoort er altijd bij, vooraan; bij een
        // verbinding de decks die hij bij naam noemt.
        const planned = q.connection ? decksInConnection(q.connection, rows) : [];
        const leans = [...new Set([
          ...planned,
          ...[q.focus, ...(Array.isArray(q.deck_refs) ? q.deck_refs : [])].map((r) => refs.get(r)),
        ].filter(Boolean))];
        const deckIds = leans.length > 0 ? leans : ids;
        const row = (await client.query(
          `INSERT INTO insight_questions
             (session_id, user_id, deck_ids, position, question, rubric, connection, deck_shares)
           VALUES ($1, $2, $3::uuid[], $4, $5, $6, $7, $8) RETURNING *`,
          [
            session.id, req.user.id, deckIds, i,
            // Vergeten tags in een herkenbaar schrift (Cyrillisch) alsnog.
            tagUntaggedScripts(q.question, [
              q.answer_language,
              ...generated.map((x) => x.answer_language),
              ...rows.map((d) => d.language),
            ]),
            JSON.stringify({
              model_answer: q.model_answer,
              criteria: (Array.isArray(q.criteria) ? q.criteria : []).filter((c) => typeof c === "string"),
              // Eén taal (live mode luistert daarin); onbekend → de sessietaal.
              answer_language: normalizeDeckLanguage(q.answer_language) ?? lang,
            }),
            q.connection,
            JSON.stringify(deckShares(deckIds, q.deck_shares, refs)),
          ]
        )).rows[0];
        questions.push(shapeQuestion(row));
      }
      await client.query("COMMIT");

      res.status(201).json({
        session,
        questions,
        stale_deck_ids: decks.rows.filter((d) => d.stale).map((d) => d.id),
        combination_stale: combination?.stale ?? false,
      });
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    sendAiError(res, err);
  }
});


// ========================
// SESSIE LEZEN (hervatten)
// ========================
router.get("/sessions/:id", authMiddleware, async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) return res.status(404).json({ error: "Session not found" });
  try {
    const session = await pool.query(
      `SELECT * FROM insight_sessions WHERE id = $1 AND user_id = $2`,
      [id, req.user.id]
    );
    if (session.rowCount === 0) return res.status(404).json({ error: "Session not found" });
    const questions = await pool.query(
      `SELECT * FROM insight_questions WHERE session_id = $1 ORDER BY position`,
      [id]
    );
    res.json({ session: session.rows[0], questions: questions.rows.map(shapeQuestion) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});


// ========================
// ANTWOORD BEOORDELEN
// ========================
// Live mode (inzichtsvragen hardop): [{ language, text }], dezelfde opname
// verstaan door herkenners in andere talen dan de sessietaal.
const SPOKEN_MAX = 4;
function invalidSpoken(spoken) {
  if (spoken === undefined || spoken === null) return null;
  if (!Array.isArray(spoken) || spoken.length > SPOKEN_MAX) {
    return `spoken must be a list of at most ${SPOKEN_MAX} readings`;
  }
  for (const h of spoken) {
    if (!h || typeof h !== "object") return "each spoken reading needs a language and a text";
    const bad = invalidString(h.language, "spoken.language", 20, { required: true })
      ?? invalidString(h.text, "spoken.text", AI_LIMITS.INSIGHT_ANSWER_MAX);
    if (bad) return bad;
  }
  return null;
}

router.post("/questions/:id/answer", ...guards, aiLimiter, async (req, res) => {
  const { id } = req.params;
  const { answer, language, spoken } = req.body ?? {};
  if (!UUID_RE.test(id)) return res.status(404).json({ error: "Question not found" });

  const invalid = invalidString(answer, "answer", AI_LIMITS.INSIGHT_ANSWER_MAX, { required: true })
    ?? invalidSpoken(spoken);
  if (invalid) return res.status(400).json({ error: invalid });
  if (answer.trim() === "") return res.status(400).json({ error: "answer is required" });

  try {
    const found = await pool.query(
      `SELECT q.*, s.model AS session_model, s.instructions AS session_instructions,
              s.language AS session_language,
              ARRAY(SELECT ${deckLanguageSql("d", "$2")} FROM decks d WHERE d.id = ANY(s.deck_ids))
                AS session_deck_languages
       FROM insight_questions q JOIN insight_sessions s ON s.id = q.session_id
       WHERE q.id = $1 AND q.user_id = $2`,
      [id, req.user.id]
    );
    const question = found.rows[0];
    if (!question) return res.status(404).json({ error: "Question not found" });
    if (question.answered_at) {
      return res.status(409).json({ error: "Question already answered", code: "already_answered" });
    }

    await assertWithinCap(req.user.id, PURPOSES.INSIGHT_GRADE);

    const lang = questionLanguage(question, language);
    const prior = await priorKnowledgeOf(req.user.id);
    const { json } = await complete({
      purpose: PURPOSES.INSIGHT_GRADE,
      system: TASKS.insight_grade.system,
      input: buildInput("insight_grade", {
        question: question.question,
        ...(prior.length > 0 ? { prior_knowledge: prior } : {}),
        model_answer: question.rubric?.model_answer ?? "",
        criteria: question.rubric?.criteria ?? [],
        answer,
        // Live mode: hetzelfde antwoord zoals herkenners in andere talen het
        // verstonden (de AI reconstrueert wat er gezegd is).
        ...(spoken ? { spoken: spoken.map((h) => ({ language: h.language, text: h.text })) } : {}),
      }, question.session_instructions ?? "", languageRule("feedback", lang)),
      schema: TASKS.insight_grade.schema,
      userId: req.user.id,
      model: question.session_model ?? null,
    });

    const raw = Number(json.score);
    if (!Number.isFinite(raw)) {
      return res.status(502).json({ error: "AI returned no score", code: "ai_bad_output" });
    }
    const score = Math.max(0, Math.min(100, Math.round(raw)));
    // Met taaltags ({sr:bela kuća}) voor het voorlezen; de app toont ze
    // zonder. Vergeten tags in een herkenbaar schrift (Cyrillisch) alsnog,
    // met de talen van deze vraag en sessie.
    const sessionLangs = (await pool.query(
      `SELECT rubric ->> 'answer_language' AS l FROM insight_questions WHERE session_id = $1`,
      [question.session_id]
    )).rows.map((r) => r.l);
    // Latijns Servisch zie je niet aan het schrift: de woorden van deze
    // vraag in een andere taal dan de feedback (modelantwoord, getagde
    // stukken, het antwoord) krijgen in de feedback alsnog hun tag.
    const answerLang = question.rubric?.answer_language ?? lang;
    const vocab = knownWords([
      { lang, text: question.question },
      { lang: answerLang, text: question.rubric?.model_answer ?? "" },
      { lang: answerLang, text: answer },
      ...(spoken ?? []).map((h) => ({ lang: h.language, text: h.text })),
    ], lang);
    // Woorden van de vraag zelf in de feedbacktaal tellen niet ("dan").
    const ownWords = untaggedWords(question.question);
    const feedback = typeof json.feedback === "string"
      ? tagKnownWords(tagUntaggedScripts(json.feedback.slice(0, 4000), [
        question.rubric?.answer_language,
        ...(spoken ?? []).map((h) => h.language),
        ...sessionLangs,
        ...(question.session_deck_languages ?? []),
      ]), vocab, ownWords)
      : "";

    // answered_at IS NULL in de WHERE: twee gelijktijdige inzendingen leveren
    // één beoordeling op, de tweede krijgt 409.
    const saved = await pool.query(
      `UPDATE insight_questions
       SET answer = $2, score = $3, feedback = $4, answered_at = NOW()
       WHERE id = $1 AND answered_at IS NULL RETURNING *`,
      [id, answer, score, feedback]
    );
    if (saved.rowCount === 0) {
      return res.status(409).json({ error: "Question already answered", code: "already_answered" });
    }
    res.json(shapeQuestion(saved.rows[0]));
  } catch (err) {
    sendAiError(res, err);
  }
});


// ========================
// DOORPRATEN OVER EEN VRAAG
// ========================
// Na de beoordeling kan de leerling met de AI doorpraten over de vraag. Het
// gesprek wordt niet bewaard: de client stuurt het tot nu toe mee (oud →
// nieuw, het laatste bericht is van de leerling). Blijkt in het gesprek dat de
// beoordeling niet klopte, dan past de AI de score aan; die telt dan ook in de
// inzichtscore van de decks. De feedback blijft staan: het gesprek legt uit.
const CHAT_ROLES = new Set(["learner", "tutor"]);

function invalidChat(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return "messages is required";
  if (messages.length > AI_LIMITS.INSIGHT_CHAT_MAX_MESSAGES) {
    return `messages may hold at most ${AI_LIMITS.INSIGHT_CHAT_MAX_MESSAGES} items`;
  }
  for (const m of messages) {
    if (!m || typeof m !== "object" || !CHAT_ROLES.has(m.role)) {
      return "each message needs a role (learner or tutor)";
    }
    const invalid = invalidString(m.text, "text", AI_LIMITS.INSIGHT_CHAT_MESSAGE_MAX, { required: true });
    if (invalid) return invalid;
  }
  const last = messages[messages.length - 1];
  if (last.role !== "learner" || last.text.trim() === "") {
    return "the last message must be a non-empty learner message";
  }
  return null;
}

// De aangepaste score uit het antwoord van de AI, of null als hij blijft.
export function revisedScore(json, current) {
  if (json?.revise_score !== true || typeof json.new_score !== "number"
    || !Number.isFinite(json.new_score)) return null;
  const score = Math.max(0, Math.min(100, Math.round(json.new_score)));
  return score === current ? null : score;
}

router.post("/questions/:id/chat", ...guards, aiLimiter, async (req, res) => {
  const { id } = req.params;
  const { messages, language } = req.body ?? {};
  if (!UUID_RE.test(id)) return res.status(404).json({ error: "Question not found" });
  const invalid = invalidChat(messages);
  if (invalid) return res.status(400).json({ error: invalid });

  try {
    const found = await pool.query(
      `SELECT q.*, s.model AS session_model, s.instructions AS session_instructions,
              s.language AS session_language,
              ARRAY(SELECT ${deckLanguageSql("d", "$2")} FROM decks d WHERE d.id = ANY(s.deck_ids))
                AS session_deck_languages
       FROM insight_questions q JOIN insight_sessions s ON s.id = q.session_id
       WHERE q.id = $1 AND q.user_id = $2`,
      [id, req.user.id]
    );
    const question = found.rows[0];
    if (!question) return res.status(404).json({ error: "Question not found" });
    // Eerst antwoorden: anders lekt het gesprek de rubric vóór de beoordeling.
    if (!question.answered_at) {
      return res.status(409).json({ error: "Question not answered yet", code: "not_answered" });
    }

    await assertWithinCap(req.user.id, PURPOSES.INSIGHT_CHAT);

    const lang = questionLanguage(question, language);
    const prior = await priorKnowledgeOf(req.user.id);
    const { json } = await complete({
      purpose: PURPOSES.INSIGHT_CHAT,
      system: TASKS.insight_chat.system,
      input: buildInput("insight_chat", {
        question: question.question,
        ...(prior.length > 0 ? { prior_knowledge: prior } : {}),
        model_answer: question.rubric?.model_answer ?? "",
        criteria: question.rubric?.criteria ?? [],
        answer: question.answer ?? "",
        score: question.score,
        feedback: question.feedback ?? "",
        messages: messages.map((m) => ({ role: m.role, text: m.text })),
      }, question.session_instructions ?? "", languageRule("chat", lang)),
      schema: TASKS.insight_chat.schema,
      userId: req.user.id,
      model: question.session_model ?? null,
    });

    const reply = typeof json?.reply === "string" ? json.reply.trim().slice(0, 8000) : "";
    if (!reply) return res.status(502).json({ error: "AI returned no reply", code: "ai_bad_output" });

    const score = revisedScore(json, question.score);
    if (score === null) return res.json({ reply, score: question.score });
    // Op de score van zojuist: past een tweede gesprek hem intussen aan, dan
    // wint dat en verandert dit antwoord niets.
    const saved = await pool.query(
      `UPDATE insight_questions SET score = $2
       WHERE id = $1 AND user_id = $3 AND score = $4 RETURNING score`,
      [id, score, req.user.id, question.score]
    );
    if (saved.rowCount === 0) return res.json({ reply });
    res.json({ reply, score, previous_score: question.score });
  } catch (err) {
    sendAiError(res, err);
  }
});


// ========================
// MEERKEUZEVRAGEN (oefenen)
// ========================
// Meerkeuzevragen uit de kennisteksten, puur om te oefenen: er wordt niets
// bewaard (behalve de verbruiksregel) en geen enkele score verandert. Daarom
// gaat het goede antwoord gewoon mee naar de client, en stuurt die zelf mee
// wat er deze ronde al gevraagd is (previous_questions).
//
// De play-knop zonder selectie betekent "alles wat in beeld staat": de client
// mag dus veel decks sturen, ook zonder kennistekst. De server slaat die over
// en kiest per ronde willekeurig uit de rest (pickQuizDecks), zodat een
// volgende ronde over andere decks kan gaan.

// Hooguit maxDecks decks, binnen het budget aan tekens kennistekst (het
// eerste deck telt altijd mee, hoe lang ook). In de volgorde van kiezen.
export function pickQuizDecks(decks, {
  maxDecks = AI_LIMITS.QUIZ_MAX_DECKS,
  budget = AI_LIMITS.QUIZ_KNOWLEDGE_BUDGET,
  random = Math.random,
} = {}) {
  const shuffled = decks.map((d) => [random(), d]).sort((a, b) => a[0] - b[0]).map(([, d]) => d);
  const picked = new Set();
  let used = 0;
  for (const d of shuffled) {
    if (picked.size >= maxDecks) break;
    const size = (d.content ?? "").length;
    if (picked.size > 0 && used + size > budget) continue;
    picked.add(d);
    used += size;
  }
  return decks.filter((d) => picked.has(d));
}

function shuffled(items, random) {
  return items.map((o) => [random(), o]).sort((a, b) => a[0] - b[0]).map(([, o]) => o);
}

// Tekst uit een veld van het model, of een lijst daarvan, ontdubbeld (zonder
// op hoofdletters te letten) tegen wat [seen] al heeft.
function uniqueTexts(raw, seen, max) {
  const out = [];
  for (const v of Array.isArray(raw) ? raw : [raw]) {
    const t = typeof v === "string" ? v.trim() : "";
    if (!t || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push(t);
    if (out.length === max) break;
  }
  return out;
}

// Eén vraag van het model naar wat de client krijgt. null als er geen
// bruikbare vraag in zit, of als de soort niet in [kinds] staat.
//  - single:   opties geschud, met de plek van het goede antwoord
//              (correct_index, en ook als correct_indices);
//  - multiple: opties geschud, met de plekken van alle goede (correct_indices);
//  - match:    links in volgorde, rechts geschud; matches[i] is de plek
//              rechts die bij links[i] hoort.
// Een "multiple" met maar één bruikbaar goed antwoord wordt een "single".
export function shapeQuizQuestion(q, { random = Math.random, kinds = QUIZ_KINDS } = {}) {
  if (!q || typeof q !== "object") return null;
  const text = (v) => (typeof v === "string" ? v.trim() : "");
  const question = text(q.question);
  if (!question) return null;
  const explanation = text(q.explanation);
  let kind = QUIZ_KINDS.includes(q.kind) ? q.kind : "single";

  if (kind === "match") {
    if (!kinds.includes("match")) return null;
    const seenLeft = new Set();
    const seenRight = new Set();
    const pairs = [];
    for (const p of Array.isArray(q.pairs) ? q.pairs : []) {
      const l = text(p?.left);
      const r = text(p?.right);
      if (!l || !r || seenLeft.has(l.toLowerCase()) || seenRight.has(r.toLowerCase())) continue;
      seenLeft.add(l.toLowerCase());
      seenRight.add(r.toLowerCase());
      pairs.push([l, r]);
      if (pairs.length === 5) break;
    }
    if (pairs.length < 3) return null;
    const left = pairs.map(([l]) => l);
    const right = shuffled(pairs.map(([, r]) => r), random);
    return { kind, question, left, right, matches: pairs.map(([, r]) => right.indexOf(r)), explanation };
  }

  const seen = new Set();
  let correct = uniqueTexts(q.correct, seen, kind === "multiple" ? 3 : 1);
  if (correct.length === 0) return null;
  if (kind === "multiple" && correct.length < 2) kind = "single";
  if (!kinds.includes(kind)) return null;

  const max = kind === "single" ? 3 : 5 - correct.length;
  const distractors = uniqueTexts(q.distractors, seen, max);
  if (distractors.length < (kind === "single" ? 2 : 1)) return null;

  const options = shuffled([...correct, ...distractors], random);
  const indices = correct.map((c) => options.indexOf(c)).sort((a, b) => a - b);
  return kind === "single"
    ? { kind, question, options, correct_index: indices[0], correct_indices: indices, explanation }
    : { kind, question, options, correct_indices: indices, explanation };
}

router.post("/quiz", ...guards, aiLimiter, async (req, res) => {
  const { deck_ids, count, model, previous_questions, kinds, language } = req.body ?? {};

  if (!Array.isArray(deck_ids) || deck_ids.length === 0
      || deck_ids.some((id) => typeof id !== "string" || !UUID_RE.test(id))) {
    return res.status(400).json({ error: "deck_ids must be a non-empty array of deck ids" });
  }
  const ids = [...new Set(deck_ids.map((id) => id.toLowerCase()))];
  if (ids.length > AI_LIMITS.QUIZ_MAX_REQUEST_DECKS) {
    return res.status(400).json({ error: `Too many decks (max ${AI_LIMITS.QUIZ_MAX_REQUEST_DECKS})` });
  }
  if (model !== undefined && model !== null && !isModelChoice(model)) {
    return res.status(400).json({ error: "Unknown model", code: "model_not_allowed" });
  }
  const n = count ?? 5;
  if (!Number.isInteger(n) || n < 1 || n > AI_LIMITS.QUIZ_MAX_QUESTIONS) {
    return res.status(400).json({
      error: `count must be an integer between 1 and ${AI_LIMITS.QUIZ_MAX_QUESTIONS}`,
    });
  }
  // Welke soorten vragen de client kan tonen. Zonder: alleen "single" — een
  // oudere app kent de andere niet.
  const allowedKinds = kinds ?? ["single"];
  if (!Array.isArray(allowedKinds) || allowedKinds.length === 0
      || allowedKinds.some((k) => !QUIZ_KINDS.includes(k))) {
    return res.status(400).json({ error: `kinds must be a non-empty array of ${QUIZ_KINDS.join(", ")}` });
  }
  const previous = previous_questions ?? [];
  if (!Array.isArray(previous) || previous.length > AI_LIMITS.QUIZ_HISTORY
      || previous.some((q) => typeof q !== "string" || q.length > AI_LIMITS.QUIZ_HISTORY_ITEM_MAX)) {
    return res.status(400).json({
      error: `previous_questions must be an array of at most ${AI_LIMITS.QUIZ_HISTORY} strings`,
    });
  }

  try {
    // Alleen wat ik kan lezen; een deck dat (inmiddels) weg is doet gewoon
    // niet mee. Niets leesbaars: 404.
    const { rows } = await pool.query(
      `SELECT d.id, d.title, k.content,
              COALESCE(k.insight_instructions, '') AS insight_instructions,
              ${deckLanguageSql("d", "$2")} AS language,
              COALESCE(
                k.based_on_cards_at IS NULL
                OR (SELECT MAX(c.updated_at) FROM cards c WHERE c.deck_id = d.id) > k.based_on_cards_at,
                false) AS stale
       FROM unnest($1::uuid[]) WITH ORDINALITY AS t(id, ord)
       JOIN decks d ON d.id = t.id
       LEFT JOIN deck_knowledge k ON k.deck_id = d.id
       WHERE d.deleted_at IS NULL AND ${canReadDeckSql("d", "$2")}
       ORDER BY t.ord`,
      [ids, req.user.id]
    );
    if (rows.length === 0) return res.status(404).json({ error: "Deck not found" });

    const ready = rows.filter((d) => (d.content ?? "").trim() !== "");
    const skipped = rows.filter((d) => !ready.includes(d)).map((d) => d.id);
    if (ready.length === 0) {
      return res.status(409).json({
        error: "Knowledge text missing", code: "knowledge_missing", deck_ids: skipped,
      });
    }

    await assertWithinCap(req.user.id, PURPOSES.QUIZ_GENERATE);

    const decks = pickQuizDecks(ready);
    const refs = new Map(decks.map((d, i) => [`d${i + 1}`, d.id]));
    const lang = sessionLanguage(decks, language);

    const prior = await priorKnowledgeOf(req.user.id);
    const { json } = await complete({
      purpose: PURPOSES.QUIZ_GENERATE,
      system: TASKS.quiz_generate.system,
      input: buildInput("quiz_generate", {
        count: n,
        ...(prior.length > 0 ? { prior_knowledge: prior } : {}),
        kinds: [...new Set(allowedKinds)],
        decks: decks.map((d, i) => ({ ref: `d${i + 1}`, title: d.title, knowledge: d.content })),
        previous_questions: previous,
      }, insightInstructions(decks, ""),
      quizClosing(lang, languageRule("quiz", lang), { prior: prior.length > 0 })),
      schema: quizSchema(lang),
      userId: req.user.id,
      model: model ?? null,
    });

    const questions = [];
    for (const q of (Array.isArray(json?.questions) ? json.questions : [])) {
      const shaped = shapeQuizQuestion(q, { kinds: allowedKinds });
      if (!shaped) continue;
      // Onbekende verwijzingen vallen weg; zonder verwijzing telt de vraag
      // voor alle decks van deze ronde.
      const leans = [...new Set(
        (Array.isArray(q.deck_refs) ? q.deck_refs : []).map((r) => refs.get(r)).filter(Boolean)
      )];
      questions.push({ ...shaped, deck_ids: leans.length > 0 ? leans : decks.map((d) => d.id) });
      if (questions.length === n) break;
    }
    if (questions.length === 0) {
      return res.status(502).json({ error: "AI returned no questions", code: "ai_bad_output" });
    }

    res.json({
      questions,
      language: lang,
      // Waar deze ronde uit geput is, wat geen kennistekst heeft, en welke
      // teksten achterlopen op hun kaarten (een waarschuwing, geen blokkade).
      deck_ids: decks.map((d) => d.id),
      skipped_deck_ids: skipped,
      stale_deck_ids: decks.filter((d) => d.stale).map((d) => d.id),
    });
  } catch (err) {
    sendAiError(res, err);
  }
});


// ========================
// INZICHTSCORES
// ========================
// Per deck waar ik (nog) bij kan, plus het totaal (gemiddelde van de decks met
// een score). Gratis te lezen: wie zijn abonnement verliest houdt zijn score.
// De beantwoorde vragen van een gebruiker, per (vraag, deck) met het aandeel,
// oud → nieuw; day = de dag in de tijdzone van de client (minuten vanaf UTC).
async function answeredByDeck(userId, tzOffset = 0) {
  const { rows } = await pool.query(
    `SELECT q.score, q.answered_at, deck_id,
            to_char((q.answered_at AT TIME ZONE 'UTC') + make_interval(mins => $2),
                    'YYYY-MM-DD') AS day,
            -- Vragen van vóór 052 hebben geen aandelen: gelijk verdeeld.
            COALESCE((q.deck_shares ->> deck_id::text)::float8,
                     1.0 / cardinality(q.deck_ids)) AS share
     FROM insight_questions q
     CROSS JOIN LATERAL unnest(q.deck_ids) AS deck_id
     JOIN decks d ON d.id = deck_id AND d.deleted_at IS NULL AND ${canReadDeckSql("d", "$1")}
     WHERE q.user_id = $1 AND q.answered_at IS NOT NULL
     ORDER BY q.answered_at ASC, q.position ASC`,
    [userId, tzOffset]
  );
  const byDeck = new Map();
  for (const row of rows) {
    if (!byDeck.has(row.deck_id)) byDeck.set(row.deck_id, []);
    byDeck.get(row.deck_id).push(row);
  }
  return byDeck;
}

async function cardCounts(deckIds) {
  if (deckIds.length === 0) return new Map();
  const { rows } = await pool.query(
    `SELECT deck_id, COUNT(*)::int AS n FROM cards
     WHERE deck_id = ANY($1::uuid[]) AND deleted_at IS NULL GROUP BY deck_id`,
    [deckIds]
  );
  return new Map(rows.map((r) => [r.deck_id, r.n]));
}

function tzOffsetOf(req) {
  const n = Number(req.query.tz_offset ?? 0);
  return Number.isInteger(n) && Math.abs(n) <= 14 * 60 ? n : 0;
}

router.get("/scores", authMiddleware, async (req, res) => {
  try {
    const byDeck = await answeredByDeck(req.user.id);
    const counts = await cardCounts([...byDeck.keys()]);
    const decks = [...byDeck.entries()].map(([deckId, list]) => ({
      deck_id: deckId,
      ...deckInsight(list.map((r) => ({ score: r.score, share: r.share })), counts.get(deckId) ?? 0),
      questions: list.length,
      target: coverageTarget(counts.get(deckId) ?? 0),
      last_answered_at: list[list.length - 1].answered_at,
    }));
    const scored = decks.filter((d) => d.score !== null);
    res.json({
      decks,
      total: scored.length > 0
        ? Math.round(scored.reduce((sum, d) => sum + d.score, 0) / scored.length)
        : null,
      min_questions: INSIGHT_MIN_QUESTIONS,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

// Inzichtscore per deck per dag: na de laatste vraag van elke dag waarop er
// een vraag over het deck beantwoord werd. Berekend uit de bewaarde
// antwoorden, met de deckgrootte van die dag (deck_stats.total_cards, anders
// de huidige), dus ook terug tot de eerste vraag. ?tz_offset = minuten vanaf
// UTC van de client, voor de daggrens.
router.get("/history", authMiddleware, async (req, res) => {
  try {
    const byDeck = await answeredByDeck(req.user.id, tzOffsetOf(req));
    const ids = [...byDeck.keys()];
    const counts = await cardCounts(ids);
    const sizes = new Map();
    if (ids.length > 0) {
      const { rows } = await pool.query(
        `SELECT deck_id, to_char(date, 'YYYY-MM-DD') AS day, total_cards
         FROM deck_stats
         WHERE user_id = $1 AND deck_id = ANY($2::uuid[]) AND total_cards IS NOT NULL
         ORDER BY date ASC`,
        [req.user.id, ids]
      );
      for (const r of rows) {
        if (!sizes.has(r.deck_id)) sizes.set(r.deck_id, []);
        sizes.get(r.deck_id).push(r);
      }
    }
    const sizeOn = (deckId, day) => {
      let n = null;
      for (const r of sizes.get(deckId) ?? []) {
        if (r.day > day) break;
        n = r.total_cards;
      }
      return n ?? counts.get(deckId) ?? 0;
    };

    const decks = [...byDeck.entries()].map(([deckId, list]) => {
      const days = [];
      const items = [];
      list.forEach((r, i) => {
        items.push({ score: r.score, share: r.share });
        if (i + 1 < list.length && list[i + 1].day === r.day) return;
        days.push({ date: r.day, ...deckInsight(items, sizeOn(deckId, r.day)) });
      });
      return { deck_id: deckId, days };
    });
    res.json({ decks });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

export default router;
