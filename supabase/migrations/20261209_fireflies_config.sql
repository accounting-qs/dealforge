-- ──────────────────────────────────────────────────────────────────────────────
-- Fireflies integration config — singleton API-key row
--
-- Stores the Fireflies API key Deal Forge uses for every Fireflies call
-- (New Job picker, extract, auto-jobs, call library sync). Edited in the app via
-- Settings → Integrations → Fireflies (PUT /api/admin/fireflies-config) and read
-- at runtime by getFirefliesKey() in server.js. The FIREFLIES_API_KEY env var is
-- only a fallback, used while no key is saved here.
--
-- Mirrors sales_assets.zoom_config: one singleton row in the sales_assets
-- schema with explicit service_role grants (the non-public schema is not
-- auto-granted, so without these INSERT/UPDATE return 42501).
--
-- Schema review:
--   * Additive and idempotent: CREATE TABLE IF NOT EXISTS + conditional seed.
--     No change to any existing table, no backfill, safe to re-run.
--   * The key is stored as plain text because the server must send it to
--     Fireflies (same as zoom_config.client_secret). It is never returned by any
--     /api route: GET /api/admin/fireflies-config gives only its last 4 chars.
--   * The app reads this table defensively: before this migration runs (or if
--     the row is empty) it falls back to FIREFLIES_API_KEY, exactly as today.
--   * Rollback: DROP TABLE sales_assets.fireflies_config; (the app falls back to
--     the env var).
-- ──────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS sales_assets.fireflies_config (
  id          BIGINT      PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  api_key     TEXT        NOT NULL DEFAULT '',
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Seed a single empty config row if none exists (safe to re-run).
INSERT INTO sales_assets.fireflies_config (api_key)
SELECT ''
WHERE NOT EXISTS (SELECT 1 FROM sales_assets.fireflies_config);

-- RLS on with no policies, like zoom_config: only service_role (which bypasses
-- RLS) can read the key; anon/authenticated get nothing even if granted later.
ALTER TABLE sales_assets.fireflies_config ENABLE ROW LEVEL SECURITY;

GRANT ALL ON sales_assets.fireflies_config TO service_role;
GRANT USAGE, SELECT ON SEQUENCE sales_assets.fireflies_config_id_seq TO service_role;

NOTIFY pgrst, 'reload schema';
