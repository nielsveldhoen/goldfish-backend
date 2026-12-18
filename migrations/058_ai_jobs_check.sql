-- Migratie 058 (2026-12-11): AI-job "Controle instellen" voor meerdere
-- kaarten tegelijk: job-soort 'check'. De voorstellen zijn gewone 'update'-
-- voorstellen (met answer_check in de payload), dus ai_proposals blijft gelijk.
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
BEGIN;

ALTER TABLE ai_jobs DROP CONSTRAINT IF EXISTS ai_jobs_kind;
ALTER TABLE ai_jobs ADD CONSTRAINT ai_jobs_kind CHECK (kind IN
  ('edit', 'languages', 'check', 'generate', 'split', 'merge', 'dependencies', 'knowledge', 'blocks',
   'translate'));

INSERT INTO schema_migrations (version)
VALUES ('058_ai_jobs_check')
ON CONFLICT (version) DO NOTHING;

COMMIT;
