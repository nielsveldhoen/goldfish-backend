// Bestaande kaarten geldig maken voor de accoladeregel (2026-12-07, zie
// src/utils/cardText.js): geldige taaltags ({sr:bile}) blijven, elke andere
// accolade wordt \{ of \}. Voor de leerling verandert er niets: de review
// toont \{ als {.
//
//   ./scripts/with-dev-db.sh node scripts/escape_card_braces.js           # alleen tellen
//   ./scripts/with-dev-db.sh node scripts/escape_card_braces.js --apply   # echt aanpassen
//
// with-dev-db.sh geeft de DATABASE_URL van de draaiende dev.sh-backend mee
// (src/.env wijst naar een lokale Postgres die niet gebruikt wordt). Alleen kaarten die niet
// verwijderd zijn. De trigger cards_updated_at zet updated_at, dus de apps
// halen de nieuwe tekst op bij de volgende sync. Idempotent: een tweede keer
// vindt niets meer.
import "../src/config/env.js";
import { pool } from "../src/db.js";
import { parseCardText, repairCardText } from "../src/utils/cardText.js";

const apply = process.argv.includes("--apply");
const invalid = (t) => parseCardText(t).error !== null;

const client = await pool.connect();
try {
  const host = (() => { try { return new URL(process.env.DATABASE_URL).host; } catch { return "?"; } })();
  console.log(`database: ${host}${apply ? "" : " (alleen kijken; --apply om aan te passen)"}`);
  const { rows } = await client.query(
    `SELECT id, deck_id, question, answer FROM cards
      WHERE deleted_at IS NULL AND (question ~ '[{}]' OR answer ~ '[{}]')`);
  const bad = rows.filter((r) => invalid(r.question) || invalid(r.answer));
  const decks = new Set(bad.map((r) => r.deck_id));
  console.log(`${rows.length} kaarten met accolades, waarvan ${bad.length} ongeldig (in ${decks.size} decks)`);
  for (const r of bad.slice(0, 15)) {
    for (const f of ["question", "answer"]) {
      if (!invalid(r[f])) continue;
      console.log(`  ${r.id} ${f}: ${JSON.stringify(r[f].slice(0, 80))}`);
      console.log(`  ${" ".repeat(r.id.length)} wordt: ${JSON.stringify(repairCardText(r[f]).slice(0, 90))}`);
    }
  }
  if (bad.length > 15) console.log(`  … en nog ${bad.length - 15}`);

  if (apply && bad.length > 0) {
    await client.query("BEGIN");
    for (const r of bad) {
      await client.query(`UPDATE cards SET question = $2, answer = $3 WHERE id = $1`,
        [r.id, repairCardText(r.question), repairCardText(r.answer)]);
    }
    await client.query("COMMIT");
    console.log(`${bad.length} kaarten aangepast`);
  }
} catch (err) {
  await client.query("ROLLBACK").catch(() => {});
  console.error(err);
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}
