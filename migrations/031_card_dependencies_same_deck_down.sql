-- Reverse van 031_card_dependencies_same_deck.sql. De verwijderde randen
-- tussen decks komen niet terug.

BEGIN;

DROP TRIGGER IF EXISTS card_dependencies_same_deck ON card_dependencies;
DROP FUNCTION IF EXISTS card_dependencies_same_deck();

DELETE FROM schema_migrations WHERE version = '031_card_dependencies_same_deck';

COMMIT;
