-- Migratie 073 (2026-12-26): schatting van het aantal kaarten waar een examen
-- op uitkomt (EXAM_DAILY_GOAL_PLAN.md). Wie zijn decks nog aan het maken is
-- krijgt daarmee vanaf dag één een portie die op het hele examen past.
-- NULL = geen schatting.
--
-- Nullable zonder default: metadata-only, geen table rewrite.
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
BEGIN;

ALTER TABLE exams ADD COLUMN IF NOT EXISTS expected_cards integer;

ALTER TABLE exams DROP CONSTRAINT IF EXISTS exams_expected_cards_range;
ALTER TABLE exams ADD CONSTRAINT exams_expected_cards_range
  CHECK (expected_cards IS NULL OR expected_cards BETWEEN 1 AND 100000);

INSERT INTO schema_migrations (version)
VALUES ('073_exam_expected_cards')
ON CONFLICT (version) DO NOTHING;

COMMIT;
