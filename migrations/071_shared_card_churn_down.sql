-- Terugdraaien van 071_shared_card_churn.sql. Uitvoeren als: postgres
-- Wat er al geteld is blijft staan.
BEGIN;
DROP TRIGGER IF EXISTS deck_shares_count_cards ON deck_shares;
DROP TRIGGER IF EXISTS cards_stats_insert ON cards;
DROP TRIGGER IF EXISTS cards_stats_update ON cards;
DROP FUNCTION IF EXISTS deck_shares_count_cards();
DROP FUNCTION IF EXISTS cards_stats_on_insert();
DROP FUNCTION IF EXISTS cards_stats_on_update();
DROP FUNCTION IF EXISTS cards_count_churn(jsonb);
DROP FUNCTION IF EXISTS deck_stats_add_churn(jsonb);
DELETE FROM schema_migrations WHERE version = '071_shared_card_churn';
COMMIT;
