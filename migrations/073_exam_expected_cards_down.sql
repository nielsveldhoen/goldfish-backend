BEGIN;
ALTER TABLE exams DROP CONSTRAINT IF EXISTS exams_expected_cards_range;
ALTER TABLE exams DROP COLUMN IF EXISTS expected_cards;
DELETE FROM schema_migrations WHERE version = '073_exam_expected_cards';
COMMIT;
