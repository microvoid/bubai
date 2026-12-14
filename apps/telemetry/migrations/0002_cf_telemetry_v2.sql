-- BubAI Telemetry Cloudflare D1 v2 Schema (Zero-Downtime Additive + Idempotent Backfill Migration)
--
-- Pure Cloudflare Serverless stack:
--   1. Unified wide hot-index table `telemetry_events` (reuses SQLite rowid via `seq INTEGER PRIMARY KEY`,
--      zero hidden PK index, 4 restrained indexes for low write amplification).
--   2. Sentry-style cross-release error rollup table `telemetry_error_issues` (single index).
--   3. Retains `telemetry_diagnostic_index` in-place with an added partial `trace_id` index.
--   4. Does NOT drop legacy v1 tables during rolling deployment; after Worker v2 is deployed and verified,
--      run `apps/telemetry/scripts/drop-legacy-v1-tables.sql` manually.

CREATE TABLE IF NOT EXISTS telemetry_events (
  seq INTEGER PRIMARY KEY,
  event_id TEXT,
  ts_ms INTEGER NOT NULL,
  day_key INTEGER NOT NULL,
  stream TEXT NOT NULL,
  severity_num INTEGER NOT NULL,
  app TEXT NOT NULL,
  service TEXT NOT NULL,
  release TEXT,
  event TEXT,
  actor_id TEXT,
  org_id TEXT,
  req_id TEXT,
  turn_id TEXT,
  trace_id TEXT,
  message TEXT,
  duration_ms REAL,
  http_route TEXT,
  status_code INTEGER,
  extra_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_events_stream_ts
  ON telemetry_events (stream, ts_ms);

CREATE INDEX IF NOT EXISTS idx_events_turn_ts
  ON telemetry_events (turn_id, ts_ms)
  WHERE turn_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_events_trace_ts
  ON telemetry_events (trace_id, ts_ms)
  WHERE trace_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_events_req_id
  ON telemetry_events (req_id)
  WHERE req_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS telemetry_error_issues (
  fingerprint TEXT PRIMARY KEY,
  app TEXT NOT NULL,
  service TEXT NOT NULL,
  severity_num INTEGER NOT NULL,
  source_file TEXT,
  source_line INTEGER,
  fn_name TEXT,
  symbolicated INTEGER NOT NULL DEFAULT 0,
  sample_message TEXT NOT NULL,
  first_release TEXT,
  last_release TEXT,
  first_seen_ms INTEGER NOT NULL,
  last_seen_ms INTEGER NOT NULL,
  occurrences INTEGER NOT NULL DEFAULT 1,
  last_event_id TEXT,
  last_turn_id TEXT,
  last_trace_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_error_issues_last_seen
  ON telemetry_error_issues (last_seen_ms DESC, occurrences DESC);

CREATE INDEX IF NOT EXISTS idx_diagnostic_index_trace_id
  ON telemetry_diagnostic_index (trace_id, ts_ms)
  WHERE trace_id IS NOT NULL;

-- Drop redundant v1 index (superseded by idx_client_errors_group_ts_ms and v2 telemetry_events)
DROP INDEX IF EXISTS idx_client_errors_ts_ms;

-- ---------------------------------------------------------------------------
-- Idempotent Backfill: v1 4 tables -> telemetry_events + telemetry_error_issues
-- ---------------------------------------------------------------------------

-- 1) Backfill telemetry_posthog_events -> telemetry_events
INSERT INTO telemetry_events (
  event_id, ts_ms, day_key, stream, severity_num, app, service, release,
  event, actor_id, org_id, req_id, turn_id, trace_id, message,
  duration_ms, http_route, status_code, extra_json
)
SELECT
  p.id,
  p.ts_ms,
  CAST(REPLACE(p.day, '-', '') AS INTEGER),
  'posthog_event',
  9,
  p.app,
  p.app,
  p.release,
  p.event,
  p.distinct_id,
  p.org_id,
  p.req_id,
  p.turn_id,
  p.trace_id,
  NULL,
  NULL,
  NULL,
  NULL,
  p.properties_json
FROM telemetry_posthog_events p
WHERE NOT EXISTS (
  SELECT 1
  FROM telemetry_events e
  WHERE e.stream = 'posthog_event'
    AND e.event_id = p.id
);

-- 2) Backfill telemetry_client_errors -> telemetry_events
--    Uses a deterministic legacy fingerprint (excluding release and volatile line number)
--    matching the fingerprint populated in telemetry_error_issues below.
INSERT INTO telemetry_events (
  event_id, ts_ms, day_key, stream, severity_num, app, service, release,
  event, actor_id, org_id, req_id, turn_id, trace_id, message,
  duration_ms, http_route, status_code, extra_json
)
SELECT
  c.id,
  c.ts_ms,
  CAST(REPLACE(c.day, '-', '') AS INTEGER),
  'client_error',
  CASE UPPER(COALESCE(c.severity, 'ERROR'))
    WHEN 'DEFAULT' THEN 0
    WHEN 'TRACE' THEN 5
    WHEN 'DEBUG' THEN 5
    WHEN 'INFO' THEN 9
    WHEN 'NOTICE' THEN 10
    WHEN 'WARN' THEN 13
    WHEN 'WARNING' THEN 13
    WHEN 'ERROR' THEN 17
    WHEN 'CRITICAL' THEN 21
    WHEN 'FATAL' THEN 21
    WHEN 'ALERT' THEN 22
    WHEN 'EMERGENCY' THEN 23
    ELSE 17
  END,
  c.app,
  c.service,
  c.release,
  CASE
    WHEN c.source_file IS NOT NULL AND TRIM(c.source_file) <> ''
      THEN 'legacy:loc|' || LOWER(c.app) || '|' || LOWER(c.service) || '|' || TRIM(c.source_file) || '|' || COALESCE(TRIM(c.fn_name), '')
    ELSE 'legacy:msg|' || LOWER(c.app) || '|' || LOWER(c.service) || '|' || SUBSTR(c.message, 1, 200)
  END,
  c.user_id,
  c.org_id,
  c.req_id,
  c.turn_id,
  c.trace_id,
  c.message,
  NULL,
  NULL,
  NULL,
  c.payload_json
