BEGIN;
-- Geparkeerde deelrijen eerst terugzetten, anders blijven ze ingetrokken.
DROP TRIGGER IF EXISTS deck_shares_park_blocked ON deck_shares;
DROP FUNCTION IF EXISTS deck_shares_park_blocked();
UPDATE deck_shares SET revoked_at = NULL, updated_at = now() WHERE blocked;
DROP TABLE IF EXISTS deck_blocks;
ALTER TABLE deck_shares DROP COLUMN IF EXISTS blocked;
ALTER TABLE decks DROP COLUMN IF EXISTS blocked_at;
UPDATE content_flags SET moderation_action = 'warn' WHERE moderation_action IN ('block_deck', 'delete_deck');
ALTER TABLE content_flags DROP CONSTRAINT IF EXISTS content_flags_moderation_action_check;
ALTER TABLE content_flags ADD CONSTRAINT content_flags_moderation_action_check
  CHECK (moderation_action IS NULL OR moderation_action IN ('dismiss', 'warn', 'delete_account'));
DELETE FROM schema_migrations WHERE version = '066_deck_blocks';
COMMIT;
