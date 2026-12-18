-- Migratie 059 (2026-12-11): eigen tags voor geleende decks.
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- Besluit Niels: wie een deck van een ander heeft (uitnodiging, volgen,
-- groep) bepaalt zijn eigen tags. Bij het krijgen van het deck worden de tags
-- van het deck één keer overgenomen — in de gekozen vertaling als die tags
-- heeft (decks.translations->taal->'tags'). Past de eigenaar later zijn tags
-- aan, dan verandert er bij de ontvanger niets meer.
--
-- De tags staan per gebruiker per deck in deck_language_choice (waar de
-- taalkeuze al staat); NULL = nog geen momentopname. tags_edited = de
-- gebruiker koos ze zelf: een andere taal kiezen vervangt ze dan niet.
--
-- Idempotent.

BEGIN;

ALTER TABLE deck_language_choice ADD COLUMN IF NOT EXISTS tags text[];
ALTER TABLE deck_language_choice ADD COLUMN IF NOT EXISTS tags_edited boolean NOT NULL DEFAULT false;

-- De tags van [deck] zoals ze in [lang] luiden: de vertaalde als die er zijn,
-- anders die van het deck zelf.
CREATE OR REPLACE FUNCTION deck_tags_in(deck decks, lang text) RETURNS text[]
  LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN lang IS NOT NULL AND jsonb_typeof(deck.translations->lang->'tags') = 'array'
      THEN ARRAY(SELECT jsonb_array_elements_text(deck.translations->lang->'tags'))
    ELSE COALESCE(deck.tags, '{}')
  END
$$;

-- Wordt een deelrij actief (nieuw, geaccepteerd of opnieuw gedeeld) en heeft
-- de ontvanger nog geen eigen tags: momentopname.
CREATE OR REPLACE FUNCTION deck_shares_snapshot_tags() RETURNS trigger
  LANGUAGE plpgsql AS $$
DECLARE
  lang text;
BEGIN
  IF NEW.revoked_at IS NOT NULL OR NEW.accepted_at IS NULL THEN
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM deck_language_choice
             WHERE user_id = NEW.recipient_id AND deck_id = NEW.deck_id AND tags IS NOT NULL) THEN
    RETURN NEW;
  END IF;
  SELECT language INTO lang FROM deck_language_choice
   WHERE user_id = NEW.recipient_id AND deck_id = NEW.deck_id;
  INSERT INTO deck_language_choice (user_id, deck_id, language, tags)
  SELECT NEW.recipient_id, d.id, NULL, deck_tags_in(d, lang)
    FROM decks d WHERE d.id = NEW.deck_id
  ON CONFLICT (user_id, deck_id) DO UPDATE SET tags = EXCLUDED.tags, updated_at = NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS deck_shares_snapshot_tags ON deck_shares;
CREATE TRIGGER deck_shares_snapshot_tags
  AFTER INSERT OR UPDATE OF revoked_at, accepted_at ON deck_shares
  FOR EACH ROW EXECUTE FUNCTION deck_shares_snapshot_tags();

-- Bestaande ontvangers: nu één keer de tags overnemen.
INSERT INTO deck_language_choice (user_id, deck_id, language, tags)
SELECT DISTINCT s.recipient_id, d.id, NULL::text, deck_tags_in(d, NULL)
  FROM deck_shares s JOIN decks d ON d.id = s.deck_id
 WHERE s.revoked_at IS NULL AND s.accepted_at IS NOT NULL
ON CONFLICT (user_id, deck_id) DO NOTHING;
UPDATE deck_language_choice ch
   SET tags = deck_tags_in(d, ch.language)
  FROM decks d
 WHERE d.id = ch.deck_id AND ch.tags IS NULL AND d.user_id IS DISTINCT FROM ch.user_id;

INSERT INTO schema_migrations (version)
VALUES ('059_deck_own_tags')
ON CONFLICT (version) DO NOTHING;

COMMIT;
