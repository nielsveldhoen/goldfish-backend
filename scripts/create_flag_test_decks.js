// Testdecks voor de meldingen en de moderatie (migraties 065/066): decks van
// niels gedeeld met testuser en andersom, met meldingen op kaarten, op een
// heel deck en over illegale/ongepaste inhoud, plus een afgehandelde melding
// en een waarschuwing, zodat alle schermen iets laten zien.
//
//   node scripts/create_flag_test_decks.js            # aanmaken (oude eerst weg)
//   node scripts/create_flag_test_decks.js --remove   # alleen opruimen
//   node scripts/create_flag_test_decks.js --owner niels --other testuser
//
// Gaat rechtstreeks naar DATABASE_URL (geen wachtwoord nodig). Alle decks
// beginnen met PREFIX; opruimen haalt alleen die weg (en de testwaarschuwing).
// De decks zijn privé (niet openbaar): ze komen nooit in Ontdekken.
// De app ziet ze bij de volgende sync (opnieuw openen of verversen).
import pg from "pg";
import "../src/config/env.js";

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
  if (deckIds.length) {
    // deck_shares en group_decks hebben geen cascade.
    await client.query(`DELETE FROM deck_shares WHERE deck_id = ANY($1::uuid[])`, [deckIds]);
    await client.query(`DELETE FROM group_decks WHERE deck_id = ANY($1::uuid[])`, [deckIds]);
    await client.query(`DELETE FROM decks WHERE id = ANY($1::uuid[])`, [deckIds]);
  }
  const w = await client.query(
    `DELETE FROM user_warnings WHERE user_id = ANY($1::uuid[]) AND message LIKE $2`, [ids, `${PREFIX}%`]);
  console.log(`opgeruimd: ${deckIds.length} decks, ${w.rowCount} waarschuwingen`);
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

// Melding; `ago` = hoe lang geleden (dan kan een latere kaartwijziging
// "aangepast sinds de melding" laten zien).
async function flag(deckId, cardId, reporterId, reason, note = null, ago = "0 minutes") {
  const { rows: [f] } = await client.query(
    `INSERT INTO content_flags (deck_id, card_id, reporter_id, reason, note, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, now() - $6::interval, now() - $6::interval) RETURNING id`,
    [deckId, cardId, reporterId, reason, note, ago]);
  return f.id;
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

  // ── Decks van niels, gedeeld met testuser ────────────────────────────────
  const hoofdsteden = await deck(niels, test, "Hoofdsteden (3 kaarten gemeld)", [
    ["Hoofdstad van Australië?", "Sydney"],
    ["Hoofdstad van Canada?", "Ottawa"],
    ["Hoofdstad van Zwitserland?", "Bern"],
    ["Hoofdstad van Turkije?", "Ankra"],
    ["Hoofdstad van Brazilië?", "Brasília"],
    ["Hoofdstad van Nieuw-Zeeland?", "Wellington"],
  ]);
  await flag(hoofdsteden.id, hoofdsteden.cards[0], test, "incorrect", "Het is Canberra, niet Sydney.");
  await flag(hoofdsteden.id, hoofdsteden.cards[3], test, "typo", "Ankara met twee a's.");
  // Deze is al aangepast na de melding: de knop wordt "Markeer als afgehandeld".
  await flag(hoofdsteden.id, hoofdsteden.cards[4], test, "wrong_media", "De vlag hoort bij Portugal.", "2 hours");
  await client.query(`UPDATE cards SET answer = 'Brasília (sinds 1960)' WHERE id = $1`, [hoofdsteden.cards[4]]);

  const rivieren = await deck(niels, test, "Rivieren (heel deck gemeld)", [
    ["Langste rivier van Europa?", "Wolga"],
    ["Door welke stad stroomt de Seine?", "Parijs"],
    ["Waar ontspringt de Rijn?", "Zwitserland"],
    ["Langste rivier van Nederland?", "Rijn"],
  ]);
  await flag(rivieren.id, null, test, "incomplete", "De Donau, Elbe en Maas ontbreken.");

  const illegaalNiels = await deck(niels, test, "Illegale inhoud (deck van niels)", [
    ["Testkaart 1", "Gewone inhoud"],
    ["Testkaart 2 (gemeld als illegaal)", "Doet alsof hier auteursrechtelijk beschermde tekst staat."],
    ["Testkaart 3", "Gewone inhoud"],
  ]);
  await flag(illegaalNiels.id, illegaalNiels.cards[1], test, "illegal",
    "Overgenomen uit een betaald lesboek (test).");

  // ── Decks van testuser, gedeeld met niels (mét editrecht) ────────────────
  const dieren = await deck(test, niels, "Dieren van testuser (3 kaarten gemeld)", [
    ["Snelste landdier?", "Cheeta"],
    ["Grootste zoogdier?", "Olifant"],
    ["Hoeveel poten heeft een spin?", "Acht"],
    ["Wat eet een panda vooral?", "Bamboe"],
    ["Hoeveel poten heeft een spin? (dubbel)", "8"],
    ["Waar leeft een ijsbeer?", "Noordpool"],
  ], { canEdit: true });
  await flag(dieren.id, dieren.cards[1], niels, "incorrect", "Dat is de blauwe vinvis.");
  await flag(dieren.id, dieren.cards[4], niels, "duplicate", "Zelfde vraag als kaart 3.");
  await flag(dieren.id, dieren.cards[5], niels, "unclear");
  // Een eerdere melding van niels, al afgehandeld door testuser: niels ziet
  // de afhandeling op Te doen tot "Gezien".
  const done = await flag(dieren.id, dieren.cards[0], niels, "no_attribution",
    "Waar komt de foto vandaan?", "1 day");
  await client.query(
    `UPDATE content_flags
        SET status = 'resolved', handled_by = $2, handled_at = now() - interval '1 hour',
            handled_note = 'Bron toegevoegd: Wikimedia Commons.'
      WHERE id = $1`, [done, test]);

  const bergen = await deck(test, niels, "Bergen van testuser (heel deck gemeld)", [
    ["Hoogste berg ter wereld?", "Mount Everest"],
    ["Hoogste berg van Europa?", "Mont Blanc"],
    ["Hoogste berg van Afrika?", "Kilimanjaro"],
  ], { canEdit: true });
  await flag(bergen.id, null, niels, "incorrect", "De Elbroes is hoger dan de Mont Blanc.");

  const illegaalTest = await deck(test, niels, "Ongepaste inhoud (deck van testuser)", [
    ["Testkaart A", "Gewone inhoud"],
    ["Testkaart B (gemeld als ongepast)", "Doet alsof hier scheldwoorden staan."],
  ]);
  await flag(illegaalTest.id, illegaalTest.cards[1], niels, "inappropriate", "Scheldwoorden (test).");
  await flag(illegaalTest.id, null, niels, "illegal", "Hele deck lijkt gekopieerd (test).");

  // Een waarschuwing aan testuser, zoals een moderator die stuurt.
  await client.query(
    `INSERT INTO user_warnings (user_id, moderator_id, reason, message, deck_title, card_question)
     VALUES ($1, $2, 'inappropriate', $3, $4, 'Testkaart B (gemeld als ongepast)')`,
    [test, niels, `${PREFIX}: testwaarschuwing. Haal de scheldwoorden uit je deck.`,
     `${PREFIX}: Ongepaste inhoud (deck van testuser)`]);

  await client.query("COMMIT");
  console.log("klaar: 6 decks, 11 open meldingen, 1 afgehandelde, 1 waarschuwing");
}

main()
  .catch(async (err) => {
    await client.query("ROLLBACK").catch(() => {});
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(() => client.end());
