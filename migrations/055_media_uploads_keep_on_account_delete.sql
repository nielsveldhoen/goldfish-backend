-- Migratie 055 (2026-12-11): media_uploads overleeft een verwijderd account.
-- Uitvoeren als: postgres
--
-- Bij een account-purge verdwenen de rijen (ON DELETE CASCADE) en bleven de
-- bestanden zonder rij op schijf staan, onvindbaar voor de opruimer. Nu wordt
-- user_id NULL; sweepUnusedMedia (purgeTombstones) ruimt het bestand op zodra
-- geen kaart het meer gebruikt (een vrijgegeven gedeeld deck houdt het).
--
-- Idempotent.

BEGIN;

ALTER TABLE media_uploads DROP CONSTRAINT IF EXISTS media_uploads_pkey;
ALTER TABLE media_uploads ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE media_uploads DROP CONSTRAINT IF EXISTS media_uploads_user_id_fkey;
ALTER TABLE media_uploads ADD CONSTRAINT media_uploads_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'media_uploads_user_media_key') THEN
    ALTER TABLE media_uploads ADD CONSTRAINT media_uploads_user_media_key UNIQUE (user_id, media_id);
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS media_uploads_media_id_idx ON media_uploads (media_id);

INSERT INTO schema_migrations (version)
VALUES ('055_media_uploads_keep_on_account_delete')
ON CONFLICT (version) DO NOTHING;

COMMIT;
