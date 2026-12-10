-- Terugdraaien van 052.
BEGIN;
ALTER TABLE insight_questions DROP COLUMN IF EXISTS deck_shares;
DELETE FROM schema_migrations WHERE version = '052_insight_deck_shares';
COMMIT;
