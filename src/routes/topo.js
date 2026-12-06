// Topo-editor (TOPOGRAFIE_PLAN.md, fase 2): een topografie-deck in één keer
// aanmaken of bijwerken vanuit de lijst objecten die de app heeft gekozen.
//
//   POST /topo/decks      { title, language?, map, items }  → 201 { deck, cards, deleted }
//   PUT  /topo/decks/:id  { title?, map?, items }           → 200 { deck, cards, deleted }
//
// Topografie-verzameling (fase 3): één verborgen deck per gebruiker
// (decks.map.collection = true) met alles wat de gebruiker heeft
// toegevoegd. De app toont het niet als deck maar leidt er decks per
// werelddeel / land / provincie / stad uit af (geo.where).
//
//   GET   /topo/collection                         → 200 { deck }  (maakt hem zo nodig aan)
//   POST  /topo/collection { upsert?, remove? }    → 200 { deck, cards, deleted }
//     upsert: objecten zoals hierboven; per object precies de opgegeven
//             vraagvormen (een vorm die er niet meer in staat gaat weg)
//     remove: sleutels van objecten die er helemaal uit gaan
//     cards:  alleen de kaarten van de genoemde objecten
//
// Per object (zie utils/geo.js) en per vraagvorm (benoemen / aanwijzen) één
// kaart. Kaarten worden herkend aan (geo.key, geo.mode): een bestaande kaart
// wordt bijgewerkt (voortgang blijft), een nieuwe aangemaakt, en topokaarten
// die niet meer in de lijst staan worden verwijderd (soft delete, zoals
// DELETE /cards). Gewone kaarten in het deck blijven altijd staan.
//
// Voorlopig alleen voor beheerders (ADMIN_USERS, zie routes/admin.js): iedereen
// anders krijgt 404, zoals bij /admin.
//
// De body mag groot zijn (vormen): eigen limiet ná de tokencontrole (app.js).
import express from "express";
import { pool } from "../db.js";
import { authMiddleware } from "../middleware/auth.js";
import { requireAdmin } from "./admin.js";
import { broadcast, broadcastDeck } from "../ws.js";
import { canEditDeckSql } from "../utils/deckAccess.js";
import { dependsOnSql, lockDependencyGraph, removeEdgesOfCards } from "../utils/cardDeps.js";
import { QUOTA, quotaError, deckCount, ownerCardCount } from "../utils/quota.js";
import { invalidItems, invalidMap, cardGeo, validKey } from "../utils/geo.js";
import { LIMITS } from "../utils/validate.js";

const router = express.Router();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const bigJson = express.json({ limit: "8mb" });

function invalidBody(body, { isNew }) {
  if (!body || typeof body !== "object") return "body must be an object";
  const { title, language, map, items } = body;
  if (isNew || title !== undefined) {
    if (typeof title !== "string" || title.length > (LIMITS.TITLE_MAX ?? 200)) return "title is invalid";
  }
  if (language !== undefined && language !== null
      && (typeof language !== "string" || !/^[a-z]{2}$/.test(language))) {
    return "language must be a two-letter code";
  }
  if (isNew && (map === undefined || map === null)) return "map is required";
  return invalidMap(map) ?? invalidItems(items);
}

// Vergelijken zonder op de sleutelvolgorde te letten: jsonb sorteert die.
const canon = (v) => Array.isArray(v) ? v.map(canon)
  : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v;
const same = (a, b) => JSON.stringify(canon(a ?? null)) === JSON.stringify(canon(b ?? null));

