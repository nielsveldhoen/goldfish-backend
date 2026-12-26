// Voorstellen accepteren (AI_PLAN.md §3–§4). Dit is de ENIGE plek waar een
// AI-uitkomst een mutatie wordt: één transactie per voorstel, met dezelfde
// regels als handwerk (soft-delete + voortgangscascade, WS-events, sync via
// updated_at).
//
// "Scores" = de rij in user_card_progress van ELKE gebruiker met voortgang
// op de bronkaart; de bewerker kiest, de server past het voor iedereen toe.
//
//   soort    | met behoud                         | zonder behoud
//   update   | voortgang blijft staan             | voortgang van iedereen gewist
//   split    | ieders rij gekopieerd naar elk deel| bestaat niet (keep_scores telt niet)
//
// Samenvoegen bestaat niet meer (niels, 2026-12-13): onnodig complex en zelden
// nodig. Een oud, nog openstaand samenvoeg-voorstel kan alleen afgewezen worden.
import { pool } from "../db.js";
import { broadcast, broadcastDeck } from "../ws.js";
import { LIMITS, invalidString, firstError } from "../utils/validate.js";
import { AI_LIMITS } from "../config/ai.js";
import {
  lockDependencyGraph,
  addDependencies,
  sameDeckCards,
  wouldCreateCycle,
  removeEdgesOfCards,
  touchCards,
  MAX_DEPENDENCIES_PER_CARD,
} from "../utils/cardDeps.js";
import { parseBlocks, pruneDeck, MAX_BLOCK_NAME } from "../utils/deckBlocks.js";
import { invalidCardText } from "../utils/cardText.js";
import { setStatsActor } from "../queries/statsActor.js";
import { lockDeck } from "../queries/deckLocks.js";
import { invalidAnswerCheck, cleanAnswerCheck } from "../utils/answerCheck.js";
import { mediaIds, releaseMedia } from "../utils/mediaCleanup.js";
import { mediaFromChoice } from "./splitMedia.js";
import { splitCard } from "../queries/cardSplit.js";
import { cardsForUser, plainCards } from "../queries/cardRows.js";
import { broadcastSplit } from "../utils/splitEvents.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class ProposalError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// ── Payload van de client (aangepast voorstel) ───────────────────────────────

function invalidCard(c) {
  if (!c || typeof c !== "object") return "card must be an object";
  return firstError(
    invalidString(c.question, "question", LIMITS.QUESTION_MAX, { required: true }),
    invalidString(c.answer, "answer", LIMITS.ANSWER_MAX, { required: true }),
    invalidCardText(c.question, "question"),
    invalidCardText(c.answer, "answer"),
  );
}

