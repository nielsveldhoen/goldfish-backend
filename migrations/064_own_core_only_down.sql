-- Terugdraaien van 064_own_core_only.sql. Uitvoeren als: postgres
-- Eerst de servercode van vóór 064 terugzetten: die van erna leest de kolom.
BEGIN;
ALTER TABLE deck_language_choice DROP COLUMN IF EXISTS core_only;
DELETE FROM schema_migrations WHERE version = '064_own_core_only';
COMMIT;
