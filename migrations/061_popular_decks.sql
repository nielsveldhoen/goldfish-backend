-- Migratie 061 (2026-12-14): wekelijkse ranglijst "meest gevolgd" voor de
-- publieke bibliotheek.
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- Besluit Niels: zonder zoekterm toont de bibliotheek de (max. 50) meest
-- gevolgde publieke decks, zodat er altijd iets te zien is. De lijst wordt
-- 1x per week vernieuwd: GET /decks/public/popular rekent hem opnieuw uit
-- als de laatste berekening ouder is dan 7 dagen (src/routes/shares.js).
-- De tabel is een globale momentopname; filters per gebruiker (eigen decks,
-- goldfish-decks voor niet-beheerders, inmiddels verwijderd) gebeuren bij
-- het lezen.
--
-- Idempotent.

BEGIN;

CREATE TABLE IF NOT EXISTS popular_decks (
  rank           int         PRIMARY KEY,
  deck_id        uuid        NOT NULL REFERENCES decks(id) ON DELETE CASCADE,
  follower_count int         NOT NULL,
  computed_at    timestamptz NOT NULL DEFAULT NOW()
);

GRANT SELECT, INSERT, DELETE ON popular_decks TO goldfish;

INSERT INTO schema_migrations (version)
VALUES ('061_popular_decks')
ON CONFLICT (version) DO NOTHING;

COMMIT;
