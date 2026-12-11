-- Migratie 056 (2026-12-11): vertalingen van decks (TRANSLATIONS_PLAN.md).
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- Eén deck, meerdere talen. De brontaal is decks.language; een vertaling
-- staat bij de kaart en bij het deck zelf, als jsonb per taal:
--
--   cards.translations = { "fr": { "question": "…", "answer": "…",
--                                  "accepted": ["…"], "notes": "…",
--                                  "source": "ai" | "reviewed" | "human",
--                                  "by": "<user-id>", "at": "<iso>" }, … }
--   decks.translations = { "fr": { "status": "running" | "ready" | "failed",
--                                  "title": "…", "description": "…",
--                                  "blocks": { "<block-id>": "naam" },
--                                  "by": "<aanvrager>", "at": "<iso>" }, … }
--
-- Een taal bestaat zodra hij in decks.translations staat. Een kaart zonder
-- die taal in cards.translations "ontbreekt" in die taal: wie het deck in
-- die taal volgt krijgt hem niet. Zo reizen vertalingen mee in de sync (c.*,
-- d.*) en elke kaartroute zonder extra queries.
--
-- Trigger: verandert de tekst van een kaart (vraag, antwoord, controle)
-- zonder dat dezelfde UPDATE de vertalingen zet, dan gaan de vertalingen weg
-- ("Nee" in de vraag aan de schrijver; ook voor elke andere schrijfweg en
-- oudere apps). "Ja" is een vertaaljob ná het bewaren.
--
-- Idempotent.

BEGIN;

ALTER TABLE cards ADD COLUMN IF NOT EXISTS translations jsonb;
ALTER TABLE decks ADD COLUMN IF NOT EXISTS translations jsonb;
-- De eigenaar kan vertalen uitzetten (bestaande talen blijven).
ALTER TABLE decks ADD COLUMN IF NOT EXISTS translatable boolean NOT NULL DEFAULT true;

CREATE OR REPLACE FUNCTION cards_drop_translations() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.translations IS NOT NULL
     AND NEW.translations IS NOT DISTINCT FROM OLD.translations
     AND (NEW.question IS DISTINCT FROM OLD.question
          OR NEW.answer IS DISTINCT FROM OLD.answer
          OR NEW.answer_check IS DISTINCT FROM OLD.answer_check) THEN
    NEW.translations := NULL;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS cards_drop_translations ON cards;
CREATE TRIGGER cards_drop_translations BEFORE UPDATE ON cards
  FOR EACH ROW EXECUTE FUNCTION cards_drop_translations();

-- De taal waarin iemand een deck oefent; geen rij of NULL = de brontaal
-- (NULL i.p.v. de rij weghalen: zo ziet de sync de terugkeer naar de bron).
CREATE TABLE IF NOT EXISTS deck_language_choice (
  user_id    uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  deck_id    uuid        NOT NULL REFERENCES decks(id) ON DELETE CASCADE,
  language   text,
  updated_at timestamptz NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, deck_id)
);
CREATE INDEX IF NOT EXISTS deck_language_choice_user_updated
  ON deck_language_choice (user_id, updated_at);

-- "Meld vertaalfout": voor de schrijvers van het deck.
CREATE TABLE IF NOT EXISTS translation_reports (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  deck_id     uuid        NOT NULL REFERENCES decks(id) ON DELETE CASCADE,
  card_id     uuid        NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  language    text        NOT NULL,
  user_id     uuid        REFERENCES users(id) ON DELETE SET NULL,
  text        text        NOT NULL DEFAULT '',
  created_at  timestamptz NOT NULL DEFAULT NOW(),
  resolved_at timestamptz
);
CREATE INDEX IF NOT EXISTS translation_reports_deck
  ON translation_reports (deck_id, created_at DESC) WHERE resolved_at IS NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON deck_language_choice, translation_reports TO goldfish;

ALTER TABLE ai_jobs DROP CONSTRAINT IF EXISTS ai_jobs_kind;
ALTER TABLE ai_jobs ADD CONSTRAINT ai_jobs_kind CHECK (kind IN
  ('edit', 'languages', 'generate', 'split', 'merge', 'dependencies', 'knowledge', 'blocks',
   'translate'));

INSERT INTO schema_migrations (version)
VALUES ('056_translations')
ON CONFLICT (version) DO NOTHING;

COMMIT;
