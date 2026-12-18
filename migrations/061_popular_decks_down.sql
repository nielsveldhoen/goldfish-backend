-- Terugdraaien van 061_popular_decks.sql. Uitvoeren als: postgres
BEGIN;
DROP TABLE IF EXISTS popular_decks;
DELETE FROM schema_migrations WHERE version = '061_popular_decks';
COMMIT;
