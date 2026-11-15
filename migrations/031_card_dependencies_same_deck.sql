-- Migratie 031 (2026-11-14): afhankelijkheden alleen binnen één deck.
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- Besluit Niels (2026-11-14): een kaart kan alleen afhangen van kaarten uit
-- hetzelfde deck (wel van meerdere). 027 stond randen over decks heen toe;
-- die worden hier verwijderd. De kaarten die zo'n voorwaarde verliezen
-- krijgen een nieuwe updated_at, zodat de sync hun kortere depends_on
-- levert. Een trigger houdt het daarna vast, ook als de route het ooit
-- vergeet. Een kaart verandert nooit van deck, dus controleren bij het
-- invoegen volstaat.
--
-- Idempotent: de DELETE vindt bij een tweede run niets meer,
-- CREATE OR REPLACE / DROP TRIGGER IF EXISTS.

BEGIN;

WITH gone AS (
  DELETE FROM card_dependencies cd
  USING cards a, cards b
  WHERE a.id = cd.card_id
    AND b.id = cd.depends_on_card_id
    AND a.deck_id <> b.deck_id
  RETURNING cd.card_id
)
UPDATE cards SET updated_at = NOW()
WHERE id IN (SELECT card_id FROM gone);

CREATE OR REPLACE FUNCTION card_dependencies_same_deck() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT deck_id FROM cards WHERE id = NEW.card_id)
     IS DISTINCT FROM (SELECT deck_id FROM cards WHERE id = NEW.depends_on_card_id) THEN
    RAISE EXCEPTION 'card dependency crosses decks'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS card_dependencies_same_deck ON card_dependencies;
CREATE TRIGGER card_dependencies_same_deck
  BEFORE INSERT OR UPDATE ON card_dependencies
  FOR EACH ROW EXECUTE FUNCTION card_dependencies_same_deck();

INSERT INTO schema_migrations (version)
VALUES ('031_card_dependencies_same_deck')
ON CONFLICT (version) DO NOTHING;

COMMIT;
