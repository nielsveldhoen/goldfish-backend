-- Terugdraaien van 062_card_inactive.sql. Uitvoeren als: postgres
BEGIN;
DROP TRIGGER IF EXISTS cards_inactive_insert ON cards;
DROP TRIGGER IF EXISTS cards_inactive_update ON cards;
DROP FUNCTION IF EXISTS cards_inactive_on_insert();
DROP FUNCTION IF EXISTS cards_inactive_on_update();
DROP FUNCTION IF EXISTS cards_inherit_inactive(jsonb);
DROP INDEX IF EXISTS idx_progress_inactive_card;
ALTER TABLE user_card_progress DROP COLUMN IF EXISTS inactive;
DELETE FROM schema_migrations WHERE version = '062_card_inactive';
COMMIT;
