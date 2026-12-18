#!/usr/bin/env node
// Gegenereerde decks (out/*.json van birds.mjs e.d.) in de database zetten,
// als decks van de systeemgebruiker `goldfish` (WIKIDATA_DECKS_PLAN.md, stap 7).
//
//   ./scripts/with-dev-db.sh node scripts/decks/publish.mjs \
//       --share-with niels scripts/decks/out/birds-nl-photos-nl.json …
//
//   --share-with <gebruikersnaam>   (herhaalbaar) deze gebruiker volgt het deck
//                                   (read-only, zoals een publiek deck volgen)
//   --public                        is_public = true: het deck is te vinden via
//                                   zoeken en te volgen. Decks van goldfish
//                                   alleen door beheerders (ADMIN_USERS, zie
//                                   routes/admin.js) tot dat er weer uit gaat.
//                                   Publiek is onomkeerbaar, net als in de app.
//   --dry-run                       alles doen en dan terugdraaien
//   --delete <bundel.json>…         de decks in de bundels hierna verwijderen
//                                   (soft delete, zoals via de app; de sync
//                                   haalt ze van elk toestel). Alles na
//                                   --delete wordt verwijderd, niet gepubliceerd.
//
// Zonder --public niet publiek (is_public false): alleen wie het gedeeld
// krijgt ziet het. Zonder --public blijft een al publiek deck publiek.
//
// Herhaalbaar: ids zijn stabiel (lib.mjs stableId), dus een nieuwe run werkt
// dezelfde kaarten bij en de voortgang blijft. Alleen wat echt verandert
// krijgt een nieuwe updated_at (anders zou elke run alle kaarten opnieuw naar
// elk toestel syncen). Kaarten die uit de bundel verdwenen zijn worden
// soft-deleted, net als via de app.
//
// Vereist migratie 053 (cards.media) en de mediabestanden in MEDIA_DIR van de
// backend die de app gebruikt.
import fs from "node:fs/promises";
import pg from "pg";

const GOLDFISH = "00000000-0000-4000-8000-00000000f15e";

const args = process.argv.slice(2);
const shareWith = [];
const files = [];
const deleteFiles = [];
let dryRun = false;
let makePublic = false;
let deleting = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--share-with") shareWith.push(args[++i]);
  else if (args[i] === "--dry-run") dryRun = true;
  else if (args[i] === "--public") makePublic = true;
  else if (args[i] === "--delete") deleting = true;
  else (deleting ? deleteFiles : files).push(args[i]);
}
if (!files.length && !deleteFiles.length) {
  console.error("gebruik: publish.mjs [--share-with <naam>]… [--public] [--dry-run] <bundel.json>… [--delete <bundel.json>…]");
  process.exit(2);
}
if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL ontbreekt (draai via ./scripts/with-dev-db.sh)");
  process.exit(2);
}

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
const q = (sql, params) => client.query(sql, params);

