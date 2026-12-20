-- LET OP: gooit de administratie van het bewijs weg (de versleutelde bestanden
-- in EVIDENCE_DIR blijven staan) en maakt geblokkeerde accounts weer gewoon.
-- Verzegelde decks blijven geblokkeerd, maar hun eigenaar kan de inhoud dan
-- weer zien: verwijder ze eerst.
BEGIN;
DROP TABLE IF EXISTS deck_inspections;
DROP TABLE IF EXISTS evidence_log;
DROP FUNCTION IF EXISTS evidence_log_append_only();
DROP TABLE IF EXISTS evidence_cases;
DROP TABLE IF EXISTS account_blocks;
ALTER TABLE users DROP COLUMN IF EXISTS blocked_at;
ALTER TABLE decks DROP COLUMN IF EXISTS sealed_at;
UPDATE content_flags SET moderation_action = 'block_deck' WHERE moderation_action IN ('block_account', 'seal_deck');
ALTER TABLE content_flags DROP CONSTRAINT IF EXISTS content_flags_moderation_action_check;
ALTER TABLE content_flags ADD CONSTRAINT content_flags_moderation_action_check
  CHECK (moderation_action IS NULL OR moderation_action IN ('dismiss', 'warn', 'block_deck', 'delete_deck', 'delete_account'));
DELETE FROM schema_migrations WHERE version = '067_moderation_lock';
COMMIT;