// Voegt de door de gebruiker bewerkte velden over het opgeslagen voorstel.
// Alleen de inhoudelijke velden zijn aanpasbaar; bronnen, `before` en de
// soort liggen vast. Gooit ProposalError(400) bij ongeldige invoer.
export function mergePayload(kind, stored, override) {
  if (override === undefined || override === null) return stored;
  if (typeof override !== "object" || Array.isArray(override)) {
    throw new ProposalError(400, "invalid_payload", "payload must be an object");
  }
  const fail = (msg) => { throw new ProposalError(400, "invalid_payload", msg); };

  switch (kind) {
    case "update":
    case "create": {
      const next = {
        ...stored,
        question: override.question ?? stored.question,
        answer: override.answer ?? stored.answer,
      };
      const err = invalidCard(next);
      if (err) fail(err);
      // "Controle instellen": de bewerker past de punten en varianten aan.
      // Alleen bij een voorstel dat al over de controle ging.
      if (kind === "update" && stored.check_only && override.answer_check !== undefined) {
        const checkErr = invalidAnswerCheck(override.answer_check);
        if (checkErr) fail(checkErr);
        next.answer_check = cleanAnswerCheck(override.answer_check);
      }
      return next;
    }
    case "split": {
      if (override.cards === undefined) return stored;
      if (!Array.isArray(override.cards) || override.cards.length < 2 || override.cards.length > 20) {
        fail("cards must be an array of 2 to 20 cards");
      }
      for (const c of override.cards) {
        const err = invalidCard(c);
        if (err) fail(err);
      }
      // Foto's en geluid per deel: wat de bewerker aanvinkte (alleen items
      // van de bronkaart), of anders wat de AI voor dat deel koos.
      const sourceMedia = stored.before?.[0]?.media ?? null;
      return {
        ...stored,
        cards: override.cards.map((c, i) => {
          let media = stored.cards?.[i]?.media ?? null;
          if (c.media !== undefined) {
            const res = mediaFromChoice(c.media, sourceMedia);
            if (res.error) fail(res.error);
            media = res.media;
          }
          return { question: c.question, answer: c.answer, media };
        }),
      };
    }
    case "dependency": {
      if (override.depends_on === undefined) return stored;
      // De gebruiker kiest zelf: de complete set voorwaarden van de kaart,
      // uit hetzelfde deck (applyDependency controleert dat). Vervangt de
      // bestaande set in plaats van aan te vullen.
      if (!Array.isArray(override.depends_on)
          || override.depends_on.length > MAX_DEPENDENCIES_PER_CARD
          || override.depends_on.some((d) => typeof d !== "string" || !UUID_RE.test(d))) {
        fail(`depends_on must be an array of at most ${MAX_DEPENDENCIES_PER_CARD} card ids`);
      }
      return {
        ...stored,
        depends_on: [...new Set(override.depends_on.map((d) => d.toLowerCase()))],
        replace: true,
      };
    }
    case "blocks": {
      // Aanpassen = blokken hernoemen, weglaten en herschikken, en kaarten
      // eruit halen (card_ids: een deel van wat het voorstel in dat blok
      // zette; de rest blijft waar hij stond). Alleen blokken uit het
      // voorstel; wie wegvalt verdwijnt ook uit andermans depends_on.
      if (override.blocks === undefined) return stored;
      if (!Array.isArray(override.blocks)) fail("blocks must be an array");
      const byId = new Map(stored.blocks.map((b) => [b.id, b]));
      const next = [];
      for (const o of override.blocks) {
        const b = byId.get(o?.id);
        if (!b || next.some((x) => x.id === b.id)) fail("blocks must name blocks of this proposal");
        const name = o.name === undefined ? b.name : o.name;
        if (typeof name !== "string" || name.trim() === "" || name.trim().length > MAX_BLOCK_NAME) {
          fail(`Block name must be 1-${MAX_BLOCK_NAME} characters`);
        }
        let cardIds = b.card_ids ?? [];
        if (o.card_ids !== undefined) {
          if (!Array.isArray(o.card_ids)
              || o.card_ids.some((id) => typeof id !== "string" || !cardIds.includes(id))) {
            fail("card_ids must be cards this proposal put in the block");
          }
          const keepCards = new Set(o.card_ids);
          cardIds = cardIds.filter((id) => keepCards.has(id));
        }
        next.push({
          ...b,
          name: name.trim(),
          card_ids: cardIds,
          cards: (b.cards ?? []).filter((c) => cardIds.includes(c.id)),
        });
      }
      const keep = new Set(next.map((b) => b.id));
      return {
        ...stored,
        blocks: next.map((b) => ({
          ...b,
          depends_on: b.depends_on.filter((d) => keep.has(d) || !byId.has(d)),
        })),
      };
    }
    case "knowledge": {
      if (override.content === undefined) return stored;
      const err = invalidString(override.content, "content", AI_LIMITS.KNOWLEDGE_MAX, { required: true });
      if (err) fail(err);
      return { ...stored, content: override.content };
    }
    default:
      return stored;
  }
}

// ── Bouwstenen ───────────────────────────────────────────────────────────────

async function insertCard(client, deckId, { question, answer }) {
  const { rows } = await client.query(
    `INSERT INTO cards (deck_id, question, answer) VALUES ($1, $2, $3) RETURNING id`,
    [deckId, question, answer]
  );
  return rows[0].id;
}

