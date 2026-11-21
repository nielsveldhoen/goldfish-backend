-- Migratie 040 (2026-11-21): het opvuldeck.
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- Elke gebruiker krijgt één opvuldeck met algemene vragen over het geheugen
-- (inhoud: src/content/fillerDeck.js). De training vraagt die kaarten als er
-- geen echte vraag op een beurt staat. De app vraagt het deck aan met
-- POST /decks/filler (met de taal van de app); de server maakt het één keer.
--
-- decks.kind: 'normal' of 'filler'. Reist mee op de deckrij (d.*) in de sync.
-- Een opvuldeck kan niet verwijderd, gedeeld, openbaar, inactief of
-- alleen-kern worden en hangt niet aan examens of groepen; het houdt minstens
-- 3 kaarten. Die regels zitten in de routes.
--
-- Eén opvuldeck per gebruiker (partial unique index).
--
-- Idempotent.

BEGIN;

ALTER TABLE decks ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'normal';

ALTER TABLE decks DROP CONSTRAINT IF EXISTS decks_kind;
ALTER TABLE decks
  ADD CONSTRAINT decks_kind CHECK (kind IN ('normal', 'filler'));

CREATE UNIQUE INDEX IF NOT EXISTS decks_one_filler_per_user
  ON decks (user_id) WHERE kind = 'filler' AND deleted_at IS NULL;

INSERT INTO schema_migrations (version)
VALUES ('040_filler_deck')
ON CONFLICT (version) DO NOTHING;

COMMIT;
