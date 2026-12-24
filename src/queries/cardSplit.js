// Een kaart splitsen, met de hand (routes/cardSplit.js) of via een AI-voorstel
// (ai/proposals.js). Besluit Niels 2026-12-24: de oude kaart blijft bestaan als
// deel 1 (zelfde id), de andere delen zijn nieuw, en ieders voortgang blijft
// altijd behouden. Zo houdt deel 1 zijn meldingen, zijn plek en de antwoorden
// die een toestel nog niet verstuurd had.
//
// De nieuwe delen krijgen: het blok, de plek direct achter deel 1, de
// spraakinstellingen, de afhankelijkheden (alle soorten, beide kanten op) en
// een kopie van ieders voortgang met kern en "doet niet mee".
import { pool } from "../db.js";
import { canEditDeckSql } from "../utils/deckAccess.js";
import { dependsOnSql, lockDependencyGraph, touchCards } from "../utils/cardDeps.js";
import { blocksOf, MAX_DEPENDENCIES_PER_BLOCK } from "../utils/deckBlocks.js";
import { keysBetween, MAX_SORT_KEY } from "../utils/sortKeys.js";
import { QUOTA, ownerCardCount } from "../utils/quota.js";
import { setStatsActor } from "./statsActor.js";

const PROGRESS_COLUMNS = `due_date, repetitions, is_core, remote_score, stable_score,
  recent_score, longest_in_streak_hours, inactive`;

const json = (v) => (v ? JSON.stringify(v) : null);

// Een nieuw deel is nog in geen taal vertaald. Zonder vertaling verdwijnt het
// bij wie in die taal oefent (cardInChosenLanguageSql), dus staat er voorlopig
// de brontekst, gemarkeerd als verouderd: de app waarschuwt dan, en
// "Vertalingen bijwerken" pakt hem op. Alleen talen die de oude kaart had.
function placeholderTranslations(translations, { question, answer }) {
  const langs = Object.keys(translations ?? {});
  if (langs.length === 0) return null;
  const at = new Date().toISOString();
  return Object.fromEntries(langs.map((l) =>
    [l, { question, answer, source: "ai", at, stale: true }]));
}

// De plek van de [n] nieuwe delen: direct achter [source]. Geeft hun sleutels
// (null = zonder sleutel, op aanmaakdatum), en zo nodig nieuwe sleutels voor
// wat ervoor staat.
async function placeAfter(client, source, blocks, n) {
  const place = blocks.some((b) => b.id === source.block_id) ? source.block_id : null;
  const known = blocks.map((b) => b.id);
  const { rows: cards } = await client.query(
    `SELECT id, sort_key, created_at FROM cards
     WHERE deck_id = $1 AND deleted_at IS NULL
       AND (CASE WHEN block_id = ANY($2::uuid[]) THEN block_id END) IS NOT DISTINCT FROM $3::uuid`,
    [source.deck_id, known, place]
  );
  const siblingBlocks = blocks.filter((b) => (b.parent_id ?? null) === place);
  const keyed = [...cards, ...siblingBlocks].map((x) => x.sort_key).filter(Boolean).sort();

  if (source.sort_key) {
    const next = keyed.find((k) => k > source.sort_key) ?? null;
    const keys = keysBetween(source.sort_key, next, n);
    if (keys.every((k) => k.length <= MAX_SORT_KEY)) return { keys };
  } else {
    // Zonder sleutel sorteert de app op aanmaakdatum (op de milliseconde). De
    // delen krijgen de tijd van de oude kaart plus 1, 2, … ms: dat klopt zolang
    // daar geen andere kaart tussen staat, en raakt verder niets aan.
    const at = source.created_at.getTime();
    const clash = cards.some((c) => c.id !== source.id && !c.sort_key
      && c.created_at.getTime() >= at && c.created_at.getTime() <= at + n);
    if (!clash) return { keys: Array(n).fill(null) };
  }

  // Er past niets tussen: alles op deze plek krijgt nieuwe sleutels, in de
  // volgorde die er al was (deck_tree.dart: met sleutel, dan blokken, dan
  // kaarten op aanmaakdatum en id).
  const items = [
    ...siblingBlocks.map((b, i) => ({ id: b.id, key: b.sort_key ?? null, block: true, at: i })),
    ...cards.map((c) => ({ id: c.id, key: c.sort_key, block: false, at: c.created_at.getTime() })),
  ];
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  items.sort((a, b) => {
    if (a.key && b.key && a.key !== b.key) return cmp(a.key, b.key);
    if (!a.key !== !b.key) return a.key ? -1 : 1;
    if (a.key) return a.block === b.block ? cmp(a.at, b.at) || cmp(a.id, b.id) : a.block ? 1 : -1;
    return a.block === b.block ? cmp(a.at, b.at) || cmp(a.id, b.id) : a.block ? -1 : 1;
  });
  const at = items.findIndex((x) => x.id === source.id);
  const all = keysBetween(null, null, items.length + n);
  const keys = all.slice(at + 1, at + 1 + n);
  const rekeyed = new Map(items.map((x, i) => [x.id, all[i <= at ? i : i + n]]));
  return { keys, rekeyed };
}

