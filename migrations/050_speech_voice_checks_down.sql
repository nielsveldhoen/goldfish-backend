-- Terugdraaien van 050. Systeemrijen in speech_usage (zonder gebruiker)
-- gaan weg, anders kan NOT NULL niet terug.
BEGIN;
DROP TABLE IF EXISTS speech_voice_checks;
DELETE FROM speech_usage WHERE user_id IS NULL;
ALTER TABLE speech_usage ALTER COLUMN user_id SET NOT NULL;
DELETE FROM schema_migrations WHERE version = '050_speech_voice_checks';
COMMIT;
