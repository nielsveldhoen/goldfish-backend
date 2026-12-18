-- Migratie 063 (2026-12-16): uitnodigingslinks, met of zonder decks.
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- Een link bevat alleen een willekeurige code; hier staat de sha256 ervan,
-- net als bij de andere tokens. Welke decks erbij horen staat in
-- invite_decks, met de titel van toen: bestaat een deck niet meer als iemand
-- de link gebruikt, dan kan de app nog zeggen wélk deck er weg is.
--
-- invite_claims: wie via welke link binnenkwam. Bij registreren komt er een
-- rij zonder redeemed_at; de eerste login levert de decks uit (niet de
-- bevestigingsmail: die opent vaak op een ander apparaat, en een
-- wachtwoord-reset bevestigt het adres ook).
--
-- Idempotent.

BEGIN;

CREATE TABLE IF NOT EXISTS invites (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  inviter_id  uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash   text        NOT NULL UNIQUE,
  max_uses    integer     NOT NULL DEFAULT 50,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz
);
CREATE INDEX IF NOT EXISTS invites_inviter_idx ON invites (inviter_id, created_at DESC);

CREATE TABLE IF NOT EXISTS invite_decks (
  invite_id  uuid    NOT NULL REFERENCES invites(id) ON DELETE CASCADE,
  position   integer NOT NULL,
  deck_id    uuid    REFERENCES decks(id) ON DELETE SET NULL,
  title      text    NOT NULL,
  PRIMARY KEY (invite_id, position)
);
CREATE INDEX IF NOT EXISTS invite_decks_deck_idx ON invite_decks (deck_id);

CREATE TABLE IF NOT EXISTS invite_claims (
  invite_id    uuid        NOT NULL REFERENCES invites(id) ON DELETE CASCADE,
  user_id      uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  redeemed_at  timestamptz,
  PRIMARY KEY (invite_id, user_id)
);
CREATE INDEX IF NOT EXISTS invite_claims_open_idx
  ON invite_claims (user_id) WHERE redeemed_at IS NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON invites, invite_decks, invite_claims TO goldfish;

INSERT INTO schema_migrations (version)
VALUES ('063_invites')
ON CONFLICT (version) DO NOTHING;

COMMIT;