/**
 * Splitst [source] (een kaartrij, door de aanroeper vergrendeld) in [parts]:
 * [{ question, answer, media }] met media als cards.media-object of null. Binnen
 * de transactie van de aanroeper, die ook setStatsActor deed. Geeft
 * { sourceId, createdIds, updatedIds, touched, deckBlocks, goneMedia }.
 */
export async function splitCard(client, source, parts) {
  const [first, ...rest] = parts;
  await lockDependencyGraph(client);
  const deck = (await client.query(
    `SELECT blocks FROM decks WHERE id = $1 FOR UPDATE`, [source.deck_id])).rows[0];
  let blocks = blocksOf(deck);
  const { keys, rekeyed } = await placeAfter(client, source, blocks, rest.length);

  // Eerst als verwijderde rij, pas zichtbaar als de voortgang erbij staat: de
  // statistiek (trigger uit 071) rekent dan met de echte scores, en telt een
  // kaart die bij iemand uit staat niet mee.
  const createdIds = [];
  for (const [i, part] of rest.entries()) {
    const { rows } = await client.query(
      `INSERT INTO cards (deck_id, question, answer, block_id, speech, geo, media,
                          translations, sort_key, created_at, deleted_at)
       SELECT deck_id, $2, $3, block_id, speech, geo, $4::jsonb, $5::jsonb, $6,
              date_trunc('milliseconds', created_at) + $7 * interval '1 millisecond', NOW()
       FROM cards WHERE id = $1 RETURNING id`,
      [source.id, part.question, part.answer, json(part.media),
        json(placeholderTranslations(source.translations, part)), keys[i], i + 1]
    );
    createdIds.push(rows[0].id);
  }
  await client.query(
    `INSERT INTO user_card_progress (user_id, card_id, ${PROGRESS_COLUMNS})
     SELECT pr.user_id, n.id, pr.due_date, pr.repetitions, pr.is_core, pr.remote_score,
            pr.stable_score, pr.recent_score, pr.longest_in_streak_hours, pr.inactive
     FROM user_card_progress pr CROSS JOIN unnest($2::uuid[]) AS n(id)
     WHERE pr.card_id = $1 AND pr.deleted_at IS NULL`,
    [source.id, createdIds]
  );
  await client.query(`UPDATE cards SET deleted_at = NULL WHERE id = ANY($1::uuid[])`, [createdIds]);

  // Deel 1. De controle hoort bij de oude vraag met het oude antwoord.
  await client.query(
    `UPDATE cards SET question = $2, answer = $3, media = $4::jsonb,
       answer_check = CASE WHEN question = $2 AND answer = $3 THEN answer_check END
     WHERE id = $1`,
    [source.id, first.question, first.answer, json(first.media)]
  );

  // Een nieuw deel neemt in de graaf precies de plaats van de oude kaart in,
  // dus er kan geen cirkel ontstaan.
  const dependents = (await client.query(
    `SELECT card_id FROM card_dependencies WHERE depends_on_card_id = $1`, [source.id]
  )).rows.map((r) => r.card_id);
  await client.query(
    `INSERT INTO card_dependencies (card_id, depends_on_card_id, created_at)
     SELECT n.id, cd.depends_on_card_id, cd.created_at
     FROM card_dependencies cd CROSS JOIN unnest($2::uuid[]) AS n(id) WHERE cd.card_id = $1
     UNION ALL
     SELECT cd.card_id, n.id, cd.created_at
     FROM card_dependencies cd CROSS JOIN unnest($2::uuid[]) AS n(id) WHERE cd.depends_on_card_id = $1
     ON CONFLICT DO NOTHING`,
    [source.id, createdIds]
  );
  await client.query(
    `INSERT INTO card_block_dependencies (card_id, depends_on_block_id, created_at)
     SELECT n.id, cbd.depends_on_block_id, cbd.created_at
     FROM card_block_dependencies cbd CROSS JOIN unnest($2::uuid[]) AS n(id) WHERE cbd.card_id = $1`,
    [source.id, createdIds]
  );

  // Blokken die op de oude kaart wachten, wachten op alle delen; en de nieuwe
  // sleutels van blokken, als placeAfter die uitdeelde.
  let deckBlocks = false;
  blocks = blocks.map((b) => {
    const next = { ...b };
    const waits = b.depends_on_cards ?? [];
    if (waits.includes(source.id)) {
      const room = MAX_DEPENDENCIES_PER_BLOCK - waits.length - (b.depends_on ?? []).length;
      next.depends_on_cards = [...waits, ...createdIds.slice(0, Math.max(0, room))];
    }
    if (rekeyed?.has(b.id)) next.sort_key = rekeyed.get(b.id);
    if (next.depends_on_cards !== b.depends_on_cards || next.sort_key !== b.sort_key) deckBlocks = true;
    return next;
  });
  if (deckBlocks) {
    await client.query(`UPDATE decks SET blocks = $2::jsonb WHERE id = $1`,
      [source.deck_id, JSON.stringify(blocks)]);
  }
  const moved = [];
  if (rekeyed) {
    const ids = [...rekeyed.keys()];
    const { rows } = await client.query(
      `UPDATE cards c SET sort_key = k.key
       FROM unnest($1::uuid[], $2::text[]) AS k(id, key)
       WHERE c.id = k.id AND c.sort_key IS DISTINCT FROM k.key RETURNING c.id`,
      [ids, ids.map((id) => rekeyed.get(id))]
    );
    moved.push(...rows.map((r) => r.id));
  }
  const touched = await touchCards(client,
    [...new Set([...dependents, ...moved])].filter((id) => id !== source.id));
  return { createdIds, updatedIds: [source.id], touched, deckBlocks };
}

