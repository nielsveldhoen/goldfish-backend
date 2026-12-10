-- Migratie 052 (2026-12-10): inzichtscore per deck naar aandeel.
-- insight_questions.deck_shares: per deck (uuid → 0..1, samen 1) hoeveel de
-- vraag over dat deck gaat; de AI geeft het bij het maken. De inzichtscore
-- van een deck telt elke vraag mee naar dat aandeel. NULL (vragen van vóór
-- deze migratie) = gelijk verdeeld over deck_ids.
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
-- Idempotent.
BEGIN;

ALTER TABLE insight_questions ADD COLUMN IF NOT EXISTS deck_shares jsonb;

INSERT INTO schema_migrations (version)
VALUES ('052_insight_deck_shares')
ON CONFLICT (version) DO NOTHING;

COMMIT;
