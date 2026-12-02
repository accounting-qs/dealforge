-- ──────────────────────────────────────────────────────────────────────────────
-- Daily auto-jobs from GHL first calls (specs/auto_jobs.md)
--
-- 1. pipeline_config gains the auto-jobs settings (Settings → Pipeline).
-- 2. auto_job_runs: one row per run (scheduled runs are unique per run_date, so
--    two instances during a deploy overlap cannot both run the same day).
-- 3. auto_job_candidates: one row per GHL first-call appointment seen, with the
--    decision (created / skipped:* / held:* / gave_up:*). Unique appointment_id
--    means an appointment never gets two jobs.
--
-- Schema review:
--   * Additive and idempotent: ADD COLUMN IF NOT EXISTS, CREATE TABLE IF NOT
--     EXISTS. No change to existing rows or columns, no backfill.
--   * NULL calendar / skip-stage lists mean "use the built-in defaults" (the code
--     resolves them from GHL by name), so a fresh row needs no data.
--   * auto_jobs_enabled defaults to false: nothing runs until switched on.
--   * Indexes: candidates by run_id (Settings shows the last run's rows) and by
--     updated_at (lookback queries). Runs by started_at (last runs list).
--   * The jobs table is not changed: the auto marker lives in
--     jobs.extracted_data._auto (JSON), like _source.
--   * Grants to service_role, as for pipeline_config (non-public schema).
--   * Rollback:
--       DROP TABLE sales_assets.auto_job_candidates;
--       DROP TABLE sales_assets.auto_job_runs;
--       ALTER TABLE sales_assets.pipeline_config
--         DROP COLUMN auto_jobs_enabled, DROP COLUMN auto_jobs_run_at,
--         DROP COLUMN auto_jobs_calendar_ids, DROP COLUMN auto_jobs_skip_stage_ids,
--         DROP COLUMN auto_jobs_max_per_run;
-- ──────────────────────────────────────────────────────────────────────────────

ALTER TABLE sales_assets.pipeline_config
  ADD COLUMN IF NOT EXISTS auto_jobs_enabled        BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS auto_jobs_run_at         TEXT    NOT NULL DEFAULT '21:00'
                           CHECK (auto_jobs_run_at ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  ADD COLUMN IF NOT EXISTS auto_jobs_calendar_ids   TEXT[],
  ADD COLUMN IF NOT EXISTS auto_jobs_skip_stage_ids TEXT[],
  ADD COLUMN IF NOT EXISTS auto_jobs_max_per_run    INTEGER NOT NULL DEFAULT 15
                           CHECK (auto_jobs_max_per_run BETWEEN 1 AND 100);

CREATE TABLE IF NOT EXISTS sales_assets.auto_job_runs (
  id          BIGINT      PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  run_date    DATE        UNIQUE,                 -- scheduled runs only; manual runs leave it NULL
  kind        TEXT        NOT NULL DEFAULT 'scheduled' CHECK (kind IN ('scheduled', 'manual')),
  status      TEXT        NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'failed')),
  started_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  summary     JSONB,
  error       TEXT
);
CREATE INDEX IF NOT EXISTS auto_job_runs_started_idx ON sales_assets.auto_job_runs (started_at DESC);

CREATE TABLE IF NOT EXISTS sales_assets.auto_job_candidates (
  id             BIGINT      PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  appointment_id TEXT        NOT NULL UNIQUE,
  contact_id     TEXT,
  email          TEXT,
  company        TEXT,
  calendar_id    TEXT,
  calendar_name  TEXT,
  first_call_at  TIMESTAMPTZ,
  rep_slug       TEXT,
  decision       TEXT        NOT NULL,             -- created | skipped | held | gave_up
  reason         TEXT,
  job_id         UUID,
  run_id         BIGINT      REFERENCES sales_assets.auto_job_runs(id) ON DELETE SET NULL,
  attempts       INTEGER     NOT NULL DEFAULT 1,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS auto_job_candidates_run_idx     ON sales_assets.auto_job_candidates (run_id);
CREATE INDEX IF NOT EXISTS auto_job_candidates_updated_idx ON sales_assets.auto_job_candidates (updated_at DESC);

GRANT ALL ON sales_assets.auto_job_runs       TO service_role;
GRANT ALL ON sales_assets.auto_job_candidates TO service_role;
GRANT USAGE, SELECT ON SEQUENCE sales_assets.auto_job_runs_id_seq       TO service_role;
GRANT USAGE, SELECT ON SEQUENCE sales_assets.auto_job_candidates_id_seq TO service_role;

NOTIFY pgrst, 'reload schema';
