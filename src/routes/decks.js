import express from "express";
import { mediaIds, releaseMedia } from "../utils/mediaCleanup.js";
import { pool } from "../db.js";
import { authMiddleware } from "../middleware/auth.js";
import { broadcast, broadcastDeck } from "../ws.js";
import { isDeckLanguage } from "../ai/language.js";
import { invalidSpeech, cleanSpeech } from "../utils/speech.js";
import { LIMITS, invalidString, invalidBoolean, invalidTags, firstError } from "../utils/validate.js";
import {
  hasDeckSql,
  isDeckOwnerSql,
  deckShareColumnsSql,
  ownerJoinSql,
  shapeDeckRow,
  orphanDecks,
  canEditDeckSql,
  successorFor,
  transferOwnership,
  maskLockedDeck,
} from "../utils/deckAccess.js";
import {
  parseBlocks,
  blocksOf,
  validSortKey,
  loadDeckGraph,
  deckGraphHasCycle,
  newEdgeErrors,
  pruneDeck,
} from "../utils/deckBlocks.js";
import { parseBlockChanges, applyBlockChanges } from "../utils/blockChanges.js";
import { touchCards, lockDependencyGraph } from "../utils/cardDeps.js";
import { broadcastCardRows } from "./cards.js";

import { QUOTA, quotaError, deckCount } from "../utils/quota.js";

const router = express.Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Gedeelde veldvalidatie voor POST en PUT; geeft een 400-melding of null.
function invalidDeckFields({ title, description, tags, is_public, inactive, core_only, language, speech, translatable }, { isNew }) {
  return firstError(
    // Leeg mag: een deck zonder naam (POST eist wel dat het veld er is).
    invalidString(title, "title", LIMITS.TITLE_MAX),
    invalidString(description, "description", LIMITS.DESCRIPTION_MAX),
    invalidTags(tags),
    invalidBoolean(is_public, "is_public"),
    invalidBoolean(inactive, "inactive"),
    invalidBoolean(core_only, "core_only"),
    invalidBoolean(translatable, "translatable"),
    invalidDeckLanguage(language, { required: isNew }),
    invalidSpeech(speech),
  );
}

// De taal waarin het deck geleerd wordt (migraties 036 en 048): verplicht
// bij een nieuw deck; bij bijwerken mag hij wegblijven, maar nooit leeg.
// Elke taal uit DECK_LANGUAGES, niet alleen die van de app.
function invalidDeckLanguage(language, { required }) {
  if (language === undefined && !required) return null;
  return isDeckLanguage(language)
    ? null
    : "language must be a language code from the list (like \"nl\" or \"sr\")";
}

// Maximale batchgrootte voor /bulk-delete.
const MAX_BULK_DECKS = 100;

