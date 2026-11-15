-- Reverse van 030_insight.sql.

BEGIN;

DROP TABLE IF EXISTS insight_questions;
DROP TABLE IF EXISTS insight_sessions;

DELETE FROM schema_migrations WHERE version = '030_insight';

COMMIT;
