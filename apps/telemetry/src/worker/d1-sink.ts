import {
  GCP_TRACE_FIELD,
  type GcpDiagnosticIndexRecord,
  type GcpPosthogEventRecord,
  type GcpReportedErrorEvent,
  type GcpServerLogRecord,
  type GcpTelemetryLogRecord,
  parseTraceparent,
} from '@bubai/telemetry';
import { randomHex, utf8ByteLength } from './crypto-utils.js';
import {
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  DEFAULT_D1_ERROR_RETENTION_DAYS,
  DEFAULT_D1_RETENTION_DAYS,
  type TelemetryWorkerEnv,
  getRecordTraceId,
  parsePositiveInt,
} from './types.js';

export const D1_MAX_BATCH_SIZE = 50;
export const D1_MAX_JSON_PAYLOAD_BYTES = 64 * 1024; // 64 KiB
export const D1_MAX_MESSAGE_BYTES = 16 * 1024; // 16 KiB

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const TRACE_ID_HEX_RE = /^[0-9a-f]{32}$/;
const ALL_ZEROS_TRACE_ID = '00000000000000000000000000000000';
const GCP_TRACE_SUFFIX_RE = /\/traces\/([0-9a-f]{32})$/i;

export const INSERT_POSTHOG_SQL = `INSERT OR IGNORE INTO telemetry_posthog_events (
  id, ts, ts_ms, day, event, distinct_id, app, release, org_id, req_id, turn_id, trace_id, properties_json
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

export const INSERT_CLIENT_ERROR_SQL = `INSERT OR IGNORE INTO telemetry_client_errors (
  id, ts, ts_ms, day, severity, app, service, release, message, source_file, source_line, fn_name, symbolicated, user_id, org_id, req_id, turn_id, trace_id, payload_json
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

export const INSERT_DIAGNOSTIC_INDEX_SQL = `INSERT OR REPLACE INTO telemetry_diagnostic_index (
  ticket_id, ts, ts_ms, object_key, uploaded_bytes, app, release, platform, user_id, org_id, req_id, turn_id, trace_id, metadata_json
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

export const INSERT_SERVER_LOG_SQL = `INSERT OR IGNORE INTO telemetry_server_logs (
  id, ts, ts_ms, severity, service, release, event, message, duration_ms, http_route, status_code, user_id, org_id, req_id, turn_id, trace_id, payload_json
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

export const PRUNE_POSTHOG_SQL = 'DELETE FROM telemetry_posthog_events WHERE ts_ms < ?';
export const PRUNE_SERVER_LOGS_SQL = 'DELETE FROM telemetry_server_logs WHERE ts_ms < ?';
export const PRUNE_CLIENT_ERRORS_SQL = 'DELETE FROM telemetry_client_errors WHERE ts_ms < ?';
export const PRUNE_DIAGNOSTIC_INDEX_SQL = 'DELETE FROM telemetry_diagnostic_index WHERE ts_ms < ?';

export const QUERY_DAU_SQL = `SELECT
  day,
  app,
  COUNT(DISTINCT distinct_id) AS dau,
  COUNT(*) AS total_events
FROM telemetry_posthog_events
WHERE ts_ms >= ?
GROUP BY day, app
ORDER BY day DESC, dau DESC`;

export const QUERY_TOP_ERRORS_SQL = `SELECT
  app,
  service,
  release,
  source_file,
  source_line,
  fn_name,
  MAX(symbolicated) AS symbolicated,
  MAX(ts) AS last_seen,
  MIN(message) AS sample_message,
  COUNT(*) AS occurrences
FROM telemetry_client_errors
WHERE ts_ms >= ?
GROUP BY app, service, release, source_file, source_line, fn_name
ORDER BY occurrences DESC, last_seen DESC
LIMIT ?`;

export const QUERY_TURN_TIMELINE_SQL = `SELECT
  ts,
  ts_ms,
  severity,
  stream,
  service,
  summary,
  req_id,
  trace_id
FROM (
  SELECT
    ts,
    ts_ms,
    'INFO' AS severity,
    'posthog_event' AS stream,
    app AS service,
    event AS summary,
    req_id,
    trace_id
  FROM telemetry_posthog_events
  WHERE turn_id = ?
  UNION ALL
  SELECT
    ts,
    ts_ms,
    severity,
    'client_error' AS stream,
    service,
    message AS summary,
    req_id,
    trace_id
  FROM telemetry_client_errors
  WHERE turn_id = ?
  UNION ALL
  SELECT
    ts,
    ts_ms,
    'INFO' AS severity,
    'diagnostic_index' AS stream,
    COALESCE(app, 'diagnostics') AS service,
    ticket_id AS summary,
    req_id,
    trace_id
  FROM telemetry_diagnostic_index
  WHERE turn_id = ?
  UNION ALL
  SELECT
    ts,
    ts_ms,
    severity,
    'server' AS stream,
    service,
    COALESCE(NULLIF(event, ''), message) AS summary,
    req_id,
    trace_id
  FROM telemetry_server_logs
  WHERE turn_id = ?
) AS timeline
ORDER BY ts_ms ASC, ts ASC
LIMIT ?`;

export const QUERY_SUMMARY_POSTHOG_SQL = `SELECT
  COUNT(*) AS count,
  COUNT(DISTINCT distinct_id) AS unique_users
FROM telemetry_posthog_events
WHERE ts_ms >= ?`;

export const QUERY_SUMMARY_ERRORS_SQL = `SELECT
  COUNT(*) AS count,
  COUNT(DISTINCT user_id) AS affected_users
FROM telemetry_client_errors
WHERE ts_ms >= ?`;

export const QUERY_SUMMARY_DIAGNOSTICS_SQL = `SELECT
  COUNT(*) AS count,
  COALESCE(SUM(uploaded_bytes), 0) AS total_bytes
FROM telemetry_diagnostic_index
WHERE ts_ms >= ?`;

export const QUERY_SUMMARY_SERVER_SQL = `SELECT
  COUNT(*) AS count,
  COALESCE(
    SUM(CASE WHEN severity IN ('ERROR', 'CRITICAL', 'ALERT', 'EMERGENCY') THEN 1 ELSE 0 END),
    0
  ) AS error_count
FROM telemetry_server_logs
WHERE ts_ms >= ?`;

export interface PruneTelemetryResult {
  skipped: boolean;
  retentionDays: number;
  errorRetentionDays: number;
  cutoffMs: number;
  errorCutoffMs: number;
  deleted: {
    posthog_events: number;
    client_errors: number;
    diagnostic_index: number;
    server_logs: number;
  };
}

export interface DauQueryRow {
  day: string;
  app: string;
  dau: number;
  total_events: number;
}

export interface TopErrorQueryRow {
  app: string;
  service: string;
  release: string;
  source_file: string | null;
  source_line: number | null;
  fn_name: string | null;
  symbolicated: number;
  last_seen: string;
  sample_message: string;
  occurrences: number;
}

export interface TurnTimelineRow {
  ts: string;
  ts_ms: number;
  severity: string;
  stream: string;
  service: string;
  summary: string;
  req_id: string | null;
  trace_id: string | null;
}

export interface TelemetrySummaryResult {
  posthogEvents: number;
  uniqueUsers: number;
  clientErrors: number;
  affectedUsers: number;
  diagnosticBundles: number;
  diagnosticBytes: number;
  serverLogs: number;
  serverErrors: number;
}

function generateRecordId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return randomHex(16);
}

function readNonEmptyString(...candidates: unknown[]): string | null {
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (trimmed) return trimmed;
    }
  }
  return null;
}

