-- Reverse van 039_block_proposals_drop_card_deps.sql. De verwijderde
-- kaartafhankelijkheden komen niet terug. Eerst blok-jobs en -voorstellen
-- weg, anders faalt de oude CHECK.

BEGIN;

DELETE FROM ai_proposals WHERE kind = 'blocks';
DELETE FROM ai_jobs WHERE kind = 'blocks';

ALTER TABLE ai_jobs DROP CONSTRAINT IF EXISTS ai_jobs_kind;
ALTER TABLE ai_jobs ADD CONSTRAINT ai_jobs_kind CHECK (kind IN
  ('edit', 'generate', 'split', 'merge', 'dependencies', 'knowledge'));

ALTER TABLE ai_proposals DROP CONSTRAINT IF EXISTS ai_proposals_kind;
ALTER TABLE ai_proposals ADD CONSTRAINT ai_proposals_kind CHECK (kind IN
  ('update', 'create', 'delete', 'split', 'merge', 'dependency', 'knowledge'));

-- Trigger terug naar de stand van 038 (los telt weer als één groep).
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
  IF a.block_id IS DISTINCT FROM b.block_id THEN
    RAISE EXCEPTION 'card dependency crosses blocks'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

DELETE FROM schema_migrations WHERE version = '039_block_proposals_drop_card_deps';

COMMIT;
