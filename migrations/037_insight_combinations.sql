-- Migratie 037 (2026-11-15): combinatieteksten voor inzichtsessies over
-- meerdere decks.
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- insight_combinations: per gebruiker en per set decks (deck_ids gesorteerd)
-- een door AI geschreven tekst over hoe die decks samenkomen: wat elk deck
-- bijdraagt, welke verbindingen er zijn (één per regel onder
-- "## Verbindingen"), wat er ontbreekt, en wat de leerling kan produceren en
-- wat alleen herkennen. De kennisteksten van de decks zelf staan er níet in:
-- die gaan bij elke sessie letterlijk mee, zodat er niets verloren gaat.
--   ideas          — wat de gebruiker meegaf bij het maken ("ik kan geen
--                    cyrillisch typen, wel lezen"); gaat ook als instructie
--                    mee naar elke sessie, dus ook naar het beoordelen.
--   based_on       — { deck_id: md5(kennistekst) } bij het maken; wijkt er
--                    een af, dan is de combinatie verouderd.
--   edited_by_user — met de hand bewerkt.
-- Per gebruiker, niet per deckset: wie een gedeeld deck combineert, schrijft
-- zijn eigen combinatie en eigen ideeën.
--
-- insight_questions.connection: de verbinding (regel uit de combinatietekst)
-- waar de vraag over gaat. Zo wisselt de server de verbindingen af en
-- vraagt hij de minst gevraagde eerst.
--
-- Idempotent.

BEGIN;

CREATE TABLE IF NOT EXISTS insight_combinations (
  user_id        uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  deck_ids       uuid[]      NOT NULL,
  ideas          text        NOT NULL DEFAULT '',
  content        text        NOT NULL DEFAULT '',
  based_on       jsonb       NOT NULL DEFAULT '{}',
  edited_by_user boolean     NOT NULL DEFAULT false,
  model          text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, deck_ids)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON insight_combinations TO goldfish;

ALTER TABLE insight_questions ADD COLUMN IF NOT EXISTS connection text;

INSERT INTO schema_migrations (version)
VALUES ('037_insight_combinations')
ON CONFLICT (version) DO NOTHING;

COMMIT;
