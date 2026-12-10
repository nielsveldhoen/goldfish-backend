-- Migratie 049 (2026-12-07): verbruik van cloudspraak (Azure) per gebruiker.
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- Eén rij per verzoek aan de spraakdienst (voorlezen of herkennen), ook als
-- het mislukt. Dit is de bron voor het verbruiksoverzicht en straks voor de
-- limieten per gebruiker (PRO_FEATURES_PLAN.md, "Kostenafbakening spraak"):
--
--   status 'reserved'  vóór de call geboekt (met een schatting); telt mee.
--                      Wordt hij nooit afgerekend (crash), dan blijft hij
--                      meetellen: liever te hoog dan te laag.
--   status 'settled'   afgerekend met wat de server zelf gemeten heeft.
--   status 'failed'    de dienst leverde niets; kost 0.
--
-- chars          tekens die naar de stem gingen (de hele SSML, ruim geteld).
-- audio_seconds  seconden audio naar de herkenner, naar boven afgerond (zo
--                rekent Azure ook).
-- cost_usd       wat het volgens src/config/speechPricing.js kost of zou
--                kosten (ook op de gratis tier, zodat we het weten).
-- source         waar het vandaan kwam: 'lab' (spraak-testlab), later
--                'review' enz.
--
-- Idempotent: CREATE TABLE/INDEX IF NOT EXISTS, GRANT is idempotent.

BEGIN;

CREATE TABLE IF NOT EXISTS speech_usage (
  id            uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid          NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind          text          NOT NULL,
  provider      text          NOT NULL,
  source        text          NOT NULL,
  voice         text,
  card_id       uuid          REFERENCES cards(id) ON DELETE SET NULL,
  chars         integer       NOT NULL DEFAULT 0,
  audio_seconds integer       NOT NULL DEFAULT 0,
  cost_usd      numeric(12,6) NOT NULL DEFAULT 0,
  status        text          NOT NULL DEFAULT 'reserved',
  error_code    text,
  latency_ms    integer,
  created_at    timestamptz   NOT NULL DEFAULT now(),
  settled_at    timestamptz,
  CONSTRAINT speech_usage_kind   CHECK (kind IN ('tts', 'stt')),
  CONSTRAINT speech_usage_status CHECK (status IN ('reserved', 'settled', 'failed')),
  CONSTRAINT speech_usage_units  CHECK (chars >= 0 AND audio_seconds >= 0 AND cost_usd >= 0)
);

CREATE INDEX IF NOT EXISTS speech_usage_user_idx ON speech_usage (user_id, created_at);
CREATE INDEX IF NOT EXISTS speech_usage_created_idx ON speech_usage (created_at);

GRANT SELECT, INSERT, UPDATE, DELETE ON speech_usage TO goldfish;

INSERT INTO schema_migrations (version)
VALUES ('049_speech_usage')
ON CONFLICT (version) DO NOTHING;

COMMIT;
