-- Migratie 039 (2026-11-18): AI-voorstellen voor blokken, en
-- kaartafhankelijkheden alleen nog binnen een blok (AI_PLAN.md §1b).
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- Besluit Niels (2026-11-18):
--   * Een afhankelijkheid tussen kaarten mag alleen binnen één blok liggen.
--     Losse kaarten (block_id NULL) hebben er geen. Alle afhankelijkheden die
--     er nu zijn stammen van vóór de blokken en worden verwijderd; de kaarten
--     die er een verliezen krijgen een nieuwe updated_at, zodat de sync hun
--     lege depends_on levert.
--   * AI kan een blokindeling voorstellen: job-soort 'blocks', voorstel-soort
--     'blocks'.
--
-- Idempotent: de DELETE vindt bij een tweede run niets meer; constraints en
-- de functie worden vervangen.

BEGIN;

WITH gone AS (
  DELETE FROM card_dependencies RETURNING card_id
)
UPDATE cards SET updated_at = NOW()
WHERE id IN (SELECT card_id FROM gone);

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

ALTER TABLE ai_jobs DROP CONSTRAINT IF EXISTS ai_jobs_kind;
ALTER TABLE ai_jobs ADD CONSTRAINT ai_jobs_kind CHECK (kind IN
  ('edit', 'generate', 'split', 'merge', 'dependencies', 'knowledge', 'blocks'));

ALTER TABLE ai_proposals DROP CONSTRAINT IF EXISTS ai_proposals_kind;
ALTER TABLE ai_proposals ADD CONSTRAINT ai_proposals_kind CHECK (kind IN
  ('update', 'create', 'delete', 'split', 'merge', 'dependency', 'knowledge', 'blocks'));

INSERT INTO schema_migrations (version)
VALUES ('039_block_proposals_drop_card_deps')
ON CONFLICT (version) DO NOTHING;

COMMIT;
