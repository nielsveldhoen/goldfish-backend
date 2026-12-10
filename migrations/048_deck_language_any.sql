-- Migratie 048 (2026-12-07): de taal waarin je leert mag elke taal zijn.
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- decks.language was beperkt tot de talen van de app (036: nl, en, de, fr,
-- es). Nu mag elke taal uit DECK_LANGUAGES (src/ai/language.js); welke codes
-- dat zijn controleert de server. De database bewaakt alleen de vorm: een
-- ISO 639-code van 2 of 3 kleine letters ("sr", "fil").
--
-- Idempotent.

BEGIN;

ALTER TABLE decks DROP CONSTRAINT IF EXISTS decks_language;
ALTER TABLE decks
  ADD CONSTRAINT decks_language
  CHECK (language IS NULL OR language ~ '^[a-z]{2,3}$');

INSERT INTO schema_migrations (version)
VALUES ('048_deck_language_any')
ON CONFLICT (version) DO NOTHING;

COMMIT;
