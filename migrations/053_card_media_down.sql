-- Terugdraaien van 053: media-kolom weg (de bestanden in MEDIA_DIR blijven staan).
BEGIN;
ALTER TABLE cards DROP COLUMN IF EXISTS media;
DELETE FROM schema_migrations WHERE version = '053_card_media';
COMMIT;
