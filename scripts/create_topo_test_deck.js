// Zet het topografie-testdeck (TOPOGRAFIE_PLAN.md, fase 1) in het account
// van één gebruiker.
//
//   node scripts/create_topo_test_deck.js niels            # aanmaken
//   node scripts/create_topo_test_deck.js niels --replace  # oud testdeck weg, nieuw erin
//   node scripts/create_topo_test_deck.js niels --remove   # testdeck weg (terugdraaien)
//   node scripts/create_topo_test_deck.js niels --check    # alleen kijken wat er staat
//
// Inhoud: scripts/data/topo_nl_test.json — 12 provincies en 24 steden
// (≥ 100.000 inwoners) uit OpenStreetMap, elk als "benoemen"- en als
// "aanwijzen"-kaart (geo.mode). Aanwijzen-kaarten zijn ongeschikt voor
// spraak (speech.unsuitable). Vereist migratie 046.
//
// Dezelfde DATABASE_URL als de backend (src/.env). De app ziet het deck bij
// de volgende sync.
import { readFileSync } from "node:fs";
import "../src/config/env.js";
import { pool } from "../src/db.js";

const DATA = JSON.parse(readFileSync(new URL("./data/topo_nl_test.json", import.meta.url), "utf8"));
const TITLE = DATA.title;

const args = process.argv.slice(2);
const username = args.find((a) => !a.startsWith("--"));
const replace = args.includes("--replace");
const remove = args.includes("--remove");
const check = args.includes("--check");
if (!username) {
  console.error("gebruik: node scripts/create_topo_test_deck.js <gebruikersnaam> [--replace|--remove|--check]");
  process.exit(2);
}

async function softDelete(client, ids) {
  // Zoals DELETE /decks/:id: de app ruimt het op bij de sync.
  await client.query(`UPDATE cards SET deleted_at = NOW(), updated_at = NOW() WHERE deck_id = ANY($1)`, [ids]);
  await client.query(`UPDATE decks SET deleted_at = NOW(), updated_at = NOW() WHERE id = ANY($1)`, [ids]);
}

const client = await pool.connect();
try { main: {
  const host = (() => { try { return new URL(process.env.DATABASE_URL).host; } catch { return "?"; } })();
  const m = await client.query(`SELECT 1 FROM schema_migrations WHERE version = '046_topo_geo'`);
  if (m.rowCount === 0) throw new Error(`migratie 046 ontbreekt in de database op ${host}`);
  const u = await client.query(`SELECT id FROM users WHERE lower(username) = lower($1)`, [username]);
  if (u.rowCount === 0) throw new Error(`gebruiker "${username}" bestaat niet`);
  const userId = u.rows[0].id;
  const existing = await client.query(
    `SELECT d.id, d.created_at,
            (SELECT COUNT(*) FROM cards c WHERE c.deck_id = d.id AND c.deleted_at IS NULL)::int AS cards
       FROM decks d WHERE d.user_id = $1 AND d.title = $2 AND d.deleted_at IS NULL`, [userId, TITLE]);

  if (check) {
    console.log(`database: ${host}, gebruiker ${username} (${userId}), migratie 046: toegepast`);
    if (existing.rowCount === 0) console.log(`geen deck "${TITLE}"`);
    for (const r of existing.rows) console.log(`${r.id}  gemaakt ${r.created_at.toISOString()}  ${r.cards} kaarten`);
    break main;
  }

  await client.query("BEGIN");
  if (existing.rowCount > 0) {
    if (!replace && !remove) throw new Error(`"${TITLE}" bestaat al; gebruik --replace of --remove`);
    await softDelete(client, existing.rows.map((r) => r.id));
    console.log("oud testdeck verwijderd");
  }
  if (remove) {
    await client.query("COMMIT");
    break main;
  }

  const deck = await client.query(
    `INSERT INTO decks (user_id, title, description, tags, language, map)
     VALUES ($1, $2, $3, $4, 'nl', $5::jsonb) RETURNING id`,
    [userId, TITLE, DATA.description, ["topografie", "test"], JSON.stringify(DATA.map)]
  );
  const deckId = deck.rows[0].id;
  // created_at oplopend, zodat de volgorde in de editor die van de lijst is.
  for (let i = 0; i < DATA.cards.length; i++) {
    const c = DATA.cards[i];
    const check = c.accepted.length ? { accepted: c.accepted } : null;
    const speech = c.geo.mode === "locate" ? { unsuitable: true } : null;
    await client.query(
      `INSERT INTO cards (deck_id, question, answer, answer_check, speech, geo, created_at)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, NOW() + make_interval(secs => $7))`,
      [deckId, c.question, c.answer, check && JSON.stringify(check), speech && JSON.stringify(speech),
        JSON.stringify(c.geo), i / 1000]
    );
  }
  await client.query("COMMIT");
  console.log(`"${TITLE}" aangemaakt (${deckId}), ${DATA.cards.length} kaarten, database ${host}`);
} } catch (err) {
  await client.query("ROLLBACK").catch(() => {});
  console.error(err.message);
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}
