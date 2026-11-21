-- Reverse van 040_filler_deck.sql. Alleen draaien nadat de backend is
-- teruggezet naar een versie die decks.kind niet leest. Opvuldecks blijven
-- bestaan als gewone decks.

BEGIN;

DROP INDEX IF EXISTS decks_one_filler_per_user;
ALTER TABLE decks DROP CONSTRAINT IF EXISTS decks_kind;
ALTER TABLE decks DROP COLUMN IF EXISTS kind;

DELETE FROM schema_migrations WHERE version = '040_filler_deck';

COMMIT;
