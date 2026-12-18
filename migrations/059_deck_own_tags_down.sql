-- Terugdraaien van 059: geen eigen tags meer; ontvangers zien weer de tags
-- van de eigenaar.
BEGIN;
DROP TRIGGER IF EXISTS deck_shares_snapshot_tags ON deck_shares;
DROP FUNCTION IF EXISTS deck_shares_snapshot_tags();
DROP FUNCTION IF EXISTS deck_tags_in(decks, text);
ALTER TABLE deck_language_choice DROP COLUMN IF EXISTS tags_edited;
ALTER TABLE deck_language_choice DROP COLUMN IF EXISTS tags;
DELETE FROM schema_migrations WHERE version = '059_deck_own_tags';
COMMIT;
