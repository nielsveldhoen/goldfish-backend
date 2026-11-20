-- Migratie 038 (2026-11-18): blokken binnen een deck (AI_PLAN.md §1b).
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- Een deck wordt opgedeeld in blokken (bijv. geologische tijd: eonen → era's
-- → perioden → …). Blokken kunnen van andere blokken uit hetzelfde deck
-- afhangen (graaf zonder cycli). De nieuwe kaarten van een blok komen pas in
-- een sessie als elk blok waar het van afhangt "gekend" is; die poort zit in
-- de client (session_cards.dart).
--
-- decks.blocks: de definitie als JSON-lijst, in weergavevolgorde:
--   [{ "id": uuid, "name": text, "depends_on": [uuid, …] }, …]
-- Laag-cardinaal en altijd als geheel vervangen (PUT /decks/:id/blocks), dus
-- geen eigen tabel met tombstones: hij reist mee op de deckrij (d.*) in de
-- sync. Validatie (namen, verwijzingen, geen cycli) zit in de route.
--
-- cards.block_id: in welk blok een kaart zit (NULL = los, geen poort). Reist
-- mee op de kaartrij (c.*). Geen FK: het blok leeft in de JSON; een kaart
-- waarvan het blok verdwijnt wordt door de route op NULL gezet, en de client
-- behandelt een onbekend blok als los.
--
-- Kaartafhankelijkheden bepalen voortaan alleen de volgorde binnen een sessie
-- en mogen alleen binnen één blok liggen (besluit Niels 2026-11-18). De
-- trigger uit 031 controleert nu ook het blok. Er bestaan nog geen blokken,
-- dus geen bestaande rand valt erbuiten.
--
-- Idempotent.

BEGIN;

ALTER TABLE decks ADD COLUMN IF NOT EXISTS blocks jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE decks DROP CONSTRAINT IF EXISTS decks_blocks_array;
ALTER TABLE decks
  ADD CONSTRAINT decks_blocks_array CHECK (jsonb_typeof(blocks) = 'array');

ALTER TABLE cards ADD COLUMN IF NOT EXISTS block_id uuid;

CREATE INDEX IF NOT EXISTS cards_deck_block_idx
  ON cards (deck_id, block_id) WHERE block_id IS NOT NULL AND deleted_at IS NULL;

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
VALUES ('038_deck_blocks')
ON CONFLICT (version) DO NOTHING;

COMMIT;
