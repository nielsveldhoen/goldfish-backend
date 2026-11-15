-- Migratie 036 (2026-11-15): de taal waarin een deck geleerd wordt.
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- decks.language: de taal waarin de gebruiker leert (uitleg, vragen,
-- feedback), níet de taal die eventueel geleerd wordt. Een deckinstelling,
-- zoals naam en tags: de eigenaar kiest hem, nieuwe decks krijgen de taal van
-- de app, en hij gaat mee in de sync (d.*). NULL alleen bij decks van vóór
-- deze migratie zonder keuze: dan geldt de taal van de app.
--
-- Vervangt deck_knowledge.language (034) als bron. Wat daar gekozen was gaat
-- hierheen; de oude kolom blijft voorlopig staan maar wordt niet meer gelezen.
--
-- Idempotent.

BEGIN;

ALTER TABLE decks ADD COLUMN IF NOT EXISTS language text;

ALTER TABLE decks DROP CONSTRAINT IF EXISTS decks_language;
ALTER TABLE decks
  ADD CONSTRAINT decks_language
  CHECK (language IS NULL OR language IN ('nl', 'en', 'de', 'fr', 'es'));

UPDATE decks d SET language = k.language
FROM deck_knowledge k
WHERE k.deck_id = d.id AND k.language IS NOT NULL AND d.language IS NULL;

INSERT INTO schema_migrations (version)
VALUES ('036_deck_language')
ON CONFLICT (version) DO NOTHING;

COMMIT;
