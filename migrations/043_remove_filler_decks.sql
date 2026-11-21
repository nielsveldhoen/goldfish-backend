-- Migratie 043 (2026-11-21): het opvuldeck verdwijnt weer (migraties 040–042).
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- De training vult lege beurten voortaan met klare kaarten uit de sessie zelf
-- (en later met puzzels), niet meer met opvuldecks. Deze migratie:
--   1. verwijdert de gedeelde standaard-opvuldecks van de systeemgebruiker
--      "goldfish" (soft delete, zoals DELETE /decks/:id, en de shares
--      ingetrokken), zodat de apps ze bij de volgende sync kwijtraken;
--   2. verwijdert de automatische kopieën van het standaard-opvuldeck die
--      gebruikers kregen vóór 042 (kind 'filler' met een standaardtitel);
--   3. maakt alle andere opvuldecks weer gewone decks (die waren van de
--      gebruiker zelf);
--   4. haalt decks.kind en de indexen weg.
-- De systeemgebruiker blijft bestaan (zijn rij houdt de soft-deleted decks
-- bij elkaar); hij kan niet inloggen. Zijn rij in schema_migrations (042)
-- gaat wel weg, net als die van 040 en 041: die bestanden zijn er niet meer.
--
-- Idempotent: draait ook als 040–042 nooit zijn toegepast.

BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_name = 'decks' AND column_name = 'kind') THEN
    CREATE TEMP TABLE filler_gone ON COMMIT DROP AS
      SELECT id FROM decks
      WHERE kind = 'filler' AND deleted_at IS NULL
        AND (user_id = '00000000-0000-4000-8000-00000000f15e'
             OR title IN ('Opvulvragen: zo werkt je geheugen',
                          'Filler questions: how your memory works',
                          'Füllfragen: so funktioniert dein Gedächtnis',
                          'Questions de remplissage : comment fonctionne ta mémoire',
                          'Preguntas de relleno: cómo funciona tu memoria'));

    UPDATE deck_shares SET revoked_at = now()
    WHERE revoked_at IS NULL AND deck_id IN (SELECT id FROM filler_gone);

    UPDATE user_card_progress SET deleted_at = now()
    WHERE deleted_at IS NULL
      AND card_id IN (SELECT id FROM cards WHERE deck_id IN (SELECT id FROM filler_gone));

    UPDATE decks SET deleted_at = now()
    WHERE id IN (SELECT id FROM filler_gone);
  END IF;
END $$;

DROP INDEX IF EXISTS decks_one_filler_per_user;
DROP INDEX IF EXISTS decks_filler_by_user;
ALTER TABLE decks DROP CONSTRAINT IF EXISTS decks_kind;
ALTER TABLE decks DROP COLUMN IF EXISTS kind;

DELETE FROM schema_migrations
WHERE version IN ('040_filler_deck', '041_multiple_filler_decks',
                  '042_goldfish_system_user');

INSERT INTO schema_migrations (version)
VALUES ('043_remove_filler_decks')
ON CONFLICT (version) DO NOTHING;

COMMIT;
