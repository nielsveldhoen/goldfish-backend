-- Reverse van 029_deck_knowledge.sql.

BEGIN;

DROP TABLE IF EXISTS deck_knowledge;

DELETE FROM schema_migrations WHERE version = '029_deck_knowledge';

COMMIT;
