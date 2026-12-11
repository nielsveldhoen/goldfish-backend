-- Terugdraaien van 057: weer weghalen in plaats van markeren.
BEGIN;
CREATE OR REPLACE FUNCTION cards_drop_translations() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.translations IS NOT NULL
     AND NEW.translations IS NOT DISTINCT FROM OLD.translations
     AND (NEW.question IS DISTINCT FROM OLD.question
          OR NEW.answer IS DISTINCT FROM OLD.answer
          OR NEW.answer_check IS DISTINCT FROM OLD.answer_check) THEN
    NEW.translations := NULL;
  END IF;
  RETURN NEW;
END;
$$;
DELETE FROM schema_migrations WHERE version = '057_translations_stale';
COMMIT;
