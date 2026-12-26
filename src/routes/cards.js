import express from "express";
import { pool } from "../db.js";
import { authMiddleware } from "../middleware/auth.js";
import { broadcast, broadcastDeck } from "../ws.js";
import { LIMITS, invalidString, firstError } from "../utils/validate.js";
import { canReadDeckSql, canEditDeckSql } from "../utils/deckAccess.js";
import {
  MAX_DEPENDENCIES_PER_CARD,
  dependsOnSql,
  lockDependencyGraph,
  wouldCreateCycle,
  removeEdgesOfCards,
} from "../utils/cardDeps.js";
import { invalidAnswerCheck, cleanAnswerCheck } from "../utils/answerCheck.js";
import { invalidSpeech, cleanSpeech } from "../utils/speech.js";
import { invalidMediaInput, resolveMedia } from "../utils/cardMedia.js";
import { mediaIds, releaseMedia } from "../utils/mediaCleanup.js";
import { invalidCardText } from "../utils/cardText.js";
import { blockIdsOf, parentMap, blocksOf, pruneDeck } from "../utils/deckBlocks.js";
import { touchCards } from "../utils/cardDeps.js";

import { QUOTA, quotaError, ownerCardCount } from "../utils/quota.js";
import { setStatsActor, statsActorSql } from "../queries/statsActor.js";
import { lockDecksOfCards } from "../queries/deckLocks.js";

const router = express.Router();

