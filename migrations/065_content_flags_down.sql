-- Terugdraaien van 065.
BEGIN;
DROP TABLE IF EXISTS user_warnings;
DROP TABLE IF EXISTS content_flags;
ALTER TABLE users DROP COLUMN IF EXISTS banned_at;
ALTER TABLE users DROP COLUMN IF EXISTS is_moderator;
DELETE FROM schema_migrations WHERE version = '065_content_flags';
COMMIT;