function readFiniteNumber(...candidates: unknown[]): number | null {
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate)) {
      return candidate;
    }
  }
  return null;
}

function readFiniteInt(...candidates: unknown[]): number | null {
  const num = readFiniteNumber(...candidates);
  return num === null ? null : Math.trunc(num);
}

function normalizeTimestamp(raw: string | undefined): { ts: string; tsMs: number; day: string } {
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) {
      const iso = new Date(parsed).toISOString();
      return { ts: iso, tsMs: parsed, day: iso.slice(0, 10) };
    }
  }
  const now = Date.now();
  const iso = new Date(now).toISOString();
  return { ts: iso, tsMs: now, day: iso.slice(0, 10) };
}

function avoidSplitSurrogate(str: string, endIndex: number): number {
  if (endIndex <= 0 || endIndex >= str.length) return endIndex;
  const code = str.charCodeAt(endIndex - 1);
  // High surrogate (0xD800..0xDBFF) must not be separated from its low surrogate
  if (code >= 0xd800 && code <= 0xdbff) {
    return endIndex - 1;
  }
  return endIndex;
}

export function truncateTextToBytes(input: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (utf8ByteLength(input) <= maxBytes) return input;

  const suffix = '...[TRUNCATED]';
  const suffixBytes = utf8ByteLength(suffix);
  const budget = Math.max(0, maxBytes - suffixBytes);
  if (budget === 0) {
    return suffix.slice(0, maxBytes);
  }

  let lo = 0;
  let hi = Math.min(input.length, budget);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const safeMid = avoidSplitSurrogate(input, mid);
    if (utf8ByteLength(input.slice(0, safeMid)) <= budget) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  const end = avoidSplitSurrogate(input, lo);
  return `${input.slice(0, end)}${suffix}`;
}

