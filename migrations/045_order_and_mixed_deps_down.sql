-- Terugdraaien van 045. Uitvoeren als: postgres.
-- Let op: geneste blokken, sort_key en depends_on_cards in decks.blocks
-- blijven in de JSON staan; een oudere server negeert die velden.
BEGIN;

DROP TABLE IF EXISTS card_block_dependencies;
ALTER TABLE cards DROP CONSTRAINT IF EXISTS cards_sort_key_format;
ALTER TABLE cards DROP COLUMN IF EXISTS sort_key;

-- Randen tussen losse kaarten bestonden vóór 045 niet.
WITH gone AS (
  DELETE FROM card_dependencies cd
  USING cards a
  WHERE a.id = cd.card_id AND a.block_id IS NULL
  RETURNING cd.card_id
)
UPDATE cards SET updated_at = NOW() WHERE id IN (SELECT card_id FROM gone);

CREATE OR REPLACE FUNCTION card_dependencies_same_deck() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  a cards%ROWTYPE;
  b cards%ROWTYPE;
BEGIN
  SELECT * INTO a FROM cards WHERE id = NEW.card_id;
  SELECT * INTO b FROM cards WHERE id = NEW.depends_on_card_id;
  IF a.deck_id IS DISTINCT FROM b.deck_id THEN
    RAISE EXCEPTION 'card dependency crosses decks'
      USING ERRCODE = 'check_violation';
  END IF;
  IF a.block_id IS NULL OR a.block_id IS DISTINCT FROM b.block_id THEN
    RAISE EXCEPTION 'card dependency crosses blocks'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

DELETE FROM schema_migrations WHERE version = '045_order_and_mixed_deps';

COMMIT;
