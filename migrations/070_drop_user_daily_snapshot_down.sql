-- Terug naar 069: zet user_daily_snapshot LEEG terug (de oude rijen staan alleen
-- nog in een backup). Draai dit vóór je de oude backend terugzet, want die leest
-- de tabel. Zelfde vorm als 000_baseline.sql.
BEGIN;

CREATE TABLE IF NOT EXISTS user_daily_snapshot (
  id                           uuid        NOT NULL DEFAULT gen_random_uuid(),
  user_id                      uuid        NOT NULL,
  date                         date        NOT NULL,
  total_cards                  integer     NOT NULL DEFAULT 0,
  cards_practiced_today        integer     NOT NULL DEFAULT 0,
  correct_first_try_today      integer     NOT NULL DEFAULT 0,
  updated_at                   timestamptz NOT NULL DEFAULT now(),
  core_practiced_today         integer     NOT NULL DEFAULT 0,
  core_correct_first_try_today integer     NOT NULL DEFAULT 0,
  total_core_cards             integer     NOT NULL,
  avg_remote_score             numeric(5,2),
  avg_stable_score             numeric(5,2),
  avg_recent_score             numeric(5,2),
  avg_core_remote_score        numeric(5,2),
  avg_core_stable_score        numeric(5,2),
  avg_core_recent_score        numeric(5,2),
  CONSTRAINT user_daily_snapshot_pkey PRIMARY KEY (id),
  CONSTRAINT user_daily_snapshot_user_id_date_key UNIQUE (user_id, date),
  CONSTRAINT user_daily_snapshot_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_user_daily_snapshot_updated_at
  ON user_daily_snapshot (user_id, updated_at);

DROP TRIGGER IF EXISTS user_daily_snapshot_updated_at ON user_daily_snapshot;
CREATE TRIGGER user_daily_snapshot_updated_at
  BEFORE UPDATE ON user_daily_snapshot
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

GRANT SELECT, INSERT, UPDATE, DELETE ON user_daily_snapshot TO goldfish;

DELETE FROM schema_migrations WHERE version = '070_drop_user_daily_snapshot';

COMMIT;
