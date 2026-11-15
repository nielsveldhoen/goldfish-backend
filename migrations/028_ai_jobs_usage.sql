-- Migratie 028 (2026-11-11): AI-fundament (AI_PLAN.md §2–§4) — verbruik,
-- jobs en voorstellen.
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
-- Vereist: migratie 027 (voorstel-soort 'dependency').
--
--   ai_usage     — één rij per AI-call, met tokens per soort. shadow_cost_usd
--                  = tokens × prijstabel (src/config/aiPricing.js): wat de call
--                  via de API gekost zou hebben, ook als hij via het
--                  abonnement liep (billed = false). reported_cost_usd is wat
--                  de driver zelf meldde (controlekolom). Dezelfde tabel is de
--                  bron voor de dagcap per entitlement.
--   ai_jobs      — een AI-opdracht op een deck (edit, generate, split, merge,
--                  dependencies, knowledge). Draait in het backend-proces;
--                  status en tellers staan hier, voortgang gaat via WS
--                  (ai_job_updated).
--   ai_proposals — elke AI-uitkomst is een voorstel; pas `accept` voert de
--                  wijziging uit. source_versions = cards.updated_at van elke
--                  bronkaart bij het maken; wijkt die af bij accept, dan is
--                  het voorstel verouderd (stale).
--
-- Idempotent: CREATE TABLE/INDEX IF NOT EXISTS, GRANT is idempotent.

BEGIN;

CREATE TABLE IF NOT EXISTS ai_jobs (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  deck_id         uuid        NOT NULL REFERENCES decks(id) ON DELETE CASCADE,
  kind            text        NOT NULL,
  prompt          text        NOT NULL DEFAULT '',
  card_ids        uuid[]      NOT NULL DEFAULT '{}',
  -- Alleen bij kind = 'dependencies': het deck waarin de voorwaarden staan.
  source_deck_id  uuid        REFERENCES decks(id) ON DELETE SET NULL,
  status          text        NOT NULL DEFAULT 'queued',
  error           text,
  -- Tellers voor de voortgangsbalk en de samenvatting.
  progress_total  integer     NOT NULL DEFAULT 0,
  progress_done   integer     NOT NULL DEFAULT 0,
  proposal_count  integer     NOT NULL DEFAULT 0,
  unchanged_count integer     NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now(),
  finished_at     timestamptz,
  CONSTRAINT ai_jobs_kind CHECK (kind IN
    ('edit', 'generate', 'split', 'merge', 'dependencies', 'knowledge')),
  CONSTRAINT ai_jobs_status CHECK (status IN
    ('queued', 'running', 'done', 'failed'))
);

CREATE INDEX IF NOT EXISTS ai_jobs_deck_idx ON ai_jobs (deck_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ai_jobs_user_idx ON ai_jobs (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS ai_usage (
  id                 uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid          NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  job_id             uuid          REFERENCES ai_jobs(id) ON DELETE SET NULL,
  purpose            text          NOT NULL,
  provider           text          NOT NULL,
  model              text          NOT NULL,
  input_tokens       integer       NOT NULL DEFAULT 0,
  output_tokens      integer       NOT NULL DEFAULT 0,
  cache_read_tokens  integer       NOT NULL DEFAULT 0,
  cache_write_tokens integer       NOT NULL DEFAULT 0,
  shadow_cost_usd    numeric(12,6) NOT NULL DEFAULT 0,
  reported_cost_usd  numeric(12,6),
  billed             boolean       NOT NULL DEFAULT false,
  created_at         timestamptz   NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ai_usage_user_idx ON ai_usage (user_id, created_at);

CREATE TABLE IF NOT EXISTS ai_proposals (
  id              uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id          uuid          NOT NULL REFERENCES ai_jobs(id) ON DELETE CASCADE,
  deck_id         uuid          NOT NULL REFERENCES decks(id) ON DELETE CASCADE,
  kind            text          NOT NULL,
  source_card_ids uuid[]        NOT NULL DEFAULT '{}',
  source_versions timestamptz[] NOT NULL DEFAULT '{}',
  payload         jsonb         NOT NULL,
  status          text          NOT NULL DEFAULT 'pending',
  keep_scores     boolean,
  decided_by      uuid          REFERENCES users(id) ON DELETE SET NULL,
  decided_at      timestamptz,
  position        integer       NOT NULL DEFAULT 0,
  created_at      timestamptz   NOT NULL DEFAULT now(),
  CONSTRAINT ai_proposals_kind CHECK (kind IN
    ('update', 'create', 'delete', 'split', 'merge', 'dependency', 'knowledge')),
  CONSTRAINT ai_proposals_status CHECK (status IN
    ('pending', 'accepted', 'rejected', 'stale'))
);

CREATE INDEX IF NOT EXISTS ai_proposals_job_idx ON ai_proposals (job_id, position);
-- Voor de opruimjob (afgehandelde voorstellen ouder dan de bewaartermijn).
CREATE INDEX IF NOT EXISTS ai_proposals_decided_idx
  ON ai_proposals (decided_at) WHERE decided_at IS NOT NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON ai_jobs, ai_usage, ai_proposals TO goldfish;

INSERT INTO schema_migrations (version)
VALUES ('028_ai_jobs_usage')
ON CONFLICT (version) DO NOTHING;

COMMIT;
