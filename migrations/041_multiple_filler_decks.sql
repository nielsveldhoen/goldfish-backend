-- Migratie 041 (2026-11-21): meerdere opvuldecks per gebruiker.
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- Opvuldecks zijn een eigen categorie: elk eigen deck kan in de
-- deckinstellingen opvuldeck worden (PUT /decks/:id { kind }). Er blijft
-- altijd minstens één opvuldeck met samen minstens 3 kaarten; die regel zit
-- in de routes (src/utils/fillerDecks.js). POST /decks/filler maakt het
-- eerste opvuldeck nog steeds maar één keer (met een advisory lock).
--
-- Idempotent.

BEGIN;

DROP INDEX IF EXISTS decks_one_filler_per_user;

CREATE INDEX IF NOT EXISTS decks_filler_by_user
  ON decks (user_id) WHERE kind = 'filler' AND deleted_at IS NULL;

INSERT INTO schema_migrations (version)
VALUES ('041_multiple_filler_decks')
ON CONFLICT (version) DO NOTHING;

COMMIT;
