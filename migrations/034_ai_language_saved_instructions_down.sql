-- Reverse van 034_ai_language_saved_instructions.sql. Gooit de gekozen
-- decktalen en alle bewaarde instructies weg.

BEGIN;

DROP TABLE IF EXISTS ai_saved_instructions;
ALTER TABLE insight_sessions DROP COLUMN IF EXISTS language;
ALTER TABLE ai_jobs DROP COLUMN IF EXISTS language;
ALTER TABLE deck_knowledge DROP CONSTRAINT IF EXISTS deck_knowledge_language;
ALTER TABLE deck_knowledge DROP COLUMN IF EXISTS language;

DELETE FROM schema_migrations WHERE version = '034_ai_language_saved_instructions';

COMMIT;