/**
 * Serializes a value to JSON while guaranteeing the resulting UTF-8 byte length
 * does not exceed `maxBytes` (default 64 KiB) AND remains valid JSON.
 */
export function serializeJsonWithLimit(
  value: unknown,
  maxBytes = D1_MAX_JSON_PAYLOAD_BYTES,
): string {
  let serialized: string;
  try {
    serialized = JSON.stringify(value ?? {});
    if (serialized === undefined) {
      serialized = '{}';
    }
  } catch {
    serialized = '{"_error":"unserializable"}';
  }

  const originalBytes = utf8ByteLength(serialized);
  if (originalBytes <= maxBytes) {
    return serialized;
  }

  const makeEnvelope = (charLen: number): string => {
    const end = avoidSplitSurrogate(serialized, charLen);
    return JSON.stringify({
      _truncated: true,
      _originalBytes: originalBytes,
      preview: serialized.slice(0, end),
    });
  };

  let lo = 0;
  let hi = Math.min(serialized.length, maxBytes);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (utf8ByteLength(makeEnvelope(mid)) <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  const bounded = makeEnvelope(lo);
  if (utf8ByteLength(bounded) <= maxBytes) {
    return bounded;
  }

  return JSON.stringify({ _truncated: true, _originalBytes: originalBytes });
}

function extractTraceId(record: GcpTelemetryLogRecord): string | null {
  const gcpTrace = record[GCP_TRACE_FIELD];
  if (typeof gcpTrace === 'string' && gcpTrace.trim()) {
    const match = GCP_TRACE_SUFFIX_RE.exec(gcpTrace.trim());
    if (match?.[1]) {
      return match[1].toLowerCase();
    }
    const lower = gcpTrace.trim().toLowerCase();
    if (TRACE_ID_HEX_RE.test(lower) && lower !== ALL_ZEROS_TRACE_ID) {
      return lower;
    }
  }

  const attached = getRecordTraceId(record);
  if (attached && TRACE_ID_HEX_RE.test(attached) && attached !== ALL_ZEROS_TRACE_ID) {
    return attached;
  }

  const raw = record as Record<string, unknown>;
  if (typeof raw.trace_id === 'string') {
    const cleaned = raw.trace_id.trim().toLowerCase();
    if (TRACE_ID_HEX_RE.test(cleaned) && cleaned !== ALL_ZEROS_TRACE_ID) {
      return cleaned;
    }
  }
  if (typeof raw.traceparent === 'string') {
    const parsed = parseTraceparent(raw.traceparent);
    if (parsed) return parsed.traceId;
  }

  return null;
}

function inferAppFromService(service: string | undefined): string | null {
  if (!service) return null;
  const trimmed = service.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('bubai-')) {
    return trimmed.slice('bubai-'.length) || null;
  }
  return trimmed;
}

function buildPosthogStatement(
  db: D1DatabaseLike,
  record: GcpPosthogEventRecord,
): D1PreparedStatementLike {
  const { ts, tsMs, day } = normalizeTimestamp(record.timestamp);
  const props =
    record.properties && typeof record.properties === 'object' ? record.properties : {};
  const id = readNonEmptyString(record.uuid) ?? generateRecordId();
  const app = readNonEmptyString(props.app, props.$lib) ?? 'unknown';
  const release = readNonEmptyString(props.release, props.$app_version, props.app_version);
  const orgId = readNonEmptyString(record.org_id, props.org_id);
  const reqId = readNonEmptyString(record.req_id);
  const turnId = readNonEmptyString(record['bubai.turn_id']);
  const traceId = extractTraceId(record);
  const propertiesJson = serializeJsonWithLimit(props, D1_MAX_JSON_PAYLOAD_BYTES);

  return db
    .prepare(INSERT_POSTHOG_SQL)
    .bind(
      id,
      ts,
      tsMs,
      day,
      record.event,
      record.distinct_id || 'anonymous',
      app,
      release,
      orgId,
      reqId,
      turnId,
      traceId,
      propertiesJson,
    );
}

