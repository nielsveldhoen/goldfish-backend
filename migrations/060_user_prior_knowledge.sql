-- Migratie 060 (2026-12-13): voorkennis per gebruiker.
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- Besluit Niels: een algemene lijst met wat je al weet buiten je decks
-- ("Engels A1", "geologische tijdschalen"). Inzichtvragen bouwen erop voort
-- als het past (src/routes/insight.js); los van elk deck.
--
-- Idempotent.

BEGIN;

CREATE TABLE IF NOT EXISTS user_prior_knowledge (
  user_id    uuid        PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  items      text[]      NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT NOW()
);

GRANT SELECT, INSERT, UPDATE, DELETE ON user_prior_knowledge TO goldfish;

INSERT INTO schema_migrations (version)
VALUES ('060_user_prior_knowledge')
ON CONFLICT (version) DO NOTHING;

COMMIT;
