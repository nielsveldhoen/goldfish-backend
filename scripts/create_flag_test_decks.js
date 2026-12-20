// Testdecks voor de meldingen en de moderatie (migraties 065-069): vier decks
// van niels, gedeeld met testuser die ze meldt. Onjuiste en illegale inhoud,
// elk op een heel deck en op losse kaarten. Bij de illegale heeft een moderator
// al gewaarschuwd, zodat de eigenaar ze moet aanpassen (rood omlijnd).
//
//   node scripts/create_flag_test_decks.js            # aanmaken (oude eerst weg)
//   node scripts/create_flag_test_decks.js --remove   # alleen opruimen
//   node scripts/create_flag_test_decks.js --owner niels --other testuser
//
// Gaat rechtstreeks naar DATABASE_URL (geen wachtwoord nodig). Alle decks
// beginnen met PREFIX; opruimen haalt alleen die weg, met hun meldingen en
// waarschuwingen. De decks zelf gaan als een gewone verwijdering (deleted_at),
// anders blijven ze in de apps van niels en testuser staan.
// De decks zijn privé (niet openbaar): ze komen nooit in Ontdekken.
// De app ziet ze bij de volgende sync (opnieuw openen of verversen).
import pg from "pg";
import "../src/config/env.js";
import { deleteDeckForEveryone } from "../src/utils/deckModeration.js";
import { requestFixes } from "../src/utils/flagFixes.js";

const PREFIX = "🧪 Meldingen";
const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const OWNER = arg("--owner", "niels");
const OTHER = arg("--other", "testuser");
const removeOnly = args.includes("--remove");

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });

async function userId(name) {
  const { rows } = await client.query(
    `SELECT id FROM users WHERE lower(username) = lower($1) AND deletion_requested_at IS NULL`, [name]);
  if (!rows[0]) throw new Error(`gebruiker ${name} niet gevonden`);
  return rows[0].id;
}

async function remove(ids) {
  const { rows } = await client.query(
    `SELECT id FROM decks WHERE user_id = ANY($1::uuid[]) AND title LIKE $2`, [ids, `${PREFIX}%`]);
  const deckIds = rows.map((r) => r.id);
  const w = await client.query(
    `DELETE FROM user_warnings WHERE user_id = ANY($1::uuid[])
        AND (deck_id = ANY($2::uuid[]) OR deck_title LIKE $3)`, [ids, deckIds, `${PREFIX}%`]);
  const f = await client.query(`DELETE FROM content_flags WHERE deck_id = ANY($1::uuid[])`, [deckIds]);
  let n = 0;
  for (const id of deckIds) if (await deleteDeckForEveryone(client, id)) n++;
  console.log(`opgeruimd: ${n} decks, ${f.rowCount} meldingen, ${w.rowCount} waarschuwingen`);
}

// Deck met kaarten; gedeeld met `recipient` (geaccepteerd).
async function deck(ownerId, recipientId, title, cards, { canEdit = false } = {}) {
  const { rows: [d] } = await client.query(
    `INSERT INTO decks (user_id, title, description) VALUES ($1, $2, $3) RETURNING id`,
    [ownerId, `${PREFIX}: ${title}`, "Testdeck voor meldingen en moderatie."]);
  const ids = [];
  for (const [i, [q, a]] of cards.entries()) {
    const { rows: [c] } = await client.query(
      `INSERT INTO cards (deck_id, question, answer, sort_key) VALUES ($1, $2, $3, $4) RETURNING id`,
      [d.id, q, a, String(i + 1).padStart(2, "0")]);
    ids.push(c.id);
  }
  await client.query(
    `INSERT INTO deck_shares (deck_id, owner_id, recipient_id, kind, accepted_at, can_edit)
     VALUES ($1, $2, $3, 'invited', now(), $4)`,
    [d.id, ownerId, recipientId, canEdit]);
  return { id: d.id, cards: ids };
}

async function flag(deckId, cardId, reporterId, reason, note) {
  const { rows: [f] } = await client.query(
    `INSERT INTO content_flags (deck_id, card_id, reporter_id, reason, note)
     VALUES ($1, $2, $3, $4, $5) RETURNING id, card_id, reason`,
    [deckId, cardId, reporterId, reason, note]);
  return f;
}

