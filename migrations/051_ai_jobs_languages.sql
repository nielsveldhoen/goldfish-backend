-- Migratie 051 (2026-12-08): AI-snelkeuze "Talen voor spraak" in de
-- deckeditor: job-soort 'languages'. De voorstellen zijn gewone 'update'-
-- voorstellen (met speech in de payload), dus ai_proposals blijft gelijk.
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
BEGIN;

ALTER TABLE ai_jobs DROP CONSTRAINT IF EXISTS ai_jobs_kind;
ALTER TABLE ai_jobs ADD CONSTRAINT ai_jobs_kind CHECK (kind IN
  ('edit', 'languages', 'generate', 'split', 'merge', 'dependencies', 'knowledge', 'blocks'));

INSERT INTO schema_migrations (version)
VALUES ('051_ai_jobs_languages')
ON CONFLICT (version) DO NOTHING;

COMMIT;
