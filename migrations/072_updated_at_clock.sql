-- Migratie 072 (2026-12-25): updated_at is het moment van schrijven, niet het
-- begin van de transactie.
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- set_updated_at() gebruikte NOW(), en dat is in Postgres het begin van de
-- transactie. Moest een wijziging daarna op een ander wachten (rij of deck
-- bezet, trage database), dan kreeg ze een tijdstip van vóór dat wachten. Duurde
-- dat langer dan het overlap-venster van de sync (5 s), dan lag het vóór de
-- cursor van een apparaat dat intussen synchroniseerde en kwam de wijziging daar
-- nooit aan. Ook kon van twee wijzigingen aan dezelfde rij de laatste het
-- oudste tijdstip krijgen.
--
-- Vanaf nu clock_timestamp(): de rij is dan al van ons, dus per rij lopen de
-- tijdstippen altijd op. Rijen uit één transactie krijgen niet meer exact
-- hetzelfde tijdstip; de backend van 25-12-2026 rekent daarmee (ruimere
-- server_time in ws.js, meldingen in deckModeration.js).
--
-- Geldt voor elke tabel met deze trigger. Raakt geen rijen aan, geen slot op
-- tabellen, werkt direct. Liefst na die backend.
--
-- Idempotent. Reverse: 072_updated_at_clock_down.sql

BEGIN;

CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at = clock_timestamp();
  RETURN NEW;
END;
$$;

INSERT INTO schema_migrations (version)
VALUES ('072_updated_at_clock')
ON CONFLICT (version) DO NOTHING;

COMMIT;