// ========================
// GET ALL DECKS (eigen + met mij gedeeld)
// ========================
router.get("/", authMiddleware, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT d.*, ${deckShareColumnsSql("d", "$1")}
       FROM decks d
       ${ownerJoinSql("d")}
       WHERE ${hasDeckSql("d", "$1")}
         AND d.deleted_at IS NULL
       ORDER BY d.created_at DESC`,
      [req.user.id]
    );

    res.json(result.rows.map(shapeDeckRow));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});


// ========================
// GET SINGLE DECK
// ========================
router.get("/:id", authMiddleware, async (req, res) => {
  const { id } = req.params;

  // Malformed id zou anders als 22P02 in Postgres stranden (500 i.p.v. 404).
  if (!UUID_RE.test(id)) {
    return res.status(404).json({ error: "Deck not found" });
  }

  try {
    const result = await pool.query(
      `SELECT d.*, ${deckShareColumnsSql("d", "$2")}
       FROM decks d
       ${ownerJoinSql("d")}
       WHERE d.id = $1 AND ${hasDeckSql("d", "$2")} AND d.deleted_at IS NULL`,
      [id, req.user.id]
    );

    const deck = result.rows[0];

    if (!deck) {
      return res.status(404).json({ error: "Deck not found" });
    }

    res.json(shapeDeckRow(deck));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});


// ========================
// CREATE DECK
// ========================
router.post("/", authMiddleware, async (req, res) => {
  const { title, description, is_public, tags, inactive, core_only, language, speech } = req.body;

  // Een deck mag zonder naam bestaan: dan is title "" en toont de app
  // "New Deck <id>" (dat komt niet in de database). Wel moet het veld er zijn.
  if (typeof title !== "string") {
    return res.status(400).json({ error: "Title is required" });
  }

  const invalid = invalidDeckFields(req.body, { isNew: true });
  if (invalid) {
    return res.status(400).json({ error: invalid });
  }

  try {
    if ((await deckCount(pool, req.user.id)) >= QUOTA.DECKS_PER_USER) {
      return quotaError(res, "decks", QUOTA.DECKS_PER_USER);
    }

    const result = await pool.query(
      `INSERT INTO decks (user_id, title, description, is_public, tags, inactive, core_only, language, speech)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
       RETURNING *`,
      [
        req.user.id,
        title,
        description || null,
        is_public ?? false,
        tags ?? [],
        inactive ?? false,
        core_only ?? false,
        language,
        // SQL-NULL, geen JSON-null: "niets ingesteld".
        (() => { const c = cleanSpeech(speech); return c ? JSON.stringify(c) : null; })(),
      ]
    );

    const deck = result.rows[0];
    broadcast(req.user.id, "deck_created", deck);
    res.status(201).json(deck);

  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});


// ========================
// UPDATE DECK
// ========================
router.put("/:id", authMiddleware, async (req, res) => {
  const { id } = req.params;
  const { title, description, is_public, tags, inactive, core_only, language, speech, translatable, client_updated_at } = req.body;

  if (!UUID_RE.test(id)) {
    return res.status(404).json({ error: "Deck not found" });
  }

  const invalid = invalidDeckFields(req.body, { isNew: false });
  if (invalid) {
    return res.status(400).json({ error: invalid });
  }

  // Check-then-write in één transactie met een rij-lock: twee devices die
  // tegelijk schrijven kunnen anders tussen de 409-check en de UPDATE
  // interleaven en elkaars write alsnog stilzwijgend overschrijven.
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const current = await client.query(
      `SELECT d.*, _ou.username AS owner_username,
              (SELECT ch.language FROM deck_language_choice ch
                WHERE ch.deck_id = d.id AND ch.user_id = $2) AS chosen_language
       FROM decks d
       ${ownerJoinSql("d")}
       WHERE d.id = $1 AND ${isDeckOwnerSql("d", "$2")} AND d.deleted_at IS NULL
       FOR NO KEY UPDATE OF d`,
      [id, req.user.id]
    );

    if (current.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Deck not found" });
    }

    const { owner_username, chosen_language, ...deck } = current.rows[0];
    // Alleen de schrijver (owner) komt hier; shape zoals GET /decks/:id zodat
    // de client één deck-vorm kent (óók in de 409-current).
    const shape = (row) => ({
      ...maskLockedDeck({ ...row, role: "owner" }), owner_username, can_edit: true, chosen_language,
    });

    // Publiek maken is onomkeerbaar zodra iemand het deck volgt of het met
    // iemand gedeeld is: gebruikers verliezen nooit hun toegang (besluit
    // Niels 2026-12-17). Zonder volgers mag het terug naar privé.
    if (deck.is_public && is_public === false) {
      const { rows: [f] } = await client.query(
        `SELECT count(*)::int AS n FROM deck_shares
          WHERE deck_id = $1 AND revoked_at IS NULL AND accepted_at IS NOT NULL`,
        [id]
      );
      if (f.n > 0) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "is_public_irreversible", followers: f.n });
      }
    }

    if (client_updated_at && deck.updated_at > new Date(client_updated_at)) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "stale_write", current: shape(deck) });
    }

    // De brontaal kan geen taal worden die al een vertaling is
    // (TRANSLATIONS_PLAN.md): eerst die vertaling verwijderen.
    if (language && language !== deck.language && deck.translations?.[language]) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "That language is a translation of this deck", code: "language_is_translation" });
    }

    const result = await client.query(
      `UPDATE decks d
       SET title = $1,
           description = $2,
           is_public = $3,
           tags = $4,
           inactive = $5,
           core_only = $6,
           language = $9,
           -- Ontbreekt speech in de body, dan blijft hij staan; null (of
           -- een leeg object) wist hem.
           speech = CASE WHEN $10 THEN $11::jsonb ELSE d.speech END,
           translatable = COALESCE($12, d.translatable)
       WHERE d.id = $7 AND ${isDeckOwnerSql("d", "$8")}
       RETURNING *`,
      [
        title ?? deck.title,
        // Leeg (of alleen spaties) = geen beschrijving.
        description !== undefined ? (description?.trim() || null) : deck.description,
        is_public ?? deck.is_public,
        tags !== undefined ? tags : deck.tags,
        inactive !== undefined ? inactive : deck.inactive,
        core_only !== undefined ? core_only : deck.core_only,
        id,
        req.user.id,
        language !== undefined ? language : deck.language,
        speech !== undefined,
        (() => { const c = cleanSpeech(speech); return c ? JSON.stringify(c) : null; })(),
        typeof translatable === "boolean" ? translatable : null,
      ]
    );

    await client.query("COMMIT");

    const updated = result.rows[0];
    // Ook recipients zien de wijziging live. De payload is de kale deck-rij
    // (owner-perspectief); de client behoudt bij de merge zijn eigen
    // role/can_edit/inactive-velden.
    broadcastDeck(id, "deck_updated", updated)
      .catch((err) => console.error("[decks] broadcast failed:", err));
    res.json(shape(updated));

  } catch (err) {
    await client.query("ROLLBACK");
    console.error(err);
    res.status(500).json({ error: "Server error" });
  } finally {
    client.release();
  }
});


// ========================
// SET BLOCKS (losse wijzigingen, of de hele lijst)
// ========================
// AI_PLAN.md §1b, ORDER_PLAN.md. Blokken zijn inhoud, geen deckmetadata: wie
// de kaarten mag bewerken (eigenaar of editor) mag ook de blokken indelen.
// Kaarten waarvan het blok uit de lijst verdwijnt komen in de wortel, en elke
// afhankelijkheid die daarna niet meer tussen broers en zussen ligt
// verdwijnt (pruneDeck).
// Body: { block_changes } (utils/blockChanges.js), of { blocks }: de hele lijst,
// voor oudere apps en wat daar nog in de wachtrij staat. Die laatste wist wat
// een ander intussen aan de blokken deed.
router.put("/:id/blocks", authMiddleware, async (req, res) => {
  await arrangeRoute(req, res, {
    // Zonder een van beide: een lege lijst is geen bedoeling, dus een 400.
    blocks: req.body?.blocks ?? (req.body?.block_changes === undefined ? null : undefined),
    changes: req.body?.block_changes,
    cards: [],
  }, {
    respond: (out) => res.json(out.deck),
  });
});

// ========================
// ARRANGE (verhuizen en herschikken, ORDER_PLAN.md §5.2)
// ========================
// Body: { cards?: [{ id, block_id?: uuid|null, sort_key: string|null }],
//         block_changes? of blocks?: als bij PUT /blocks }
// Eén transactie: de kaarten krijgen hun (nieuwe) plek en sleutel, de
// blokken worden bijgewerkt, en wat niet meer tussen broers en zussen
// ligt wordt opgeruimd. block_id weglaten = de kaart blijft waar hij is.
// Geeft { deck, cards }: de deckrij en alle gewijzigde kaartrijen.
router.post("/:id/arrange", authMiddleware, async (req, res) => {
  const { cards = [], blocks, block_changes: changes } = req.body ?? {};
  await arrangeRoute(req, res, { blocks, changes, cards }, {
    respond: (out) => res.json(out),
  });
});

async function arrangeRoute(req, res, { blocks, changes, cards }, { respond }) {
  const { id } = req.params;
  if (!UUID_RE.test(id)) {
    return res.status(404).json({ error: "Deck not found" });
  }

  let parsed = null;
  if (blocks !== undefined) {
    parsed = parseBlocks(blocks);
    if (parsed.error) {
      return res.status(400).json({ error: parsed.error, code: parsed.code });
    }
  }
  let parsedChanges = null;
  if (changes !== undefined) {
    parsedChanges = blocks !== undefined
      ? { error: "Send blocks or block_changes, not both", code: "blocks_invalid" }
      : parseBlockChanges(changes);
    if (parsedChanges.error) {
      return res.status(400).json({ error: parsedChanges.error, code: parsedChanges.code });
    }
  }
  const placements = parsePlacements(cards);
  if (placements.error) {
    return res.status(400).json({ error: placements.error, code: placements.code });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const out = await arrange(client, id, req.user.id, {
      blocks: parsed?.blocks,
      changes: parsedChanges?.changes,
      cards: placements.cards,
    });
    if (out.error) {
      await client.query("ROLLBACK");
      return res.status(out.status).json({
        error: out.error, code: out.code, ...(out.blocks ? { blocks: out.blocks } : {}),
      });
    }
    await client.query("COMMIT");

    if (out.bareDeck) {
      broadcastDeck(id, "deck_updated", out.bareDeck)
        .catch((err) => console.error("[decks] broadcast failed:", err));
    }
    broadcastCardRows("card_updated", out.cards);
    respond({ deck: out.deck, cards: out.cards });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error(err);
    res.status(500).json({ error: "Server error" });
  } finally {
    client.release();
  }
}

const MAX_ARRANGE_CARDS = 500;

function parsePlacements(raw) {
  if (!Array.isArray(raw) || raw.length > MAX_ARRANGE_CARDS) {
    return { error: `cards must be an array of at most ${MAX_ARRANGE_CARDS}`, code: "arrange_invalid" };
  }
  const seen = new Set();
  const cards = [];
  for (const c of raw) {
    if (c === null || typeof c !== "object" || typeof c.id !== "string" || !UUID_RE.test(c.id)) {
      return { error: "Each card needs an id", code: "arrange_invalid" };
    }
    const cardId = c.id.toLowerCase();
    if (seen.has(cardId)) return { error: "Duplicate card id", code: "arrange_invalid" };
    seen.add(cardId);
    const setBlock = c.block_id !== undefined;
    if (setBlock && c.block_id !== null
        && (typeof c.block_id !== "string" || !UUID_RE.test(c.block_id))) {
      return { error: "block_id must be a block id or null", code: "arrange_invalid" };
    }
    const sortKey = c.sort_key ?? null;
    if (!validSortKey(sortKey)) {
      return { error: "Invalid sort_key", code: "sort_key_invalid" };
    }
    cards.push({
      id: cardId,
      setBlock,
      blockId: setBlock && c.block_id !== null ? c.block_id.toLowerCase() : null,
      sortKey,
    });
  }
  return { cards };
}

// De kern, binnen de transactie van de aanroeper. Geeft { error, status,
// code } of { deck (met share-kolommen), bareDeck (voor de broadcast, of null
// als de blokken niet veranderden), cards }. Een geweigerde `changes` geeft ook
// `blocks`, de lijst zoals hij is: de app die achterliep zet die dan terug.
async function arrange(client, deckId, userId, { blocks, changes, cards }) {
  // NO KEY UPDATE: zie queries/deckLocks.js.
  const current = await client.query(
    `SELECT d.id, d.blocks FROM decks d
     WHERE d.id = $1 AND ${canEditDeckSql("d", "$2")} AND d.deleted_at IS NULL
     FOR NO KEY UPDATE OF d`,
    [deckId, userId]
  );
  if (current.rowCount === 0) {
    return { error: "Deck not found", status: 404 };
  }
  const oldBlocks = blocksOf(current.rows[0]);
  if (changes) {
    const merged = applyBlockChanges(oldBlocks, changes);
    if (merged.error) return { ...merged, status: 400, blocks: oldBlocks };
    blocks = merged.blocks;
  }

  let bareDeck = null;
  if (blocks !== undefined) {
    bareDeck = (await client.query(
      `UPDATE decks SET blocks = $2::jsonb WHERE id = $1 RETURNING *`,
      [deckId, JSON.stringify(blocks)]
    )).rows[0];
  }
  const blockIds = new Set((blocks ?? oldBlocks).map((b) => b.id));

  if (cards.length > 0) {
    const found = await client.query(
      `SELECT id FROM cards
       WHERE id = ANY($1::uuid[]) AND deck_id = $2 AND deleted_at IS NULL
       FOR UPDATE`,
      [cards.map((c) => c.id), deckId]
    );
    if (found.rowCount !== cards.length) {
      return { error: "Card not found", status: 404 };
    }
    for (const c of cards) {
      if (c.blockId === null || blockIds.has(c.blockId)) continue;
      if (!changes) return { error: "Unknown block", status: 400, code: "block_unknown" };
      // Een ander haalde het blok intussen weg: de kaart komt in de wortel,
      // net als wanneer hij er al in had gestaan.
      c.blockId = null;
      c.sortKey = null;
    }
    await client.query(
      `UPDATE cards c
       SET block_id = CASE WHEN t.set_block THEN t.block_id ELSE c.block_id END,
           sort_key = t.sort_key
       FROM unnest($1::uuid[], $2::boolean[], $3::uuid[], $4::text[])
         AS t(id, set_block, block_id, sort_key)
       WHERE c.id = t.id`,
      [
        cards.map((c) => c.id),
        cards.map((c) => c.setBlock),
        cards.map((c) => c.blockId),
        cards.map((c) => c.sortKey),
      ]
    );
  }

  await lockDependencyGraph(client);

  // Bij losse wijzigingen niet: daar kan een ander het blok of de kaart net
  // verhuisd hebben. Zo'n rand vervalt dan hieronder.
  if (blocks !== undefined && !changes) {
    const graph = await loadDeckGraph(client, deckId);
    const bad = newEdgeErrors(oldBlocks, blocks, graph.cards);
    if (bad) return { ...bad, status: 400 };
  }

  const pruned = await pruneDeck(client, deckId);
  if (pruned.deck) bareDeck = pruned.deck;

  if (deckGraphHasCycle(await loadDeckGraph(client, deckId))) {
    return {
      error: "Dependency cycle", status: 400, code: "dependency_cycle",
      ...(changes ? { blocks: oldBlocks } : {}),
    };
  }

  // De verhuisde kaarten hebben via de trigger al een nieuwe updated_at; ze
  // moeten wel mee in de broadcast, net als wat het opruimen raakte.
  const prunedIds = new Set(pruned.cards.map((r) => r.id));
  const rest = await touchCards(client, cards.map((c) => c.id).filter((cid) => !prunedIds.has(cid)));

  const result = await client.query(
    `SELECT d.*, ${deckShareColumnsSql("d", "$2")}
     FROM decks d ${ownerJoinSql("d")}
     WHERE d.id = $1`,
    [deckId, userId]
  );
  return {
    deck: shapeDeckRow(result.rows[0]),
    bareDeck,
    cards: [...pruned.cards, ...rest],
  };
}


// ========================
// DELETE DECK
// ========================
// Heeft het deck actieve, geaccepteerde subscribers, dan wordt het niet
// verwijderd maar geörphand (ACCOUNT_DELETION_PLAN.md §5): user_id NULL,
// subscribers en editors merken niets behalve owner_username = NULL. Voor de
// ex-eigenaar verdwijnt het deck (synthetische tombstone voor zijn sync).
// Zonder subscribers: het vertrouwde soft-delete-pad.
router.delete("/:id", authMiddleware, async (req, res) => {
  const { id } = req.params;

  if (!UUID_RE.test(id)) {
    return res.status(404).json({ error: "Deck not found" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Rij-lock: de subscriber-telling en de orphan/delete-keuze mogen niet
    // interleaven met een gelijktijdige follow/accept.
    const deckRes = await client.query(
      `SELECT id, blocked_at, sealed_at FROM decks
       WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL
       FOR UPDATE`,
      [id, req.user.id]
    );

    if (deckRes.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Deck not found" });
    }
    if (deckRes.rows[0].sealed_at) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Deck is under review", code: "deck_under_review" });
    }

    const subs = await client.query(
      `SELECT COUNT(*)::int AS n FROM deck_shares
       WHERE deck_id = $1 AND revoked_at IS NULL AND accepted_at IS NOT NULL`,
      [id]
    );
    const subscribers = subs.rows[0].n;

    // Geblokkeerd door een moderator: niemand anders mag de inhoud zien, dus
    // geen opvolger — het deck verdwijnt voor iedereen (moderatieplan 1).
    if (subscribers > 0 && !deckRes.rows[0].blocked_at) {
      // Gevolgd: het deck gaat naar een editor, anders de oudste volger
      // (besluit Niels 2026-12-17). Alleen zonder geschikte opvolger (alle
      // volgers geblokkeerd of in verwijdering) wordt het een wees.
      const next = await successorFor(client, id);
      if (next) {
        await transferOwnership(client, id, req.user.id, next.id, { previous: "tombstone" });
      } else {
        await orphanDecks(client, [id], req.user.id, { withOwnerTombstone: true });
      }
      await client.query("COMMIT");

      // Eigen devices ruimen het deck op; de volgers houden het en zien bij
      // hun volgende sync de nieuwe eigenaar.
      broadcast(req.user.id, "deck_removed", [{ id }]);
      if (next) broadcast(next.id, "share_resolved", [{ deck_id: id }]);
      broadcastDeck(id, "shares_updated", [{ deck_id: id }]).catch(() => {});
      return res.json({
        message: "Deck released", orphaned: !next, transferred_to: next?.username ?? null, subscribers,
      });
    }

    const result = await client.query(
      `UPDATE decks SET deleted_at = NOW()
       WHERE id = $1
       RETURNING id, deleted_at`,
      [id]
    );

    // Cascade: voortgangsrecords van alle kaarten in dit deck mee-softdeleten,
    // zodat ze niet als wees-records (met is_core = true) in de core-stats
    // blijven hangen.
    await client.query(
      `UPDATE user_card_progress SET deleted_at = NOW()
       WHERE deleted_at IS NULL
         AND card_id IN (SELECT id FROM cards WHERE deck_id = $1)`,
      [id]
    );

    // Foto's en geluid van de kaarten: na de COMMIT weg (mediaCleanup.js).
    const deckMedia = await client.query(
      `SELECT media FROM cards WHERE deck_id = $1 AND media IS NOT NULL`, [id]);
    await client.query("COMMIT");
    releaseMedia(deckMedia.rows.flatMap((r) => mediaIds(r.media)), req.user.id);

    // deleted_at mee in de payload: broadcast() gebruikt de DB-timestamp als
    // server_time, zodat WS- en REST-sync dezelfde klokbron delen. Recipients
    // zien het deck zo ook meteen verdwijnen.
    broadcastDeck(id, "deck_deleted", { id, deleted_at: result.rows[0].deleted_at })
      .catch((err) => console.error("[decks] broadcast failed:", err));
    res.json({ message: "Deck deleted", orphaned: false, subscribers: 0 });

  } catch (err) {
    await client.query("ROLLBACK");
    console.error(err);
    res.status(500).json({ error: "Server error" });
  } finally {
    client.release();
  }
});


// ========================
// POST /decks/:id/transfer — eigendom aan een editor geven
// ========================
// Body { user_id }: moet een editor van het deck zijn (actieve, geaccepteerde
// deling met editrecht). De oude eigenaar blijft als editor. Een door een
// moderator geblokkeerd deck kan niet van eigenaar wisselen.
router.post("/:id/transfer", authMiddleware, async (req, res) => {
  const { id } = req.params;
  const userId = req.body?.user_id;
  if (!UUID_RE.test(id) || typeof userId !== "string" || !UUID_RE.test(userId)) {
    return res.status(400).json({ error: "user_id is required" });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: [deck] } = await client.query(
      `SELECT id, blocked_at FROM decks WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL FOR UPDATE`,
      [id, req.user.id]
    );
    if (!deck) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Deck not found" });
    }
    if (deck.blocked_at) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Deck is blocked", code: "deck_blocked" });
    }
    const { rows: [editor] } = await client.query(
      `SELECT u.username FROM deck_shares s JOIN users u ON u.id = s.recipient_id
        WHERE s.deck_id = $1 AND s.recipient_id = $2 AND s.revoked_at IS NULL
          AND s.accepted_at IS NOT NULL AND s.can_edit
          AND u.banned_at IS NULL AND u.blocked_at IS NULL AND u.deletion_requested_at IS NULL
        LIMIT 1`,
      [id, userId]
    );
    if (!editor) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Not an editor of this deck", code: "not_an_editor" });
    }
    await transferOwnership(client, id, req.user.id, userId, { previous: "editor" });
    await client.query("COMMIT");
    // Iedereen haalt het deck opnieuw op: nieuwe eigenaar en rollen.
    broadcast(userId, "share_resolved", [{ deck_id: id }]);
    broadcast(req.user.id, "share_resolved", [{ deck_id: id }]);
    broadcastDeck(id, "shares_updated", [{ deck_id: id }]).catch(() => {});
    res.json({ id, owner_username: editor.username });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error(err);
    res.status(500).json({ error: "Server error" });
  } finally {
    client.release();
  }
});

// ========================
// BULK DELETE DECKS
// ========================
// Idempotent en tolerant: ids die niet bestaan, al soft-deleted zijn of van
// een andere gebruiker zijn worden stilzwijgend genegeerd (zelfde stijl als
// het ids-filter van GET /stats/decks) — de client behandelt de hele batch
// als geslaagd bij een 200.
router.post("/bulk-delete", authMiddleware, async (req, res) => {
  const { deck_ids } = req.body;

  if (!Array.isArray(deck_ids) || deck_ids.length === 0) {
    return res.status(400).json({ error: "deck_ids is required" });
  }

  if (deck_ids.length > MAX_BULK_DECKS) {
    return res.status(400).json({ error: `Too many ids (max ${MAX_BULK_DECKS})` });
  }

  // Niet-UUID waarden zouden de ::uuid[]-cast laten falen; behandel ze als
  // onbekende ids en negeer ze dus stilzwijgend.
  const ids = [...new Set(deck_ids.filter((id) => typeof id === "string" && UUID_RE.test(id)))];

  if (ids.length === 0) {
    return res.json({ deleted: 0, ids: [] });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Zelfde splitsing als DELETE /decks/:id: decks met actieve geaccepteerde
    // subscribers worden geörphand, de rest soft-deleted. Rij-locks tegen
    // gelijktijdige follow/accept.
    const targets = await client.query(
      `SELECT id, EXISTS (
         SELECT 1 FROM deck_shares s
         WHERE s.deck_id = decks.id
           AND s.revoked_at IS NULL AND s.accepted_at IS NOT NULL
       ) AND blocked_at IS NULL AS has_subscribers
       FROM decks
       WHERE id = ANY($1::uuid[]) AND user_id = $2 AND deleted_at IS NULL
         -- Verzegeld (in onderzoek): blijft staan. Geblokkeerd: verdwijnt voor
         -- iedereen, ook met volgers.
         AND sealed_at IS NULL
       FOR UPDATE OF decks`,
      [ids, req.user.id]
    );

    const orphanIds = targets.rows.filter((r) => r.has_subscribers).map((r) => r.id);
    const deleteIds = targets.rows.filter((r) => !r.has_subscribers).map((r) => r.id);

    // Gevolgde decks gaan naar een opvolger (zie DELETE /decks/:id).
    const transferred = [];
    const orphanFallback = [];
    for (const deckId of orphanIds) {
      const next = await successorFor(client, deckId);
      if (next) {
        await transferOwnership(client, deckId, req.user.id, next.id, { previous: "tombstone" });
        transferred.push([deckId, next.id]);
      } else {
        orphanFallback.push(deckId);
      }
    }
    await orphanDecks(client, orphanFallback, req.user.id, { withOwnerTombstone: true });

    let deletedRows = [];
    if (deleteIds.length > 0) {
      const result = await client.query(
        `UPDATE decks SET deleted_at = NOW()
         WHERE id = ANY($1::uuid[])
         RETURNING id, deleted_at`,
        [deleteIds]
      );
      deletedRows = result.rows;

      // Cascade: voortgangsrecords van alle kaarten in deze decks
      // mee-softdeleten, zodat ze niet als wees-records (met is_core = true)
      // in de core-stats blijven hangen — identiek aan DELETE /decks/:id.
      await client.query(
        `UPDATE user_card_progress SET deleted_at = NOW()
         WHERE deleted_at IS NULL
           AND card_id IN (SELECT id FROM cards WHERE deck_id = ANY($1::uuid[]))`,
        [deleteIds]
      );
    }

    const bulkMedia = deleteIds.length === 0 ? { rows: [] } : await client.query(
      `SELECT media FROM cards WHERE deck_id = ANY($1::uuid[]) AND media IS NOT NULL`,
      [deleteIds]);
    await client.query("COMMIT");
    // Foto's en geluid van de verwijderde decks: meteen weg (mediaCleanup.js).
    releaseMedia(bulkMedia.rows.flatMap((r) => mediaIds(r.media)), req.user.id);

    // Owner (alle devices) krijgt de hele batch in één event; recipients per
    // deck apart — de ontvangerskring verschilt per deck. Geörphande decks
    // verdwijnen bij de owner via deck_removed; hun subscribers krijgen géén
    // removal (het deck blijft voor hen bestaan).
    broadcast(req.user.id, "deck_deleted", deletedRows);
    broadcast(req.user.id, "deck_removed", orphanIds.map((id) => ({ id })));
    for (const [deckId, nextId] of transferred) {
      broadcast(nextId, "share_resolved", [{ deck_id: deckId }]);
      broadcastDeck(deckId, "shares_updated", [{ deck_id: deckId }]).catch(() => {});
    }
    for (const row of deletedRows) {
      broadcastDeck(row.id, "deck_deleted", [row], { excludeUserId: req.user.id })
        .catch((err) => console.error("[decks] broadcast failed:", err));
    }
    const processedIds = targets.rows.map((r) => r.id);
    res.json({ deleted: processedIds.length, ids: processedIds, orphaned_ids: orphanIds });

  } catch (err) {
    await client.query("ROLLBACK");
    console.error(err);
    res.status(500).json({ error: "Server error" });
  } finally {
    client.release();
  }
});

export default router;
