-- Migratie 050 (2026-12-07): automatische taalcheck van de docentstem.
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- Of een stem een taal verstaanbaar uitspreekt, meten we door hem een
-- testzin te laten uitspreken en die door de herkenner terug te laten
-- schrijven (src/utils/speechCheck.js). Eén rij per geprobeerde manier
-- (stem × taal × schrift × locale); de beste geslaagde is de keuze die de
-- server daarna gebruikt. Geldt voor alle gebruikers.
--
--   lang       taalcode uit DECK_LANGUAGES ("sr")
--   script     'cyrl' of 'latn' als het schrift ertoe doet (Servisch),
--              anders ''
--   locale     de xml:lang die de stem kreeg ("sr-RS")
--   transform  wat er vooraf met de tekst gebeurde ('' of 'sr_cyrillic')
--   score      0..1: overeenkomst tussen testzin en wat gehoord werd
--   ok         score boven de drempel
--
-- Ook: speech_usage.user_id mag leeg zijn. Zo'n check is systeemverbruik,
-- niet van de gebruiker die toevallig als eerste een taal gebruikte.
--
-- Idempotent.

BEGIN;

CREATE TABLE IF NOT EXISTS speech_voice_checks (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  voice       text        NOT NULL,
  lang        text        NOT NULL,
  script      text        NOT NULL DEFAULT '',
  locale      text        NOT NULL,
  transform   text        NOT NULL DEFAULT '',
  stt_locale  text,
  sample      text        NOT NULL,
  heard       text,
  score       real        NOT NULL DEFAULT 0,
  ok          boolean     NOT NULL DEFAULT false,
  error       text,
  checked_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT speech_voice_checks_score CHECK (score >= 0 AND score <= 1),
  CONSTRAINT speech_voice_checks_unique UNIQUE (voice, lang, script, locale, transform)
);

CREATE INDEX IF NOT EXISTS speech_voice_checks_lookup ON speech_voice_checks (voice, lang, script);

GRANT SELECT, INSERT, UPDATE, DELETE ON speech_voice_checks TO goldfish;

ALTER TABLE speech_usage ALTER COLUMN user_id DROP NOT NULL;

INSERT INTO schema_migrations (version)
VALUES ('050_speech_voice_checks')
ON CONFLICT (version) DO NOTHING;

COMMIT;
