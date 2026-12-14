-- Manual Post-Rollout Cleanup: Drop Legacy D1 v1 Tables
--
-- WARNING: Execute ONLY AFTER:
--   1. Migration `0002_cf_telemetry_v2.sql` has succeeded on remote D1.
--   2. Worker v2 (`bubai-telemetry-worker`) has been deployed and verified via `/healthz`
--      and `/v1/query/{summary,dau,top-errors,turn,trace}`.
--   3. No older Worker v1 revision is still receiving traffic.
--
-- Note: `telemetry_diagnostic_index` is intentionally RETAINED in v2 (holds diagnostic bundle
-- object keys and byte sizes). Only the 3 superseded v1 tables are dropped below.
--
-- Usage:
--   npx --yes wrangler@4 d1 execute bubai-telemetry --remote \
--     --file apps/telemetry/scripts/drop-legacy-v1-tables.sql \
--     --config apps/deploy-cloudflare/bubai-telemetry-worker.toml

DROP TABLE IF EXISTS telemetry_posthog_events;
DROP TABLE IF EXISTS telemetry_client_errors;
DROP TABLE IF EXISTS telemetry_server_logs;
