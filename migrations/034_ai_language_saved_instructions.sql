-- Migratie 034 (2026-11-14): taal van AI-uitvoer en bewaarde instructies.
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- deck_knowledge.language: de taal waarin AI over dit deck schrijft
-- (inzichtvragen, beoordeling, antwoordcontrole, nieuwe kaarten), zoals de
-- bewerker hem koos. NULL = niet gekozen: de server herkent de taal dan uit
-- de kennistekst of de kaarten (niets opgeslagen) en valt terug op de
-- app-taal. Zie src/ai/language.js.
--
-- insight_sessions.language: de taal waarin de vragen van deze sessie
-- gemaakt zijn, zodat het beoordelen dezelfde taal aanhoudt.
--
-- ai_saved_instructions: instructies die de gebruiker zelf bewaarde om bij
-- een volgende opdracht met één tik terug te zetten. Alleen op verzoek van
-- de gebruiker (knop "bewaren"), nooit automatisch.
--
-- Idempotent.

BEGIN;

ALTER TABLE deck_knowledge
  ADD COLUMN IF NOT EXISTS language text;
ALTER TABLE deck_knowledge
  DROP CONSTRAINT IF EXISTS deck_knowledge_language;
ALTER TABLE deck_knowledge
  ADD CONSTRAINT deck_knowledge_language
  CHECK (language IS NULL OR language IN ('nl', 'en', 'de', 'fr', 'es'));

ALTER TABLE insight_sessions
  ADD COLUMN IF NOT EXISTS language text;
-- ai_jobs.language: de taal van de app bij het starten, als terugval voor
-- nieuwe kaarten in een deck zonder gekozen of herkenbare taal.
ALTER TABLE ai_jobs
  ADD COLUMN IF NOT EXISTS language text;

CREATE TABLE IF NOT EXISTS ai_saved_instructions (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- Voor welk soort opdracht: inzichtvragen, kaarten maken of aanpassen.
  purpose     text        NOT NULL,
  text        text        NOT NULL,
  -- De decks waarbij hij hoort; leeg = bij elk deck.
  deck_ids    uuid[]      NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT NOW(),
  updated_at  timestamptz NOT NULL DEFAULT NOW(),
  CONSTRAINT ai_saved_instructions_purpose CHECK (purpose IN ('insight', 'generate', 'edit')),
  CONSTRAINT ai_saved_instructions_unique UNIQUE (user_id, purpose, text)
);
CREATE INDEX IF NOT EXISTS ai_saved_instructions_user_idx
  ON ai_saved_instructions (user_id, purpose, updated_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON ai_saved_instructions TO goldfish;

INSERT INTO schema_migrations (version)
VALUES ('034_ai_language_saved_instructions')
ON CONFLICT (version) DO NOTHING;

COMMIT;