// Soft-delete van bronkaarten met dezelfde cascade als DELETE /cards/:id.
async function retireCards(client, cardIds) {
  const { rows } = await client.query(
    `UPDATE cards SET deleted_at = NOW()
     WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL
     RETURNING id, deck_id, deleted_at, media`,
    [cardIds]
  );
  await client.query(
    `UPDATE user_card_progress SET deleted_at = NOW()
     WHERE card_id = ANY($1::uuid[]) AND deleted_at IS NULL`,
    [cardIds]
  );
  return rows;
}

// ── Toepassen per soort ──────────────────────────────────────────────────────
// Elk geeft { createdIds, updatedIds, deleted, touched, progressDeleted }.

async function applyUpdate(client, p, payload, keepScores) {
  const id = p.source_card_ids[0];
  // Met `speech` (snelkeuze talen voor spraak): ook de spraakinstellingen.
  const hasSpeech = Object.prototype.hasOwnProperty.call(payload, "speech");
  // Met `answer_check` ("Controle instellen"): ook de controle van de kaart.
  const hasCheck = Object.prototype.hasOwnProperty.call(payload, "answer_check");
  await client.query(
    `UPDATE cards SET question = $2, answer = $3,
       speech = CASE WHEN $4 THEN $5::jsonb ELSE speech END,
       answer_check = CASE WHEN $6 THEN $7::jsonb ELSE answer_check END
     WHERE id = $1`,
    [id, payload.question, payload.answer, hasSpeech,
      hasSpeech && payload.speech ? JSON.stringify(payload.speech) : null,
      hasCheck, hasCheck && payload.answer_check ? JSON.stringify(payload.answer_check) : null]
  );
  let progressDeleted = [];
  // Alleen taaltags erbij of alleen de controle: dezelfde kaarttekst, de
  // scores blijven altijd.
  if (!keepScores && !payload.tags_only && !payload.check_only) {
    // Het pad van DELETE /review/progress/:card_id/all.
    progressDeleted = (await client.query(
      `UPDATE user_card_progress SET deleted_at = NOW()
       WHERE card_id = $1 AND deleted_at IS NULL RETURNING *`,
      [id]
    )).rows;
  }
  return { updatedIds: [id], progressDeleted };
}

async function applyCreate(client, p, payload) {
  return { createdIds: [await insertCard(client, p.deck_id, payload)] };
}

async function applyDelete(client, p) {
  const deleted = await retireCards(client, p.source_card_ids);
  await lockDependencyGraph(client);
  const touched = await removeEdgesOfCards(client, p.source_card_ids);
  return { deleted, touched };
}

// De oude kaart wordt deel 1, ieders voortgang blijft (queries/cardSplit.js).
async function applySplit(client, p, payload) {
  const { rows: [source] } = await client.query(
    `SELECT * FROM cards WHERE id = $1`, [p.source_card_ids[0]]);
  const result = await splitCard(client, source, payload.cards);
  return { ...result, split: true, oldMedia: source.media };
}

