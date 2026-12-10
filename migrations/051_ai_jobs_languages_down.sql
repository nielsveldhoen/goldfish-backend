-- Terugdraaien van 051. Jobs van de soort 'languages' gaan weg (met hun
-- voorstellen), anders kan de oude CHECK niet terug.
BEGIN;
DELETE FROM ai_proposals WHERE job_id IN (SELECT id FROM ai_jobs WHERE kind = 'languages');
DELETE FROM ai_jobs WHERE kind = 'languages';
ALTER TABLE ai_jobs DROP CONSTRAINT IF EXISTS ai_jobs_kind;
ALTER TABLE ai_jobs ADD CONSTRAINT ai_jobs_kind CHECK (kind IN
  ('edit', 'generate', 'split', 'merge', 'dependencies', 'knowledge', 'blocks'));
DELETE FROM schema_migrations WHERE version = '051_ai_jobs_languages';
COMMIT;
