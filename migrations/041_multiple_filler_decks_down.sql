-- Reverse van 041_multiple_filler_decks.sql. Faalt zolang een gebruiker
-- meer dan één opvuldeck heeft; maak die eerst weer gewoon.

BEGIN;

DROP INDEX IF EXISTS decks_filler_by_user;
CREATE UNIQUE INDEX IF NOT EXISTS decks_one_filler_per_user
  ON decks (user_id) WHERE kind = 'filler' AND deleted_at IS NULL;

DELETE FROM schema_migrations WHERE version = '041_multiple_filler_decks';

COMMIT;
