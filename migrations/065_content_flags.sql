-- Migratie 065 (2026-12-17): kaarten en decks melden als "moet bewerkt worden".
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- Iedereen die een deck mag lezen kan een kaart (card_id gevuld) of het hele
-- deck (card_id NULL) melden, met een reden. Zolang een melding open staat
-- hebben de eigenaar en alle editors van het deck hem op hun Te doen-lijst;
-- één van hen handelt hem af: "markeer als afgehandeld" (resolved) of "wordt
-- niet aangepast" (rejected), eventueel met een toelichting (handled_note).
--
-- Illegale en ongepaste inhoud komt alléén bij de moderators (users.is_moderator,
-- plus ADMIN_USERS), niet bij eigenaar of editors. Een moderator wijst af, stuurt
-- de eigenaar een waarschuwing (user_warnings) of blokkeert en verwijdert zijn
-- account (users.banned_at + deletion_requested_at: de gewone purge wist het
-- na de bedenktijd; inloggen en herstellen kan dan niet meer).
--
-- Is een melding afgehandeld, dan krijgt de melder een Te doen-punt tot hij
-- het gezien heeft (reporter_seen_at).
--
-- Opnieuw draaien mag (ook over een eerdere versie van 065 heen).
--
-- Per melder staat er per kaart/deck hooguit één open melding: opnieuw melden
-- past reden en toelichting aan. Een verwijderd account laat zijn meldingen
-- staan (reporter_id NULL): de fout in de kaart is er nog steeds.
--
-- Idempotent.

BEGIN;

CREATE TABLE IF NOT EXISTS content_flags (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  deck_id      uuid        NOT NULL REFERENCES decks(id) ON DELETE CASCADE,
  card_id      uuid        REFERENCES cards(id) ON DELETE CASCADE,
  reporter_id  uuid        REFERENCES users(id) ON DELETE SET NULL,
  reason       text        NOT NULL CHECK (reason IN (
                 'incorrect', 'incomplete', 'wrong_media', 'illegal',
                 'no_attribution', 'unclear', 'typo', 'duplicate', 'other',
                 'inappropriate')),
  note         text        CHECK (char_length(note) <= 1000),
  status       text        NOT NULL DEFAULT 'open'
                 CHECK (status IN ('open', 'resolved', 'rejected')),
  handled_by   uuid        REFERENCES users(id) ON DELETE SET NULL,
  handled_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
-- De lijst met redenen opnieuw zetten: een eerdere versie van 065 kende
-- 'inappropriate' nog niet.
ALTER TABLE content_flags DROP CONSTRAINT IF EXISTS content_flags_reason_check;
ALTER TABLE content_flags ADD CONSTRAINT content_flags_reason_check CHECK (reason IN (
  'incorrect', 'incomplete', 'wrong_media', 'illegal', 'inappropriate',
  'no_attribution', 'unclear', 'typo', 'duplicate', 'other'));
ALTER TABLE content_flags ADD COLUMN IF NOT EXISTS handled_note text
  CHECK (char_length(handled_note) <= 1000);
ALTER TABLE content_flags ADD COLUMN IF NOT EXISTS reporter_seen_at timestamptz;
-- Wat de moderator besloot: dismiss, warn of delete_account (NULL = geen moderatie).
ALTER TABLE content_flags ADD COLUMN IF NOT EXISTS moderation_action text
  CHECK (moderation_action IN ('dismiss', 'warn', 'delete_account'));

-- Eén open melding per melder per kaart (of per deck: card_id NULL telt als
-- het nul-uuid, anders zou NULL <> NULL dubbele deckmeldingen toelaten).
CREATE UNIQUE INDEX IF NOT EXISTS content_flags_open_once
  ON content_flags (reporter_id, deck_id,
                    COALESCE(card_id, '00000000-0000-0000-0000-000000000000'::uuid))
  WHERE status = 'open';
CREATE INDEX IF NOT EXISTS content_flags_open_deck_idx
  ON content_flags (deck_id) WHERE status = 'open';
-- Afgehandelde meldingen die de melder nog niet zag.
CREATE INDEX IF NOT EXISTS content_flags_unseen_idx
  ON content_flags (reporter_id) WHERE status <> 'open' AND reporter_seen_at IS NULL;
CREATE INDEX IF NOT EXISTS content_flags_moderation_idx
  ON content_flags (created_at) WHERE status = 'open' AND reason IN ('illegal', 'inappropriate');
CREATE INDEX IF NOT EXISTS content_flags_card_idx
  ON content_flags (card_id) WHERE card_id IS NOT NULL;

-- Moderators: zien en behandelen meldingen over illegale of ongepaste inhoud.
-- Aan/uit door een beheerder (PUT /admin/users/:id/moderator).
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_moderator boolean NOT NULL DEFAULT false;
-- Door een moderator geblokkeerd: niet meer inloggen of de verwijdering annuleren.
ALTER TABLE users ADD COLUMN IF NOT EXISTS banned_at timestamptz;

-- Waarschuwingen van een moderator aan een gebruiker: op zijn Te doen-lijst tot
-- hij ze gezien heeft. Met de kaart van toen (de kaart kan inmiddels weg zijn).
CREATE TABLE IF NOT EXISTS user_warnings (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  moderator_id  uuid        REFERENCES users(id) ON DELETE SET NULL,
  flag_id       uuid        REFERENCES content_flags(id) ON DELETE SET NULL,
  reason        text        NOT NULL,
  message       text        NOT NULL CHECK (char_length(message) BETWEEN 1 AND 2000),
  deck_title    text,
  card_question text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  seen_at       timestamptz
);
CREATE INDEX IF NOT EXISTS user_warnings_unseen_idx
  ON user_warnings (user_id) WHERE seen_at IS NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON content_flags, user_warnings TO goldfish;

INSERT INTO schema_migrations (version)
VALUES ('065_content_flags')
ON CONFLICT (version) DO NOTHING;

COMMIT;
