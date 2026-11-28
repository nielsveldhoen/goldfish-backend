// Maakt het spraaktestdeck voor live mode in het account van één gebruiker.
//
//   node scripts/create_speech_test_deck.js niels            # aanmaken
//   node scripts/create_speech_test_deck.js niels --dry-run  # alleen laten zien
//   node scripts/create_speech_test_deck.js niels --replace  # oud testdeck weg, nieuw erin
//   node scripts/create_speech_test_deck.js niels --check    # alleen kijken wat er staat
//
// Kiest uit scripts/data/speech_test_words.js de eerste drie woorden waarvan
// nog geen enkele vorm in de kaarten van de gebruiker staat (eigen en gedeelde
// decks). Per vorm (7 naamvallen × enkel/meervoud) drie kaarten:
//   1. Nederlands → Servisch        (antwoordtaal van het deck: sr-RS)
//   2. Servisch → Nederlands        (kaart: antwoordtaal nl-NL)
//   3. gemengd → Nederlands         (kaart: antwoordtaal nl-NL)
// Het deck: taal nl, spraak { vraagtalen nl-NL + sr-RS, antwoord sr-RS }.
// De AI herkent welke stukken van een vraag Servisch zijn (mark-languages).
//
// Dezelfde DATABASE_URL als de backend (src/.env). De app ziet het deck bij
// de volgende sync.
import "../src/config/env.js";
import { pool } from "../src/db.js";
import { WORDS, formsOf } from "./data/speech_test_words.js";

const TITLE = "Spraaktest: Servische naamvallen";
const DECK_SPEECH = { question_languages: ["nl-NL", "sr-RS"], answer_language: "sr-RS" };
const NL_ANSWER = { answer_language: "nl-NL" };

const args = process.argv.slice(2);
const username = args.find((a) => !a.startsWith("--"));
const dryRun = args.includes("--dry-run");
const replace = args.includes("--replace");
const check = args.includes("--check");
if (!username) {
  console.error("gebruik: node scripts/create_speech_test_deck.js <gebruikersnaam> [--dry-run] [--replace]");
  process.exit(2);
}

