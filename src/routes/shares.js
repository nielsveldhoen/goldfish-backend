// Deck-sharing-routes (SHARING_PLAN.md, Release A): delen met contacten,
// publieke bibliotheek + volgen, share-state van de ontvanger. Dit router
// wordt in app.js vóór het decks-router gemount zodat GET /decks/public niet
// door GET /decks/:id wordt opgeslokt.
import express from "express";
import { notTopoCollectionSql } from "../utils/geo.js";
import { pool } from "../db.js";
import { authMiddleware } from "../middleware/auth.js";
import { inviteLimiter, publicSearchLimiter } from "../middleware/limiters.js";
import { broadcast, broadcastDeck } from "../ws.js";
import { LIMITS, invalidTags, cleanTags } from "../utils/validate.js";
import { isDeckLanguage } from "../ai/language.js";
import { setLanguageChoice } from "../utils/translations.js";
import { isDeckOwnerSql, listableDeckSql, revokeShares } from "../utils/deckAccess.js";
import { GOLDFISH_USER_ID, isAdmin } from "./admin.js";

const router = express.Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PUBLIC_PAGE_MAX = 50;

// Meldt aan de recipient (al zijn devices) dat een deck van zijn dashboard
// verdween. Fire-and-forget: WS-bezorging mag de response nooit ophouden.
function notifyRemoved(removedPairs) {
  for (const { deck_id, recipient_id } of removedPairs) {
    broadcast(recipient_id, "deck_removed", [{ id: deck_id }]);
  }
}

