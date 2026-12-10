-- Terugdraaien van 049: het spraakverbruik is dan weg.
BEGIN;
DROP TABLE IF EXISTS speech_usage;
DELETE FROM schema_migrations WHERE version = '049_speech_usage';
COMMIT;
