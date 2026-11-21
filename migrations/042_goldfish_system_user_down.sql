-- Reverse van 042_goldfish_system_user.sql. Verwijdert de systeemgebruiker
-- met zijn opvuldecks, hun kaarten, shares en voortgang. Alleen draaien
-- nadat de backend is teruggezet naar een versie zonder gedeeld opvuldeck.

BEGIN;

DELETE FROM user_card_progress
WHERE card_id IN (SELECT c.id FROM cards c JOIN decks d ON d.id = c.deck_id
                  WHERE d.user_id = '00000000-0000-4000-8000-00000000f15e');
DELETE FROM deck_shares WHERE owner_id = '00000000-0000-4000-8000-00000000f15e';
DELETE FROM cards WHERE deck_id IN
  (SELECT id FROM decks WHERE user_id = '00000000-0000-4000-8000-00000000f15e');
DELETE FROM decks WHERE user_id = '00000000-0000-4000-8000-00000000f15e';
DELETE FROM users WHERE id = '00000000-0000-4000-8000-00000000f15e';

DELETE FROM schema_migrations WHERE version = '042_goldfish_system_user';

COMMIT;