function buildClientErrorStatement(
  db: D1DatabaseLike,
  record: GcpReportedErrorEvent,
): D1PreparedStatementLike {
  const { ts, tsMs, day } = normalizeTimestamp(record.timestamp);
  const id = readNonEmptyString(record.sentry?.event_id) ?? generateRecordId();
  const service = readNonEmptyString(record.serviceContext?.service) ?? 'bubai-telemetry';
  const app =
    readNonEmptyString(record.sentry?.app) ?? inferAppFromService(service) ?? 'unknown';
  const release =
    readNonEmptyString(record.serviceContext?.version, record.sentry?.release) ?? 'unknown';
  const message = truncateTextToBytes(
    readNonEmptyString(record.message) ?? 'Client error event',
    D1_MAX_MESSAGE_BYTES,
  );
  const loc = record.context?.reportLocation;
  const sourceFile = readNonEmptyString(loc?.filePath);
  const sourceLine = readFiniteInt(loc?.lineNumber);
  const fnName = readNonEmptyString(loc?.functionName);
  const symbolicated = record.sentry?.symbolicated ? 1 : 0;
  const userId = readNonEmptyString(record.user_id, record.context?.user);
  const orgId = readNonEmptyString(record.org_id);
  const reqId = readNonEmptyString(record.req_id);
  const turnId = readNonEmptyString(record['bubai.turn_id']);
  const traceId = extractTraceId(record);
  const payloadJson = serializeJsonWithLimit(record, D1_MAX_JSON_PAYLOAD_BYTES);

  return db
    .prepare(INSERT_CLIENT_ERROR_SQL)
    .bind(
      id,
      ts,
      tsMs,
      day,
      record.severity || 'ERROR',
      app,
      service,
      release,
      message,
      sourceFile,
      sourceLine,
      fnName,
      symbolicated,
      userId,
      orgId,
      reqId,
      turnId,
      traceId,
      payloadJson,
    );
}

function buildDiagnosticIndexStatement(
  db: D1DatabaseLike,
  record: GcpDiagnosticIndexRecord,
): D1PreparedStatementLike {
  const { ts, tsMs } = normalizeTimestamp(record.uploaded_at ?? record.timestamp);
  const uploadedBytes = Math.max(0, readFiniteInt(record.uploaded_bytes) ?? 0);
  const app = readNonEmptyString(record.app);
  const release = readNonEmptyString(record.release);
  const platform = readNonEmptyString(record.platform);
  const userId = readNonEmptyString(record.user_id);
  const orgId = readNonEmptyString(record.org_id);
  const reqId = readNonEmptyString(record.req_id);
  const turnId = readNonEmptyString(record['bubai.turn_id']);
  const traceId = extractTraceId(record);
  const metadataJson = serializeJsonWithLimit(record.metadata ?? {}, D1_MAX_JSON_PAYLOAD_BYTES);

  return db
    .prepare(INSERT_DIAGNOSTIC_INDEX_SQL)
    .bind(
      record.ticket_id,
      ts,
      tsMs,
      record.object_key,
      uploadedBytes,
      app,
      release,
      platform,
      userId,
      orgId,
      reqId,
      turnId,
      traceId,
      metadataJson,
    );
}

