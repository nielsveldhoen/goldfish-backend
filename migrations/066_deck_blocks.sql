-- 066: decks blokkeren door een moderator (besluit Niels 2026-12-17).
--
-- Een geblokkeerd deck is een 4e deckstatus (alleen door een moderator):
-- iedereen die het had houdt het, maar grijs, zonder due/nieuw en zonder
-- oefenen; de scores blijven. Het is niet meer openbaar te vinden of te
-- volgen en niet verder te delen: een deelrij die tijdens de blokkade nieuw
-- actief zou worden, parkeert een trigger (revoked_at + blocked = true); bij
-- vrijgeven komt die alsnog tot leven. is_public blijft bewaard.
--
-- De eigenaar past het deck aan en vraagt vrijgave aan; een moderator geeft
-- vrij of wijst het verzoek af (met toelichting). deck_blocks bewaart de
-- geschiedenis: één actieve blokkade per deck (lifted_at IS NULL).
--
-- Opnieuw draaibaar.

BEGIN;

ALTER TABLE decks ADD COLUMN IF NOT EXISTS blocked_at timestamptz;
ALTER TABLE deck_shares ADD COLUMN IF NOT EXISTS blocked boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS deck_blocks (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  deck_id        uuid NOT NULL REFERENCES decks(id) ON DELETE CASCADE,
  owner_id       uuid REFERENCES users(id) ON DELETE SET NULL,
  moderator_id   uuid REFERENCES users(id) ON DELETE SET NULL,
  flag_id        uuid REFERENCES content_flags(id) ON DELETE SET NULL,
  reason         text NOT NULL,
  message        text NOT NULL CHECK (length(message) BETWEEN 1 AND 2000),
  created_at     timestamptz NOT NULL DEFAULT now(),
  -- Verzoek van de eigenaar om vrijgave.
  requested_at   timestamptz,
  request_note   text CHECK (request_note IS NULL OR length(request_note) <= 1000),
  -- Laatst afgewezen verzoek (requested_at gaat dan terug naar NULL).
  refused_at     timestamptz,
  refused_note   text CHECK (refused_note IS NULL OR length(refused_note) <= 1000),
  -- Vrijgegeven.
  lifted_at      timestamptz,
  lifted_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  lift_note      text CHECK (lift_note IS NULL OR length(lift_note) <= 1000),
  -- De eigenaar zag de afwijzing of vrijgave (Te doen).
  owner_seen_at  timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS deck_blocks_active_once ON deck_blocks (deck_id) WHERE lifted_at IS NULL;
CREATE INDEX IF NOT EXISTS deck_blocks_owner_idx ON deck_blocks (owner_id);
CREATE INDEX IF NOT EXISTS deck_blocks_requested_idx ON deck_blocks (requested_at)
  WHERE lifted_at IS NULL AND requested_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS deck_shares_blocked_idx ON deck_shares (deck_id) WHERE blocked;

-- Een moderator kan nu ook een deck blokkeren.
ALTER TABLE content_flags DROP CONSTRAINT IF EXISTS content_flags_moderation_action_check;
ALTER TABLE content_flags ADD CONSTRAINT content_flags_moderation_action_check
  CHECK (moderation_action IS NULL OR moderation_action IN ('dismiss', 'warn', 'block_deck', 'delete_deck', 'delete_account'));

-- Vangnet: een deelrij die tijdens een blokkade NIEUW actief zou worden
-- (aangemaakt of heropend), blijft geparkeerd en komt mee terug bij
-- vrijgeven. Bestaande actieve rijen blijven gewoon actief: wie het deck al
-- had, houdt het (grijs).
CREATE OR REPLACE FUNCTION deck_shares_park_blocked() RETURNS trigger AS $$
BEGIN
  IF NEW.revoked_at IS NULL
     AND (TG_OP = 'INSERT' OR OLD.revoked_at IS NOT NULL)
     AND EXISTS (SELECT 1 FROM decks WHERE id = NEW.deck_id AND blocked_at IS NOT NULL) THEN
    NEW.revoked_at := now();
    NEW.blocked := true;
  ELSIF NEW.revoked_at IS NOT NULL AND TG_OP = 'UPDATE' AND OLD.blocked
        AND OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
    -- Echt ingetrokken (door eigenaar of ontvanger) tijdens de blokkade:
    -- niet meer terugzetten bij vrijgeven.
    NEW.blocked := false;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS deck_shares_park_blocked ON deck_shares;
CREATE TRIGGER deck_shares_park_blocked BEFORE INSERT OR UPDATE ON deck_shares
  FOR EACH ROW EXECUTE FUNCTION deck_shares_park_blocked();

GRANT SELECT, INSERT, UPDATE, DELETE ON deck_blocks TO goldfish;

INSERT INTO schema_migrations (version) VALUES ('066_deck_blocks') ON CONFLICT DO NOTHING;

COMMIT;
