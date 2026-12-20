-- 067: geblokkeerde inhoud echt op slot, accounts blokkeren/herstellen en
-- bewijs (moderatieplan, akkoord Niels 2026-12-19).
--
--  * decks.sealed_at: "mogelijk kindermisbruik", gezet door een moderator. Het
--    deck is dan ook geblokkeerd (blocked_at), maar zelfs de eigenaar en de
--    moderators zien de inhoud niet meer.
--  * users.blocked_at + account_blocks: een tijdelijk geblokkeerd account kan
--    inloggen, maar alleen gemelde/geblokkeerde eigen decks aanpassen en
--    deblokkade aanvragen. kind 'investigation' hoort bij een verzegeld deck
--    (niets aan te passen), kind 'deleted' bij users.banned_at (12 maanden te
--    herstellen, daarna gewist).
--  * evidence_cases + evidence_log: het versleutelde bewijspakket staat als
--    bestand buiten de database; hier alleen de gegevens erover. Bewust geen
--    foreign keys: bewijs overleeft het wissen van deck, melding en account.
--  * deck_inspections: elke keer dat een beheerder een deck bekijkt waar geen
--    melding of blokkade op staat, met de reden.
--
-- Vereist 066. Opnieuw draaibaar.

BEGIN;

ALTER TABLE decks ADD COLUMN IF NOT EXISTS sealed_at timestamptz;
ALTER TABLE users ADD COLUMN IF NOT EXISTS blocked_at timestamptz;

CREATE TABLE IF NOT EXISTS account_blocks (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Zaaknummer voor mails en het inlogscherm: GF-1001, GF-1002, …
  case_no        bigint GENERATED ALWAYS AS IDENTITY (START WITH 1001) UNIQUE,
  user_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind           text NOT NULL CHECK (kind IN ('blocked', 'investigation', 'deleted')),
  moderator_id   uuid REFERENCES users(id) ON DELETE SET NULL,
  -- Het deck waar het om begon.
  deck_id        uuid REFERENCES decks(id) ON DELETE SET NULL,
  reason         text NOT NULL,
  message        text NOT NULL CHECK (length(message) BETWEEN 1 AND 2000),
  created_at     timestamptz NOT NULL DEFAULT now(),
  requested_at   timestamptz,
  request_note   text CHECK (request_note IS NULL OR length(request_note) <= 1000),
  refused_at     timestamptz,
  refused_note   text CHECK (refused_note IS NULL OR length(refused_note) <= 1000),
  lifted_at      timestamptz,
  lifted_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  lift_note      text CHECK (lift_note IS NULL OR length(lift_note) <= 1000),
  -- Herstelverzoek per e-mail: bevestigingslink naar het accountadres.
  confirm_token_hash  text,
  confirm_expires_at  timestamptz,
  confirmed_at        timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS account_blocks_active_once
  ON account_blocks (user_id, kind) WHERE lifted_at IS NULL;
CREATE INDEX IF NOT EXISTS account_blocks_requested_idx ON account_blocks (requested_at)
  WHERE lifted_at IS NULL AND requested_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS account_blocks_token_idx ON account_blocks (confirm_token_hash)
  WHERE confirm_token_hash IS NOT NULL;

-- Accounts die al vóór 067 door een moderator verwijderd waren.
INSERT INTO account_blocks (user_id, kind, reason, message, created_at)
SELECT u.id, 'deleted', 'illegal', 'Account verwijderd door een moderator.', u.banned_at
  FROM users u
 WHERE u.banned_at IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM account_blocks b
                    WHERE b.user_id = u.id AND b.kind = 'deleted' AND b.lifted_at IS NULL);

CREATE TABLE IF NOT EXISTS evidence_cases (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind         text NOT NULL CHECK (kind IN ('illegal', 'csam')),
  deck_id      uuid NOT NULL,
  owner_id     uuid,
  deck_title   text,
  -- sha256 over de vastgelegde inhoud: dezelfde inhoud niet twee keer.
  content_hash text NOT NULL,
  with_media   boolean NOT NULL DEFAULT false,
  file_name    text NOT NULL,
  -- De machine waar het bestand staat: alleen die kan het echt wissen (de
  -- server en fedora kunnen op dezelfde database draaien).
  host         text NOT NULL,
  file_sha256  text NOT NULL,
  file_bytes   bigint NOT NULL,
  key_id       text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  -- Besluit van de moderator; NULL = nog geen oordeel.
  decision     text,
  decided_at   timestamptz,
  -- Daarna automatisch wissen; NULL = niet automatisch (csam, of geen oordeel).
  expires_at   timestamptz,
  -- Loopt er een politiezaak: termijn stilgezet.
  hold         boolean NOT NULL DEFAULT false,
  erased_at    timestamptz
);
CREATE INDEX IF NOT EXISTS evidence_cases_deck_idx ON evidence_cases (deck_id) WHERE erased_at IS NULL;
CREATE INDEX IF NOT EXISTS evidence_cases_owner_idx ON evidence_cases (owner_id) WHERE erased_at IS NULL;

CREATE TABLE IF NOT EXISTS evidence_log (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- NULL: een markering zonder pakket (bijvoorbeeld zonder sleutel).
  case_id    uuid,
  deck_id    uuid,
  actor_id   uuid,
  event      text NOT NULL,
  note       text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS evidence_log_case_idx ON evidence_log (case_id);

-- Alleen aanvullen: ook een fout in de app kan het logboek niet herschrijven.
CREATE OR REPLACE FUNCTION evidence_log_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'evidence_log is append-only';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS evidence_log_append_only ON evidence_log;
CREATE TRIGGER evidence_log_append_only BEFORE UPDATE OR DELETE ON evidence_log
  FOR EACH ROW EXECUTE FUNCTION evidence_log_append_only();

CREATE TABLE IF NOT EXISTS deck_inspections (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  deck_id    uuid NOT NULL,
  actor_id   uuid NOT NULL,
  reason     text NOT NULL CHECK (length(reason) BETWEEN 1 AND 1000),
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE content_flags DROP CONSTRAINT IF EXISTS content_flags_moderation_action_check;
ALTER TABLE content_flags ADD CONSTRAINT content_flags_moderation_action_check
  CHECK (moderation_action IS NULL OR moderation_action IN
    ('dismiss', 'warn', 'block_deck', 'delete_deck', 'block_account', 'delete_account', 'seal_deck'));

GRANT SELECT, INSERT, UPDATE, DELETE ON account_blocks TO goldfish;
GRANT SELECT, INSERT, UPDATE ON evidence_cases TO goldfish;
GRANT SELECT, INSERT ON evidence_log, deck_inspections TO goldfish;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO goldfish;

INSERT INTO schema_migrations (version) VALUES ('067_moderation_lock') ON CONFLICT DO NOTHING;

COMMIT;
