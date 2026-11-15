// Bewaarde instructies (migratie 034): wat een gebruiker bij een AI-opdracht
// typte en zelf bewaarde, om het bij een volgende opdracht met één tik terug
// te zetten in plaats van opnieuw te typen.
//
//   GET    /ai/instructions?purpose=insight&deck_ids=a,b
//            → { saved: [...], recent: [...] }
//   POST   /ai/instructions { purpose, text, deck_ids }   bewaren
//   PATCH  /ai/instructions/:id { text?, deck_ids? }       aanpassen
//   DELETE /ai/instructions/:id                            weggooien
//
// Alleen op verzoek: de server bewaart hier nooit zelf iets. "recent" komt uit
// wat er al was (de prompt van eerdere AI-opdrachten, de sessie-instructies
// van eerdere inzichtsessies) en wordt niet apart opgeslagen.
//
// purpose: "insight" (inzichtvragen), "generate" (kaarten maken) of "edit"
// (kaarten aanpassen). deck_ids: de decks waarbij hij hoort; leeg = elk deck.
import express from "express";
import { pool } from "../db.js";
import { authMiddleware } from "../middleware/auth.js";
import { invalidString } from "../utils/validate.js";
import { AI_LIMITS } from "../config/ai.js";

const router = express.Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PURPOSES = ["insight", "generate", "edit"];
const RECENT_MAX = 10;
// Zie insightInstructions in routes/insight.js: het eigen deel van de
// gebruiker staat als laatste, na deze kop.
const SESSION_MARKER = "For this session:\n";

function parseDeckIds(value) {
  if (value === undefined || value === null || value === "") return [];
  const list = Array.isArray(value) ? value : String(value).split(",");
  if (list.length > AI_LIMITS.INSIGHT_MAX_DECKS
      || list.some((id) => typeof id !== "string" || !UUID_RE.test(id.trim()))) {
    return null;
  }
  return [...new Set(list.map((id) => id.trim().toLowerCase()))];
}

const shape = (r) => ({
  id: r.id,
  purpose: r.purpose,
  text: r.text,
  deck_ids: r.deck_ids,
  created_at: r.created_at,
  updated_at: r.updated_at,
});