// Bestaande topokaarten bijwerken / aanvullen / weghalen. Draait in de
// transactie van de aanroeper. Geeft { inserted, deleted } terug.
// [onlyKeys]: alleen kaarten met deze geo.key bekijken (verzameling: de rest
// blijft staan); null = alle topokaarten van het deck (een gewoon topodeck,
// wat niet in [items] staat gaat weg).
async function applyItems(client, deckId, items, onlyKeys = null) {
  const { rows: existing } = await client.query(
    `SELECT id, question, answer, answer_check, speech, geo
       FROM cards
      WHERE deck_id = $1 AND deleted_at IS NULL AND geo IS NOT NULL
        AND ($2::text[] IS NULL OR geo->>'key' = ANY($2::text[]))`,
    [deckId, onlyKeys]
  );
  // Kaarten van vóór de editor (fase 1, scripts/create_topo_test_deck.js)
  // hebben geen key maar wel osm: "r47381" — die tellen als "osm:r47381".
  const keyOf = (g) => g.key ?? (typeof g.osm === "string" ? `osm:${g.osm}` : null);
  const byKey = new Map(existing.map((c) => [`${keyOf(c.geo)}|${c.geo.mode}`, c]));
  const keep = new Set();
  let inserted = 0;
  let order = 0;

  for (const it of items) {
    for (const mode of it.modes) {
      const k = `${it.key}|${mode}`;
      const geo = cardGeo(it, mode);
      const question = (mode === "name" ? it.q_name : it.q_locate).trim();
      const answer = it.name.trim();
      const accepted = (it.accepted ?? []).map((a) => a.trim()).filter((a) => a && a !== answer);
      const cur = byKey.get(k);
      if (cur) {
        keep.add(cur.id);
        // Eigen controlepunten (notes/ignore) blijven; accepted komt uit de bron.
        const check = { ...(cur.answer_check ?? {}) };
        if (accepted.length) check.accepted = accepted; else delete check.accepted;
        const answerCheck = Object.keys(check).length ? check : null;
        const speech = mode === "locate" ? { ...(cur.speech ?? {}), unsuitable: true } : cur.speech;
        if (cur.question === question && cur.answer === answer && same(cur.geo, geo)
            && same(cur.answer_check, answerCheck) && same(cur.speech, speech)) continue;
        await client.query(
          `UPDATE cards SET question = $2, answer = $3, geo = $4::jsonb, answer_check = $5::jsonb,
                  speech = $6::jsonb, updated_at = NOW()
            WHERE id = $1`,
          [cur.id, question, answer, JSON.stringify(geo),
            answerCheck && JSON.stringify(answerCheck), speech && JSON.stringify(speech)]
        );
      } else {
        await client.query(
          `INSERT INTO cards (deck_id, question, answer, answer_check, speech, geo, created_at)
           VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, NOW() + make_interval(secs => $7))`,
          [deckId, question, answer, accepted.length ? JSON.stringify({ accepted }) : null,
            mode === "locate" ? JSON.stringify({ unsuitable: true }) : null,
            JSON.stringify(geo), (order++) / 1000]
        );
        inserted++;
      }
    }
  }

  const gone = existing.filter((c) => !keep.has(c.id)).map((c) => c.id);
  let deleted = [];
  if (gone.length) {
    const r = await client.query(
      `UPDATE cards SET deleted_at = NOW() WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL
       RETURNING id, deck_id, deleted_at`,
      [gone]
    );
    deleted = r.rows;
    await client.query(
      `UPDATE user_card_progress SET deleted_at = NOW()
        WHERE card_id = ANY($1::uuid[]) AND deleted_at IS NULL`,
      [gone]
    );
    await lockDependencyGraph(client);
    await removeEdgesOfCards(client, gone);
  }
  return { inserted, deleted };
}

async function respond(client, res, status, deckId, deleted, userId, onlyKeys = null) {
  const { rows: [deck] } = await client.query(`SELECT * FROM decks WHERE id = $1`, [deckId]);
  const { rows: cards } = await client.query(
    `SELECT c.*, ${dependsOnSql("c")} FROM cards c
      WHERE c.deck_id = $1 AND c.deleted_at IS NULL
        AND ($2::text[] IS NULL OR c.geo->>'key' = ANY($2::text[]))
      ORDER BY c.created_at`,
    [deckId, onlyKeys]
  );
  res.status(status).json({ deck, cards, deleted: deleted.map((d) => d.id) });
  // Andere devices en deelnemers: het deck is veranderd; de kaarten komen
  // met de gewone catch-up (updated_at) binnen.
  broadcastDeck(deckId, "deck_updated", deck).catch((err) => console.error("[topo] broadcast failed:", err));
  if (deleted.length) broadcast(userId, "card_deleted", deleted);
}

router.post("/decks", authMiddleware, requireAdmin, bigJson, async (req, res) => {
  const invalid = invalidBody(req.body, { isNew: true });
  if (invalid) return res.status(400).json({ error: invalid });
  const { title, language, map, items } = req.body;
  const newCards = items.reduce((n, it) => n + it.modes.length, 0);

  const client = await pool.connect();
  try {
    if ((await deckCount(client, req.user.id)) >= QUOTA.DECKS_PER_USER) {
      return quotaError(res, "decks", QUOTA.DECKS_PER_USER);
    }
    const { rows: [{ n }] } = await client.query(
      `SELECT COUNT(*)::int AS n FROM cards c JOIN decks d ON d.id = c.deck_id
        WHERE d.user_id = $1 AND d.deleted_at IS NULL AND c.deleted_at IS NULL`, [req.user.id]);
    if (n + newCards > QUOTA.CARDS_PER_USER) return quotaError(res, "cards", QUOTA.CARDS_PER_USER);

    await client.query("BEGIN");
    const { rows: [deck] } = await client.query(
      `INSERT INTO decks (user_id, title, tags, language, map)
       VALUES ($1, $2, $3, $4, $5::jsonb) RETURNING id`,
      [req.user.id, title, ["topografie"], language ?? null, JSON.stringify(map)]
    );
    const { deleted } = await applyItems(client, deck.id, items);
    await client.query("COMMIT");
    broadcast(req.user.id, "deck_created", { id: deck.id, title, language: language ?? null, map });
    await respond(client, res, 201, deck.id, deleted, req.user.id);
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error(err);
    res.status(500).json({ error: "Server error" });
  } finally {
    client.release();
  }
});

