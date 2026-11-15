-- Reverse van 036_deck_language.sql. Zet de gekozen taal terug in
-- deck_knowledge.language (voor zover er een kennistekst-rij is) en gooit de
-- kolom weg.
BEGIN;
UPDATE deck_knowledge k SET language = d.language
FROM decks d WHERE d.id = k.deck_id AND d.language IS NOT NULL;
ALTER TABLE decks DROP CONSTRAINT IF EXISTS decks_language;
ALTER TABLE decks DROP COLUMN IF EXISTS language;
DELETE FROM schema_migrations WHERE version = '036_deck_language';
COMMIT;
