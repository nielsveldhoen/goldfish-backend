-- Reverse van 028_ai_jobs_usage.sql. Alleen draaien nadat de backend is
-- teruggezet naar een versie zonder de AI-routes.

BEGIN;

DROP TABLE IF EXISTS ai_proposals;
DROP TABLE IF EXISTS ai_usage;
DROP TABLE IF EXISTS ai_jobs;

DELETE FROM schema_migrations WHERE version = '028_ai_jobs_usage';

COMMIT;
