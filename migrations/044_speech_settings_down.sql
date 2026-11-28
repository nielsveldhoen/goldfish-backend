-- Reverse van 044_speech_settings.sql: de spraakinstellingen gaan verloren.
BEGIN;
ALTER TABLE decks DROP COLUMN IF EXISTS speech;
ALTER TABLE cards DROP COLUMN IF EXISTS speech;
DELETE FROM schema_migrations WHERE version = '044_speech_settings';
COMMIT;