async function applyDependency(client, p, payload) {
  const id = p.source_card_ids[0];
  await lockDependencyGraph(client);

  if (payload.replace) {
    // Een eigen keuze: elke voorwaarde moet uit hetzelfde deck komen en de
    // set mag geen cirkel maken. Liever een duidelijke fout dan stilletjes
    // een deel weglaten van wat iemand net zelf aanvinkte.
    const wanted = payload.depends_on.filter((d) => d !== id);
    const inDeck = await sameDeckCards(client, id, wanted);
    if (inDeck.length !== wanted.length) {
      throw new ProposalError(400, "dependency_unknown_card", "Prerequisites must be cards in the same deck");
    }
    await client.query(`DELETE FROM card_dependencies WHERE card_id = $1`, [id]);
    if (await wouldCreateCycle(client, id, inDeck)) {
      throw new ProposalError(400, "dependency_cycle", "Dependency cycle");
    }
    await client.query(
      `INSERT INTO card_dependencies (card_id, depends_on_card_id, created_at)
       SELECT $1, t.dep, NOW() + (t.ord * interval '1 microsecond')
       FROM unnest($2::uuid[]) WITH ORDINALITY AS t(dep, ord)`,
      [id, inDeck]
    );
    // Wat er nu staat, voor wie het voorstel later terugleest.
    const snap = await client.query(
      `SELECT id, question, answer FROM cards WHERE id = ANY($1::uuid[])`,
      [inDeck]
    );
    const byId = new Map(snap.rows.map((r) => [r.id, r]));
    payload.prerequisites = inDeck.map((d) => byId.get(d)).filter(Boolean);
  } else {
    // Het voorstel zoals AI het deed: aanvullen. Voorwaarden die intussen
    // verwijderd zijn, buiten het deck vallen of een cirkel zouden maken
    // vallen stil weg (addDependencies).
    await addDependencies(client, id, payload.depends_on);
  }

  await touchCards(client, [id]);
  return { updatedIds: [id] };
}

// Een blokindeling (AI_PLAN §1b): de blokken uit het voorstel, in die
// volgorde, gevolgd door de bestaande blokken die het voorstel niet noemt.
// Kaarten gaan naar hun voorgestelde blok; afhankelijkheden die daarna over
// een blokgrens lopen vervallen. Kaarten die intussen weg zijn of naar een
// ander deck wezen worden overgeslagen.
async function applyBlocks(client, p, payload) {
  const deck = await client.query(
    `SELECT blocks FROM decks WHERE id = $1 AND deleted_at IS NULL FOR NO KEY UPDATE`,
    [p.deck_id]
  );
  if (deck.rowCount === 0) throw new ProposalError(404, "proposal_not_found", "Deck not found");
  const current = Array.isArray(deck.rows[0].blocks) ? deck.rows[0].blocks : [];
  const proposedIds = new Set(payload.blocks.map((b) => b.id));
  const all = [
    // Een bestaand blok dat het model aanhoudt behoudt zijn plek, sleutel en
    // kaartvoorwaarden; alleen naam en blokvoorwaarden komen uit het voorstel.
    ...payload.blocks.map((b) => ({
      ...(current.find((c) => c.id === b.id) ?? {}),
      id: b.id, name: b.name, depends_on: b.depends_on,
    })),
    ...current.filter((b) => !proposedIds.has(b.id)),
  ];
  // Een voorwaarde naar een blok dat intussen verdwenen is valt weg.
  const ids = new Set(all.map((b) => b.id));
  const parsed = parseBlocks(all.map((b) => ({
    ...b,
    depends_on: (b.depends_on ?? []).filter((d) => ids.has(d)),
  })));
  if (parsed.error) throw new ProposalError(400, parsed.code, parsed.error);
  const blocks = parsed.blocks;

  await client.query(`UPDATE decks SET blocks = $2::jsonb WHERE id = $1`,
    [p.deck_id, JSON.stringify(blocks)]);

  const moved = [];
  for (const b of payload.blocks) {
    if (!Array.isArray(b.card_ids) || b.card_ids.length === 0) continue;
    const { rows } = await client.query(
      `UPDATE cards SET block_id = $3, sort_key = NULL
       WHERE id = ANY($1::uuid[]) AND deck_id = $2 AND deleted_at IS NULL
         AND block_id IS DISTINCT FROM $3
       RETURNING id`,
      [b.card_ids, p.deck_id, b.id]
    );
    moved.push(...rows.map((r) => r.id));
  }
  await lockDependencyGraph(client);
  // Wat na de verhuizing niet meer tussen broers en zussen ligt vervalt
  // (alle soorten afhankelijkheden, ORDER_PLAN §1.4).
  const pruned = await pruneDeck(client, p.deck_id);
  const touched = pruned.cards.filter((r) => !moved.includes(r.id));
  return { updatedIds: moved, touched, deckBlocks: true };
}

