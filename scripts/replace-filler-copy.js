#!/usr/bin/env node
// Vervangt de eigen kopie van het standaard-opvuldeck van één gebruiker door
// het gedeelde deck van "goldfish" (migratie 042). Voor accounts die het
// opvuldeck kregen vóór het gedeeld werd (POST /decks/filler maakte toen een
// kopie per gebruiker).
//
// Drukt SQL af; die draai je als postgres op de database:
//
//   node scripts/replace-filler-copy.js nl | \
//     ssh -i ~/.ssh/fedora-hetzner root@178.104.88.142 \
//     'sudo -u postgres psql -d goldfish -v ON_ERROR_STOP=1 -v username=niels'
//
// Wat het doet, in één transactie:
//   1. maakt het gedeelde opvuldeck in [taal] als het er nog niet is (met de
//      vragen uit src/content/fillerDeck.js);
//   2. deelt het met de gebruiker (zonder bewerkrecht);
//   3. verwijdert zijn eigen opvuldecks met de titel van een standaarddeck
//      (soft delete, zoals DELETE /decks/:id), met zijn voortgang daarop.
// Eigen opvuldecks met een andere titel blijven staan. De app pikt het bij
// de volgende sync op: de kopie verdwijnt, het gedeelde deck komt erbij.
import { FILLER_DECKS, GOLDFISH_USER_ID } from "../src/content/fillerDeck.js";

const lang = process.argv[2];
if (!Object.hasOwn(FILLER_DECKS, lang)) {
  console.error(`Gebruik: node scripts/replace-filler-copy.js <${Object.keys(FILLER_DECKS).join("|")}>`);
  process.exit(1);
}

const q = (s) => `'${String(s).replaceAll("'", "''")}'`;
const deck = FILLER_DECKS[lang];
const titles = Object.values(FILLER_DECKS).map((d) => q(d.title)).join(", ");
const sys = q(GOLDFISH_USER_ID);
const sysDeck = `(SELECT id FROM decks
   WHERE user_id = ${sys} AND kind = 'filler' AND language = ${q(lang)} AND deleted_at IS NULL
   ORDER BY created_at LIMIT 1)`;
const values = deck.cards
  .map(([question, answer], i) => `  (${i + 1}, ${q(question)}, ${q(answer)})`)
  .join(",\n");

process.stdout.write(`\\set ON_ERROR_STOP on
BEGIN;

SELECT id AS user_id FROM users WHERE username = :'username' \\gset
\\if :{?user_id}
\\else
  \\echo 'Gebruiker niet gevonden'
  \\quit
\\endif

-- 1. Het gedeelde opvuldeck (${lang}), als het er nog niet is.
SELECT pg_advisory_xact_lock(hashtext(${q(`filler:${lang}`)}));
INSERT INTO decks (user_id, title, description, language, kind)
SELECT ${sys}, ${q(deck.title)}, ${q(deck.description)}, ${q(lang)}, 'filler'
WHERE NOT EXISTS ${sysDeck.replace("SELECT id", "SELECT 1")};

INSERT INTO cards (deck_id, question, answer)
SELECT d.id, t.question, t.answer
FROM ${sysDeck} AS d(id),
     (VALUES
${values}
     ) AS t(ord, question, answer)
WHERE NOT EXISTS (SELECT 1 FROM cards c WHERE c.deck_id = d.id)
ORDER BY t.ord;

-- 2. Delen met de gebruiker, zonder bewerkrecht.
INSERT INTO deck_shares (deck_id, owner_id, recipient_id, kind, can_edit)
SELECT d.id, ${sys}, :'user_id', 'subscribed', false FROM ${sysDeck} AS d(id)
ON CONFLICT (deck_id, recipient_id) WHERE group_id IS NULL
DO UPDATE SET revoked_at = NULL, inactive = false, can_edit = false,
  accepted_at = COALESCE(deck_shares.accepted_at, NOW()), updated_at = NOW();

-- 3. De eigen kopieën weg (met de voortgang erop).
UPDATE user_card_progress SET deleted_at = NOW()
WHERE deleted_at IS NULL AND card_id IN (
  SELECT c.id FROM cards c JOIN decks d ON d.id = c.deck_id
  WHERE d.user_id = :'user_id' AND d.kind = 'filler' AND d.deleted_at IS NULL
    AND d.title IN (${titles}));

UPDATE decks SET deleted_at = NOW()
WHERE user_id = :'user_id' AND kind = 'filler' AND deleted_at IS NULL
  AND title IN (${titles})
RETURNING id AS verwijderde_kopie, title;

-- Controle: de opvuldecks die de gebruiker nu heeft.
SELECT d.id, d.title, u.username AS eigenaar,
       (SELECT COUNT(*) FROM cards c WHERE c.deck_id = d.id AND c.deleted_at IS NULL) AS kaarten
FROM decks d JOIN users u ON u.id = d.user_id
WHERE d.kind = 'filler' AND d.deleted_at IS NULL
  AND (d.user_id = :'user_id' OR EXISTS (
    SELECT 1 FROM deck_shares s WHERE s.deck_id = d.id AND s.recipient_id = :'user_id'
      AND s.revoked_at IS NULL AND s.accepted_at IS NOT NULL));

COMMIT;
`);
