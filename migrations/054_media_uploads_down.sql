-- Terugdraaien van 054 (de bestanden in MEDIA_DIR blijven staan).
BEGIN;
DROP TABLE IF EXISTS media_uploads;
DELETE FROM schema_migrations WHERE version = '054_media_uploads';
COMMIT;