function buildServerLogStatement(
  db: D1DatabaseLike,
  record: GcpServerLogRecord | GcpReportedErrorEvent,
): D1PreparedStatementLike {
  const raw = record as Record<string, unknown>;
  const { ts, tsMs } = normalizeTimestamp(record.timestamp);
  const id = readNonEmptyString(raw.id, raw.event_id, raw.uuid) ?? generateRecordId();
  const severity = readNonEmptyString(record.severity) ?? 'INFO';
  const service = readNonEmptyString(record.serviceContext?.service, raw.service) ?? 'bubai-api';
  const release = readNonEmptyString(record.serviceContext?.version, raw.release, raw.version);
  const event = readNonEmptyString(raw.event, raw.event_name);
  const message = truncateTextToBytes(
    readNonEmptyString(record.message, raw.msg, event) ?? '',
    D1_MAX_MESSAGE_BYTES,
  );
  const durationMs = readFiniteNumber(raw.duration_ms, raw.durationMs, raw.latency_ms);
  const httpRequest =
    raw.httpRequest && typeof raw.httpRequest === 'object'
      ? (raw.httpRequest as Record<string, unknown>)
      : undefined;
  const contextObj =
    raw.context && typeof raw.context === 'object'
      ? (raw.context as Record<string, unknown>)
      : undefined;
  const contextHttpRequest =
    contextObj?.httpRequest && typeof contextObj.httpRequest === 'object'
      ? (contextObj.httpRequest as Record<string, unknown>)
      : undefined;
  const reqObj =
    raw.req && typeof raw.req === 'object' ? (raw.req as Record<string, unknown>) : undefined;
  const resObj =
    raw.res && typeof raw.res === 'object' ? (raw.res as Record<string, unknown>) : undefined;
  const httpRoute = readNonEmptyString(
    raw.http_route,
    raw.httpRoute,
    raw.route,
    httpRequest?.url,
    reqObj?.url,
    contextHttpRequest?.url,
  );
  const statusCode = readFiniteInt(
    raw.status_code,
    raw.statusCode,
    httpRequest?.status,
    resObj?.statusCode,
    contextHttpRequest?.responseStatusCode,
  );
  const userId = readNonEmptyString(record.user_id, raw.userId, contextObj?.user);
  const orgId = readNonEmptyString(record.org_id, raw.orgId);
  const reqId = readNonEmptyString(record.req_id, raw.reqId, raw.request_id, raw.requestId);
  const turnId = readNonEmptyString(record['bubai.turn_id'], raw.turn_id, raw.turnId);
  const traceId = extractTraceId(record);
  const payloadJson = serializeJsonWithLimit(record, D1_MAX_JSON_PAYLOAD_BYTES);

  return db
    .prepare(INSERT_SERVER_LOG_SQL)
    .bind(
      id,
      ts,
      tsMs,
      severity,
      service,
      release,
      event,
      message,
      durationMs,
      httpRoute,
      statusCode,
      userId,
      orgId,
      reqId,
      turnId,
      traceId,
      payloadJson,
    );
}

export function buildD1InsertStatement(
  db: D1DatabaseLike,
  record: GcpTelemetryLogRecord,
): D1PreparedStatementLike {
  switch (record.stream) {
    case 'posthog_event':
      return buildPosthogStatement(db, record);
    case 'client_error':
      return buildClientErrorStatement(db, record);
    case 'diagnostic_index':
      return buildDiagnosticIndexStatement(db, record);
    case 'server':
      return buildServerLogStatement(db, record);
  }
}

export async function writeRecordsToD1(
  records: GcpTelemetryLogRecord[],
  db: D1DatabaseLike,
): Promise<number> {
  if (records.length === 0) return 0;

  const statements = records.map((record) => buildD1InsertStatement(db, record));
  let written = 0;

  for (let i = 0; i < statements.length; i += D1_MAX_BATCH_SIZE) {
    const chunk = statements.slice(i, i + D1_MAX_BATCH_SIZE);
    const results = await db.batch(chunk);
    for (const res of results) {
      if (res && res.success === false) {
        throw new Error(res.error || 'D1 batch write returned success=false');
      }
    }
    written += chunk.length;
  }

  return written;
}

export async function pruneExpiredTelemetry(
  env: TelemetryWorkerEnv,
  nowMs = Date.now(),
): Promise<PruneTelemetryResult> {
  const retentionDays = parsePositiveInt(
    env.TELEMETRY_D1_RETENTION_DAYS,
    DEFAULT_D1_RETENTION_DAYS,
  );
  const errorRetentionDays = parsePositiveInt(
    env.TELEMETRY_D1_ERROR_RETENTION_DAYS,
    DEFAULT_D1_ERROR_RETENTION_DAYS,
  );
  const cutoffMs = nowMs - retentionDays * DAY_MS;
  const errorCutoffMs = nowMs - errorRetentionDays * DAY_MS;

  if (!env.TELEMETRY_DB) {
    return {
      skipped: true,
      retentionDays,
      errorRetentionDays,
      cutoffMs,
      errorCutoffMs,
      deleted: {
        posthog_events: 0,
        client_errors: 0,
        diagnostic_index: 0,
        server_logs: 0,
      },
    };
  }

  const db = env.TELEMETRY_DB;
  const results = await db.batch([
    db.prepare(PRUNE_POSTHOG_SQL).bind(cutoffMs),
    db.prepare(PRUNE_SERVER_LOGS_SQL).bind(cutoffMs),
    db.prepare(PRUNE_CLIENT_ERRORS_SQL).bind(errorCutoffMs),
    db.prepare(PRUNE_DIAGNOSTIC_INDEX_SQL).bind(errorCutoffMs),
  ]);

  for (const res of results) {
    if (res && res.success === false) {
      throw new Error(res.error || 'D1 prune batch returned success=false');
    }
  }

  return {
    skipped: false,
    retentionDays,
    errorRetentionDays,
    cutoffMs,
    errorCutoffMs,
    deleted: {
      posthog_events: results[0]?.meta?.changes ?? 0,
      server_logs: results[1]?.meta?.changes ?? 0,
      client_errors: results[2]?.meta?.changes ?? 0,
      diagnostic_index: results[3]?.meta?.changes ?? 0,
    },
  };
}

