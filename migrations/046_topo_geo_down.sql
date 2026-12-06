-- Reverse van 046_topo_geo.sql: de kaartvormen van topodecks gaan verloren
-- (de kaarten zelf blijven, als gewone tekstkaarten).
BEGIN;
ALTER TABLE cards DROP COLUMN IF EXISTS geo;
ALTER TABLE decks DROP COLUMN IF EXISTS map;
DELETE FROM schema_migrations WHERE version = '046_topo_geo';
COMMIT;
