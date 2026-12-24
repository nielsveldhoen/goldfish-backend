import express from "express";
import { cardInChosenLanguageSql } from "../utils/translations.js";
import { pool } from "../db.js";
import { authMiddleware } from "../middleware/auth.js";
import { dependsOnSql } from "../utils/cardDeps.js";
import { effectiveCoreOnlySql, effectiveTagsSql, lockedDeckSql, maskLockedDeck } from "../utils/deckAccess.js";
import { cardActiveSql } from "../utils/cardInactive.js";
import { fetchDueDays, parseTz } from "../utils/dueDays.js";
import { SYNC_RESYNC_HORIZON_DAYS, SYNC_WATERMARK_OVERLAP_SECONDS } from "../config/retention.js";
import { fetchExamObjects } from "./exams.js";
import { fetchContactObjects } from "./contacts.js";
import { fetchGroupsForUser } from "./groups.js";

// Snapshots die de client optioneel meevraagt (?snapshots=contacts,groups):
// laag-cardinale lijsten zonder tombstones, integraal geleverd zodat de client
// zijn box vervangt — net als examens, maar alleen op verzoek (sessiestart, of
// na lang offline) omdat groepsobjecten met ledenlijsten niet klein zijn.
const SNAPSHOT_KINDS = new Set(["contacts", "groups"]);

function requestedSnapshots(raw) {
  if (typeof raw !== "string" || raw === "") return new Set();
  return new Set(raw.split(",").map((s) => s.trim()).filter((s) => SNAPSHOT_KINDS.has(s)));
}

// Tellingen per deck voor de kijker, identiek aan /review/decks/summary:
// kaarten die niet verwijderd zijn, met de eigen (niet-verwijderde)
// voortgangsrij. Meegeleverd op elke deck-rij in de delta, zodat een
// voortgangs- of kaartwijziging op een ander apparaat de dashboardtallies
// bijwerkt zonder aparte summary-fetch.
// In een vertaling tellen alleen de kaarten in die taal (migratie 056), en
// kaarten die de kijker uit heeft staan tellen nooit (migratie 062).
const IN_LANG = `${cardInChosenLanguageSql("c", "d", "$1")} AND ${cardActiveSql("c", "$1")}`;

const TALLY_SQL = `
           (SELECT COUNT(*) FROM cards c
             WHERE c.deck_id = d.id AND c.deleted_at IS NULL AND ${IN_LANG}
           ) AS total_count,
           (SELECT COUNT(*) FROM cards c
              LEFT JOIN user_card_progress ucp
                ON ucp.card_id = c.id AND ucp.user_id = $1 AND ucp.deleted_at IS NULL
             WHERE c.deck_id = d.id AND c.deleted_at IS NULL AND ${IN_LANG}
               AND (ucp.repetitions IS NULL OR ucp.repetitions = '')
           ) AS new_count,
           (SELECT COUNT(*) FROM cards c
              JOIN user_card_progress ucp
                ON ucp.card_id = c.id AND ucp.user_id = $1 AND ucp.deleted_at IS NULL
             WHERE c.deck_id = d.id AND c.deleted_at IS NULL AND ${IN_LANG}
               AND ucp.due_date <= NOW()
           ) AS due_count,`;

const router = express.Router();

