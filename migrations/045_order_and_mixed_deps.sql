-- Migratie 045 (2026-11-30): eigen volgorde, geneste blokken en gemengde
-- afhankelijkheden (ORDER_PLAN.md).
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- cards.sort_key: plek van de kaart binnen zijn blok (of de wortel), als
-- fractionele sleutel (alfabet 0-9A-Za-z, eindigt nooit op '0'). NULL = geen
-- eigen plek: de kaart staat dan in de "staart", op aanmaakdatum. Geen
-- DEFAULT, dus geen herschrijving en 0 bytes voor bestaande kaarten. COLLATE
-- "C": bytevolgorde, net als String.compareTo in de client.
--
-- card_block_dependencies: een kaart die op een blok wacht (kaart → blok).
-- Geen FK naar het blok: dat leeft in decks.blocks. Het omgekeerde (blok →
-- kaart) staat als depends_on_cards in de blok-JSON.
--
-- Een afhankelijkheid ligt altijd tussen broers en zussen: items met
-- dezelfde plek. De wortel (block_id NULL) is ook een plek (besluit Niels
-- 2026-11-30), dus de trigger uit 038/039 laat NULL = NULL nu toe.
--
-- Idempotent.

BEGIN;

ALTER TABLE cards ADD COLUMN IF NOT EXISTS sort_key text COLLATE "C";

ALTER TABLE cards DROP CONSTRAINT IF EXISTS cards_sort_key_format;
ALTER TABLE cards ADD CONSTRAINT cards_sort_key_format
  CHECK (sort_key IS NULL OR sort_key ~ '^[0-9A-Za-z]{0,63}[1-9A-Za-z]$');

CREATE TABLE IF NOT EXISTS card_block_dependencies (
  card_id             uuid        NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  depends_on_block_id uuid        NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (card_id, depends_on_block_id)
);

CREATE INDEX IF NOT EXISTS card_block_dependencies_block_idx
  ON card_block_dependencies (depends_on_block_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON card_block_dependencies TO goldfish;

CREATE OR REPLACE FUNCTION card_dependencies_same_deck() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  a cards%ROWTYPE;
  b cards%ROWTYPE;
BEGIN
  SELECT * INTO a FROM cards WHERE id = NEW.card_id;
  SELECT * INTO b FROM cards WHERE id = NEW.depends_on_card_id;
  IF a.deck_id IS DISTINCT FROM b.deck_id THEN
    RAISE EXCEPTION 'card dependency crosses decks'
      USING ERRCODE = 'check_violation';
  END IF;
  IF a.block_id IS DISTINCT FROM b.block_id THEN
    RAISE EXCEPTION 'card dependency crosses blocks'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

INSERT INTO schema_migrations (version)
VALUES ('045_order_and_mixed_deps')
ON CONFLICT (version) DO NOTHING;

COMMIT;
