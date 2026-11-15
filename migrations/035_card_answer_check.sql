-- Migratie 035 (2026-11-14): controle-instellingen per kaart.
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- cards.answer_check: hoe een getypt antwoord op deze kaart gecontroleerd
-- wordt. NULL = standaard. Vorm (gevalideerd in src/utils/answerCheck.js):
--   { "notes": "punten waarop AI let",
--     "accepted": ["goed zonder AI", …],
--     "ignore": { "case", "spaces", "newlines", "punctuation", "accents": bool } }
-- Hoort bij de kaart (zoals vraag en antwoord): bewerkrecht nodig, gaat mee
-- in de sync (c.*).
--
-- Idempotent.

BEGIN;

ALTER TABLE cards ADD COLUMN IF NOT EXISTS answer_check jsonb;

INSERT INTO schema_migrations (version)
VALUES ('035_card_answer_check')
ON CONFLICT (version) DO NOTHING;

COMMIT;
