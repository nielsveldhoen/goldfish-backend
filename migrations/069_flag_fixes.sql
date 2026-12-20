-- 069: een melding "illegale inhoud" is pas klaar als een moderator de
-- aanpassing heeft goedgekeurd (besluit Niels 2026-12-19). Na een waarschuwing
-- of blokkade blijft de kaart (of het deck) rood omlijnd tot hij is aangepast,
-- daarna oranje tot de moderator akkoord geeft; al die tijd staat hij op de
-- moderatiepagina.
--
-- fix_requested_at  wanneer de aanpassing gevraagd is
-- fix_hash          de inhoud van toen (src/utils/flagFixes.js): wijkt de
--                   inhoud daarvan af, dan is er iets aangepast
-- fix_accepted_at   opgelost (NULL = nog open)
--
-- Vereist 067. Opnieuw draaibaar. Eerst deze migratie, dan pas de backend.

BEGIN;

ALTER TABLE content_flags
  ADD COLUMN IF NOT EXISTS fix_requested_at timestamptz,
  ADD COLUMN IF NOT EXISTS fix_hash text,
  ADD COLUMN IF NOT EXISTS fix_accepted_at timestamptz,
  ADD COLUMN IF NOT EXISTS fix_accepted_by uuid REFERENCES users(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS content_flags_fix_idx
  ON content_flags (deck_id) WHERE fix_requested_at IS NOT NULL AND fix_accepted_at IS NULL;

-- Eerdere waarschuwingen en blokkades: alsnog open, met de inhoud van nu als
-- uitgangspunt. Alleen de eerste keer, en per kaart (of deck) één.
WITH latest AS (
  SELECT DISTINCT ON (f.deck_id, f.card_id) f.id
    FROM content_flags f
    JOIN decks d ON d.id = f.deck_id AND d.deleted_at IS NULL AND d.sealed_at IS NULL
   WHERE f.reason = 'illegal' AND f.status = 'resolved'
     AND (f.moderation_action = 'warn'
          OR (f.moderation_action IN ('block_deck', 'block_account') AND d.blocked_at IS NOT NULL))
     AND NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '069_flag_fixes')
   ORDER BY f.deck_id, f.card_id, f.handled_at DESC
)
UPDATE content_flags f
   SET fix_requested_at = COALESCE(f.handled_at, now()),
       fix_hash = CASE WHEN f.card_id IS NOT NULL THEN
         (SELECT md5(concat_ws(chr(31), c.question, c.answer, c.media::text)) FROM cards c WHERE c.id = f.card_id)
       ELSE
         (SELECT md5(concat_ws(chr(31), d.title, d.description,
                   (SELECT string_agg(c.id::text || md5(concat_ws(chr(31), c.question, c.answer, c.media::text)), ',' ORDER BY c.id)
                      FROM cards c WHERE c.deck_id = d.id AND c.deleted_at IS NULL)))
            FROM decks d WHERE d.id = f.deck_id)
       END
  FROM latest WHERE latest.id = f.id;

INSERT INTO schema_migrations (version) VALUES ('069_flag_fixes') ON CONFLICT DO NOTHING;

COMMIT;
