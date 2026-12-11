BEGIN;
DELETE FROM media_uploads WHERE user_id IS NULL;
ALTER TABLE media_uploads DROP CONSTRAINT IF EXISTS media_uploads_user_media_key;
ALTER TABLE media_uploads DROP CONSTRAINT IF EXISTS media_uploads_user_id_fkey;
ALTER TABLE media_uploads ALTER COLUMN user_id SET NOT NULL;
ALTER TABLE media_uploads ADD CONSTRAINT media_uploads_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE media_uploads ADD PRIMARY KEY (user_id, media_id);
DROP INDEX IF EXISTS media_uploads_media_id_idx;
DELETE FROM schema_migrations WHERE version = '055_media_uploads_keep_on_account_delete';
COMMIT;