// Wat "waarschuwing sturen" doet: melding dicht voor de melder, aanpassing
// gevraagd aan de eigenaar, en de waarschuwing zelf.
async function warn(deckId, ownerId, moderatorId, f, message) {
  await client.query(
    `UPDATE content_flags SET status = 'resolved', moderation_action = 'warn',
            handled_by = $2, handled_at = now(), updated_at = now() WHERE id = $1`,
    [f.id, moderatorId]);
  await requestFixes(client, { deckId, moderatorId, action: "warn", closed: [f] });
  await client.query(
    `INSERT INTO user_warnings
       (user_id, moderator_id, flag_id, reason, message, deck_title, card_question, deck_id, card_id)
     VALUES ($1, $2, $3, $4, $5, (SELECT title FROM decks WHERE id = $6),
             (SELECT question FROM cards WHERE id = $7), $6, $7)`,
    [ownerId, moderatorId, f.id, f.reason, message, deckId, f.card_id]);
}

async function main() {
  await client.connect();
  const niels = await userId(OWNER);
  const test = await userId(OTHER);
  await client.query("BEGIN");
  await remove([niels, test]);
  if (removeOnly) {
    await client.query("COMMIT");
    return;
  }

  const rivieren = await deck(niels, test, "Rivieren (deck onjuist)", [
    ["Langste rivier van Europa?", "Donau"],
    ["Door welke stad stroomt de Seine?", "Lyon"],
    ["Waar ontspringt de Rijn?", "Duitsland"],
    ["In welke zee mondt de Donau uit?", "Middellandse Zee"],
  ]);
  await flag(rivieren.id, null, test, "incorrect",
    "Bijna alle antwoorden kloppen niet: de Wolga is langer dan de Donau en de Seine stroomt door Parijs.");

  const lesboek = await deck(niels, test, "Lesboek (deck illegaal)", [
    ["Wat is fotosynthese?", "Doet alsof hier een alinea uit een betaald lesboek staat."],
    ["Wat is osmose?", "Doet alsof hier nog een alinea uit dat lesboek staat."],
    ["Wat is diffusie?", "Doet alsof hier de derde alinea staat."],
  ]);
  await warn(lesboek.id, niels, niels,
    await flag(lesboek.id, null, test, "illegal", "Het hele deck is overgenomen uit een betaald lesboek (test)."),
    "Dit deck is letterlijk overgenomen uit een betaald lesboek. Schrijf de antwoorden in je eigen woorden. (test)");

  const hoofdsteden = await deck(niels, test, "Hoofdsteden (2 kaarten onjuist)", [
    ["Hoofdstad van Australië?", "Sydney"],
    ["Hoofdstad van Canada?", "Ottawa"],
    ["Hoofdstad van Zwitserland?", "Bern"],
    ["Hoofdstad van Turkije?", "Istanbul"],
    ["Hoofdstad van Nieuw-Zeeland?", "Wellington"],
  ]);
  await flag(hoofdsteden.id, hoofdsteden.cards[0], test, "incorrect", "Het is Canberra, niet Sydney.");
  await flag(hoofdsteden.id, hoofdsteden.cards[3], test, "incorrect", "Het is Ankara, niet Istanbul.");

  const gedichten = await deck(niels, test, "Gedichten (2 kaarten illegaal)", [
    ["Wat is een sonnet?", "Een gedicht van veertien regels"],
    ["Gedicht 1", "Doet alsof hier een heel beschermd gedicht staat."],
    ["Wat is een strofe?", "Een groep versregels"],
    ["Gedicht 2", "Doet alsof hier nog een beschermd gedicht staat."],
    ["Wat is rijm?", "Klankovereenkomst tussen woorden"],
  ]);
  for (const i of [1, 3]) {
    await warn(gedichten.id, niels, niels,
      await flag(gedichten.id, gedichten.cards[i], test, "illegal", "Heel gedicht overgenomen zonder toestemming (test)."),
      "Op deze kaart staat een heel gedicht waar auteursrecht op rust. Haal het weg of verwijs ernaar. (test)");
  }

  await client.query("COMMIT");
  console.log("klaar: 4 decks, 6 meldingen, 3 waarschuwingen");
}

main()
  .catch(async (err) => {
    await client.query("ROLLBACK").catch(() => {});
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(() => client.end());
