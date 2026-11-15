-- Migratie 029 (2026-11-11): kennistekst per deck (AI_PLAN.md §5).
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- Eén tekst per deck: alles wat een gebruiker na afloop moet weten, in
-- markdown met vaste koppen. AI-afgeleid en bewerkbaar. "Verouderd" is
-- berekend en geen kolom: max(cards.updated_at) > based_on_cards_at.
-- edited_by_user = de tekst is met de hand aangepast; een nieuwe AI-versie
-- wordt dan een voorstel en overschrijft niets.
--
-- Niet in de sync: de client haalt hem op wanneer het scherm opent.
--
-- Idempotent.

BEGIN;

CREATE TABLE IF NOT EXISTS deck_knowledge (
  deck_id           uuid        PRIMARY KEY REFERENCES decks(id) ON DELETE CASCADE,
  content           text        NOT NULL,
  based_on_cards_at timestamptz,
  edited_by_user    boolean     NOT NULL DEFAULT false,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

DROP TRIGGER IF EXISTS deck_knowledge_updated_at ON deck_knowledge;
CREATE TRIGGER deck_knowledge_updated_at
  BEFORE UPDATE ON deck_knowledge
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

GRANT SELECT, INSERT, UPDATE, DELETE ON deck_knowledge TO goldfish;

INSERT INTO schema_migrations (version)
VALUES ('029_deck_knowledge')
ON CONFLICT (version) DO NOTHING;

COMMIT;