export async function queryDau(
  db: D1DatabaseLike,
  days: number,
  nowMs = Date.now(),
): Promise<{ since: string; rows: DauQueryRow[] }> {
  const sinceMs = nowMs - days * DAY_MS;
  const res = await db.prepare(QUERY_DAU_SQL).bind(sinceMs).all<DauQueryRow>();
  if (res.success === false) {
    throw new Error(res.error || 'D1 DAU query failed');
  }
  return {
    since: new Date(sinceMs).toISOString(),
    rows: res.results ?? [],
  };
}

export async function queryTopErrors(
  db: D1DatabaseLike,
  hours: number,
  limit: number,
  nowMs = Date.now(),
): Promise<{ since: string; rows: TopErrorQueryRow[] }> {
  const sinceMs = nowMs - hours * HOUR_MS;
  const res = await db
    .prepare(QUERY_TOP_ERRORS_SQL)
    .bind(sinceMs, limit)
    .all<TopErrorQueryRow>();
  if (res.success === false) {
    throw new Error(res.error || 'D1 top-errors query failed');
  }
  return {
    since: new Date(sinceMs).toISOString(),
    rows: res.results ?? [],
  };
}

export async function queryTurnTimeline(
  db: D1DatabaseLike,
  turnId: string,
  limit = 500,
): Promise<{ rows: TurnTimelineRow[] }> {
  const res = await db
    .prepare(QUERY_TURN_TIMELINE_SQL)
    .bind(turnId, turnId, turnId, turnId, limit)
    .all<TurnTimelineRow>();
  if (res.success === false) {
    throw new Error(res.error || 'D1 turn timeline query failed');
  }
  return {
    rows: res.results ?? [],
  };
}

export async function querySummary(
  db: D1DatabaseLike,
  hours: number,
  nowMs = Date.now(),
): Promise<{ since: string; summary: TelemetrySummaryResult }> {
  const sinceMs = nowMs - hours * HOUR_MS;
  const results = await db.batch<Record<string, unknown>>([
    db.prepare(QUERY_SUMMARY_POSTHOG_SQL).bind(sinceMs),
    db.prepare(QUERY_SUMMARY_ERRORS_SQL).bind(sinceMs),
    db.prepare(QUERY_SUMMARY_DIAGNOSTICS_SQL).bind(sinceMs),
    db.prepare(QUERY_SUMMARY_SERVER_SQL).bind(sinceMs),
  ]);

  for (const res of results) {
    if (res && res.success === false) {
      throw new Error(res.error || 'D1 summary query failed');
    }
  }

  const posthogRow = results[0]?.results?.[0] ?? {};
  const errorsRow = results[1]?.results?.[0] ?? {};
  const diagRow = results[2]?.results?.[0] ?? {};
  const serverRow = results[3]?.results?.[0] ?? {};

  return {
    since: new Date(sinceMs).toISOString(),
    summary: {
      posthogEvents: Number(posthogRow.count ?? 0),
      uniqueUsers: Number(posthogRow.unique_users ?? 0),
      clientErrors: Number(errorsRow.count ?? 0),
      affectedUsers: Number(errorsRow.affected_users ?? 0),
      diagnosticBundles: Number(diagRow.count ?? 0),
      diagnosticBytes: Number(diagRow.total_bytes ?? 0),
      serverLogs: Number(serverRow.count ?? 0),
      serverErrors: Number(serverRow.error_count ?? 0),
    },
  };
}