FROM telemetry_client_errors c
WHERE NOT EXISTS (
  SELECT 1
  FROM telemetry_events e
  WHERE e.stream = 'client_error'
    AND e.event_id = c.id
);

-- 3) Backfill telemetry_client_errors -> telemetry_error_issues (idempotent via fingerprint PK)
WITH v1_errors_fp AS (
  SELECT
    CASE
      WHEN c.source_file IS NOT NULL AND TRIM(c.source_file) <> ''
        THEN 'legacy:loc|' || LOWER(c.app) || '|' || LOWER(c.service) || '|' || TRIM(c.source_file) || '|' || COALESCE(TRIM(c.fn_name), '')
      ELSE 'legacy:msg|' || LOWER(c.app) || '|' || LOWER(c.service) || '|' || SUBSTR(c.message, 1, 200)
    END AS fingerprint,
    c.id,
    c.ts_ms,
    c.app,
    c.service,
    CASE UPPER(COALESCE(c.severity, 'ERROR'))
      WHEN 'DEFAULT' THEN 0
      WHEN 'TRACE' THEN 5
      WHEN 'DEBUG' THEN 5
      WHEN 'INFO' THEN 9
      WHEN 'NOTICE' THEN 10
      WHEN 'WARN' THEN 13
      WHEN 'WARNING' THEN 13
      WHEN 'ERROR' THEN 17
      WHEN 'CRITICAL' THEN 21
      WHEN 'FATAL' THEN 21
      WHEN 'ALERT' THEN 22
      WHEN 'EMERGENCY' THEN 23
      ELSE 17
    END AS severity_num,
    c.release,
    c.source_file,
    c.source_line,
    c.fn_name,
    c.symbolicated,
    c.message,
    c.turn_id,
    c.trace_id
  FROM telemetry_client_errors c
),
ranked AS (
  SELECT
    fingerprint,
    app,
    service,
    severity_num,
    release,
    source_file,
    source_line,
    fn_name,
    symbolicated,
    message,
    id,
    ts_ms,
    turn_id,
    trace_id,
    ROW_NUMBER() OVER (PARTITION BY fingerprint ORDER BY ts_ms ASC, id ASC) AS rn_first,
    ROW_NUMBER() OVER (PARTITION BY fingerprint ORDER BY ts_ms DESC, id DESC) AS rn_last
  FROM v1_errors_fp
),
agg AS (
  SELECT
    fingerprint,
    MAX(severity_num) AS max_severity_num,
    MAX(symbolicated) AS max_symbolicated,
    MIN(ts_ms) AS first_seen_ms,
    MAX(ts_ms) AS last_seen_ms,
    COUNT(*) AS occurrences
  FROM v1_errors_fp
  GROUP BY fingerprint
)
INSERT OR IGNORE INTO telemetry_error_issues (
  fingerprint, app, service, severity_num, source_file, source_line, fn_name,
  symbolicated, sample_message, first_release, last_release,
  first_seen_ms, last_seen_ms, occurrences, last_event_id, last_turn_id, last_trace_id
)
SELECT
  a.fingerprint,
  l.app,
  l.service,
  a.max_severity_num,
  l.source_file,
  l.source_line,
  l.fn_name,
  a.max_symbolicated,
  l.message,
  f.release,
  l.release,
  a.first_seen_ms,
  a.last_seen_ms,
  a.occurrences,
  l.id,
  l.turn_id,
  l.trace_id
