import { pool } from "../db.js";
import { TOMBSTONE_RETENTION_DAYS } from "../config/retention.js";
import { AI_LIMITS } from "../config/ai.js";
import { sweepUnusedMedia } from "../utils/mediaCleanup.js";

// Hard-delete soft-deletes (tombstones) die ouder zijn dan de retentie. Houdt
// de garantie-grens schoon op precies `now() - retentionDays`: jongere
// tombstones blijven staan zodat /sync/changes ze nog aan clients kan leveren.
//
// Idempotent en veilig om DAGELIJKS te draaien — kleine batches, stabiele
// horizon, minder bloat dan een grote run per retentieperiode. Eén transactie;
// volgorde child → parent (progress, cards, dan decks) zodat FK's niet breken.
//
// `retentionDays` is overschrijfbaar (tests); default uit config/env.
export async function purgeTombstones(retentionDays = TOMBSTONE_RETENTION_DAYS) {
  const days = String(retentionDays);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Sweep van eigenaarloze decks (ACCOUNT_DELETION_PLAN.md §7): een orphan
    // zonder actieve geaccepteerde subscribers wordt getombstoned en loopt
    // daarna gewoon door deze pipeline — zo blijven de gerevokete share-rijen
    // van de laatste ontvolger de volle retentie beschikbaar als
    // removed_deck_ids-bron voor diens offline apparaten.
    const orphanSweep = await client.query(
      `UPDATE decks SET deleted_at = NOW()
       WHERE user_id IS NULL AND deleted_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM deck_shares s
           WHERE s.deck_id = decks.id
             AND s.revoked_at IS NULL
             AND s.accepted_at IS NOT NULL)`
    );

    const progress = await client.query(
      `DELETE FROM user_card_progress
       WHERE deleted_at IS NOT NULL
         AND deleted_at < now() - ($1 || ' days')::interval`,
      [days]
    );
    const cards = await client.query(
      `DELETE FROM cards
       WHERE deleted_at IS NOT NULL
         AND deleted_at < now() - ($1 || ' days')::interval`,
      [days]
    );
    // Share- en catalogusrijen die naar te purgen decks verwijzen eerst weg
    // (FK's zonder cascade). Daarnaast: gerevokete shares ouder dan de
    // retentie zijn als removed_deck_ids-bron uitgewerkt (de resync-horizon
    // is korter) en mogen dus ook weg.
    const shares = await client.query(
      `DELETE FROM deck_shares
       WHERE deck_id IN (SELECT id FROM decks
                         WHERE deleted_at IS NOT NULL
                           AND deleted_at < now() - ($1 || ' days')::interval)
          OR (revoked_at IS NOT NULL AND NOT blocked
              AND revoked_at < now() - ($1 || ' days')::interval)`,
      [days]
    );
    await client.query(
      `DELETE FROM group_decks
       WHERE deck_id IN (SELECT id FROM decks
                         WHERE deleted_at IS NOT NULL
                           AND deleted_at < now() - ($1 || ' days')::interval)`,
      [days]
    );
    const decks = await client.query(
      `DELETE FROM decks
       WHERE deleted_at IS NOT NULL
         AND deleted_at < now() - ($1 || ' days')::interval`,
      [days]
    );
    // Soft-deleted groepen waarvan geen share-rij meer bestaat mogen hard weg.
    const groups = await client.query(
      `DELETE FROM groups g
       WHERE g.deleted_at IS NOT NULL
         AND g.deleted_at < now() - ($1 || ' days')::interval
         AND NOT EXISTS (SELECT 1 FROM deck_shares s WHERE s.group_id = g.id)`,
      [days]
    );

    // Geen tombstones, maar dezelfde dagelijkse hygiëne: verlopen
    // verificatie- en wachtwoord-reset-tokens zijn onbruikbaar (de routes
    // checken expires_at) en hoeven dus niet te blijven staan.
    const authTokens = await client.query(
      `WITH v AS (
         DELETE FROM email_verification_tokens WHERE expires_at < now() RETURNING 1
       ), p AS (
         DELETE FROM password_reset_tokens WHERE expires_at < now() RETURNING 1
       )
       SELECT (SELECT COUNT(*) FROM v) + (SELECT COUNT(*) FROM p) AS count`
    );

    // AI-voorstellen (AI_PLAN.md, open punt 5): afgehandelde voorstellen zijn
    // na de bewaartermijn alleen nog ballast, en jobs van die leeftijd zonder
    // openstaande voorstellen ook. Inzichtvragen blijven: ze voeden de score.
    const aiDays = String(AI_LIMITS.PROPOSAL_RETENTION_DAYS);
    const aiProposals = await client.query(
      `DELETE FROM ai_proposals
       WHERE decided_at IS NOT NULL
         AND decided_at < now() - ($1 || ' days')::interval`,
      [aiDays]
    );
    await client.query(
      `DELETE FROM ai_jobs j
       WHERE j.status IN ('done', 'failed')
         AND j.created_at < now() - ($1 || ' days')::interval
         AND NOT EXISTS (SELECT 1 FROM ai_proposals p WHERE p.job_id = j.id)`,
      [aiDays]
    );

    await client.query("COMMIT");

    // Eigen foto's/geluid die geen kaart meer gebruikt (AI splitst/voegt
    // samen, topo, verwijderd account, nooit op een kaart gezet). Na de
    // COMMIT, want bestanden weggooien kan niet terug.
    let mediaFiles = 0;
    try {
      mediaFiles = await sweepUnusedMedia();
    } catch (err) {
      console.error("[purgeTombstones] media opruimen mislukt:", err);
    }

    const expiredAuthTokens = Number(authTokens.rows[0].count);
    console.log(
      `[purgeTombstones] purged progress=${progress.rowCount}, ` +
        `cards=${cards.rowCount}, decks=${decks.rowCount}, ` +
        `shares=${shares.rowCount}, groups=${groups.rowCount}, ` +
        `swept orphans=${orphanSweep.rowCount}, media files=${mediaFiles}, ` +
        `expired auth tokens=${expiredAuthTokens} (retention ${days}d)`
    );

    return {
      progress: progress.rowCount,
      cards: cards.rowCount,
      decks: decks.rowCount,
      shares: shares.rowCount,
      groups: groups.rowCount,
      sweptOrphans: orphanSweep.rowCount,
      expiredAuthTokens,
      aiProposals: aiProposals.rowCount,
      mediaFiles,
    };
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("[purgeTombstones] failed, rolled back:", err);
    throw err;
  } finally {
    client.release();
  }
}
