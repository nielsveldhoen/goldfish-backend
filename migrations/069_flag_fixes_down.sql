-- Terug naar 068 (zet eerst de oude backend terug).
BEGIN;
DROP INDEX IF EXISTS content_flags_fix_idx;
ALTER TABLE content_flags
  DROP COLUMN IF EXISTS fix_accepted_by, DROP COLUMN IF EXISTS fix_accepted_at,
  DROP COLUMN IF EXISTS fix_hash, DROP COLUMN IF EXISTS fix_requested_at;
DELETE FROM schema_migrations WHERE version = '069_flag_fixes';
COMMIT;
