-- Reverse van 027_card_dependencies.sql. Alleen draaien nadat de backend is
-- teruggezet naar een versie die de tabel niet leest (cards/sync/review).

BEGIN;

DROP TABLE IF EXISTS card_dependencies;

DELETE FROM schema_migrations WHERE version = '027_card_dependencies';

COMMIT;