router.get("/", authMiddleware, async (req, res) => {
  const { purpose } = req.query;
  if (!PURPOSES.includes(purpose)) {
    return res.status(400).json({ error: `purpose must be one of: ${PURPOSES.join(", ")}` });
  }
  const deckIds = parseDeckIds(req.query.deck_ids);
  if (deckIds === null) return res.status(400).json({ error: "deck_ids must be a list of deck ids" });
  const anyDeck = deckIds.length === 0;

  try {
    // Eerst die bij deze decks horen, dan de algemene; daarbinnen recent.
    const saved = await pool.query(
      `SELECT * FROM ai_saved_instructions
       WHERE user_id = $1 AND purpose = $2
         AND ($3 OR cardinality(deck_ids) = 0 OR deck_ids && $4::uuid[])
       ORDER BY (cardinality(deck_ids) = 0), updated_at DESC`,
      [req.user.id, purpose, anyDeck, deckIds]
    );

    let rows;
    if (purpose === "insight") {
      rows = (await pool.query(
        `SELECT instructions AS text FROM insight_sessions
         WHERE user_id = $1 AND position($4 in instructions) > 0
           AND ($2 OR deck_ids && $3::uuid[])
         ORDER BY created_at DESC LIMIT 50`,
        [req.user.id, anyDeck, deckIds, SESSION_MARKER]
      )).rows.map((r) => r.text.slice(r.text.lastIndexOf(SESSION_MARKER) + SESSION_MARKER.length));
    } else {
      rows = (await pool.query(
        `SELECT prompt AS text FROM ai_jobs
         WHERE user_id = $1 AND kind = $2 AND prompt <> ''
           AND ($3 OR deck_id = ANY($4::uuid[]))
         ORDER BY created_at DESC LIMIT 50`,
        [req.user.id, purpose, anyDeck, deckIds]
      )).rows.map((r) => r.text);
    }

    const known = new Set(saved.rows.map((r) => r.text.trim()));
    const recent = [];
    for (const text of rows.map((t) => t.trim())) {
      if (!text || known.has(text)) continue;
      known.add(text);
      recent.push({ text });
      if (recent.length >= RECENT_MAX) break;
    }
    res.json({ saved: saved.rows.map(shape), recent });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

router.post("/", authMiddleware, async (req, res) => {
  const { purpose, text } = req.body ?? {};
  if (!PURPOSES.includes(purpose)) {
    return res.status(400).json({ error: `purpose must be one of: ${PURPOSES.join(", ")}` });
  }
  const invalid = invalidString(text, "text", AI_LIMITS.PROMPT_MAX, { required: true });
  if (invalid) return res.status(400).json({ error: invalid });
  if (text.trim() === "") return res.status(400).json({ error: "text is required" });
  const deckIds = parseDeckIds(req.body.deck_ids);
  if (deckIds === null) return res.status(400).json({ error: "deck_ids must be a list of deck ids" });

  try {
    const count = await pool.query(
      `SELECT COUNT(*)::int AS n FROM ai_saved_instructions WHERE user_id = $1`,
      [req.user.id]
    );
    if (count.rows[0].n >= AI_LIMITS.SAVED_INSTRUCTIONS_MAX) {
      return res.status(409).json({
        error: `Too many saved instructions (max ${AI_LIMITS.SAVED_INSTRUCTIONS_MAX})`,
        code: "too_many_instructions",
      });
    }
    // Dezelfde tekst nog eens bewaren voegt de decks samen. Was hij al
    // algemeen (geen decks), of nu algemeen bedoeld, dan blijft hij algemeen.
    const { rows } = await pool.query(
      `INSERT INTO ai_saved_instructions (user_id, purpose, text, deck_ids)
       VALUES ($1, $2, $3, $4::uuid[])
       ON CONFLICT (user_id, purpose, text) DO UPDATE
         SET deck_ids = CASE
               WHEN cardinality(ai_saved_instructions.deck_ids) = 0
                 OR cardinality(EXCLUDED.deck_ids) = 0 THEN '{}'::uuid[]
               ELSE ARRAY(SELECT DISTINCT unnest(ai_saved_instructions.deck_ids || EXCLUDED.deck_ids))
             END,
             updated_at = NOW()
       RETURNING *`,
      [req.user.id, purpose, text.trim(), deckIds]
    );
    res.status(201).json(shape(rows[0]));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

router.patch("/:id", authMiddleware, async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) return res.status(404).json({ error: "Instruction not found" });
  const { text } = req.body ?? {};
  if (text !== undefined) {
    const invalid = invalidString(text, "text", AI_LIMITS.PROMPT_MAX, { required: true });
    if (invalid) return res.status(400).json({ error: invalid });
    if (text.trim() === "") return res.status(400).json({ error: "text is required" });
  }
  const deckIds = req.body?.deck_ids === undefined ? undefined : parseDeckIds(req.body.deck_ids);
  if (deckIds === null) return res.status(400).json({ error: "deck_ids must be a list of deck ids" });
  if (text === undefined && deckIds === undefined) {
    return res.status(400).json({ error: "text or deck_ids is required" });
  }

  try {
    const { rows } = await pool.query(
      `UPDATE ai_saved_instructions
       SET text = COALESCE($3, text),
           deck_ids = COALESCE($4::uuid[], deck_ids),
           updated_at = NOW()
       WHERE id = $1 AND user_id = $2 RETURNING *`,
      [id, req.user.id, text?.trim() ?? null, deckIds ?? null]
    );
    if (rows.length === 0) return res.status(404).json({ error: "Instruction not found" });
    res.json(shape(rows[0]));
  } catch (err) {
    if (err.code === "23505") {
      return res.status(409).json({ error: "Instruction already saved", code: "duplicate" });
    }
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

router.delete("/:id", authMiddleware, async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) return res.status(404).json({ error: "Instruction not found" });
  try {
    const { rowCount } = await pool.query(
      `DELETE FROM ai_saved_instructions WHERE id = $1 AND user_id = $2`,
      [id, req.user.id]
    );
    if (rowCount === 0) return res.status(404).json({ error: "Instruction not found" });
    res.status(204).end();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

export default router;
