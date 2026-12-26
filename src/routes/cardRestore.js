// Verwijderde kaarten terugzetten ("Ongedaan maken" in de deck-editor).
//
//   POST /cards/restore { card_ids: [...] }
//   → { restored_ids, cards }: `cards` zijn alle gevraagde kaarten die er nu
//     zijn, met de eigen voortgang. Wat ontbreekt kon niet terug (te lang
//     geleden, geen schrijfrecht, onbekend).
import express from "express";
import { authMiddleware } from "../middleware/auth.js";
import { restoreCards } from "../queries/cardRestore.js";
import { cardsForUser } from "../queries/cardRows.js";
import { QUOTA, quotaError } from "../utils/quota.js";
import { broadcastSplit } from "../utils/splitEvents.js";

const router = express.Router();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_CARDS = 500;

router.post("/restore", authMiddleware, async (req, res) => {
  const { card_ids } = req.body ?? {};
  if (!Array.isArray(card_ids) || card_ids.length === 0 || card_ids.length > MAX_CARDS) {
    return res.status(400).json({ error: `card_ids must be 1-${MAX_CARDS} card ids` });
  }
  const ids = [...new Set(card_ids.filter((id) => typeof id === "string" && UUID_RE.test(id)))];
  try {
    const result = await restoreCards(ids, req.user.id);
    if (result.error === "quota") return quotaError(res, "cards", QUOTA.CARDS_PER_USER);

    const byDeck = new Map();
    for (const { id, deck_id } of result.restored) {
      byDeck.set(deck_id, [...(byDeck.get(deck_id) ?? []), id]);
    }
    // Voor de anderen is het een nieuwe kaart die al met hun eigen voortgang
    // begint, net als een deel van een gesplitste kaart.
    for (const [deckId, createdIds] of byDeck) {
      broadcastSplit(deckId, { createdIds, updatedIds: [], touched: [] })
        .catch((err) => console.error("[cards] restore broadcast failed:", err));
    }
    res.json({
      restored_ids: result.restored.map((r) => r.id),
      cards: await cardsForUser(result.present, req.user.id),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

export default router;
