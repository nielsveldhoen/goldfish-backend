-- Terugdraaien van 072_updated_at_clock.sql. Uitvoeren als: postgres
BEGIN;
CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;
DELETE FROM schema_migrations WHERE version = '072_updated_at_clock';
COMMIT;
