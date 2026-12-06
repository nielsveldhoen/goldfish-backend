-- Migratie 047 (2026-12-05): parameterblok van SRS v5 per gebruiker.
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- HOURLY_SRS_V5_PLAN.md, B6: de fit draait in de app; de server bewaart alleen
-- het parameterblok (JSON, opgebouwd door de app: parameters, versie,
-- laatste controle, startwaarden van de trapmethode) en geeft het aan de
-- andere apparaten. Eén waarheid: een nieuw blok wordt alleen aangenomen met
-- een hogere versie, of bij dezelfde versie met een recentere controle
-- (src/routes/srs.js). `version` en `checked_at` staan daarom los naast het
-- blok, zodat die vergelijking in één UPDATE kan.
--
-- Nummer 047, niet 046: 046 is in gebruik op de topografie-tak.
--
-- Idempotent.

BEGIN;

CREATE TABLE IF NOT EXISTS user_srs_params (
  user_id    uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  version    integer NOT NULL CHECK (version >= 0),
  checked_at timestamptz,
  block      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE, DELETE ON user_srs_params TO goldfish;

INSERT INTO schema_migrations (version)
VALUES ('047_srs_params')
ON CONFLICT (version) DO NOTHING;

COMMIT;
