-- Migratie 062 (2026-12-14): kaarten per gebruiker uitzetten ("doet niet mee").
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- CARD_INACTIVE_PLAN.md. Een kaart met inactive = true doet bij die gebruiker
-- niet mee: niet in sessies, tellingen, statistieken of examens. De voortgang
-- blijft bewaard. Naast is_core, niet in plaats ervan: uitzetten mag de
-- kernmarkering niet wissen.
--
-- Regel (besluit Niels): komt er een kaart bij in een blok (of verhuist hij
-- erheen) waarvan bij een gebruiker ALLE andere levende kaarten uit staan,
-- dan staat de nieuwe kaart bij die gebruiker ook uit. "Los" (block_id NULL)
-- telt als één groep. Een blok zonder andere kaarten doet gewoon mee. De
-- regel zit hier in de database zodat elke route die kaarten maakt hem volgt.
--
-- Idempotent.

BEGIN;

ALTER TABLE user_card_progress
  ADD COLUMN IF NOT EXISTS inactive boolean NOT NULL DEFAULT false;

-- De trigger zoekt per kaart wie hem uit heeft; zonder deze index een scan.
CREATE INDEX IF NOT EXISTS idx_progress_inactive_card
  ON user_card_progress (card_id) WHERE inactive;

-- Past de regel toe op [rows]: kaarten (id, deck_id, block_id) die net in hun
-- blok kwamen. "Andere kaarten" = levende kaarten van dat blok die niet in
-- [rows] zitten. Een bestaande rij wordt alleen uitgezet; een gereset rij
-- (deleted_at) begint daarbij opnieuw, met de kernvlag.
CREATE OR REPLACE FUNCTION cards_inherit_inactive(rows jsonb) RETURNS void
  LANGUAGE sql AS $$
  WITH moved AS (
    SELECT (r->>'id')::uuid AS id, (r->>'deck_id')::uuid AS deck_id,
           NULLIF(r->>'block_id', '')::uuid AS block_id
      FROM jsonb_array_elements(rows) r
  ),
  -- Kandidaten: wie bij een andere kaart van hetzelfde blok iets uit heeft.
  cand AS (
    SELECT DISTINCT m.id AS card_id, m.deck_id, m.block_id, p.user_id
      FROM moved m
      JOIN cards o ON o.deck_id = m.deck_id
                  AND o.block_id IS NOT DISTINCT FROM m.block_id
                  AND o.deleted_at IS NULL
                  AND o.id NOT IN (SELECT id FROM moved)
      JOIN user_card_progress p ON p.card_id = o.id AND p.inactive
                               AND p.deleted_at IS NULL
  )
  INSERT INTO user_card_progress (user_id, card_id, remote_score, stable_score, inactive)
  SELECT c.user_id, c.card_id, 0, 0, true
    FROM cand c
    JOIN decks d ON d.id = c.deck_id AND d.deleted_at IS NULL
   WHERE (d.user_id = c.user_id
          OR EXISTS (SELECT 1 FROM deck_shares s
                      WHERE s.deck_id = d.id AND s.recipient_id = c.user_id
                        AND s.revoked_at IS NULL AND s.accepted_at IS NOT NULL))
     -- Geen enkele andere kaart van het blok doet bij hem nog mee.
     AND NOT EXISTS (
       SELECT 1 FROM cards o
         LEFT JOIN user_card_progress p
           ON p.card_id = o.id AND p.user_id = c.user_id AND p.deleted_at IS NULL
        WHERE o.deck_id = c.deck_id
          AND o.block_id IS NOT DISTINCT FROM c.block_id
          AND o.deleted_at IS NULL
          AND o.id NOT IN (SELECT id FROM moved)
          AND NOT COALESCE(p.inactive, false))
  ON CONFLICT (user_id, card_id) DO UPDATE SET
    inactive = true,
    remote_score = CASE WHEN user_card_progress.deleted_at IS NULL
                        THEN user_card_progress.remote_score ELSE 0 END,
    stable_score = CASE WHEN user_card_progress.deleted_at IS NULL
                        THEN user_card_progress.stable_score ELSE 0 END,
    recent_score = CASE WHEN user_card_progress.deleted_at IS NULL
                        THEN user_card_progress.recent_score ELSE 0 END,
    due_date = CASE WHEN user_card_progress.deleted_at IS NULL
                    THEN user_card_progress.due_date END,
    repetitions = CASE WHEN user_card_progress.deleted_at IS NULL
                       THEN user_card_progress.repetitions ELSE '' END,
    longest_in_streak_hours = CASE WHEN user_card_progress.deleted_at IS NULL
                                   THEN user_card_progress.longest_in_streak_hours END,
    deleted_at = NULL
$$;

CREATE OR REPLACE FUNCTION cards_inactive_on_insert() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  PERFORM cards_inherit_inactive(
    (SELECT COALESCE(jsonb_agg(jsonb_build_object(
              'id', n.id, 'deck_id', n.deck_id, 'block_id', n.block_id)), '[]')
       FROM new_rows n WHERE n.deleted_at IS NULL));
  RETURN NULL;
END;
$$;

-- Transitietabellen mogen niet samen met een kolomlijst (UPDATE OF block_id):
-- de functie filtert zelf op een ander blok.
CREATE OR REPLACE FUNCTION cards_inactive_on_update() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  PERFORM cards_inherit_inactive(
    (SELECT COALESCE(jsonb_agg(jsonb_build_object(
              'id', n.id, 'deck_id', n.deck_id, 'block_id', n.block_id)), '[]')
       FROM new_rows n JOIN old_rows o ON o.id = n.id
      WHERE n.deleted_at IS NULL
        AND (n.block_id IS DISTINCT FROM o.block_id
             OR n.deck_id IS DISTINCT FROM o.deck_id)));
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS cards_inactive_insert ON cards;
CREATE TRIGGER cards_inactive_insert
  AFTER INSERT ON cards
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION cards_inactive_on_insert();

DROP TRIGGER IF EXISTS cards_inactive_update ON cards;
CREATE TRIGGER cards_inactive_update
  AFTER UPDATE ON cards
  REFERENCING NEW TABLE AS new_rows OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION cards_inactive_on_update();

INSERT INTO schema_migrations (version)
VALUES ('062_card_inactive')
ON CONFLICT (version) DO NOTHING;

COMMIT;
