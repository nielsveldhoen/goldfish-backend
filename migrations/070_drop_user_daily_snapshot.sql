-- 070: de tabel user_daily_snapshot verdwijnt (TODO 108, akkoord Niels).
-- Sinds 07-07-2026 stuurt de app geen dagtotalen meer mee met POST
-- /stats/update: hij rekent ze uit deck_stats.
--
-- LET OP, andersom dan anders: eerst de nieuwe backend live, dan pas deze
-- migratie. De oude backend leest de tabel bij elke GET /stats/changes; de
-- nieuwe werkt met en zonder de tabel.
--
-- Alle rijen gaan weg; 070_..._down.sql zet alleen een lege tabel terug.
-- Index, trigger en rechten verdwijnen mee met de tabel. De functie
-- set_updated_at() blijft: andere tabellen gebruiken hem ook.
-- Opnieuw draaibaar.

BEGIN;

DROP TABLE IF EXISTS user_daily_snapshot;

INSERT INTO schema_migrations (version) VALUES ('070_drop_user_daily_snapshot') ON CONFLICT DO NOTHING;

COMMIT;
