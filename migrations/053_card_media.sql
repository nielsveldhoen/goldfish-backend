-- Migratie 053 (2026-12-10): foto's en geluid op kaarten (WIKIDATA_DECKS_PLAN.md, Deel A).
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- cards.media: wat er bij de vraag en bij het antwoord getoond/afgespeeld wordt:
--   { "question": [ <item>, … ], "answer": [ <item>, … ] }
--   <item> = { "id": "<sha256 van het bestand>", "ext": "webp"|"m4a",
--              "kind": "image"|"audio", "w": 800, "h": 600,       -- alleen image
--              "autoplay": true,                                     -- alleen audio
--              "credit": { "author": "…", "license": "CC BY-SA 4.0",
--                          "source": "https://commons.wikimedia.org/wiki/File:…" } }
-- Het bestand zelf staat op schijf (MEDIA_DIR) en wordt geserveerd op
-- /media/<id>.<ext> — de naam is de hash, dus nooit verouderd.
-- NULL = geen media. Gaat mee in de sync (c.*). Voorlopig zet alleen het
-- generatorscript (scripts/decks/) media; er is geen upload-route.
--
-- Idempotent.

BEGIN;

ALTER TABLE cards ADD COLUMN IF NOT EXISTS media jsonb;

INSERT INTO schema_migrations (version)
VALUES ('053_card_media')
ON CONFLICT (version) DO NOTHING;

COMMIT;
