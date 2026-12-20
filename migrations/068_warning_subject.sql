-- 068: een waarschuwing onthoudt over welk deck en welke kaart hij gaat, zodat
-- de app er een link bij kan zetten (besluit Niels 2026-12-19). Titel en vraag
-- blijven als tekst staan: die kloppen nog als het deck later verdwijnt.
--
-- Vereist 065. Opnieuw draaibaar. Eerst deze migratie, dan pas de backend.

BEGIN;

ALTER TABLE user_warnings
  ADD COLUMN IF NOT EXISTS deck_id uuid REFERENCES decks(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS card_id uuid REFERENCES cards(id) ON DELETE SET NULL;

-- Bestaande waarschuwingen: via de melding waar hij bij hoorde.
UPDATE user_warnings w SET deck_id = f.deck_id, card_id = f.card_id
  FROM content_flags f
 WHERE f.id = w.flag_id AND w.deck_id IS NULL;

-- Vanuit de deckweergave (geen flag_id): de meldingen die in dezelfde
-- transactie gesloten zijn hebben exact hetzelfde tijdstip.
UPDATE user_warnings w SET deck_id = f.deck_id
  FROM content_flags f JOIN decks d ON d.id = f.deck_id
 WHERE w.deck_id IS NULL AND w.flag_id IS NULL
   AND f.moderation_action = 'warn' AND f.handled_at = w.created_at
   AND f.handled_by = w.moderator_id AND d.user_id = w.user_id;

INSERT INTO schema_migrations (version) VALUES ('068_warning_subject') ON CONFLICT DO NOTHING;

COMMIT;
