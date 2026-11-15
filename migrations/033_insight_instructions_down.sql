-- Reverse van 033_insight_instructions.sql. Rijen in deck_knowledge die
-- alleen instructies hadden (lege content) blijven staan.

BEGIN;

ALTER TABLE deck_knowledge DROP COLUMN IF EXISTS insight_instructions;
ALTER TABLE insight_sessions DROP COLUMN IF EXISTS instructions;

DELETE FROM schema_migrations WHERE version = '033_insight_instructions';

COMMIT;
