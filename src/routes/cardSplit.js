// Een kaart met de hand splitsen (de AI-splitsing loopt via /ai/proposals en
// gebruikt dezelfde queries/cardSplit.js).
//
//   POST /cards/:id/split
//     { base: { question, answer, media? }, parts: [{ question, answer, media? }] }
//     media: [{ side, id }] uit de media van de kaart; weg = niets.
//   → { cards, deleted_card_ids, created_card_ids, deck_id, deck_blocks? }
//   409 card_changed { current }: de kaart is niet meer wat de bewerker zag.
import express from "express";
import { authMiddleware } from "../middleware/auth.js";
import { broadcastDeck } from "../ws.js";
import { mediaFromChoice } from "../ai/splitMedia.js";
import { cardsForUser } from "../queries/cardRows.js";
import { deckRow, splitCardByHand } from "../queries/cardSplit.js";
import { invalidCardText } from "../utils/cardText.js";
import { mediaIds, releaseMedia } from "../utils/mediaCleanup.js";
import { QUOTA, quotaError } from "../utils/quota.js";
import { broadcastSplit } from "../utils/splitEvents.js";
import { LIMITS, invalidString, firstError } from "../utils/validate.js";

const router = express.Router();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_PARTS = 20;

function invalidSplit({ base, parts } = {}) {
  if (typeof base?.question !== "string" || typeof base?.answer !== "string") {
    return "base must hold the question and answer that were split";
  }
  if (base.media !== undefined
      && !(Array.isArray(base.media) && base.media.length <= 40 && base.media.every((m) => m && typeof m === "object"))) {
    return "base.media must be an array";
  }
  if (!Array.isArray(parts) || parts.length < 2 || parts.length > MAX_PARTS) {
    return `parts must be an array of 2 to ${MAX_PARTS} cards`;
  }
  const seen = new Set();
  for (const p of parts) {
    const err = p && typeof p === "object"
      ? firstError(
        invalidString(p.question, "question", LIMITS.QUESTION_MAX, { required: true }),
        invalidString(p.answer, "answer", LIMITS.ANSWER_MAX, { required: true }),
        invalidCardText(p.question, "question"),
        invalidCardText(p.answer, "answer"))
      : "each part must be an object";
    if (err) return err;
    if (!p.question.trim() || !p.answer.trim()) return "each part needs a question and an answer";
    const key = JSON.stringify([p.question.trim(), p.answer.trim()]);
    if (seen.has(key)) return "parts must differ from each other";
    seen.add(key);
  }
  return null;
}

router.post("/:id/split", authMiddleware, async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) return res.status(404).json({ error: "Card not found" });
  const invalid = invalidSplit(req.body);
  if (invalid) return res.status(400).json({ error: invalid });
  const { base, parts } = req.body;

  try {
    const result = await splitCardByHand(id, req.user.id, { media: [], ...base }, (source) => {
      const out = [];
      for (const p of parts) {
        const { media, error } = mediaFromChoice(p.media ?? [], source.media);
        if (error) return { error };
        out.push({ question: p.question.trim(), answer: p.answer.trim(), media });
      }
      return { parts: out };
    });
    switch (result.error) {
      case "not_found": return res.status(404).json({ error: "Card not found" });
      case "card_changed":
        return res.status(409).json({ error: "Card changed", code: "card_changed", current: result.current });
      case "invalid": return res.status(400).json({ error: result.message });
      case "quota": return quotaError(res, "cards", QUOTA.CARDS_PER_USER);
    }

    // Wat geen deel meekreeg; releaseMedia houdt wat een kaart nog gebruikt.
    releaseMedia(mediaIds(result.oldMedia), req.user.id);
    broadcastSplit(result.deckId, result)
      .catch((err) => console.error("[cards] split broadcast failed:", err));
    const deck = result.deckBlocks ? await deckRow(result.deckId) : null;
    if (deck) {
      broadcastDeck(result.deckId, "deck_updated", deck)
        .catch((err) => console.error("[cards] split broadcast failed:", err));
    }
    res.json({
      cards: await cardsForUser(
        [...result.updatedIds, ...result.createdIds, ...result.touched.map((t) => t.id)], req.user.id),
      deleted_card_ids: [],
      created_card_ids: result.createdIds,
      deck_id: result.deckId,
      ...(deck ? { deck_blocks: deck.blocks } : {}),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

export default router;
