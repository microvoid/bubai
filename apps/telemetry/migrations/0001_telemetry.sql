-- BubAI Telemetry Cloudflare D1 Schema (Initial Migration)
-- Timestamps are stored as both ISO-8601 UTC text (`ts`) and epoch milliseconds (`ts_ms`)
-- for efficient range scans, chronological ordering, and scheduled TTL pruning.

CREATE TABLE IF NOT EXISTS telemetry_posthog_events (
  id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  ts_ms INTEGER NOT NULL,
  day TEXT NOT NULL,
  event TEXT NOT NULL,
  distinct_id TEXT NOT NULL,
  app TEXT NOT NULL,
  release TEXT,
  org_id TEXT,
  req_id TEXT,
  turn_id TEXT,
  trace_id TEXT,
  properties_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_posthog_ts_ms
  ON telemetry_posthog_events (ts_ms);

CREATE INDEX IF NOT EXISTS idx_posthog_day_app_distinct
  ON telemetry_posthog_events (day, app, distinct_id);

CREATE INDEX IF NOT EXISTS idx_posthog_event_ts_ms
  ON telemetry_posthog_events (event, ts_ms);

CREATE INDEX IF NOT EXISTS idx_posthog_turn_id
  ON telemetry_posthog_events (turn_id, ts_ms)
  WHERE turn_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_posthog_req_id
  ON telemetry_posthog_events (req_id)
  WHERE req_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS telemetry_client_errors (
  id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  ts_ms INTEGER NOT NULL,
  day TEXT NOT NULL,
  severity TEXT NOT NULL,
  app TEXT NOT NULL,
  service TEXT NOT NULL,
  release TEXT NOT NULL,
  message TEXT NOT NULL,
  source_file TEXT,
  source_line INTEGER,
  fn_name TEXT,
  symbolicated INTEGER NOT NULL DEFAULT 0,
  user_id TEXT,
  org_id TEXT,
  req_id TEXT,
  turn_id TEXT,
  trace_id TEXT,
  payload_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_client_errors_ts_ms
  ON telemetry_client_errors (ts_ms);

CREATE INDEX IF NOT EXISTS idx_client_errors_day_app
  ON telemetry_client_errors (day, app, ts_ms);

CREATE INDEX IF NOT EXISTS idx_client_errors_group_ts_ms
  ON telemetry_client_errors (ts_ms, service, release, source_file, source_line, fn_name);

CREATE INDEX IF NOT EXISTS idx_client_errors_turn_id
  ON telemetry_client_errors (turn_id, ts_ms)
  WHERE turn_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_client_errors_req_id
  ON telemetry_client_errors (req_id)
  WHERE req_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS telemetry_diagnostic_index (
  ticket_id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  ts_ms INTEGER NOT NULL,
  object_key TEXT NOT NULL,
  uploaded_bytes INTEGER NOT NULL,
  app TEXT,
  release TEXT,
  platform TEXT,
  user_id TEXT,
  org_id TEXT,
  req_id TEXT,
  turn_id TEXT,
  trace_id TEXT,
  metadata_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_diagnostic_index_ts_ms
  ON telemetry_diagnostic_index (ts_ms);

CREATE INDEX IF NOT EXISTS idx_diagnostic_index_turn_id
  ON telemetry_diagnostic_index (turn_id, ts_ms)
  WHERE turn_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_diagnostic_index_req_id
  ON telemetry_diagnostic_index (req_id)
  WHERE req_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS telemetry_server_logs (
  id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  ts_ms INTEGER NOT NULL,
  severity TEXT NOT NULL,
  service TEXT NOT NULL,
  release TEXT,
  event TEXT,
  message TEXT NOT NULL,
  duration_ms REAL,
  http_route TEXT,
  status_code INTEGER,
  user_id TEXT,
  org_id TEXT,
  req_id TEXT,
  turn_id TEXT,
  trace_id TEXT,
  payload_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_server_logs_ts_ms
  ON telemetry_server_logs (ts_ms);

CREATE INDEX IF NOT EXISTS idx_server_logs_severity_ts_ms
  ON telemetry_server_logs (severity, ts_ms);

CREATE INDEX IF NOT EXISTS idx_server_logs_service_ts_ms
  ON telemetry_server_logs (service, ts_ms);

CREATE INDEX IF NOT EXISTS idx_server_logs_turn_id
  ON telemetry_server_logs (turn_id, ts_ms)
  WHERE turn_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_server_logs_req_id
  ON telemetry_server_logs (req_id)
  WHERE req_id IS NOT NULL;
