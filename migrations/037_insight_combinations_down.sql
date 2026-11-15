-- Reverse van 037_insight_combinations.sql.
BEGIN;
ALTER TABLE insight_questions DROP COLUMN IF EXISTS connection;
DROP TABLE IF EXISTS insight_combinations;
DELETE FROM schema_migrations WHERE version = '037_insight_combinations';
COMMIT;