// Gedeelde veldvalidatie voor create/update; geeft een 400-melding of null.
function invalidCardFields({ question, answer }, { required }) {
  return firstError(
    invalidString(question, "question", LIMITS.QUESTION_MAX, { required }),
    invalidString(answer, "answer", LIMITS.ANSWER_MAX, { required }),
    // Taaltags ({sr:bile}); gewone accolades alleen als \{ en \}.
    invalidCardText(question, "question"),
    invalidCardText(answer, "answer"),
  );
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Optioneel blok voor een nieuwe kaart (AI_PLAN §1b): alleen als het blok in
// het deck staat. Een onbekend blok (intussen verwijderd, offline gemaakte
// kaart) is geen fout: de kaart komt dan los te staan.
function blockFor(value, blockIds) {
  if (typeof value !== "string" || !UUID_RE.test(value)) return null;
  const id = value.toLowerCase();
  return blockIds.has(id) ? id : null;
}

// Maximale batchgrootte voor /bulk en /bulk-delete.
const MAX_BULK_CARDS = 500;

// Optionele client-timestamp voor offline aangemaakte kaarten: geldige ISO-string
// → gebruiken, ontbreekt of ongeldig → null (de DB-klok neemt het dan over).
function parseCreatedAt(value) {
  if (typeof value !== "string") return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}


// ========================
// GET ALL CARDS (optioneel per deck)
// ========================
router.get("/", authMiddleware, async (req, res) => {
  const { deck_id } = req.query;

  try {
    let query = `
      SELECT c.*, ${dependsOnSql("c")}
      FROM cards c
      JOIN decks d ON c.deck_id = d.id
      WHERE ${canReadDeckSql("d", "$1")}
        AND c.deleted_at IS NULL
        AND d.deleted_at IS NULL
    `;

    const values = [req.user.id];

    if (deck_id) {
      // Malformed filter = onbekend deck: leeg resultaat i.p.v. 22P02 → 500.
      if (!UUID_RE.test(deck_id)) return res.json([]);
      query += " AND c.deck_id = $2";
      values.push(deck_id);
    }

    query += " ORDER BY c.created_at DESC";

    const result = await pool.query(query, values);

    res.json(result.rows);

  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});


// ========================
// GET SINGLE CARD
// ========================
router.get("/:id", authMiddleware, async (req, res) => {
  const { id } = req.params;

  // Malformed id zou anders als 22P02 in Postgres stranden (500 i.p.v. 404).
  if (!UUID_RE.test(id)) {
    return res.status(404).json({ error: "Card not found" });
  }

  try {
    const result = await pool.query(
      `SELECT c.*, ${dependsOnSql("c")}
       FROM cards c
       JOIN decks d ON c.deck_id = d.id
       WHERE c.id = $1 AND ${canReadDeckSql("d", "$2")}
         AND c.deleted_at IS NULL AND d.deleted_at IS NULL`,
      [id, req.user.id]
    );

    const card = result.rows[0];

    if (!card) {
      return res.status(404).json({ error: "Card not found" });
    }

    res.json(card);

  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});


// ========================
// CREATE CARD
// ========================
router.post("/", authMiddleware, async (req, res) => {
  const { deck_id, question, answer, created_at, block_id } = req.body;

  if (!deck_id || !question || !answer) {
    return res.status(400).json({ error: "Missing fields" });
  }

  // Malformed deck_id = onbekend deck (zelfde uitkomst als de ownercheck),
  // maar zonder 22P02 → 500.
  if (!UUID_RE.test(deck_id)) {
    return res.status(403).json({ error: "Not allowed" });
  }

  const invalid = invalidCardFields(req.body, { required: true });
  if (invalid) {
    return res.status(400).json({ error: invalid });
  }

  try {
    const deckCheck = await pool.query(
      `SELECT d.id, d.blocks FROM decks d
       WHERE d.id = $1 AND ${canEditDeckSql("d", "$2")} AND d.deleted_at IS NULL`,
      [deck_id, req.user.id]
    );

    if (deckCheck.rowCount === 0) {
      return res.status(403).json({ error: "Not allowed" });
    }

    const owner = await ownerCardCount(pool, deck_id);
    if (owner && owner.n >= QUOTA.CARDS_PER_USER) {
      return quotaError(res, "cards", QUOTA.CARDS_PER_USER);
    }

    const result = await pool.query(
      `INSERT INTO cards (deck_id, question, answer, created_at, block_id)
       SELECT $1::uuid, $2, $3, COALESCE($4::timestamptz, NOW()), $5::uuid
       WHERE ${statsActorSql("$6")}
       RETURNING *`,
      [deck_id, question, answer, parseCreatedAt(created_at),
        blockFor(block_id, blockIdsOf(deckCheck.rows[0])), req.user.id]
    );

    // Een verse kaart heeft nog geen afhankelijkheden.
    const card = { ...result.rows[0], depends_on: [], depends_on_blocks: [] };
    broadcastDeck(deck_id, "card_created", card)
      .catch((err) => console.error("[cards] broadcast failed:", err));
    res.status(201).json(card);

  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});


// ========================
// BULK CREATE CARDS
// ========================
router.post("/bulk", authMiddleware, async (req, res) => {
  const { deck_id, cards } = req.body;

  if (!deck_id || !Array.isArray(cards) || cards.length === 0) {
    return res.status(400).json({ error: "Missing fields" });
  }

  if (cards.length > MAX_BULK_CARDS) {
    return res.status(400).json({ error: `Too many cards (max ${MAX_BULK_CARDS})` });
  }

  if (!UUID_RE.test(deck_id)) {
    return res.status(403).json({ error: "Not allowed" });
  }

  for (const c of cards) {
    if (!c || !c.question || !c.answer) {
      return res.status(400).json({ error: "Each card requires question and answer" });
    }
    const invalid = invalidCardFields(c, { required: true });
    if (invalid) {
      return res.status(400).json({ error: invalid });
    }
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const deckCheck = await client.query(
      `SELECT d.id, d.blocks FROM decks d
       WHERE d.id = $1 AND ${canEditDeckSql("d", "$2")} AND d.deleted_at IS NULL`,
      [deck_id, req.user.id]
    );

    if (deckCheck.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(403).json({ error: "Not allowed" });
    }

    const owner = await ownerCardCount(client, deck_id);
    if (owner && owner.n + cards.length > QUOTA.CARDS_PER_USER) {
      await client.query("ROLLBACK");
      return quotaError(res, "cards", QUOTA.CARDS_PER_USER);
    }

    // Hard contract: de response-array heeft dezelfde volgorde als de
    // cards-array in de request — de client mapt op index zijn lokale
    // temp-ids naar de server-ids. Eén multi-row insert i.p.v. een insert per
    // rij; unnest WITH ORDINALITY + ORDER BY houdt de invoegvolgorde (en dus
    // de RETURNING-volgorde) gelijk aan de request-volgorde.
    await setStatsActor(client, req.user.id);
    const result = await client.query(
      `INSERT INTO cards (deck_id, question, answer, created_at, block_id)
       SELECT $1, t.question, t.answer, COALESCE(t.created_at, NOW()), t.block_id
       FROM unnest($2::text[], $3::text[], $4::timestamptz[], $5::uuid[])
         WITH ORDINALITY AS t(question, answer, created_at, block_id, ord)
       ORDER BY t.ord
       RETURNING *`,
      [
        deck_id,
        cards.map((c) => c.question),
        cards.map((c) => c.answer),
        cards.map((c) => parseCreatedAt(c.created_at)),
        cards.map((c) => blockFor(c.block_id, blockIdsOf(deckCheck.rows[0]))),
      ]
    );
    const created = result.rows.map((row) => ({ ...row, depends_on: [], depends_on_blocks: [] }));

    await client.query("COMMIT");

    broadcastDeck(deck_id, "card_created", created)
      .catch((err) => console.error("[cards] broadcast failed:", err));
    res.status(201).json(created);

  } catch (err) {
    await client.query("ROLLBACK");
    console.error(err);
    res.status(500).json({ error: "Server error" });
  } finally {
    client.release();
  }
});


// ========================
// BULK DELETE CARDS
// ========================
// Idempotent en tolerant: ids die niet bestaan, al soft-deleted zijn of van
// een andere gebruiker zijn worden stilzwijgend genegeerd (zelfde stijl als
// het ids-filter van GET /stats/decks) — de client behandelt de hele batch
// als geslaagd bij een 200.
router.post("/bulk-delete", authMiddleware, async (req, res) => {
  const { card_ids } = req.body;

  if (!Array.isArray(card_ids) || card_ids.length === 0) {
    return res.status(400).json({ error: "card_ids is required" });
  }

  if (card_ids.length > MAX_BULK_CARDS) {
    return res.status(400).json({ error: `Too many ids (max ${MAX_BULK_CARDS})` });
  }

  // Niet-UUID waarden zouden de ::uuid[]-cast laten falen; behandel ze als
  // onbekende ids en negeer ze dus stilzwijgend.
  const ids = [...new Set(card_ids.filter((id) => typeof id === "string" && UUID_RE.test(id)))];

  if (ids.length === 0) {
    return res.json({ deleted: 0, ids: [] });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    let dependents = [];
    await lockDecksOfCards(client, ids, req.user.id);
    await setStatsActor(client, req.user.id);
    const result = await client.query(
      `UPDATE cards c SET deleted_at = NOW()
       FROM decks d
       WHERE c.id = ANY($1::uuid[])
         AND c.deck_id = d.id
         AND ${canEditDeckSql("d", "$2")}
         AND c.deleted_at IS NULL
       RETURNING c.id, c.deck_id, c.deleted_at, c.media`,
      [ids, req.user.id]
    );

    // Cascade: voortgangsrecords van deze kaarten mee-softdeleten zodat ze
    // niet als wees-records (met is_core = true) in de core-stats blijven
    // hangen — identiek aan DELETE /cards/:id.
    if (result.rowCount > 0) {
      await client.query(
        `UPDATE user_card_progress SET deleted_at = NOW()
         WHERE card_id = ANY($1::uuid[]) AND deleted_at IS NULL`,
        [result.rows.map((r) => r.id)]
      );
      // Randen van en naar deze kaarten verdwijnen mee; kaarten die ervan
      // afhingen krijgen een nieuwe updated_at (en dus een nieuwe depends_on
      // in de sync).
      await lockDependencyGraph(client);
      dependents = await removeEdgesOfCards(client, result.rows.map((r) => r.id));
    }

    await client.query("COMMIT");

    // Foto's en geluid horen bij de kaart: meteen weg (mediaCleanup.js).
    releaseMedia(result.rows.flatMap((r) => mediaIds(r.media)), req.user.id);
    for (const row of result.rows) delete row.media;

    // De schrijver (alle devices) krijgt de hele batch; de overige
    // betrokkenen per deck apart — de batch kan meerdere decks met
    // verschillende ontvangers beslaan.
    broadcast(req.user.id, "card_deleted", result.rows);
    const byDeck = new Map();
    for (const row of result.rows) {
      if (!byDeck.has(row.deck_id)) byDeck.set(row.deck_id, []);
      byDeck.get(row.deck_id).push(row);
    }
    for (const [deckId, rows] of byDeck) {
      broadcastDeck(deckId, "card_deleted", rows, { excludeUserId: req.user.id })
        .catch((err) => console.error("[cards] broadcast failed:", err));
    }
    broadcastCardRows("card_updated", dependents);
    broadcastDeckRows(dependents.decks);
    res.json({ deleted: result.rowCount, ids: result.rows.map((r) => r.id) });

  } catch (err) {
    await client.query("ROLLBACK");
    console.error(err);
    res.status(500).json({ error: "Server error" });
  } finally {
    client.release();
  }
});


// ========================
// UPDATE CARD
// ========================
router.put("/:id", authMiddleware, async (req, res) => {
  const { id } = req.params;
  const { question, answer, client_updated_at, answer_check, speech, media } = req.body;

  if (!UUID_RE.test(id)) {
    return res.status(404).json({ error: "Card not found" });
  }

  const invalid = invalidCardFields(req.body, { required: false })
    ?? invalidAnswerCheck(answer_check)
    ?? invalidSpeech(speech)
    ?? invalidMediaInput(media);
  if (invalid) {
    return res.status(400).json({ error: invalid });
  }

  // Check-then-write in één transactie met een rij-lock (FOR UPDATE OF c):
  // twee devices kunnen anders tussen de 409-check en de UPDATE interleaven
  // en elkaars write alsnog stilzwijgend overschrijven.
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const current = await client.query(
      `SELECT c.*, ${dependsOnSql("c")} FROM cards c
       JOIN decks d ON c.deck_id = d.id
       WHERE c.id = $1 AND ${canEditDeckSql("d", "$2")}
         AND c.deleted_at IS NULL AND d.deleted_at IS NULL
       FOR UPDATE OF c`,
      [id, req.user.id]
    );

    if (current.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Card not found" });
    }

    const card = current.rows[0];

    if (client_updated_at && card.updated_at > new Date(client_updated_at)) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "stale_write", current: card });
    }

    // Foto's en geluid (migratie 054): alleen wat al op de kaart stond of wat
    // de schrijver zelf geüpload heeft.
    let nextMedia;
    if (media !== undefined) {
      const resolved = await resolveMedia(client, req.user.id, card.media, media);
      if (resolved.error) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Unknown media", code: resolved.error });
      }
      nextMedia = resolved.media;
    }

    const result = await client.query(
      `UPDATE cards c
       SET question = $1,
           answer = $2,
           -- Ontbreekt answer_check in de body, dan blijft hij staan; null
           -- (of een lege controle) wist hem.
           answer_check = CASE WHEN $5 THEN $6::jsonb ELSE c.answer_check END,
           -- Idem voor de spraakinstellingen (migratie 044).
           speech = CASE WHEN $7 THEN $8::jsonb ELSE c.speech END,
           media = CASE WHEN $9 THEN $10::jsonb ELSE c.media END
       FROM decks d
       WHERE c.id = $3
         AND c.deck_id = d.id
         AND ${canEditDeckSql("d", "$4")}
       RETURNING c.*, ${dependsOnSql("c")}`,
      [
        question ?? card.question,
        answer ?? card.answer,
        id,
        req.user.id,
        answer_check !== undefined,
        // SQL-NULL, geen JSON-null: "geen controle".
        (() => { const c = cleanAnswerCheck(answer_check); return c ? JSON.stringify(c) : null; })(),
        speech !== undefined,
        (() => { const c = cleanSpeech(speech); return c ? JSON.stringify(c) : null; })(),
        media !== undefined,
        nextMedia ? JSON.stringify(nextMedia) : null,
      ]
    );

    await client.query("COMMIT");

    const updated = result.rows[0];
    // Van de kaart gehaald = weg (mediaCleanup.js).
    if (media !== undefined) {
      const kept = new Set(mediaIds(updated.media));
      const removed = mediaIds(card.media).filter((m) => !kept.has(m));
      if (removed.length) releaseMedia(removed, req.user.id);
    }
    broadcastDeck(updated.deck_id, "card_updated", updated)
      .catch((err) => console.error("[cards] broadcast failed:", err));
    res.json(updated);

  } catch (err) {
    await client.query("ROLLBACK");
    console.error(err);
    res.status(500).json({ error: "Server error" });
  } finally {
    client.release();
  }
});


