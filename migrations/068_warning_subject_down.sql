-- Terug naar 067 (zet eerst de oude backend terug).
BEGIN;
ALTER TABLE user_warnings DROP COLUMN IF EXISTS card_id, DROP COLUMN IF EXISTS deck_id;
DELETE FROM schema_migrations WHERE version = '068_warning_subject';
COMMIT;
