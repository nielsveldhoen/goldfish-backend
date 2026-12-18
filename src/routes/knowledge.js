// Kennistekst per deck (AI_PLAN.md §5, migratie 029): alles wat een gebruiker
// na afloop moet weten, in voor AI leesbare markdown. Context bij elke
// bewerk-job en de bron voor inzichtvragen.
//
//   GET /decks/:id/knowledge   lezen: leestoegang (ook volgers van een
//                              publiek deck — alleen-lezen)
//   PUT /decks/:id/knowledge   bewerken: bewerkrecht (ook de instructies en
//                              de taal voor AI, `language`). Gratis: met de hand
//                              schrijven kost geen AI-call.
//
// Maken en bijwerken met AI loopt via POST /ai/jobs (kind "knowledge").
// Niet in de sync: de client haalt de tekst op wanneer het scherm opent.
//
// Gemount vóór het decks-router (zelfde reden als shareRoutes): eigen paden
// onder /decks.
import express from "express";
import { pool } from "../db.js";
import { authMiddleware } from "../middleware/auth.js";
import { canReadDeckSql, canEditDeckSql, isDeckOwnerSql } from "../utils/deckAccess.js";
import { broadcastDeck } from "../ws.js";
import { invalidString } from "../utils/validate.js";
import { AI_LIMITS } from "../config/ai.js";
import { isDeckLanguage } from "../ai/language.js";

const router = express.Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// De tekst met de berekende vlag "verouderd": er is sinds het ijkpunt een
// kaart gewijzigd, toegevoegd of verwijderd. card_count helpt de client
// uitleggen waarom er (nog) niets te maken valt.
export async function fetchKnowledge(db, deckId, userId) {
  const { rows } = await db.query(
    `SELECT d.id AS deck_id,
            ${canReadDeckSql("d", "$2")} AS can_read,
            ${canEditDeckSql("d", "$2")} AS can_edit,
            k.content, k.based_on_cards_at, k.edited_by_user, k.updated_at,
            COALESCE(k.insight_instructions, '') AS insight_instructions,
            -- De taal is een deckinstelling (migratie 036); hier alleen ter
            -- informatie.
            d.language,
            -- Een rij met alleen instructies telt niet als tekst.
            COALESCE(k.content <> '', false) AS exists,
            (SELECT COUNT(*)::int FROM cards c
              WHERE c.deck_id = d.id AND c.deleted_at IS NULL) AS card_count,
            COALESCE(
              k.based_on_cards_at IS NULL
              OR (SELECT MAX(c.updated_at) FROM cards c WHERE c.deck_id = d.id) > k.based_on_cards_at,
              false) AS stale,
            -- Een AI-versie die nog op een besluit wacht: zolang die er is
            -- maak je geen nieuwe (zie POST /ai/jobs).
            (SELECT json_build_object('job_id', p.job_id, 'proposal_id', p.id)
               FROM ai_proposals p
              WHERE p.deck_id = d.id AND p.kind = 'knowledge' AND p.status = 'pending'
              ORDER BY p.created_at DESC LIMIT 1) AS pending_proposal
     FROM decks d
     LEFT JOIN deck_knowledge k ON k.deck_id = d.id
     WHERE d.id = $1 AND d.deleted_at IS NULL`,
    [deckId, userId]
  );
  const row = rows[0];
  if (!row || !row.can_read) return null;
  const { can_read, ...knowledge } = row;
  return {
    ...knowledge,
    content: knowledge.content ?? "",
    edited_by_user: knowledge.edited_by_user ?? false,
    // Zonder tekst valt er niets te verouderen.
    stale: knowledge.exists ? knowledge.stale : false,
  };
}

router.get("/decks/:id/knowledge", authMiddleware, async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) return res.status(404).json({ error: "Deck not found" });

  try {
    const knowledge = await fetchKnowledge(pool, id, req.user.id);
    if (!knowledge) return res.status(404).json({ error: "Deck not found" });
    res.json(knowledge);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

// Beide velden los te zetten: de tekst (`content`) en de instructies voor
// inzichtvragen (`insight_instructions`). Minstens één is verplicht; wat
// ontbreekt blijft staan. Schrijfrecht vereist, geen entitlement.
router.put("/decks/:id/knowledge", authMiddleware, async (req, res) => {
  const { id } = req.params;
  const { content, insight_instructions, language } = req.body ?? {};
  if (!UUID_RE.test(id)) return res.status(404).json({ error: "Deck not found" });

  if (content === undefined && insight_instructions === undefined && language === undefined) {
    return res.status(400).json({ error: "content, insight_instructions or language is required" });
  }
  // Voor oudere clients: de taal hoort nu bij de deckinstellingen
  // (PUT /decks/:id), maar kan hier nog gezet worden. null = taal van de app.
  if (language !== undefined && language !== null && !isDeckLanguage(language)) {
    return res.status(400).json({ error: "language must be a language code from the list or null" });
  }
  if (content !== undefined) {
    const invalid = invalidString(content, "content", AI_LIMITS.KNOWLEDGE_MAX, { required: true });
    if (invalid) return res.status(400).json({ error: invalid });
  }
  if (insight_instructions !== undefined) {
    // Leeg (of null) wist de instructies.
    const invalid = invalidString(insight_instructions, "insight_instructions",
      AI_LIMITS.INSIGHT_INSTRUCTIONS_MAX);
    if (invalid) return res.status(400).json({ error: invalid });
  }

  try {
    const current = await fetchKnowledge(pool, id, req.user.id);
    if (!current) return res.status(404).json({ error: "Deck not found" });
    if (!current.can_edit) return res.status(403).json({ error: "Not allowed" });

    if (content !== undefined) {
      await pool.query(
        `INSERT INTO deck_knowledge (deck_id, content, based_on_cards_at, edited_by_user)
         VALUES ($1, $2, (SELECT MAX(updated_at) FROM cards WHERE deck_id = $1), true)
         ON CONFLICT (deck_id) DO UPDATE
           SET content = EXCLUDED.content, edited_by_user = true,
               -- Een rij die alleen instructies had, krijgt nu een ijkpunt;
               -- een bestaande tekst houdt het zijne.
               based_on_cards_at = COALESCE(deck_knowledge.based_on_cards_at,
                                            EXCLUDED.based_on_cards_at)`,
        [id, content]
      );
    }
    if (insight_instructions !== undefined) {
      // Zonder tekst ontstaat een rij met lege content: die telt niet als
      // tekst (exists = false) en een kennis-job maakt hem gewoon aan.
      await pool.query(
        `INSERT INTO deck_knowledge (deck_id, content, insight_instructions)
         VALUES ($1, '', $2)
         ON CONFLICT (deck_id) DO UPDATE
           SET insight_instructions = EXCLUDED.insight_instructions`,
        [id, (insight_instructions ?? "").trim()]
      );
    }
    if (language !== undefined) {
      // Een deckinstelling: alleen de eigenaar, net als in PUT /decks/:id.
      const updated = await pool.query(
        `UPDATE decks d SET language = $2
         WHERE d.id = $1 AND ${isDeckOwnerSql("d", "$3")} RETURNING *`,
        [id, language, req.user.id]
      );
      if (updated.rowCount === 0) return res.status(403).json({ error: "Not allowed" });
      broadcastDeck(id, "deck_updated", updated.rows[0])
        .catch((err) => console.error("[knowledge] broadcast failed:", err));
    }
    res.json(await fetchKnowledge(pool, id, req.user.id));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

export default router;
