-- Reverse van 035_card_answer_check.sql. Gooit alle controle-instellingen weg.
BEGIN;
ALTER TABLE cards DROP COLUMN IF EXISTS answer_check;
DELETE FROM schema_migrations WHERE version = '035_card_answer_check';
COMMIT;