// Welke foto's en geluiden er op de kaart staan, om te vergelijken.
const mediaKeys = (items) => items.map((m) => `${m.side}:${m.id}`).sort().join();
const mediaOf = (media) => ["question", "answer"]
  .flatMap((side) => (media?.[side] ?? []).map((m) => ({ side, id: m.id })));

/**
 * Met de hand splitsen, in één transactie. [base] is de tekst en de media
 * ([{ side, id }]) die de bewerker voor zich had; is de kaart intussen anders,
 * dan `card_changed` met de huidige rij. [buildParts] maakt van de huidige rij de delen ({ parts } of { error }).
 */
export async function splitCardByHand(cardId, userId, base, buildParts) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await setStatsActor(client, userId);
    const { rows: [source] } = await client.query(
      `SELECT c.*, ${dependsOnSql("c")} FROM cards c
       JOIN decks d ON d.id = c.deck_id
       WHERE c.id = $1 AND ${canEditDeckSql("d", "$2")}
         AND c.deleted_at IS NULL AND d.deleted_at IS NULL
       FOR UPDATE OF c`,
      [cardId, userId]
    );
    const stop = async (result) => { await client.query("ROLLBACK"); return result; };
    if (!source) return await stop({ error: "not_found" });
    if (source.question !== base.question || source.answer !== base.answer
        || mediaKeys(mediaOf(source.media)) !== mediaKeys(base.media)) {
      return await stop({ error: "card_changed", current: source });
    }
    const built = buildParts(source);
    if (built.error) return await stop({ error: "invalid", message: built.error });
    const owner = await ownerCardCount(client, source.deck_id);
    if (owner && owner.n + built.parts.length - 1 > QUOTA.CARDS_PER_USER) {
      return await stop({ error: "quota" });
    }
    const result = await splitCard(client, source, built.parts);
    await client.query("COMMIT");
    return { ...result, deckId: source.deck_id, oldMedia: source.media };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** De blokken van een deck na een splitsing, als hele deckrij (deck_updated). */
export async function deckRow(deckId) {
  return (await pool.query(`SELECT * FROM decks WHERE id = $1`, [deckId])).rows[0] ?? null;
}
