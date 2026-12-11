-- Terugdraaien van 056: vertalingen weg.
BEGIN;
DELETE FROM ai_jobs WHERE kind = 'translate';
ALTER TABLE ai_jobs DROP CONSTRAINT IF EXISTS ai_jobs_kind;
ALTER TABLE ai_jobs ADD CONSTRAINT ai_jobs_kind CHECK (kind IN
  ('edit', 'languages', 'generate', 'split', 'merge', 'dependencies', 'knowledge', 'blocks'));
DROP TABLE IF EXISTS translation_reports;
DROP TABLE IF EXISTS deck_language_choice;
DROP TRIGGER IF EXISTS cards_drop_translations ON cards;
DROP FUNCTION IF EXISTS cards_drop_translations();
ALTER TABLE decks DROP COLUMN IF EXISTS translatable;
ALTER TABLE decks DROP COLUMN IF EXISTS translations;
ALTER TABLE cards DROP COLUMN IF EXISTS translations;
DELETE FROM schema_migrations WHERE version = '056_translations';
COMMIT;
