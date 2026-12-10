-- ──────────────────────────────────────────────────────────────────────────────
-- MCP usage: a lean tool profile per connector, and a log of every MCP call
--
-- Grokbot spends most of its tokens on Deal Forge work: every step re-sends the
-- tool list and every earlier tool answer. Two levers live here:
--
-- 1. mcp_connectors.tool_profile — which tools a connector sees in tools/list.
--    'full' is every tool (what every connector had before this). 'lean' is the
--    short list a bot needs to build, check and edit a job, with short
--    descriptions: about a third of the tokens on every step. Chosen per
--    connector in Settings → Integrations.
--
-- 2. sales_assets.mcp_calls — one row per tools/call (and tools/list), with the
--    connector, tool, job, outcome, time taken and how many bytes went in and
--    out. Bytes out are what lands in the bot's context, so this is the number
--    to watch. Argument VALUES are never stored: they carry prospect PII.
--    Rows older than 90 days are deleted by the app.
--
-- Safe to re-run.
-- ──────────────────────────────────────────────────────────────────────────────

ALTER TABLE sales_assets.mcp_connectors
  ADD COLUMN IF NOT EXISTS tool_profile TEXT NOT NULL DEFAULT 'full';

DO $$ BEGIN
  ALTER TABLE sales_assets.mcp_connectors
    ADD CONSTRAINT mcp_connectors_tool_profile_check CHECK (tool_profile IN ('full', 'lean'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS sales_assets.mcp_calls (
  id             BIGINT      PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  connector_id   BIGINT,               -- null for the env break-glass connector
  connector_name TEXT        NOT NULL DEFAULT '',
  method         TEXT        NOT NULL, -- 'tools/call' | 'tools/list' | 'initialize'
  tool           TEXT,                 -- null unless method = 'tools/call'
  job_id         UUID,
  ok             BOOLEAN     NOT NULL DEFAULT TRUE,
  error_code     TEXT,
  arg_keys       TEXT,                 -- argument names only, comma-separated
  args_bytes     INTEGER     NOT NULL DEFAULT 0,
  result_bytes   INTEGER     NOT NULL DEFAULT 0,
  duration_ms    INTEGER     NOT NULL DEFAULT 0,
  tool_profile   TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS mcp_calls_created_at_idx ON sales_assets.mcp_calls (created_at DESC);
CREATE INDEX IF NOT EXISTS mcp_calls_job_id_idx     ON sales_assets.mcp_calls (job_id) WHERE job_id IS NOT NULL;

-- Same as the other sales_assets config tables: RLS on, the app reaches it with
-- the service role key, which bypasses RLS. Nothing else should read it.
ALTER TABLE sales_assets.mcp_calls ENABLE ROW LEVEL SECURITY;

GRANT ALL ON sales_assets.mcp_calls TO service_role;
GRANT USAGE, SELECT ON SEQUENCE sales_assets.mcp_calls_id_seq TO service_role;

NOTIFY pgrst, 'reload schema';
