-- Migratie 027 (2026-11-11): afhankelijkheden tussen kaarten (AI_PLAN.md §1).
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- Een rij = "card_id hangt af van depends_on_card_id": de afhankelijke kaart
-- komt pas in een sessie als zijn voorwaarden gekend zijn (poort, alleen voor
-- nieuwe kaarten) en binnen een sessie komen voorwaarden eerst (volgorde). De
-- poort en de volgorde zitten in de client; de server slaat op, weigert
-- cycli (recursieve CTE in de route) en levert de set als `depends_on` op de
-- kaartrij in de sync.
--
-- Oorspronkelijk mocht dit over decks heen; sinds 031 alleen binnen één
-- deck. ON DELETE CASCADE aan
-- beide kanten t.b.v. de tombstone-purge (hard delete van kaarten); bij een
-- soft-delete ruimt de route de randen zelf op.
--
-- Idempotent: CREATE TABLE/INDEX IF NOT EXISTS, GRANT is idempotent.

BEGIN;

CREATE TABLE IF NOT EXISTS card_dependencies (
  card_id            uuid        NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  depends_on_card_id uuid        NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  created_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (card_id, depends_on_card_id),
  CONSTRAINT card_dependencies_no_self CHECK (card_id <> depends_on_card_id)
);

-- Omgekeerde richting: "wie hangt er van deze kaart af?" (cyclus-check,
-- randen erven bij splitsen/samenvoegen, opruimen bij verwijderen).
CREATE INDEX IF NOT EXISTS card_dependencies_reverse_idx
  ON card_dependencies (depends_on_card_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON card_dependencies TO goldfish;

INSERT INTO schema_migrations (version)
VALUES ('027_card_dependencies')
ON CONFLICT (version) DO NOTHING;

COMMIT;
