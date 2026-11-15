-- Migratie 030 (2026-11-11): inzichtsessies (AI_PLAN.md §6).
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
--   insight_sessions  — een sessie over een willekeurige combinatie decks.
--   insight_questions — live gegenereerde vraag met rubric (modelantwoord +
--                       wat goed moet zijn). De rubric blijft op de server
--                       tot het antwoord binnen is. deck_ids = de decks waar
--                       déze vraag op leunt (deelverzameling van de sessie);
--                       die voeden de inzichtscore per deck. score 0–100,
--                       bewust een andere schaal dan de SRS.
--
-- deck_ids zijn arrays zonder FK: een verwijderd deck laat zijn vragen staan
-- (ze tellen dan nergens meer mee), en de score is achteraf te herrekenen.
--
-- Idempotent.

BEGIN;

CREATE TABLE IF NOT EXISTS insight_sessions (
  id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  deck_ids   uuid[]      NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS insight_sessions_user_idx
  ON insight_sessions (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS insight_questions (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id  uuid        NOT NULL REFERENCES insight_sessions(id) ON DELETE CASCADE,
  user_id     uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  deck_ids    uuid[]      NOT NULL,
  position    integer     NOT NULL DEFAULT 0,
  question    text        NOT NULL,
  rubric      jsonb       NOT NULL,
  answer      text,
  score       smallint,
  feedback    text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  answered_at timestamptz,
  CONSTRAINT insight_questions_score CHECK (score IS NULL OR (score >= 0 AND score <= 100))
);

CREATE INDEX IF NOT EXISTS insight_questions_session_idx
  ON insight_questions (session_id, position);
CREATE INDEX IF NOT EXISTS insight_questions_user_idx
  ON insight_questions (user_id, answered_at);

GRANT SELECT, INSERT, UPDATE, DELETE ON insight_sessions, insight_questions TO goldfish;

INSERT INTO schema_migrations (version)
VALUES ('030_insight')
ON CONFLICT (version) DO NOTHING;

COMMIT;