const client = await pool.connect();
try { main: {
  const u = await client.query(`SELECT id FROM users WHERE lower(username) = lower($1)`, [username]);
  if (u.rowCount === 0) throw new Error(`gebruiker "${username}" bestaat niet`);
  const userId = u.rows[0].id;

  if (check) {
    const host = (() => { try { return new URL(process.env.DATABASE_URL).host; } catch { return "?"; } })();
    console.log(`database: ${host}, gebruiker ${username} (${userId})`);
    const d = await client.query(
      `SELECT d.id, d.created_at, d.updated_at, d.deleted_at, d.inactive, d.speech,
              (SELECT COUNT(*) FROM cards c WHERE c.deck_id = d.id AND c.deleted_at IS NULL)::int AS cards
         FROM decks d WHERE d.user_id = $1 AND d.title = $2 ORDER BY d.created_at`, [userId, TITLE]);
    if (d.rowCount === 0) console.log(`geen deck "${TITLE}" voor deze gebruiker`);
    for (const r of d.rows) {
      console.log(`${r.id}  gemaakt ${r.created_at.toISOString()}  ${r.deleted_at ? "VERWIJDERD" : "actief"}` +
        `${r.inactive ? " (gearchiveerd)" : ""}  ${r.cards} kaarten  speech=${JSON.stringify(r.speech)}`);
    }
    const m = await client.query(`SELECT version FROM schema_migrations WHERE version = '044_speech_settings'`);
    console.log(`migratie 044: ${m.rowCount ? "toegepast" : "ONTBREEKT"}`);
    break main;
  }

  // Alle woorden in de kaarten die de gebruiker kan lezen.
  const text = await client.query(
    `SELECT lower(c.question || ' ' || c.answer) AS t
       FROM cards c JOIN decks d ON d.id = c.deck_id
      WHERE c.deleted_at IS NULL AND d.deleted_at IS NULL AND d.title <> $2
        AND (d.user_id = $1 OR EXISTS (
              SELECT 1 FROM deck_shares s
               WHERE s.deck_id = d.id AND s.recipient_id = $1
                 AND s.accepted_at IS NOT NULL AND s.revoked_at IS NULL))`,
    [userId, TITLE]
  );
  const known = new Set();
  for (const { t } of text.rows) for (const w of t.split(/[^a-zčćšžđ]+/)) if (w) known.add(w);

  const hits = WORDS.map((w) => ({ w, seen: formsOf(w).filter((f) => known.has(f)) }));
  for (const { w, seen } of hits) {
    console.log(`${w.lemma.padEnd(10)} (${w.meaning}) ${seen.length ? `al bekend: ${seen.join(", ")}` : "nieuw"}`);
  }
  // Nieuwe woorden eerst; zijn er minder dan drie, dan de minst bekende erbij.
  const picked = [...hits].sort((a, b) => a.seen.length - b.seen.length).slice(0, 3).map((h) => h.w);
  console.log(`gekozen: ${picked.map((w) => w.lemma).join(", ")}`);

  const cards = [];
  for (const w of picked) {
    for (const f of w.forms) {
      const label = `${f.case} ${f.plural ? "meervoud" : "enkelvoud"}`;
      cards.push({ q: f.nl, a: f.sr, speech: null, label });
      cards.push({ q: f.sr, a: f.nl, speech: NL_ANSWER, label });
      cards.push({ q: f.mix, a: f.nl, speech: NL_ANSWER, label });
    }
  }
  console.log(`${cards.length} kaarten`);
  if (dryRun) {
    for (const c of cards.slice(0, 6)) console.log(`  ${c.q}  →  ${c.a}${c.speech ? "  [antwoord nl]" : ""}`);
    console.log("(dry-run: niets geschreven)");
  } else {
    await client.query("BEGIN");
    const existing = await client.query(
      `SELECT id FROM decks WHERE user_id = $1 AND title = $2 AND deleted_at IS NULL`, [userId, TITLE]);
    if (existing.rowCount > 0) {
      if (!replace) throw new Error(`"${TITLE}" bestaat al; gebruik --replace om het opnieuw te maken`);
      // Soft delete, zoals DELETE /decks/:id: de app ruimt het op bij de sync.
      await client.query(`UPDATE cards SET deleted_at = NOW(), updated_at = NOW() WHERE deck_id = ANY($1)`,
        [existing.rows.map((r) => r.id)]);
      await client.query(`UPDATE decks SET deleted_at = NOW(), updated_at = NOW() WHERE id = ANY($1)`,
        [existing.rows.map((r) => r.id)]);
      console.log("oud testdeck verwijderd");
    }
    const deck = await client.query(
      `INSERT INTO decks (user_id, title, description, tags, language, speech)
       VALUES ($1, $2, $3, $4, 'nl', $5::jsonb) RETURNING id`,
      [userId, TITLE,
        `Live mode-test: ${picked.map((w) => `${w.lemma} (${w.meaning})`).join(", ")} in alle naamvallen.`,
        ["servisch", "spraaktest"], JSON.stringify(DECK_SPEECH)]
    );
    const deckId = deck.rows[0].id;
    // created_at oplopend, zodat de volgorde in de editor die van de lijst is.
    for (let i = 0; i < cards.length; i++) {
      const c = cards[i];
      await client.query(
        `INSERT INTO cards (deck_id, question, answer, speech, created_at)
         VALUES ($1, $2, $3, $4::jsonb, NOW() + make_interval(secs => $5))`,
        [deckId, c.q, c.a, c.speech ? JSON.stringify(c.speech) : null, i / 1000]
      );
    }
    await client.query("COMMIT");
    console.log(`klaar: deck ${deckId} met ${cards.length} kaarten`);
  }
} } catch (err) {
  await client.query("ROLLBACK").catch(() => {});
  console.error(`FOUT: ${err.message}`);
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}