// ========================
// DELETE CARD
// ========================
router.delete("/:id", authMiddleware, async (req, res) => {
  const { id } = req.params;

  if (!UUID_RE.test(id)) {
    return res.status(404).json({ error: "Card not found" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    await lockDecksOfCards(client, [id], req.user.id);
    await setStatsActor(client, req.user.id);
    const result = await client.query(
      `UPDATE cards c SET deleted_at = NOW()
       FROM decks d
       WHERE c.id = $1
         AND c.deck_id = d.id
         AND ${canEditDeckSql("d", "$2")}
         AND c.deleted_at IS NULL
       RETURNING c.id, c.deck_id, c.deleted_at, c.media`,
      [id, req.user.id]
    );

    if (result.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Card not found" });
    }

    // Cascade: voortgangsrecords van deze kaart mee-softdeleten zodat ze niet
    // als wees-records (met is_core = true) in de core-stats blijven hangen.
    await client.query(
      `UPDATE user_card_progress SET deleted_at = NOW()
       WHERE card_id = $1 AND deleted_at IS NULL`,
      [id]
    );

    await lockDependencyGraph(client);
    const dependents = await removeEdgesOfCards(client, [id]);

    await client.query("COMMIT");

    // Foto's en geluid horen bij de kaart: meteen weg (mediaCleanup.js).
    releaseMedia(mediaIds(result.rows[0].media), req.user.id);

    broadcastCardRows("card_updated", dependents);
    broadcastDeckRows(dependents.decks);

    // deleted_at mee in de payload: broadcast() gebruikt de DB-timestamp als
    // server_time, zodat WS- en REST-sync dezelfde klokbron delen.
    const { deck_id, deleted_at } = result.rows[0];
    broadcastDeck(deck_id, "card_deleted", { id, deck_id, deleted_at })
      .catch((err) => console.error("[cards] broadcast failed:", err));
    res.json({ message: "Card deleted" });

  } catch (err) {
    await client.query("ROLLBACK");
    console.error(err);
    res.status(500).json({ error: "Server error" });
  } finally {
    client.release();
  }
});


// ========================
// SET DEPENDENCIES (vervangt de set)
// ========================
// "Deze kaart hangt af van …" (AI_PLAN.md §1). Vervangt de hele set; een lege
// array wist hem. Rechten: bewerken op het deck van de afhankelijke kaart,
// lezen op het deck van elke voorwaarde (mag een ander deck zijn). Een cyclus
// wordt geweigerd. De poort en de volgorde zelf zitten in de client.
router.put("/:id/dependencies", authMiddleware, async (req, res) => {
  const { id } = req.params;
  const { depends_on, depends_on_blocks } = req.body ?? {};

  if (!UUID_RE.test(id)) {
    return res.status(404).json({ error: "Card not found" });
  }

  if (!Array.isArray(depends_on)
      || depends_on.some((d) => typeof d !== "string" || !UUID_RE.test(d))) {
    return res.status(400).json({ error: "depends_on must be an array of card ids" });
  }
  // Kaart → blok (migratie 045). Weglaten = de bestaande set blijft staan
  // (een oudere client kent het veld niet).
  if (depends_on_blocks !== undefined && (!Array.isArray(depends_on_blocks)
      || depends_on_blocks.some((d) => typeof d !== "string" || !UUID_RE.test(d)))) {
    return res.status(400).json({ error: "depends_on_blocks must be an array of block ids" });
  }

  const wanted = [...new Set(depends_on.map((d) => d.toLowerCase()))];
  const wantedBlocks = depends_on_blocks === undefined
    ? null
    : [...new Set(depends_on_blocks.map((d) => d.toLowerCase()))];
  if (wanted.length + (wantedBlocks?.length ?? 0) > MAX_DEPENDENCIES_PER_CARD) {
    return res.status(400).json({ error: `Too many dependencies (max ${MAX_DEPENDENCIES_PER_CARD})` });
  }
  if (wanted.includes(id.toLowerCase())) {
    return res.status(400).json({ error: "A card cannot depend on itself", code: "dependency_cycle" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    await lockDecksOfCards(client, [id], req.user.id);
    const current = await client.query(
      `SELECT c.id, c.deck_id, c.block_id FROM cards c
       JOIN decks d ON c.deck_id = d.id
       WHERE c.id = $1 AND ${canEditDeckSql("d", "$2")}
         AND c.deleted_at IS NULL AND d.deleted_at IS NULL
       FOR UPDATE OF c`,
      [id, req.user.id]
    );
    if (current.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Card not found" });
    }

    // Elke voorwaarde moet een levende kaart uit hetzelfde deck zijn
    // (besluit 2026-11-14: afhankelijkheden nooit over decks heen). Wie het
    // deck mag bewerken mag het ook lezen; een kaart buiten het deck bestaat
    // hier dus niet, ook niet om andermans kaarten af te tasten.
    if (wanted.length > 0) {
      const inDeck = await client.query(
        `SELECT id, block_id FROM cards
         WHERE id = ANY($1::uuid[]) AND deck_id = $2 AND deleted_at IS NULL`,
        [wanted, current.rows[0].deck_id]
      );
      if (inDeck.rowCount !== wanted.length) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          error: "Prerequisites must be cards in the same deck",
          code: "dependency_unknown_card",
        });
      }
      // Afhankelijkheden alleen tussen broers en zussen: kaarten met dezelfde
      // plek (hetzelfde blok, of allebei los — besluit 2026-11-30).
      if (inDeck.rows.some((r) => r.block_id !== current.rows[0].block_id)) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          error: "Prerequisites must be cards in the same block",
          code: "dependency_other_block",
        });
      }
    }

    // Kaart → blok: het blok moet in het deck staan, met dezelfde plek als
    // de kaart (een subblok van het blok waar de kaart in zit, of een
    // wortelblok voor een losse kaart).
    if (wantedBlocks !== null && wantedBlocks.length > 0) {
      const deck = await client.query(`SELECT blocks FROM decks WHERE id = $1`,
        [current.rows[0].deck_id]);
      const parents = parentMap(blocksOf(deck.rows[0]));
      if (wantedBlocks.some((b) => !parents.has(b))) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Unknown block", code: "block_unknown" });
      }
      if (wantedBlocks.some((b) => parents.get(b) !== current.rows[0].block_id)) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          error: "A dependency must be between items in the same block",
          code: "dependency_not_sibling",
        });
      }
    }

    await lockDependencyGraph(client);

    // Eerst de oude set weg: de cyclus-check moet tegen de graaf zónder de
    // randen die we toch vervangen.
    await client.query(`DELETE FROM card_dependencies WHERE card_id = $1`, [id]);
    if (wantedBlocks !== null) {
      await client.query(`DELETE FROM card_block_dependencies WHERE card_id = $1`, [id]);
    }

    if (await wouldCreateCycle(client, id, wanted, wantedBlocks ?? [])) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Dependency cycle", code: "dependency_cycle" });
    }

    if (wanted.length > 0) {
      // Volgorde van de aanvraag bewaren (created_at + ordinality).
      await client.query(
        `INSERT INTO card_dependencies (card_id, depends_on_card_id, created_at)
         SELECT $1, t.dep, NOW() + (t.ord * interval '1 microsecond')
         FROM unnest($2::uuid[]) WITH ORDINALITY AS t(dep, ord)`,
        [id, wanted]
      );
    }
    if (wantedBlocks !== null && wantedBlocks.length > 0) {
      await client.query(
        `INSERT INTO card_block_dependencies (card_id, depends_on_block_id, created_at)
         SELECT $1, t.dep, NOW() + (t.ord * interval '1 microsecond')
         FROM unnest($2::uuid[]) WITH ORDINALITY AS t(dep, ord)`,
        [id, wantedBlocks]
      );
    }

    const result = await client.query(
      `UPDATE cards c SET updated_at = NOW()
       WHERE c.id = $1
       RETURNING c.*, ${dependsOnSql("c")}`,
      [id]
    );

    await client.query("COMMIT");

    const updated = result.rows[0];
    broadcastDeck(updated.deck_id, "card_updated", updated)
      .catch((err) => console.error("[cards] broadcast failed:", err));
    res.json(updated);

  } catch (err) {
    await client.query("ROLLBACK");
    console.error(err);
    res.status(500).json({ error: "Server error" });
  } finally {
    client.release();
  }
});

