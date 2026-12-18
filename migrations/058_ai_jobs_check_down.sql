-- Terugdraaien van 058. Jobs van de soort 'check' gaan weg (met hun
-- voorstellen), anders kan de oude CHECK niet terug.
BEGIN;
DELETE FROM ai_proposals WHERE job_id IN (SELECT id FROM ai_jobs WHERE kind = 'check');
DELETE FROM ai_jobs WHERE kind = 'check';
ALTER TABLE ai_jobs DROP CONSTRAINT IF EXISTS ai_jobs_kind;
ALTER TABLE ai_jobs ADD CONSTRAINT ai_jobs_kind CHECK (kind IN
  ('edit', 'languages', 'generate', 'split', 'merge', 'dependencies', 'knowledge', 'blocks',
   'translate'));
DELETE FROM schema_migrations WHERE version = '058_ai_jobs_check';
COMMIT;