try {
  const { rows: [sys] } = await q(`SELECT id FROM users WHERE id = $1`, [GOLDFISH]);
  if (!sys) throw new Error("systeemgebruiker goldfish bestaat niet in deze database");
  const { rows: [mig] } = await q(`SELECT 1 FROM schema_migrations WHERE version = '053_card_media'`);
  if (!mig) throw new Error("migratie 053_card_media is nog niet gedraaid op deze database");
  const recipients = [];
  for (const name of shareWith) {
    const { rows } = await q(`SELECT id FROM users WHERE username = $1 AND deletion_requested_at IS NULL`, [name]);
    if (rows.length !== 1) throw new Error(`gebruiker "${name}" niet gevonden`);
    recipients.push({ name, id: rows[0].id });
  }

  await q("BEGIN");
  for (const file of files) {
    const b = JSON.parse(await fs.readFile(file, "utf8"));
    const d = b.deck;

    // ── deck ──
    const { rows: [old] } = await q(`SELECT user_id, deleted_at FROM decks WHERE id = $1`, [d.id]);
    if (old && old.user_id !== GOLDFISH) throw new Error(`deck ${d.id} bestaat al van iemand anders`);
    const deck = await q(
      `INSERT INTO decks (id, user_id, title, description, tags, language, blocks, is_public)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
       ON CONFLICT (id) DO UPDATE SET
         title = EXCLUDED.title, description = EXCLUDED.description, tags = EXCLUDED.tags,
         language = EXCLUDED.language, blocks = EXCLUDED.blocks, deleted_at = NULL,
         is_public = decks.is_public OR EXCLUDED.is_public, updated_at = NOW()
       WHERE (decks.title, decks.description, decks.tags, decks.language, decks.blocks, decks.deleted_at,
              decks.is_public OR EXCLUDED.is_public)
             IS DISTINCT FROM (EXCLUDED.title, EXCLUDED.description, EXCLUDED.tags, EXCLUDED.language, EXCLUDED.blocks, NULL::timestamptz,
              decks.is_public)
       RETURNING (xmax = 0) AS inserted`,
      [d.id, GOLDFISH, d.title, d.description, d.tags, d.language, JSON.stringify(d.blocks), makePublic]);
    const deckState = !old ? "nieuw" : deck.rowCount ? "bijgewerkt" : "ongewijzigd";

    // ── kaarten ──
    const { rows: existing } = await q(
      `SELECT c.id, c.deleted_at, c.deck_id,
              COALESCE((SELECT array_agg(depends_on_card_id::text ORDER BY depends_on_card_id)
                          FROM card_dependencies WHERE card_id = c.id), '{}') AS deps
         FROM cards c WHERE c.id = ANY($1::uuid[])`,
      [b.cards.map((c) => c.id)]);
    const byId = new Map(existing.map((r) => [r.id, r]));
    for (const r of existing) {
      if (r.deck_id !== d.id) throw new Error(`kaart ${r.id} hoort bij een ander deck`);
    }
    let added = 0, changed = 0, same = 0;
    // Eerst alle kaarten, dan pas de afhankelijkheden (die verwijzen naar elkaar).
    for (const c of b.cards) {
      const r = await q(
        `INSERT INTO cards (id, deck_id, question, answer, block_id, sort_key, answer_check, speech, media)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb)
         ON CONFLICT (id) DO UPDATE SET
           question = EXCLUDED.question, answer = EXCLUDED.answer, block_id = EXCLUDED.block_id,
           sort_key = EXCLUDED.sort_key, answer_check = EXCLUDED.answer_check, speech = EXCLUDED.speech,
           media = EXCLUDED.media, deleted_at = NULL
         WHERE (cards.question, cards.answer, cards.block_id, cards.sort_key, cards.answer_check,
                cards.speech, cards.media, cards.deleted_at)
               IS DISTINCT FROM (EXCLUDED.question, EXCLUDED.answer, EXCLUDED.block_id, EXCLUDED.sort_key,
                EXCLUDED.answer_check, EXCLUDED.speech, EXCLUDED.media, NULL::timestamptz)`,
        [c.id, d.id, c.question, c.answer, c.block_id, c.sort_key,
         c.answer_check ? JSON.stringify(c.answer_check) : null,
         c.speech ? JSON.stringify(c.speech) : null,
         c.media ? JSON.stringify(c.media) : null]);
      if (!byId.has(c.id)) added++;
      else if (r.rowCount) changed++;
      else same++;
    }
    let depsChanged = 0;
    for (const c of b.cards) {
      const want = [...(c.depends_on ?? [])].sort();
      const have = byId.get(c.id)?.deps ?? [];
      if (JSON.stringify(want) === JSON.stringify([...have].sort())) continue;
      await q(`DELETE FROM card_dependencies WHERE card_id = $1`, [c.id]);
      for (const dep of want) {
        await q(`INSERT INTO card_dependencies (card_id, depends_on_card_id) VALUES ($1, $2)`, [c.id, dep]);
      }
      // depends_on reist mee op de kaartrij: zonder nieuwe updated_at ziet
      // de sync de wijziging niet (bij een nieuwe kaart al zo).
      if (byId.has(c.id)) await q(`UPDATE cards SET updated_at = NOW() WHERE id = $1`, [c.id]);
      depsChanged++;
    }
    // Uit de bundel verdwenen → soft delete (de sync stuurt een tombstone).
    const gone = await q(
      `UPDATE cards SET deleted_at = NOW()
        WHERE deck_id = $1 AND deleted_at IS NULL AND NOT (id = ANY($2::uuid[]))`,
      [d.id, b.cards.map((c) => c.id)]);

    // ── kennistekst ──
    // Met de hand geschreven (rocks.mjs): edited_by_user = true, zodat een
    // AI-run in de app er een voorstel van maakt en niets overschrijft. Hij
    // hoort bij precies deze kaarten, dus nooit verouderd.
    let knowledgeState = "";
    if (b.knowledge) {
      const k = await q(
        `INSERT INTO deck_knowledge (deck_id, content, insight_instructions, based_on_cards_at, edited_by_user)
         VALUES ($1, $2, $3, (SELECT MAX(updated_at) FROM cards WHERE deck_id = $1), true)
         ON CONFLICT (deck_id) DO UPDATE SET
           content = EXCLUDED.content, insight_instructions = EXCLUDED.insight_instructions,
           based_on_cards_at = EXCLUDED.based_on_cards_at, edited_by_user = true
         WHERE (deck_knowledge.content, deck_knowledge.insight_instructions, deck_knowledge.based_on_cards_at)
               IS DISTINCT FROM (EXCLUDED.content, EXCLUDED.insight_instructions, EXCLUDED.based_on_cards_at)`,
        [d.id, b.knowledge.content, b.knowledge.insight_instructions ?? ""]);
      knowledgeState = `; kennistekst ${k.rowCount ? "gezet" : "ongewijzigd"}`;
    }

    // ── delen ──
    for (const r of recipients) {
      await q(
        `INSERT INTO deck_shares (deck_id, owner_id, recipient_id, kind)
         VALUES ($1, $2, $3, 'subscribed')
         ON CONFLICT (deck_id, recipient_id) WHERE group_id IS NULL
         DO UPDATE SET revoked_at = NULL, updated_at = NOW(),
           accepted_at = COALESCE(deck_shares.accepted_at, NOW())
         WHERE deck_shares.revoked_at IS NOT NULL OR deck_shares.accepted_at IS NULL`,
        [d.id, GOLDFISH, r.id]);
    }

    console.log(`${d.title} (${d.language}) — deck ${deckState}; kaarten: ${added} nieuw, `
      + `${changed} gewijzigd, ${same} ongewijzigd, ${gone.rowCount} verwijderd; `
      + `${depsChanged} afhankelijkheden gezet${knowledgeState}`
      + (recipients.length ? `; gedeeld met ${recipients.map((r) => r.name).join(", ")}` : ""));
  }
  for (const file of deleteFiles) {
    const b = JSON.parse(await fs.readFile(file, "utf8"));
    const d = b.deck;
    const gone = await q(
      `UPDATE decks SET deleted_at = NOW()
        WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL RETURNING id`,
      [d.id, GOLDFISH]);
    if (gone.rowCount) {
      // Zoals DELETE /decks/:id: de voortgang van de volgers mee.
      await q(
        `UPDATE user_card_progress SET deleted_at = NOW()
          WHERE deleted_at IS NULL AND card_id IN (SELECT id FROM cards WHERE deck_id = $1)`,
        [d.id]);
    }
    console.log(`${d.title} (${d.language}) — ${gone.rowCount ? "verwijderd" : "bestond niet (meer)"}`);
  }
  await q(dryRun ? "ROLLBACK" : "COMMIT");
  if (dryRun) console.log("--dry-run: niets opgeslagen");
} catch (err) {
  await q("ROLLBACK").catch(() => {});
  console.error("Mislukt, niets opgeslagen:", err.message);
  process.exitCode = 1;
} finally {
  await client.end();
}
