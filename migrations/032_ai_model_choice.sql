-- Migratie 032 (2026-11-14): model kiezen per AI-opdracht.
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- Een gebruiker kan per job en per inzichtsessie een model kiezen uit de
-- lijst in src/config/ai.js (modelChoices). NULL = de standaard per doel,
-- zoals vóór deze migratie. De sessie bewaart de keuze, zodat ook het
-- beoordelen van een antwoord later met dat model gaat.
--
-- Idempotent: ADD COLUMN IF NOT EXISTS.

BEGIN;

ALTER TABLE ai_jobs ADD COLUMN IF NOT EXISTS model text;
ALTER TABLE insight_sessions ADD COLUMN IF NOT EXISTS model text;

INSERT INTO schema_migrations (version)
VALUES ('032_ai_model_choice')
ON CONFLICT (version) DO NOTHING;

COMMIT;