router.put("/decks/:id", authMiddleware, requireAdmin, bigJson, async (req, res) => {
  const deckId = req.params.id;
  if (!UUID_RE.test(deckId)) return res.status(404).json({ error: "Deck not found" });
  const invalid = invalidBody(req.body, { isNew: false });
  if (invalid) return res.status(400).json({ error: invalid });
  const { title, map, items } = req.body;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `SELECT d.id FROM decks d
        WHERE d.id = $1 AND d.deleted_at IS NULL AND ${canEditDeckSql("d", "$2")}
        FOR UPDATE`,
      [deckId, req.user.id]
    );
    if (rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Deck not found" });
    }
    // Quotum: het hoogst denkbare aantal nieuwe kaarten tegen de eigenaar.
    const owner = await ownerCardCount(client, deckId);
    const { rows: [{ n: topoNow }] } = await client.query(
      `SELECT COUNT(*)::int AS n FROM cards WHERE deck_id = $1 AND deleted_at IS NULL AND geo IS NOT NULL`,
      [deckId]);
    const wanted = items.reduce((n, it) => n + it.modes.length, 0);
    if (owner && owner.n - topoNow + wanted > QUOTA.CARDS_PER_USER) {
      await client.query("ROLLBACK");
      return quotaError(res, "cards", QUOTA.CARDS_PER_USER);
    }

    const { deleted } = await applyItems(client, deckId, items);
    await client.query(
      `UPDATE decks SET title = COALESCE($2, title),
              map = CASE WHEN $3 THEN $4::jsonb ELSE map END,
              updated_at = NOW()
        WHERE id = $1`,
      [deckId, title ?? null, map !== undefined, map === undefined ? null : JSON.stringify(map)]
    );
    await client.query("COMMIT");
    await respond(client, res, 200, deckId, deleted, req.user.id);
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error(err);
    res.status(500).json({ error: "Server error" });
  } finally {
    client.release();
  }
});

// ── Verzameling ─────────────────────────────────────────────────────────────

const COLLECTION_SQL = `SELECT * FROM decks
  WHERE user_id = $1 AND deleted_at IS NULL AND (map->>'collection')::boolean IS TRUE
  ORDER BY created_at LIMIT 1`;

// Het verzameldeck van [userId]; aangemaakt als het er nog niet is. Draait in
// een transactie (advisory lock: twee toestellen tegelijk maken er één).
async function ensureCollection(client, userId) {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('topo-collection:' || $1))`, [userId]);
  const { rows: [found] } = await client.query(COLLECTION_SQL, [userId]);
  if (found) return { deck: found, created: false };
  const { rows: [deck] } = await client.query(
    `INSERT INTO decks (user_id, title, tags, map)
     VALUES ($1, 'Topografie', '{}', $2::jsonb) RETURNING *`,
    [userId, JSON.stringify({ collection: true, bbox: [-180, -60, 180, 80] })]
  );
  return { deck, created: true };
}

router.get("/collection", authMiddleware, requireAdmin, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { deck, created } = await ensureCollection(client, req.user.id);
    await client.query("COMMIT");
    if (created) broadcast(req.user.id, "deck_created", { id: deck.id, title: deck.title, map: deck.map });
    res.json({ deck });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error(err);
    res.status(500).json({ error: "Server error" });
  } finally {
    client.release();
  }
});

function invalidPatch(body) {
  if (!body || typeof body !== "object") return "body must be an object";
  const { upsert = [], remove = [] } = body;
  if (!Array.isArray(remove) || remove.length > 5000 || remove.some((k) => !validKey(k))) {
    return "remove must be an array of keys";
  }
  const bad = invalidItems(upsert);
  if (bad) return bad;
  if (upsert.length === 0 && remove.length === 0) return "nothing to do";
  return null;
}

router.post("/collection", authMiddleware, requireAdmin, bigJson, async (req, res) => {
  const invalid = invalidPatch(req.body);
  if (invalid) return res.status(400).json({ error: invalid });
  const upsert = req.body.upsert ?? [];
  const remove = req.body.remove ?? [];
  const keys = [...new Set([...upsert.map((it) => it.key), ...remove])];

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { deck } = await ensureCollection(client, req.user.id);
    // Quotum: het hoogst denkbare aantal kaarten na deze wijziging.
    const { rows: [{ n }] } = await client.query(
      `SELECT COUNT(*)::int AS n FROM cards c JOIN decks d ON d.id = c.deck_id
        WHERE d.user_id = $1 AND d.deleted_at IS NULL AND c.deleted_at IS NULL`, [req.user.id]);
    const wanted = upsert.reduce((m, it) => m + it.modes.length, 0);
    if (n + wanted > QUOTA.CARDS_PER_USER) {
      await client.query("ROLLBACK");
      return quotaError(res, "cards", QUOTA.CARDS_PER_USER);
    }
    const { deleted } = await applyItems(client, deck.id, upsert, keys);
    await client.query(`UPDATE decks SET updated_at = NOW() WHERE id = $1`, [deck.id]);
    await client.query("COMMIT");
    await respond(client, res, 200, deck.id, deleted, req.user.id, upsert.map((it) => it.key));
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error(err);
    res.status(500).json({ error: "Server error" });
  } finally {
    client.release();
  }
});

export default router;