// ========================
// POST /decks/:id/share — delen met een geaccepteerd contact
// ========================
router.post("/decks/:id/share", authMiddleware, inviteLimiter, async (req, res) => {
  const { id } = req.params;
  const { recipient_id } = req.body;

  if (!UUID_RE.test(id)) {
    return res.status(404).json({ error: "Deck not found" });
  }
  if (typeof recipient_id !== "string" || !UUID_RE.test(recipient_id)) {
    return res.status(400).json({ error: "recipient_id is required" });
  }
  if (recipient_id === req.user.id) {
    return res.status(400).json({ error: "cannot_share_with_self" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Alleen de eigenaar deelt; onbekend/andermans deck → 404 (zoals PUT).
    const deckCheck = await client.query(
      `SELECT d.id, d.title, d.blocked_at FROM decks d
       WHERE d.id = $1 AND ${isDeckOwnerSql("d", "$2")} AND d.deleted_at IS NULL
         AND ${notTopoCollectionSql("d")}`,
      [id, req.user.id]
    );
    if (deckCheck.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Deck not found" });
    }
    // Geblokkeerd door een moderator (migratie 066): eerst vrijgave.
    if (deckCheck.rows[0].blocked_at) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Deck is blocked", code: "deck_blocked" });
    }

    // Delen kan alleen met een wederzijds geaccepteerd contact — dat is de
    // hele reden dat delen-op-e-mail (en anti-enumeratie) niet meer nodig is.
    const contactCheck = await client.query(
      `SELECT 1 FROM contacts
       WHERE status = 'accepted'
         AND least(requester_id, addressee_id) = least($1::uuid, $2::uuid)
         AND greatest(requester_id, addressee_id) = greatest($1::uuid, $2::uuid)`,
      [req.user.id, recipient_id]
    );
    if (contactCheck.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(403).json({ error: "not_a_contact" });
    }

    // Upsert op de directe rij. Een nieuwe share begint als uitnodiging
    // (accepted_at = NULL): nog géén toegang, de ontvanger accepteert eerst.
    // Was de rij al actief (pending óf geaccepteerd), dan blijft die status
    // staan — dubbel delen degradeert een geaccepteerde share niet. Her-delen
    // na revoke wordt weer een verse uitnodiging, mét gereset edit-recht
    // (intrekken = vertrouwen intrekken); op een actieve rij blijft het
    // recht staan.
    const share = await client.query(
      `INSERT INTO deck_shares (deck_id, owner_id, recipient_id, kind, accepted_at)
       VALUES ($1, $2, $3, 'invited', NULL)
       ON CONFLICT (deck_id, recipient_id) WHERE group_id IS NULL
       DO UPDATE SET
         accepted_at = CASE WHEN deck_shares.revoked_at IS NULL
                            THEN deck_shares.accepted_at ELSE NULL END,
         can_edit = CASE WHEN deck_shares.revoked_at IS NULL
                         THEN deck_shares.can_edit ELSE false END,
         revoked_at = NULL, inactive = false, kind = 'invited', updated_at = NOW()
       RETURNING *`,
      [id, req.user.id, recipient_id]
    );

    await client.query("COMMIT");

    // Alleen melden zolang het een openstaande uitnodiging is; een al
    // geaccepteerde share opnieuw delen verandert niets bij de ontvanger.
    if (share.rows[0].accepted_at === null) {
      const meRes = await pool.query(`SELECT username FROM users WHERE id = $1`, [req.user.id]);
      broadcast(recipient_id, "share_received", [
        { deck_id: id, title: deckCheck.rows[0].title, owner_username: meRes.rows[0].username },
      ]);
    }

    res.status(201).json(share.rows[0]);
  } catch (err) {
    await client.query("ROLLBACK");
    console.error(err);
    res.status(500).json({ error: "Server error" });
  } finally {
    client.release();
  }
});

// ========================
// POST /decks/:id/share/accept — ontvanger accepteert een uitnodiging
// ========================
// Zet accepted_at; updated_at = NOW() laat de rij in het nieuw-gedeeld-venster
// van /sync/changes vallen, dus de eerstvolgende sync levert deck + kaarten
// integraal. Afwijzen = DELETE /decks/:id/follow (ontvanger haakt af).
router.post("/decks/:id/share/accept", authMiddleware, async (req, res) => {
  const { id } = req.params;

  if (!UUID_RE.test(id)) {
    return res.status(404).json({ error: "Share not found" });
  }

  try {
    const result = await pool.query(
      `UPDATE deck_shares
       SET accepted_at = NOW(), updated_at = NOW()
       WHERE deck_id = $1 AND recipient_id = $2
         AND revoked_at IS NULL AND accepted_at IS NULL
       RETURNING *`,
      [id, req.user.id]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ error: "Share not found" });
    }

    // Eigen andere devices: uitnodiging uit de lijst halen en bijsyncen.
    broadcast(req.user.id, "share_resolved", [{ deck_id: id }]);
    // De eigenaar: zijn "gedeeld met"-lijsten (sent/overview) zijn verouderd.
    broadcast(result.rows[0].owner_id, "shares_updated", [{ deck_id: id }]);

    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

// ========================
// GET /shares/received — openstaande deck-uitnodigingen voor mij
// ========================
// De accepteer/afwijs-lijst van de ontvanger. Alleen pending directe shares;
// geaccepteerde shares staan gewoon als deck op het dashboard.
router.get("/shares/received", authMiddleware, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT s.deck_id, d.title AS deck_title, d.description,
              u.username AS owner_username, s.created_at,
              (SELECT COUNT(*) FROM cards c
               WHERE c.deck_id = d.id AND c.deleted_at IS NULL) AS card_count
       FROM deck_shares s
       JOIN decks d ON d.id = s.deck_id
       LEFT JOIN users u ON u.id = s.owner_id
       WHERE s.recipient_id = $1
         AND s.revoked_at IS NULL
         AND s.accepted_at IS NULL
         AND d.deleted_at IS NULL
       ORDER BY s.created_at DESC`,
      [req.user.id]
    );

    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

// ========================
// DELETE /decks/:id/share/:recipient_id — owner trekt een directe share in
// ========================
router.delete("/decks/:id/share/:recipient_id", authMiddleware, async (req, res) => {
  const { id, recipient_id } = req.params;

  if (!UUID_RE.test(id) || !UUID_RE.test(recipient_id)) {
    return res.status(404).json({ error: "Share not found" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Owner-check via de deck-rij (share-rijen dragen owner_id, maar de
    // deck-rij is de waarheid). Deck mag soft-deleted zijn: intrekken van een
    // share op een verwijderd deck is gewoon opruimen.
    const deckCheck = await client.query(
      `SELECT d.id, d.deleted_at FROM decks d WHERE d.id = $1 AND ${isDeckOwnerSql("d", "$2")}`,
      [id, req.user.id]
    );
    if (deckCheck.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Share not found" });
    }
    // Wie het deck eenmaal heeft, verliest het nooit (besluit Niels
    // 2026-12-17): alleen een nog niet geaccepteerde uitnodiging (of een
    // directe deling naast een groepsdeling) is in te trekken. Editrechten intrekken kan wel (PUT /decks/:id/permissions).
    if (!deckCheck.rows[0].deleted_at) {
      const { rowCount: accepted } = await client.query(
        `SELECT 1 FROM deck_shares
          WHERE deck_id = $1 AND recipient_id = $2 AND group_id IS NULL
            AND revoked_at IS NULL AND accepted_at IS NOT NULL
            -- Draagt een groepsdeling de toegang nog, dan verliest niemand iets.
            AND NOT EXISTS (
              SELECT 1 FROM deck_shares g
               WHERE g.deck_id = $1 AND g.recipient_id = $2 AND g.group_id IS NOT NULL
                 AND g.revoked_at IS NULL AND g.accepted_at IS NOT NULL)`,
        [id, recipient_id]
      );
      if (accepted) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "Access cannot be revoked", code: "access_permanent" });
      }
    }

    // Alleen de directe rij (invited/subscribed); groepsshares beheert de
    // groep (deck uit de catalogus halen).
    const removed = await revokeShares(client, {
      deckId: id,
      recipientId: recipient_id,
      directOnly: true,
    });

    await client.query("COMMIT");

    // Idempotent: bestond de share niet (meer), dan is het doel al bereikt.
    // removed is leeg wanneer een groepsshare de toegang nog draagt — dan
    // blijft het deck bij de recipient staan en is er niets te melden.
    notifyRemoved(removed);
    res.status(204).end();
  } catch (err) {
    await client.query("ROLLBACK");
    console.error(err);
    res.status(500).json({ error: "Server error" });
  } finally {
    client.release();
  }
});

// ========================
// GET /shares/sent — wie heeft toegang tot mijn decks (directe shares)
// ========================
// Usernames, geen e-mailadressen. Groepsshares lopen via de groep zelf.
router.get("/shares/sent", authMiddleware, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT s.deck_id, d.title AS deck_title, s.recipient_id,
              u.username AS recipient_username, s.kind, s.created_at,
              (s.accepted_at IS NULL) AS pending, s.can_edit
       FROM deck_shares s
       JOIN decks d ON d.id = s.deck_id
       JOIN users u ON u.id = s.recipient_id
       WHERE s.owner_id = $1
         AND s.revoked_at IS NULL
         AND s.group_id IS NULL
         AND d.deleted_at IS NULL
       ORDER BY d.title ASC, u.username ASC`,
      [req.user.id]
    );

    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

// ========================
// GET /shares/overview — met wie (personen/groepen) deel ik welke decks
// ========================
// Owner-perspectief voor het "Gedeeld met"-paneel: per gedeeld deck de
// personen (gededupliceerd over hun rijen, effectief can_edit = bool_or,
// met bron "via groep X"), de groepen uit de catalogus en het aantal
// publieke volgers. Usernames, nooit e-mailadressen. Online-only.
router.get("/shares/overview", authMiddleware, async (req, res) => {
  try {
    const [peopleRes, groupsRes, followersRes] = await Promise.all([
      // Alle actieve niet-volger-rijen op mijn decks (invited + group),
      // inclusief pending uitnodigingen — de owner ziet wat er uitstaat.
      pool.query(
        `SELECT s.deck_id, d.title AS deck_title, d.is_public,
                s.recipient_id, u.username, s.kind, s.can_edit,
                (s.accepted_at IS NULL) AS pending, g.name AS group_name
         FROM deck_shares s
         JOIN decks d ON d.id = s.deck_id
         JOIN users u ON u.id = s.recipient_id
         LEFT JOIN groups g ON g.id = s.group_id
         WHERE d.user_id = $1
           AND s.revoked_at IS NULL
           AND s.kind <> 'subscribed'
           AND d.deleted_at IS NULL
         ORDER BY d.title ASC, u.username ASC`,
        [req.user.id]
      ),
      // Catalogus-vermeldingen van mijn decks: in welke groepen staan ze en
      // hoeveel leden hebben het deck daadwerkelijk toegevoegd.
      pool.query(
        `SELECT gd.deck_id, d.title AS deck_title, d.is_public,
                g.id AS group_id, g.name,
                (SELECT COUNT(*)::int FROM deck_shares s
                 WHERE s.deck_id = gd.deck_id AND s.group_id = g.id
                   AND s.revoked_at IS NULL AND s.accepted_at IS NOT NULL)
                  AS members_with_deck,
                (SELECT COUNT(*)::int FROM group_members gm
                 WHERE gm.group_id = g.id AND gm.status = 'active')
                  AS member_count
         FROM group_decks gd
         JOIN groups g ON g.id = gd.group_id AND g.deleted_at IS NULL
         JOIN decks d ON d.id = gd.deck_id
         WHERE d.user_id = $1 AND d.deleted_at IS NULL
         ORDER BY d.title ASC, g.name ASC`,
        [req.user.id]
      ),
      // Publieke volgers: alleen een aantal (vreemden krijgen geen naam of
      // rechten in dit overzicht).
      pool.query(
        `SELECT s.deck_id, d.title AS deck_title, d.is_public,
                COUNT(*)::int AS follower_count
         FROM deck_shares s
         JOIN decks d ON d.id = s.deck_id
         WHERE d.user_id = $1
           AND s.revoked_at IS NULL
           AND s.accepted_at IS NOT NULL
           AND s.kind = 'subscribed'
           AND d.deleted_at IS NULL
         GROUP BY s.deck_id, d.title, d.is_public`,
        [req.user.id]
      ),
    ]);

    // Samenvoegen per deck; personen dedupliceren over directe + groepsrijen.
    const byDeck = new Map();
    const deckEntry = (row) => {
      let entry = byDeck.get(row.deck_id);
      if (!entry) {
        entry = {
          deck_id: row.deck_id,
          deck_title: row.deck_title,
          is_public: row.is_public,
          people: [],
          groups: [],
          follower_count: 0,
        };
        byDeck.set(row.deck_id, entry);
      }
      return entry;
    };

    const personKey = new Map();
    for (const row of peopleRes.rows) {
      const entry = deckEntry(row);
      const key = `${row.deck_id}:${row.recipient_id}`;
      let person = personKey.get(key);
      if (!person) {
        person = {
          user_id: row.recipient_id,
          username: row.username,
          direct: false,
          // pending = nog géén enkele rij geaccepteerd (dus nog geen toegang)
          pending: true,
          can_edit: false,
          via_groups: [],
        };
        personKey.set(key, person);
        entry.people.push(person);
      }
      if (row.kind === "group") person.via_groups.push(row.group_name);
      else person.direct = true;
      if (!row.pending) person.pending = false;
      if (row.can_edit) person.can_edit = true;
    }

    for (const row of groupsRes.rows) {
      deckEntry(row).groups.push({
        group_id: row.group_id,
        name: row.name,
        members_with_deck: row.members_with_deck,
        member_count: row.member_count,
      });
    }

    for (const row of followersRes.rows) {
      deckEntry(row).follower_count = row.follower_count;
    }

    res.json([...byDeck.values()].sort((a, b) =>
      a.deck_title.localeCompare(b.deck_title)
    ));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

// ========================
// PUT /decks/:id/permissions/:user_id — owner togglet het edit-recht
// ========================
// Zet can_edit op ál iemands niet-gerevokete rijen (direct + groep) tegelijk,
// zodat het effectieve recht (bool_or) eenduidig blijft — zelfde patroon als
// share-state. Pending rijen tellen mee: het recht gaat in bij acceptatie.
// Volger-rijen (kind='subscribed') zijn uitgesloten: vreemden krijgen geen
// schrijfrecht — edit loopt via een contact-share of groep.
router.put("/decks/:id/permissions/:user_id", authMiddleware, async (req, res) => {
  const { id, user_id } = req.params;
  const { can_edit } = req.body;

  if (!UUID_RE.test(id) || !UUID_RE.test(user_id)) {
    return res.status(404).json({ error: "Share not found" });
  }
  if (typeof can_edit !== "boolean") {
    return res.status(400).json({ error: "can_edit must be a boolean" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Alleen de eigenaar deelt rechten uit; levend deck vereist.
    const deckCheck = await client.query(
      `SELECT d.id FROM decks d
       WHERE d.id = $1 AND ${isDeckOwnerSql("d", "$2")} AND d.deleted_at IS NULL`,
      [id, req.user.id]
    );
    if (deckCheck.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Share not found" });
    }

    const result = await client.query(
      `UPDATE deck_shares
       SET can_edit = $1, updated_at = NOW()
       WHERE deck_id = $2 AND recipient_id = $3
         AND revoked_at IS NULL AND kind <> 'subscribed'
       RETURNING accepted_at`,
      [can_edit, id, user_id]
    );

    await client.query("COMMIT");

    if (result.rowCount === 0) {
      return res.status(404).json({ error: "Share not found" });
    }

    // De updated_at-bump levert het deck met de nieuwe can_edit ook via de
    // eerstvolgende sync-delta; dit event is de directe hint. Alleen sturen
    // als de recipient het deck al heeft (een pending invite heeft lokaal
    // nog geen deck om bij te werken).
    if (result.rows.some((r) => r.accepted_at !== null)) {
      broadcast(user_id, "deck_access_changed", [{ deck_id: id, can_edit }]);
    }
    // Eigen andere devices kunnen een open "Gedeeld met"-paneel verversen.
    broadcast(req.user.id, "shares_updated", [{ deck_id: id }]);

    res.json({
      deck_id: id,
      user_id,
      can_edit,
      pending: result.rows.every((r) => r.accepted_at === null),
    });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error(err);
    res.status(500).json({ error: "Server error" });
  } finally {
    client.release();
  }
});

// ========================
// GET /decks/public — publieke bibliotheek (discovery, gepagineerd)
// ========================
// Staat vóór GET /decks/:id (routevolgorde: dit router mount eerst in app.js).
// Eigen decks worden uitgesloten — die staan al op het dashboard.
router.get("/decks/public", authMiddleware, publicSearchLimiter, async (req, res) => {
  const { search } = req.query;

  let limit = Number(req.query.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > PUBLIC_PAGE_MAX) limit = 20;
  let offset = Number(req.query.offset);
  if (!Number.isInteger(offset) || offset < 0) offset = 0;

  if (search !== undefined && (typeof search !== "string" || search.length > LIMITS.TITLE_MAX)) {
    return res.status(400).json({ error: "Invalid search" });
  }

  // Zonder zoekterm geen catalogus (PUBLIC_DECKS_PLAN.md): browsen door
  // álle publieke decks is de duurste variant van deze query; zonder zoekterm
  // toont de client GET /decks/public/popular. Minimaal 2 tekens, net als de client.
  const term = typeof search === "string" ? search.trim() : "";
  if (term.length < 2) {
    return res.status(400).json({ error: "search_required" });
  }

  const params = [req.user.id];
  params.push(`%${term.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`);
  const searchCond = `AND (d.title ILIKE $${params.length}
                   OR EXISTS (SELECT 1 FROM unnest(d.tags) t WHERE t ILIKE $${params.length}))`;
  params.push(limit, offset);

  try {
    // Goldfish-decks voorlopig alleen voor beheerders (zie routes/admin.js).
    const goldfishCond = (await isAdmin(req.user.id))
      ? "" : `AND d.user_id <> '${GOLDFISH_USER_ID}'`;
    const { rows } = await pool.query(
      `SELECT d.id, d.title, d.description, d.tags, d.created_at, d.language,
              -- Klare vertalingen: het deck kan meteen als vertaling gevolgd
              -- worden (POST /decks/:id/follow { language }).
              ARRAY(SELECT t.key FROM jsonb_each(COALESCE(d.translations, '{}'::jsonb)) t
                     WHERE t.value->>'status' = 'ready' ORDER BY t.key) AS translation_languages,
              u.username AS owner_username,
              (SELECT COUNT(*) FROM cards c
               WHERE c.deck_id = d.id AND c.deleted_at IS NULL) AS card_count
       FROM decks d
       JOIN users u ON u.id = d.user_id
       WHERE d.is_public = true
         AND d.deleted_at IS NULL
         AND ${listableDeckSql("d")}
         AND d.user_id <> $1
         ${goldfishCond}
         ${searchCond}
       ORDER BY d.created_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

// ========================
// GET /decks/public/popular — meest gevolgde publieke decks
// ========================
// Zonder zoekterm toont de bibliotheek deze lijst, zodat er altijd iets te
// zien is (migratie 061). De ranglijst is een globale momentopname in
// popular_decks die hooguit 1x per week opnieuw wordt berekend (lui: door het
// eerste verzoek na 7 dagen). Bij gelijk aantal volgers gaan nieuwere decks
// voor, zodat ook decks zonder volgers de lijst vullen. Per gebruiker wordt bij
// het lezen gefilterd (eigen decks, goldfish-decks voor niet-beheerders,
// inmiddels verwijderd); daarom staan er meer dan 50 in de momentopname.
const POPULAR_MAX = 50;
const POPULAR_SNAPSHOT_SIZE = 150;
const POPULAR_MAX_AGE = "7 days";
// Vaste sleutel voor pg_advisory_xact_lock: één herberekening tegelijk.
const POPULAR_LOCK_KEY = 61061;

// Levert (rank, deck_id, follower_count) — rank 1 = meest gevolgd.
const RANKING_SQL = `
  SELECT ROW_NUMBER() OVER (ORDER BY f.follower_count DESC, f.created_at DESC, f.deck_id)::int AS rank,
         f.deck_id, f.follower_count
  FROM (SELECT d.id AS deck_id, d.created_at,
               (SELECT COUNT(*)::int FROM deck_shares s
                WHERE s.deck_id = d.id AND s.kind = 'subscribed'
                  AND s.revoked_at IS NULL AND s.accepted_at IS NOT NULL) AS follower_count
        FROM decks d
        WHERE d.is_public = true AND d.deleted_at IS NULL AND ${listableDeckSql("d")}) f
  ORDER BY rank
  LIMIT ${POPULAR_SNAPSHOT_SIZE}`;

// Rekent de momentopname opnieuw uit als die leeg of ouder dan 7 dagen is.
// Gelijktijdige verzoeken wachten op het slot en zien daarna een verse lijst.
async function refreshPopularIfStale() {
  const stale = `SELECT NOT EXISTS (SELECT 1 FROM popular_decks
                   WHERE computed_at > NOW() - interval '${POPULAR_MAX_AGE}') AS stale`;
  if (!(await pool.query(stale)).rows[0].stale) return;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [POPULAR_LOCK_KEY]);
    if ((await client.query(stale)).rows[0].stale) {
      await client.query("DELETE FROM popular_decks");
      await client.query(
        `INSERT INTO popular_decks (rank, deck_id, follower_count, computed_at)
         SELECT r.rank, r.deck_id, r.follower_count, NOW()
         FROM (${RANKING_SQL}) r`
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

router.get("/decks/public/popular", authMiddleware, publicSearchLimiter, async (req, res) => {
  try {
    const goldfishCond = (await isAdmin(req.user.id))
      ? "" : `AND d.user_id <> '${GOLDFISH_USER_ID}'`;

    // Zonder migratie 061 (tabel ontbreekt, 42P01): live uitrekenen, niet
    // opslaan — zo breekt de bibliotheek niet vóór de migratie.
    let source = "popular_decks";
    try {
      await refreshPopularIfStale();
    } catch (err) {
      if (err.code !== "42P01") throw err;
      source = `(${RANKING_SQL})`;
    }

    const { rows } = await pool.query(
      `SELECT d.id, d.title, d.description, d.tags, d.created_at, d.language,
              ARRAY(SELECT t.key FROM jsonb_each(COALESCE(d.translations, '{}'::jsonb)) t
                     WHERE t.value->>'status' = 'ready' ORDER BY t.key) AS translation_languages,
              u.username AS owner_username,
              (SELECT COUNT(*) FROM cards c
               WHERE c.deck_id = d.id AND c.deleted_at IS NULL) AS card_count,
              p.follower_count
       FROM ${source} p
       JOIN decks d ON d.id = p.deck_id
       JOIN users u ON u.id = d.user_id
       WHERE d.is_public = true
         AND d.deleted_at IS NULL
         AND ${listableDeckSql("d")}
         AND d.user_id <> $1
         ${goldfishCond}
       ORDER BY p.rank
       LIMIT ${POPULAR_MAX}`,
      [req.user.id]
    );

    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

// ========================
// POST /decks/:id/follow — publiek deck volgen
// ========================
//
// Body (optioneel): { language } — het deck meteen als die vertaling volgen:
// taalkeuze plus de tags in die taal (migratie 059).
router.post("/decks/:id/follow", authMiddleware, async (req, res) => {
  const { id } = req.params;
  const language = req.body?.language ?? null;

  if (!UUID_RE.test(id)) {
    return res.status(404).json({ error: "Deck not found" });
  }
  if (language !== null && (typeof language !== "string" || !isDeckLanguage(language))) {
    return res.status(400).json({ error: "language must be a language code or null" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Alleen levende, publieke decks van iemand anders; anders 404 (geen
    // onderscheid tussen "bestaat niet" en "niet publiek").
    const deckCheck = await client.query(
      `SELECT d.user_id, d.language, d.translations FROM decks d
       WHERE d.id = $1 AND d.is_public = true AND d.deleted_at IS NULL AND ${listableDeckSql("d")}
         AND d.user_id <> $2`,
      [id, req.user.id]
    );
    // Goldfish-decks voorlopig alleen voor beheerders (zie routes/admin.js).
    if (deckCheck.rowCount === 0
        || (deckCheck.rows[0].user_id === GOLDFISH_USER_ID && !(await isAdmin(req.user.id, client)))) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Deck not found" });
    }
    // De brontaal = geen vertaling; een andere taal moet er al zijn.
    const chosen = language === null || language === deckCheck.rows[0].language ? null : language;
    if (chosen !== null && !deckCheck.rows[0].translations?.[chosen]) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "No such translation", code: "translation_not_found" });
    }

    // Her-volgen na revoke/unfollow reset het edit-recht (zelfde regel als
    // her-delen); volgen op een al actieve rij verandert niets aan het recht.
    const share = await client.query(
      `INSERT INTO deck_shares (deck_id, owner_id, recipient_id, kind)
       VALUES ($1, $2, $3, 'subscribed')
       ON CONFLICT (deck_id, recipient_id) WHERE group_id IS NULL
       DO UPDATE SET revoked_at = NULL, inactive = false, updated_at = NOW(),
         accepted_at = COALESCE(deck_shares.accepted_at, NOW()),
         can_edit = CASE WHEN deck_shares.revoked_at IS NULL
                         THEN deck_shares.can_edit ELSE false END
       RETURNING *`,
      [id, deckCheck.rows[0].user_id, req.user.id]
    );
    if (language !== null) await setLanguageChoice(client, req.user.id, id, chosen);
    const { rows: [ch] } = await client.query(
      `SELECT language, tags FROM deck_language_choice WHERE user_id = $1 AND deck_id = $2`,
      [req.user.id, id]
    );

    await client.query("COMMIT");

    res.status(201).json({ ...share.rows[0], chosen_language: ch?.language ?? null, tags: ch?.tags ?? null });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error(err);
    res.status(500).json({ error: "Server error" });
  } finally {
    client.release();
  }
});

// ========================
// DELETE /decks/:id/follow — recipient haalt het deck van zijn dashboard
// ========================
// Geldt voor élke bron (invited, subscribed én group): een ontvanger mag
// altijd zelf afhaken. Een groepsdeck kan daarna opnieuw uit de catalogus
// worden toegevoegd. Ook het afwijzen van een openstaande uitnodiging loopt
// hierlangs (pending rij wordt gerevoket).
router.delete("/decks/:id/follow", authMiddleware, async (req, res) => {
  const { id } = req.params;

  if (!UUID_RE.test(id)) {
    return res.status(404).json({ error: "Deck not found" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const removed = await revokeShares(client, { deckId: id, recipientId: req.user.id });

    await client.query("COMMIT");

    if (removed.length === 0) {
      return res.status(404).json({ error: "Deck not found" });
    }

    // Eigen andere devices ruimen het deck ook op.
    notifyRemoved(removed);
    res.status(204).end();
  } catch (err) {
    await client.query("ROLLBACK");
    console.error(err);
    res.status(500).json({ error: "Server error" });
  } finally {
    client.release();
  }
});

// ========================
// PUT /decks/:id/share-state — deckstatus van de ONTVANGER
// ========================
// Body: { inactive?: bool, core_only?: bool }, minstens één. De archiefvlag
// komt op al zijn actieve share-rijen tegelijk (contact- én groepsbron), zodat
// de effectieve inactive (bool_and) eenduidig blijft; "alleen kernkaarten"
// staat bij zijn taalkeuze en eigen tags (migratie 064). De eigenaar merkt er
// niets van.
router.put("/decks/:id/share-state", authMiddleware, async (req, res) => {
  const { id } = req.params;
  const { inactive, core_only } = req.body ?? {};

  if (!UUID_RE.test(id)) {
    return res.status(404).json({ error: "Deck not found" });
  }
  if (inactive === undefined && core_only === undefined) {
    return res.status(400).json({ error: "inactive or core_only is required" });
  }
  for (const [name, v] of Object.entries({ inactive, core_only })) {
    if (v !== undefined && typeof v !== "boolean") {
      return res.status(400).json({ error: `${name} must be a boolean` });
    }
  }

  try {
    // Eén statement: beide vlaggen landen samen of geen van beide.
    const result = await pool.query(
      `WITH s AS (
         UPDATE deck_shares
         SET inactive = COALESCE($1::boolean, inactive), updated_at = NOW()
         WHERE deck_id = $2 AND recipient_id = $3
           AND revoked_at IS NULL AND accepted_at IS NOT NULL
         RETURNING deck_id
       ), c AS (
         INSERT INTO deck_language_choice (user_id, deck_id, language, core_only)
         SELECT $3, $2, NULL, $4::boolean
          WHERE $4::boolean IS NOT NULL AND EXISTS (SELECT 1 FROM s)
         ON CONFLICT (user_id, deck_id) DO UPDATE
           SET core_only = EXCLUDED.core_only, updated_at = NOW()
       )
       SELECT deck_id FROM s`,
      [inactive ?? null, id, req.user.id, core_only ?? null]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ error: "Deck not found" });
    }

    const state = {
      ...(inactive !== undefined ? { inactive } : {}),
      ...(core_only !== undefined ? { core_only } : {}),
    };
    // Andere devices van de recipient zien de status via de sync (share.updated_at
    // valt in de delta) — en direct via een lichte deck_updated-hint.
    broadcast(req.user.id, "shared_deck_state", [{ id, ...state }]);

    res.json({ deck_id: id, ...state });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

// ========================
// PUT /decks/:id/my-tags — eigen tags op een deck van een ander
// ========================
// Migratie 059: een ontvanger bepaalt zijn eigen tags; die van de eigenaar
// veranderen er niets meer aan. Body: { tags: [...] }.
router.put("/decks/:id/my-tags", authMiddleware, async (req, res) => {
  const { id } = req.params;
  const { tags } = req.body ?? {};

  if (!UUID_RE.test(id)) {
    return res.status(404).json({ error: "Deck not found" });
  }
  const invalid = tags === null || tags === undefined ? "tags must be an array of strings" : invalidTags(tags);
  if (invalid) return res.status(400).json({ error: invalid });
  const clean = cleanTags(tags);

  try {
    const access = await pool.query(
      `SELECT 1 FROM deck_shares s JOIN decks d ON d.id = s.deck_id
       WHERE s.deck_id = $1 AND s.recipient_id = $2 AND d.deleted_at IS NULL
         AND s.revoked_at IS NULL AND s.accepted_at IS NOT NULL
       LIMIT 1`,
      [id, req.user.id]
    );
    if (access.rowCount === 0) {
      return res.status(404).json({ error: "Deck not found" });
    }
    await pool.query(
      `INSERT INTO deck_language_choice (user_id, deck_id, language, tags, tags_edited)
       VALUES ($1, $2, NULL, $3, true)
       ON CONFLICT (user_id, deck_id) DO UPDATE SET tags = EXCLUDED.tags, tags_edited = true,
         updated_at = NOW()`,
      [req.user.id, id, clean]
    );
    // Andere devices: zelfde lichte melding als de archiefvlag.
    broadcast(req.user.id, "shared_deck_state", [{ id, tags: clean }]);
    res.json({ deck_id: id, tags: clean });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

export default router;
