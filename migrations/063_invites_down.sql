-- Terugdraaien van 063. Uitgedeelde decks (deck_shares) blijven staan.
BEGIN;
DROP TABLE IF EXISTS invite_claims;
DROP TABLE IF EXISTS invite_decks;
DROP TABLE IF EXISTS invites;
DELETE FROM schema_migrations WHERE version = '063_invites';
COMMIT;
