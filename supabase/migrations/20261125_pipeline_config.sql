-- ──────────────────────────────────────────────────────────────────────────────
-- Pipeline config — singleton row
--
-- Settings for how pipeline steps run, edited in the app via Settings → Pipeline
-- (PUT /api/admin/pipeline-config) and read by the worker at runtime. First
-- setting: which Claude model the Market Research TAM step uses.
--
-- Mirrors sales_assets.sop_config: one singleton row in the sales_assets schema
-- with explicit service_role grants (the non-public schema is not auto-granted,
-- so without these INSERT/UPDATE return 42501).
--
-- Schema review:
--   * Additive and idempotent: CREATE TABLE IF NOT EXISTS + conditional seed.
--     No change to any existing table, no backfill, safe to re-run.
--   * CHECK keeps the column to the models the code knows; the server also
--     validates against the same list, and reads fall back to the default when
--     the table or row is missing, so the app works before this migration runs.
--   * Rollback: DROP TABLE sales_assets.pipeline_config; (the app falls back to
--     the default model).
-- ──────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS sales_assets.pipeline_config (
  id                 BIGINT      PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  tam_research_model TEXT        NOT NULL DEFAULT 'claude-sonnet-5-5'
                     CHECK (tam_research_model IN ('claude-opus-5-5', 'claude-sonnet-5-5')),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Seed a single config row if none exists (safe to re-run).
INSERT INTO sales_assets.pipeline_config (tam_research_model)
SELECT 'claude-sonnet-5-5'
WHERE NOT EXISTS (SELECT 1 FROM sales_assets.pipeline_config);

GRANT ALL ON sales_assets.pipeline_config TO service_role;
GRANT USAGE, SELECT ON SEQUENCE sales_assets.pipeline_config_id_seq TO service_role;

NOTIFY pgrst, 'reload schema';