// ========================
// SET BLOCK (kaarten naar een blok, of los)
// ========================
// AI_PLAN.md §1b. Body: { card_ids: [...], block_id: uuid | null }. Alle
// kaarten moeten uit één deck komen dat de gebruiker mag bewerken, en het
// blok moet in decks.blocks van dat deck staan. Afhankelijkheden die daarna
// over een blokgrens lopen verdwijnen (ze mogen alleen binnen een blok
// liggen). Geeft de gewijzigde kaartrijen terug (mét depends_on).
router.post("/set-block", authMiddleware, async (req, res) => {
  const { card_ids, block_id } = req.body ?? {};

  if (!Array.isArray(card_ids) || card_ids.length === 0
      || card_ids.length > MAX_BULK_CARDS
      || card_ids.some((d) => typeof d !== "string" || !UUID_RE.test(d))) {
    return res.status(400).json({ error: `card_ids must be 1-${MAX_BULK_CARDS} card ids` });
  }
  if (block_id !== null && (typeof block_id !== "string" || !UUID_RE.test(block_id))) {
    return res.status(400).json({ error: "block_id must be a block id or null" });
  }
  const ids = [...new Set(card_ids.map((d) => d.toLowerCase()))];
  const blockId = block_id === null ? null : block_id.toLowerCase();

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    await lockDecksOfCards(client, ids, req.user.id);
    const found = await client.query(
      `SELECT c.id, c.deck_id FROM cards c
       JOIN decks d ON c.deck_id = d.id
       WHERE c.id = ANY($1::uuid[]) AND ${canEditDeckSql("d", "$2")}
         AND c.deleted_at IS NULL AND d.deleted_at IS NULL
       FOR UPDATE OF c`,
      [ids, req.user.id]
    );
    if (found.rowCount !== ids.length) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Card not found" });
    }
    const deckIds = new Set(found.rows.map((r) => r.deck_id));
    if (deckIds.size !== 1) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "All cards must be in the same deck" });
    }
    const [deckId] = deckIds;

    if (blockId !== null) {
      const deck = await client.query(`SELECT blocks FROM decks WHERE id = $1`, [deckId]);
      if (!blockIdsOf(deck.rows[0]).has(blockId)) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Unknown block", code: "block_unknown" });
      }
    }

    // Een kaart die echt van plek wisselt verliest zijn sort_key: die hoorde
    // bij de oude plek. In het nieuwe blok staat hij dan in de staart, op
    // aanmaakdatum (ORDER_PLAN §1.3).
    await client.query(
      `UPDATE cards SET block_id = $2,
         sort_key = CASE WHEN block_id IS NOT DISTINCT FROM $2 THEN sort_key END
       WHERE id = ANY($1::uuid[])`,
      [ids, blockId]
    );

    await lockDependencyGraph(client);
    const pruned = await pruneDeck(client, deckId);
    const prunedIds = new Set(pruned.cards.map((r) => r.id));
    const rows = [
      ...pruned.cards,
      ...await touchCards(client, ids.filter((cid) => !prunedIds.has(cid))),
    ];

    await client.query("COMMIT");

    if (pruned.deck) {
      broadcastDeck(deckId, "deck_updated", pruned.deck)
        .catch((err) => console.error("[cards] broadcast failed:", err));
    }
    broadcastCardRows("card_updated", rows);
    res.json(rows);

  } catch (err) {
    await client.query("ROLLBACK");
    console.error(err);
    res.status(500).json({ error: "Server error" });
  } finally {
    client.release();
  }
});

// deck_updated voor deckrijen waarvan de blok-JSON veranderde (een blok
// wachtte op een verwijderde kaart). Fire-and-forget.
function broadcastDeckRows(decks = []) {
  for (const deck of decks) {
    broadcastDeck(deck.id, "deck_updated", deck)
      .catch((err) => console.error("[cards] broadcast failed:", err));
  }
}

// card_updated/card_created voor een lijst kaartrijen, gegroepeerd per deck
// (elk deck heeft zijn eigen ontvangers). Fire-and-forget.
export function broadcastCardRows(type, rows, { excludeUserId = null } = {}) {
  const byDeck = new Map();
  for (const row of rows) {
    if (!byDeck.has(row.deck_id)) byDeck.set(row.deck_id, []);
    byDeck.get(row.deck_id).push(row);
  }
  for (const [deckId, deckRows] of byDeck) {
    broadcastDeck(deckId, type, deckRows, { excludeUserId })
      .catch((err) => console.error("[cards] broadcast failed:", err));
  }
}

export default router;
