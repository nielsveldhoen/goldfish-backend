-- Reverse van 048_deck_language_any.sql. Decks met een taal buiten de
-- app-talen krijgen NULL (= de taal van de app) voordat de oude constraint
-- terugkomt.
BEGIN;
UPDATE decks SET language = NULL
WHERE language IS NOT NULL AND language NOT IN ('nl', 'en', 'de', 'fr', 'es');
ALTER TABLE decks DROP CONSTRAINT IF EXISTS decks_language;
ALTER TABLE decks
  ADD CONSTRAINT decks_language
  CHECK (language IS NULL OR language IN ('nl', 'en', 'de', 'fr', 'es'));
DELETE FROM schema_migrations WHERE version = '048_deck_language_any';
COMMIT;