FROM agg a
JOIN ranked f ON f.fingerprint = a.fingerprint AND f.rn_first = 1
JOIN ranked l ON l.fingerprint = a.fingerprint AND l.rn_last = 1;

-- 4) Backfill telemetry_diagnostic_index -> telemetry_events marker rows
INSERT INTO telemetry_events (
  event_id, ts_ms, day_key, stream, severity_num, app, service, release,
  event, actor_id, org_id, req_id, turn_id, trace_id, message,
  duration_ms, http_route, status_code, extra_json
)
SELECT
  d.ticket_id,
  d.ts_ms,
  CAST(strftime('%Y%m%d', d.ts_ms / 1000, 'unixepoch') AS INTEGER),
  'diagnostic_index',
  9,
  COALESCE(NULLIF(TRIM(d.app), ''), 'diagnostics'),
  COALESCE(NULLIF(TRIM(d.app), ''), 'diagnostics'),
  d.release,
  d.ticket_id,
  d.user_id,
  d.org_id,
  d.req_id,
  d.turn_id,
  d.trace_id,
  d.ticket_id,
  NULL,
  NULL,
  NULL,
  d.metadata_json
FROM telemetry_diagnostic_index d
WHERE NOT EXISTS (
  SELECT 1
  FROM telemetry_events e
  WHERE e.stream = 'diagnostic_index'
    AND e.event_id = d.ticket_id
);

-- 5) Backfill telemetry_server_logs -> telemetry_events
INSERT INTO telemetry_events (
  event_id, ts_ms, day_key, stream, severity_num, app, service, release,
  event, actor_id, org_id, req_id, turn_id, trace_id, message,
  duration_ms, http_route, status_code, extra_json
)
SELECT
  s.id,
  s.ts_ms,
  CAST(strftime('%Y%m%d', s.ts_ms / 1000, 'unixepoch') AS INTEGER),
  'server',
  CASE UPPER(COALESCE(s.severity, 'INFO'))
    WHEN 'DEFAULT' THEN 0
    WHEN 'TRACE' THEN 5
    WHEN 'DEBUG' THEN 5
    WHEN 'INFO' THEN 9
    WHEN 'NOTICE' THEN 10
    WHEN 'WARN' THEN 13
    WHEN 'WARNING' THEN 13
    WHEN 'ERROR' THEN 17
    WHEN 'CRITICAL' THEN 21
    WHEN 'FATAL' THEN 21
    WHEN 'ALERT' THEN 22
    WHEN 'EMERGENCY' THEN 23
    ELSE 9
  END,
  CASE
    WHEN s.service LIKE 'bubai-%' AND LENGTH(s.service) > 6 THEN SUBSTR(s.service, 7)
    WHEN COALESCE(TRIM(s.service), '') <> '' THEN TRIM(s.service)
    ELSE 'api'
  END,
  s.service,
  s.release,
  s.event,
  s.user_id,
  s.org_id,
  s.req_id,
  s.turn_id,
  s.trace_id,
  s.message,
  s.duration_ms,
  s.http_route,
  s.status_code,
  s.payload_json
FROM telemetry_server_logs s
WHERE NOT EXISTS (
  SELECT 1
  FROM telemetry_events e
  WHERE e.stream = 'server'
    AND e.event_id = s.id
);
