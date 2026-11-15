-- Migratie 033 (2026-11-14): instructies voor inzichtvragen.
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- deck_knowledge.insight_instructions: vaste aanwijzingen van de bewerker
-- voor hoe inzichtvragen over dit deck gemaakt en beoordeeld worden
-- ("gebruik bij Servisch het cyrillisch, vraag nooit om een cyrillisch
-- antwoord"). Kan bestaan zonder kennistekst: dan is content leeg.
--
-- insight_sessions.instructions: de instructies zoals ze naar het model
-- gingen (die van de decks plus wat de gebruiker voor deze sessie
-- toevoegde). Bewaard zodat het beoordelen later dezelfde regels volgt.
--
-- Idempotent: ADD COLUMN IF NOT EXISTS.

BEGIN;

ALTER TABLE deck_knowledge
  ADD COLUMN IF NOT EXISTS insight_instructions text NOT NULL DEFAULT '';
ALTER TABLE insight_sessions
  ADD COLUMN IF NOT EXISTS instructions text NOT NULL DEFAULT '';

INSERT INTO schema_migrations (version)
VALUES ('033_insight_instructions')
ON CONFLICT (version) DO NOTHING;

COMMIT;
