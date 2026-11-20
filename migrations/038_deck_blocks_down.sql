-- Reverse van 038_deck_blocks.sql. Alleen draaien nadat de backend is
-- teruggezet naar een versie die decks.blocks en cards.block_id niet leest.
-- De blokindeling gaat verloren.

BEGIN;

CREATE OR REPLACE FUNCTION card_dependencies_same_deck() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT deck_id FROM cards WHERE id = NEW.card_id)
     IS DISTINCT FROM (SELECT deck_id FROM cards WHERE id = NEW.depends_on_card_id) THEN
    RAISE EXCEPTION 'card dependency crosses decks'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

DROP INDEX IF EXISTS cards_deck_block_idx;
ALTER TABLE cards DROP COLUMN IF EXISTS block_id;
ALTER TABLE decks DROP CONSTRAINT IF EXISTS decks_blocks_array;
ALTER TABLE decks DROP COLUMN IF EXISTS blocks;

DELETE FROM schema_migrations WHERE version = '038_deck_blocks';

COMMIT;