// ========================
// GET /sync/changes 🔒
// ========================
router.get("/changes", authMiddleware, async (req, res) => {
  const { since } = req.query;
  const snapshots = requestedSnapshots(req.query.snapshots);

  // Geldig ISO-formaat blijft vereist als `since` is meegegeven (behoud 400).
  let sinceDate = null;
  if (since !== undefined && since !== "") {
    sinceDate = new Date(since);
    if (isNaN(sinceDate.getTime())) {
      return res.status(400).json({ error: "Invalid since format — use ISO 8601" });
    }
  }

  // Planning per dag (utils/dueDays.js), alleen voor een client die zijn
  // tijdzone meestuurt. Eigen cursor `due_since`: de gewone schuift ook door
  // WebSocket-events op, en dan zou een gewijzigd deck gemist worden.
  const { tz: rawTz, due_since: rawDueSince } = req.query;
  const tz = rawTz === undefined ? null : parseTz(rawTz);
  if (rawTz !== undefined && !tz) return res.status(400).json({ error: "Invalid tz" });
  let dueSince = null;
  if (rawDueSince !== undefined && rawDueSince !== "") {
    dueSince = new Date(rawDueSince);
    if (isNaN(dueSince.getTime())) {
      return res.status(400).json({ error: "Invalid due_since format — use ISO 8601" });
    }
  }

  // Full-resync-guard: is `since` ouder dan de horizon (of ontbreekt/leeg →
  // epoch, dus nieuwe installaties), dan kunnen tombstones in dat venster al
  // gepurged zijn. Geef dan geen delta maar een full-resync-signaal. server_time
  // komt uit dezelfde DB-klokbron als de normale response, zodat de
  // client-cursor consistent blijft.
  const horizon = new Date(Date.now() - SYNC_RESYNC_HORIZON_DAYS * 864e5);
  // Ouder dan de horizon: tombstones kunnen weg zijn, dus alles opnieuw.
  if (dueSince && dueSince < horizon) dueSince = null;
  if (!sinceDate || sinceDate < horizon) {
    try {
      const { rows } = await pool.query(
        `SELECT NOW() - make_interval(secs => $1) AS now`,
        [SYNC_WATERMARK_OVERLAP_SECONDS]
      );
      const dueDays = tz ? await fetchDueDays(pool, req.user.id, tz, null) : null;
      return res.status(200).json({
        full_resync: true,
        server_time: rows[0].now,
        ...(dueDays ? { due_days: dueDays } : {}),
      });
    } catch (err) {
      console.error(err);
      return res.status(500).json({ error: "Server error" });
    }
  }

  try {
    // Watermerk éérst nemen (niet parallel aan de data-queries) en met een
    // overlap-venster terugzetten: een write die commit tussen het
    // data-snapshot en een later uitgelezen NOW() zou anders vóór het nieuwe
    // watermerk vallen maar niet in de response zitten — en wordt dan bij de
    // volgende delta permanent overgeslagen. Dubbel geleverde rijen door de
    // overlap zijn onschadelijk: de client upsert idempotent.
    const serverTimeResult = await pool.query(
      `SELECT NOW() - make_interval(secs => $1) AS now`,
      [SYNC_WATERMARK_OVERLAP_SECONDS]
    );

    const [decksResult, cardsResult, progressResult, removedResult, exams, contacts, groups, dueDays] = await Promise.all([
      // Eigen decks + decks met een actieve share-rij. Voor gedeelde decks
      // geldt een extra venster: is de shárerij nieuw/gewijzigd sinds `since`
      // (nieuw gedeeld, her-gedeeld, archiefvlag), dan komt het deck mee ook
      // al is d.updated_at oud. Tombstones (deleted_at gezet) lopen voor
      // beide rollen via d.updated_at, dat de soft-delete-UPDATE bijwerkt.
      // Derde tak: een deck waarvan kaarten of eigen voortgang sinds `since`
      // wijzigden komt (levend) mee, zodat zijn tallies (TALLY_SQL) meereizen.
      pool.query(
        `SELECT d.*,
           CASE WHEN d.user_id = $1 THEN 'owner' ELSE 'recipient' END AS role,
           ${TALLY_SQL}
           _ou.username AS owner_username,
           (SELECT ch.language FROM deck_language_choice ch
             WHERE ch.deck_id = d.id AND ch.user_id = $1) AS chosen_language,
           CASE WHEN d.user_id = $1 THEN true
                ELSE COALESCE(sh.can_edit, false) END AS can_edit,
           CASE WHEN d.user_id = $1 THEN d.inactive
                ELSE COALESCE(sh.inactive, false) END AS effective_inactive,
           ${effectiveTagsSql("d", "$1")} AS effective_tags,
           ${effectiveCoreOnlySql("d", "$1")} AS effective_core_only,
           (SELECT COUNT(*) FROM cards c
              JOIN user_card_progress ucp
                ON ucp.card_id = c.id
               AND ucp.user_id = $1
               AND ucp.deleted_at IS NULL
             WHERE c.deck_id = d.id
               AND c.deleted_at IS NULL
               AND ${IN_LANG}
               AND ucp.is_core = true
           ) AS core_total_count,
           (SELECT COUNT(*) FROM cards c
              JOIN user_card_progress ucp
                ON ucp.card_id = c.id
               AND ucp.user_id = $1
               AND ucp.deleted_at IS NULL
             WHERE c.deck_id = d.id
               AND c.deleted_at IS NULL
               AND ${IN_LANG}
               AND ucp.is_core = true
               AND ucp.due_date <= NOW()
           ) AS core_due_count,
           (SELECT COUNT(*) FROM cards c
              JOIN user_card_progress ucp
                ON ucp.card_id = c.id
               AND ucp.user_id = $1
               AND ucp.deleted_at IS NULL
             WHERE c.deck_id = d.id
               AND c.deleted_at IS NULL
               AND ${IN_LANG}
               AND ucp.is_core = true
               AND (ucp.repetitions IS NULL OR ucp.repetitions = '')
           ) AS core_new_count
         FROM decks d
         LEFT JOIN users _ou ON _ou.id = d.user_id
         LEFT JOIN LATERAL (
           SELECT bool_and(s.inactive) AS inactive, bool_or(s.can_edit) AS can_edit,
                  MAX(s.updated_at) AS last_update
           FROM deck_shares s
           WHERE s.deck_id = d.id AND s.recipient_id = $1
             AND s.revoked_at IS NULL AND s.accepted_at IS NOT NULL
         ) sh ON true
         WHERE (d.user_id = $1 AND d.updated_at > $2)
            OR ((d.user_id = $1 OR sh.inactive IS NOT NULL)
                AND EXISTS (SELECT 1 FROM deck_language_choice ch
                             WHERE ch.deck_id = d.id AND ch.user_id = $1 AND ch.updated_at > $2))
            OR (sh.inactive IS NOT NULL AND (d.updated_at > $2 OR sh.last_update > $2))
            OR ((d.user_id = $1 OR sh.inactive IS NOT NULL)
                AND d.deleted_at IS NULL
                AND (EXISTS (SELECT 1 FROM cards c
                              WHERE c.deck_id = d.id AND c.updated_at > $2)
                     OR EXISTS (SELECT 1 FROM cards c
                                  JOIN user_card_progress ucp
                                    ON ucp.card_id = c.id AND ucp.user_id = $1
                                 WHERE c.deck_id = d.id AND ucp.updated_at > $2)))
         ORDER BY d.updated_at ASC`,
        [req.user.id, sinceDate]
      ),
      // Kaarten van decks waar ik toegang toe heb. Tweede tak: een share die
      // ná `since` (opnieuw) actief werd levert ál zijn kaarten integraal —
      // een vandaag gedeeld deck heeft kaarten met een oude updated_at die
      // anders buiten de delta vallen. Dubbel geleverde rijen zijn
      // onschadelijk: de client upsert idempotent.
      pool.query(
        `SELECT c.*, ${dependsOnSql("c")} FROM cards c
         JOIN decks d ON d.id = c.deck_id
         -- Inhoud op slot (geblokkeerd of verzegeld): geen kaarten. Bij
         -- vrijgeven worden de deelrijen aangeraakt en komt alles mee terug.
         WHERE NOT ${lockedDeckSql("d", "$1")} AND ((c.updated_at > $2 AND c.deck_id IN (
                 SELECT id FROM decks WHERE user_id = $1
                 UNION
                 SELECT deck_id FROM deck_shares
                 WHERE recipient_id = $1 AND revoked_at IS NULL
                   AND accepted_at IS NOT NULL))
            OR c.deck_id IN (
                 SELECT deck_id FROM deck_shares
                 WHERE recipient_id = $1 AND revoked_at IS NULL
                   AND accepted_at IS NOT NULL AND updated_at > $2))
         ORDER BY c.updated_at ASC`,
        [req.user.id, sinceDate]
      ),
      // Mét deck_id: de client kan zo de tallies van het juiste deck bijwerken
      // ook als de kaart zelf (nog) niet lokaal staat.
      pool.query(
        `SELECT ucp.*, c.deck_id FROM user_card_progress ucp
         JOIN cards c ON c.id = ucp.card_id
         WHERE ucp.user_id = $1 AND ucp.updated_at > $2
         ORDER BY ucp.updated_at ASC`,
        [req.user.id, sinceDate]
      ),
      // Toegang verloren (revoke/ontvolgen/kick): geen tombstone — het deck
      // bestaat nog. Alleen decks zonder énige resterende actieve share (een
      // pending uitnodiging telt niet: tot accept hoort het deck lokaal weg);
      // de client ruimt deck + kaarten + eigen progress lokaal op.
      pool.query(
        `SELECT DISTINCT s.deck_id FROM deck_shares s
         WHERE s.recipient_id = $1 AND s.revoked_at > $2
           AND NOT EXISTS (
             SELECT 1 FROM deck_shares s2
             WHERE s2.deck_id = s.deck_id
               AND s2.recipient_id = $1
               AND s2.revoked_at IS NULL
               AND s2.accepted_at IS NOT NULL)`,
        [req.user.id, sinceDate]
      ),
      // Examens: áltijd de volledige set (snapshot, geen `since`-filter) — de
      // client vervangt zijn Hive-box integraal. Zo hebben verwijderen én
      // toegangsverlies (groep verlaten/gekickt/opgeheven) geen tombstones of
      // removed-mechaniek nodig; de set is laag-cardinaal (EXAM_PLAN.md §6).
      fetchExamObjects(pool, req.user.id),
      snapshots.has("contacts") ? fetchContactObjects(pool, req.user.id) : null,
      snapshots.has("groups") ? fetchGroupsForUser(pool, req.user.id) : null,
      tz ? fetchDueDays(pool, req.user.id, tz, dueSince) : null,
    ]);

    res.json({
      server_time: serverTimeResult.rows[0].now,
      decks: decksResult.rows.map(({ effective_inactive, effective_tags, effective_core_only, ...deck }) => ({
        ...maskLockedDeck(deck),
        inactive: effective_inactive,
        tags: effective_tags,
        core_only: effective_core_only,
      })),
      cards: cardsResult.rows,
      progress: progressResult.rows,
      removed_deck_ids: removedResult.rows.map((r) => r.deck_id),
      exams,
      ...(contacts ? { contacts } : {}),
      ...(groups ? { groups } : {}),
      ...(dueDays ? { due_days: dueDays } : {}),
    });

  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

export default router;
