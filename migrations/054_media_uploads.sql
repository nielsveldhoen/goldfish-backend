-- Migratie 054 (2026-12-11): eigen foto's en geluid op kaarten.
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- media_uploads: wie welk bestand (MEDIA_DIR/<media_id>.<ext>) heeft
-- geüpload, en hoe groot het is. Twee doelen:
--   * opslaglimiet per account (gratis 10 MB, Pro 1 GB): telt de bestanden
--     die nog op een kaart staan, plus wat in het laatste etmaal geüpload is
--     (nog niet aan een kaart gehangen);
--   * een kaart mag alleen media krijgen die de schrijver zelf geüpload heeft
--     (of die er al op stond), zodat niemand andermans hash "leent".
-- Hetzelfde bestand van twee gebruikers = twee rijen, één bestand op schijf.
--
-- Idempotent.

BEGIN;

CREATE TABLE IF NOT EXISTS media_uploads (
  user_id    uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  media_id   text        NOT NULL CHECK (media_id ~ '^[0-9a-f]{64}$'),
  ext        text        NOT NULL CHECK (ext IN ('jpg', 'webp', 'm4a')),
  kind       text        NOT NULL CHECK (kind IN ('image', 'audio')),
  bytes      integer     NOT NULL CHECK (bytes > 0),
  w          integer,
  h          integer,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, media_id)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON media_uploads TO goldfish;

INSERT INTO schema_migrations (version)
VALUES ('054_media_uploads')
ON CONFLICT (version) DO NOTHING;

COMMIT;
