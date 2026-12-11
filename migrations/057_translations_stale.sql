-- Migratie 057 (2026-12-11): een verouderde vertaling blijft staan.
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- Besluit Niels: past een schrijver de tekst van een kaart aan zonder de
-- vertalingen bij te werken ("Nee"), dan blijven die staan maar krijgen ze
-- "stale": true. Wie in die taal oefent krijgt de kaart nog, met elke keer
-- een waarschuwing; "Bijwerken" vertaalt verouderde kaarten opnieuw.
-- (056 haalde de vertalingen weg.)
--
-- Idempotent.

BEGIN;

CREATE OR REPLACE FUNCTION cards_drop_translations() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.translations IS NOT NULL
     AND NEW.translations IS NOT DISTINCT FROM OLD.translations
     AND (NEW.question IS DISTINCT FROM OLD.question
          OR NEW.answer IS DISTINCT FROM OLD.answer
          OR NEW.answer_check IS DISTINCT FROM OLD.answer_check) THEN
    NEW.translations := (
      SELECT jsonb_object_agg(t.key, t.value || '{"stale": true}'::jsonb)
      FROM jsonb_each(OLD.translations) AS t(key, value)
      WHERE jsonb_typeof(t.value) = 'object'
    );
  END IF;
  RETURN NEW;
END;
$$;

INSERT INTO schema_migrations (version)
VALUES ('057_translations_stale')
ON CONFLICT (version) DO NOTHING;

COMMIT;
