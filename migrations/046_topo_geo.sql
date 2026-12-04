-- Migratie 046 (2026-12-04): topografie-kaarten (TOPOGRAFIE_PLAN.md).
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- cards.geo: de vorm die de kaart op een kaart zonder tekst laat zien, als
-- GeoJSON-geometrie plus de vraagvorm:
--   { "type": "Point"|"LineString"|"MultiLineString"|"Polygon"|"MultiPolygon",
--     "coordinates": [...],          -- lon/lat, 5 decimalen
--     "mode": "name"|"locate",       -- benoemen of aanwijzen ("tik aan waar")
--     "osm": "r47554", "wd": "Q775" } -- herkomst (optioneel)
-- decks.map: het kaartbeeld van het deck:
--   { "bbox": [w, s, e, n], "outline": <geometrie>, "base": {"admin4": bool, ...} }
-- NULL = gewone kaart / gewoon deck. Beide gaan mee in de sync (c.*, d.*).
-- Kaartdata © OpenStreetMap-bijdragers, ODbL (zie plan §7).
--
-- Idempotent.

BEGIN;

ALTER TABLE cards ADD COLUMN IF NOT EXISTS geo jsonb;
ALTER TABLE decks ADD COLUMN IF NOT EXISTS map jsonb;

INSERT INTO schema_migrations (version)
VALUES ('046_topo_geo')
ON CONFLICT (version) DO NOTHING;

COMMIT;
