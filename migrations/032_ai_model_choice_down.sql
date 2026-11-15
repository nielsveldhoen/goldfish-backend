-- Reverse van 032_ai_model_choice.sql.

BEGIN;

ALTER TABLE ai_jobs DROP COLUMN IF EXISTS model;
ALTER TABLE insight_sessions DROP COLUMN IF EXISTS model;

DELETE FROM schema_migrations WHERE version = '032_ai_model_choice';

COMMIT;