async function applyKnowledge(client, p, payload, userId, edited) {
  await client.query(
    `INSERT INTO deck_knowledge (deck_id, content, based_on_cards_at, edited_by_user)
     VALUES ($1, $2, $3::timestamptz, $4)
     ON CONFLICT (deck_id) DO UPDATE
       SET content = EXCLUDED.content,
           based_on_cards_at = EXCLUDED.based_on_cards_at,
           edited_by_user = EXCLUDED.edited_by_user`,
    [p.deck_id, payload.content, payload.based_on_cards_at ?? null, edited]
  );
  return { knowledge: true };
}

// ── Accepteren ───────────────────────────────────────────────────────────────

// Accepteert één voorstel. Gooit ProposalError:
//   404 proposal_not_found, 409 proposal_not_pending, 409 proposal_stale,
//   400 invalid_payload.
// De aanroeper heeft het bewerkrecht op het deck al gecontroleerd.
export async function acceptProposal(proposalId, userId, { keepScores = true, payload: override } = {}) {
  const client = await pool.connect();
  let p;
  let result;
  let payload;
  try {
    await client.query("BEGIN");
    await setStatsActor(client, userId);

    const found = await client.query(
      `SELECT * FROM ai_proposals WHERE id = $1 FOR UPDATE`,
      [proposalId]
    );
    p = found.rows[0];
    if (!p) throw new ProposalError(404, "proposal_not_found", "Proposal not found");
    if (p.status !== "pending") {
      throw new ProposalError(409, "proposal_not_pending", "Proposal is already decided");
    }

    payload = mergePayload(p.kind, p.payload, override);
    await lockDeck(client, p.deck_id);

    // Verouderd? Elke bronkaart moet nog bestaan met exact de versie van toen
    // het voorstel gemaakt werd. Vergelijking in SQL: timestamptz heeft
    // microseconden, een JS-Date niet. De rij-locks houden de bronnen vast
    // tot de commit.
    if (p.source_card_ids.length > 0) {
      await client.query(
        `SELECT id FROM cards WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
        [p.source_card_ids]
      );
      const fresh = await client.query(
        `SELECT COUNT(*)::int AS n
         FROM ai_proposals pr
         CROSS JOIN LATERAL unnest(pr.source_card_ids, pr.source_versions) AS s(id, version)
         JOIN cards c ON c.id = s.id AND c.deleted_at IS NULL AND (c.updated_at = s.version
           -- Splitsen gaat alleen over de tekst. Een andere plek of
           -- afhankelijkheid (zoals door een eerdere splitsing in dezelfde
           -- lijst) maakt het voorstel niet verouderd.
           OR (pr.kind = 'split' AND c.question = pr.payload->'before'->0->>'question'
                                 AND c.answer = pr.payload->'before'->0->>'answer'))
         WHERE pr.id = $1`,
        [proposalId]
      );
      if (fresh.rows[0].n !== p.source_card_ids.length) {
        await client.query(
          `UPDATE ai_proposals SET status = 'stale', decided_by = $2, decided_at = NOW() WHERE id = $1`,
          [proposalId, userId]
        );
        await client.query("COMMIT");
        throw new ProposalError(409, "proposal_stale", "A source card changed since this proposal was made");
      }
    }

    switch (p.kind) {
      case "update": result = await applyUpdate(client, p, payload, keepScores); break;
      case "create": result = await applyCreate(client, p, payload); break;
      case "delete": result = await applyDelete(client, p); break;
      case "split": result = await applySplit(client, p, payload); break;
      case "merge":
        throw new ProposalError(409, "proposal_kind_removed", "Merging is no longer supported");
      case "dependency": result = await applyDependency(client, p, payload); break;
      case "blocks": result = await applyBlocks(client, p, payload); break;
      case "knowledge":
        result = await applyKnowledge(client, p, payload, userId, override?.content !== undefined);
        break;
      default: throw new ProposalError(400, "invalid_payload", "Unknown proposal kind");
    }

    await client.query(
      `UPDATE ai_proposals
       SET status = 'accepted', keep_scores = $2, decided_by = $3, decided_at = NOW(), payload = $4
       WHERE id = $1`,
      [proposalId, keepScores || p.kind === "split", userId, JSON.stringify(payload)]
    );

    await client.query("COMMIT");
  } catch (err) {
    // Bij 'stale' is er al gecommit; een tweede ROLLBACK is dan een no-op.
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  const createdIds = result.createdIds ?? [];
  const updatedIds = result.updatedIds ?? [];
  const deleted = result.deleted ?? [];
  const touched = result.touched ?? [];

  // Foto's en geluid van verwijderde kaarten die geen enkele kaart meer
  // gebruikt (bij splitsen: wat geen deel meekreeg) meteen opruimen.
  const goneMedia = [...deleted.flatMap((d) => mediaIds(d.media)), ...mediaIds(result.oldMedia)];
  if (goneMedia.length > 0) releaseMedia(goneMedia, userId);
  for (const d of deleted) delete d.media;

  // WS: dezelfde events als handwerk, zodat andere apparaten en deelnemers
  // niets van AI hoeven te weten.
  const fire = (promise) => promise.catch((err) => console.error("[ai] broadcast failed:", err));
  if (result.split) fire(broadcastSplit(p.deck_id, result));
  else if (createdIds.length > 0) {
    fire(plainCards(createdIds).then((rows) => broadcastDeck(p.deck_id, "card_created", rows)));
  }
  if (updatedIds.length > 0 && !result.split) {
    fire(plainCards(updatedIds).then((rows) => broadcastDeck(p.deck_id, "card_updated", rows)));
  }
  if (deleted.length > 0) fire(broadcastDeck(p.deck_id, "card_deleted", deleted));
  // Kaarten in andere decks waarvan de afhankelijkheden meeschoven.
  const touchedByDeck = new Map();
  for (const row of result.split ? [] : touched) {
    if (!touchedByDeck.has(row.deck_id)) touchedByDeck.set(row.deck_id, []);
    touchedByDeck.get(row.deck_id).push(row);
  }
  for (const [deckId, rows] of touchedByDeck) fire(broadcastDeck(deckId, "card_updated", rows));
  for (const row of result.progressDeleted ?? []) broadcast(row.user_id, "progress_deleted", row);
  let deckBlocks = null;
  // Ook als een verwijderde kaart uit de blok-JSON viel (depends_on_cards).
  if (result.deckBlocks || (touched.decks?.length ?? 0) > 0) {
    const { rows } = await pool.query(`SELECT * FROM decks WHERE id = $1`, [p.deck_id]);
    if (rows[0]) {
      deckBlocks = rows[0].blocks;
      fire(broadcastDeck(p.deck_id, "deck_updated", rows[0]));
    }
  }

  return {
    proposal_id: proposalId,
    kind: p.kind,
    status: "accepted",
    cards: await cardsForUser([...createdIds, ...updatedIds, ...touched.map((t) => t.id)], userId),
    deleted_card_ids: deleted.map((d) => d.id),
    // Voor de mutatietellers in de statistiek: de app kan nieuw en weg niet zelf
    // afleiden, want het websocket-event is er vaak eerder dan dit antwoord.
    created_card_ids: createdIds,
    deck_id: p.deck_id,
    knowledge_updated: result.knowledge === true,
    // Bij een blokindeling: de nieuwe blokken van het deck.
    ...(deckBlocks ? { deck_blocks: deckBlocks } : {}),
  };
}

export async function rejectProposal(proposalId, userId) {
  const { rows } = await pool.query(
    `UPDATE ai_proposals SET status = 'rejected', decided_by = $2, decided_at = NOW()
     WHERE id = $1 AND status = 'pending' RETURNING id`,
    [proposalId, userId]
  );
  return rows.length > 0;
}
