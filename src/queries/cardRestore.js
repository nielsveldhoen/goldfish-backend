// Verwijderde kaarten terugzetten: "Ongedaan maken" in de deck-editor.
//
// Verwijderen is een soft-delete (routes/cards.js). De kaart en ieders voortgang
// kregen daarbij in één transactie dezelfde deleted_at; daaraan is te zien welke
// voortgang bij déze verwijdering hoorde. Een eerder gereset rij heeft een andere
// tijd en blijft weg.
//
// De afhankelijkheden zijn bij het verwijderen echt gewist: die zet de app zelf
// terug (set_dependencies en arrange, na deze aanroep in de wachtrij).
import fs from "node:fs/promises";
import path from "node:path";
import { pool } from "../db.js";
import { MEDIA_DIR } from "../config/media.js";
import { canEditDeckSql } from "../utils/deckAccess.js";
import { QUOTA, ownerCardCount } from "../utils/quota.js";
import { setStatsActor } from "./statsActor.js";
import { lockDecksOfCards } from "./deckLocks.js";

// Ongedaan maken kan zolang de editor openstaat; ruim genomen voor een toestel
// dat een tijd offline was.
const RESTORE_DAYS = 7;

const onDisk = async ({ id, ext }) =>
  fs.access(path.join(MEDIA_DIR, `${id}.${ext}`)).then(() => true, () => false);

// Een eigen foto of geluid gaat met de kaart weg (utils/mediaCleanup.js). Wat er
// niet meer is gaat van de kaart af; de rest (globale decks, of nog in gebruik op
// een andere kaart) blijft staan.
async function survivingMedia(media) {
  if (!media) return null;
  const out = {};
  for (const side of ["question", "answer"]) {
    out[side] = [];
    for (const item of media[side] ?? []) {
      if (!await onDisk(item)) continue;
      const { preview, ...rest } = item;
      out[side].push(preview && await onDisk(preview) ? item : rest);
    }
  }
  return out.question.length || out.answer.length ? out : null;
}

/**
 * Zet [cardIds] terug voor zover [userId] het deck mag bewerken. Geeft
 * { restored: [{ id, deck_id }], present: [id] } — `present` is alles wat er nu
 * is, ook wat al leefde (een herhaalde aanroep) — of { error: "quota" }.
 */
export async function restoreCards(cardIds, userId) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await lockDecksOfCards(client, cardIds, userId);
    await setStatsActor(client, userId);
    const { rows } = await client.query(
      `SELECT c.id, c.deck_id, c.media, c.deleted_at IS NOT NULL AS gone FROM cards c
       JOIN decks d ON d.id = c.deck_id
       WHERE c.id = ANY($1::uuid[]) AND ${canEditDeckSql("d", "$2")} AND d.deleted_at IS NULL
         AND (c.deleted_at IS NULL OR c.deleted_at > NOW() - $3 * interval '1 day')
       ORDER BY c.id FOR UPDATE OF c`,
      [cardIds, userId, RESTORE_DAYS]
    );
    const gone = rows.filter((r) => r.gone);
    const perDeck = new Map();
    for (const r of gone) perDeck.set(r.deck_id, (perDeck.get(r.deck_id) ?? 0) + 1);
    for (const [deckId, n] of perDeck) {
      const owner = await ownerCardCount(client, deckId);
      if (owner && owner.n + n > QUOTA.CARDS_PER_USER) {
        await client.query("ROLLBACK");
        return { error: "quota" };
      }
    }
    const ids = gone.map((r) => r.id);
    for (const r of gone.filter((g) => g.media)) {
      const media = await survivingMedia(r.media);
      await client.query(`UPDATE cards SET media = $2::jsonb WHERE id = $1`,
        [r.id, media ? JSON.stringify(media) : null]);
    }
    // Eerst de voortgang: de statistiek (trigger uit 071) rekent bij het
    // terugkomen van de kaart met ieders scores en uit-stand.
    await client.query(
      `UPDATE user_card_progress p SET deleted_at = NULL
       FROM cards c
       WHERE c.id = ANY($1::uuid[]) AND p.card_id = c.id AND p.deleted_at = c.deleted_at`,
      [ids]
    );
    await client.query(`UPDATE cards SET deleted_at = NULL WHERE id = ANY($1::uuid[])`, [ids]);
    await client.query("COMMIT");
    return {
      restored: gone.map(({ id, deck_id }) => ({ id, deck_id })),
      present: rows.map((r) => r.id),
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
