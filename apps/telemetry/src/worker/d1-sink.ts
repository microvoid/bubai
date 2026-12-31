import type { GcpLogSeverity, GcpTelemetryLogRecord, TelemetryStream } from '@bubai/telemetry';
import {
  D1_MAX_EXTRA_JSON_BYTES,
  D1_MAX_MESSAGE_BYTES,
  type NormalizedTelemetryEvent,
  avoidSplitSurrogate,
  extractNormalizedEvent,
  formatDayKey,
  severityNumberToName,
  shouldWriteNormalizedEventToD1,
  truncateTextToBytes,
} from './cf-sinks.js';
import { gzipCompress, toArrayBuffer, utf8ByteLength, utf8Encode } from './crypto-utils.js';
import { normalizeR2Prefix } from './symbolicate.js';
import {
  type D1DatabaseLike,
  type D1PosthogMode,
  type D1PreparedStatementLike,
  DEFAULT_D1_ERROR_RETENTION_DAYS,
  DEFAULT_D1_PRUNE_BATCH_SIZE,
  DEFAULT_D1_PRUNE_MAX_BATCHES,
  DEFAULT_D1_RETENTION_DAYS,
  type TelemetryWorkerEnv,
  isR2ArchiveOnPruneEnabled,
  parsePositiveInt,
} from './types.js';

export { D1_MAX_EXTRA_JSON_BYTES, D1_MAX_MESSAGE_BYTES, truncateTextToBytes };
export const D1_MAX_BATCH_SIZE = 50;
export const D1_MAX_JSON_PAYLOAD_BYTES = D1_MAX_EXTRA_JSON_BYTES; // 32 KiB

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export const INSERT_TELEMETRY_EVENT_SQL = `INSERT INTO telemetry_events (
  event_id, ts_ms, day_key, stream, severity_num, app, service, release,
  event, actor_id, org_id, req_id, turn_id, trace_id, message,
  duration_ms, http_route, status_code, extra_json
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

export const UPSERT_ERROR_ISSUE_SQL = `INSERT INTO telemetry_error_issues (
  fingerprint, app, service, severity_num, source_file, source_line, fn_name,
  symbolicated, sample_message, first_release, last_release,
  first_seen_ms, last_seen_ms, occurrences, last_event_id, last_turn_id, last_trace_id
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
ON CONFLICT(fingerprint) DO UPDATE SET
  severity_num = MAX(telemetry_error_issues.severity_num, excluded.severity_num),
  source_file = COALESCE(excluded.source_file, telemetry_error_issues.source_file),
  source_line = CASE
    WHEN excluded.last_seen_ms >= telemetry_error_issues.last_seen_ms AND excluded.source_line IS NOT NULL
      THEN excluded.source_line
    ELSE COALESCE(telemetry_error_issues.source_line, excluded.source_line)
  END,
  fn_name = COALESCE(excluded.fn_name, telemetry_error_issues.fn_name),
  symbolicated = MAX(telemetry_error_issues.symbolicated, excluded.symbolicated),
  sample_message = CASE
    WHEN excluded.last_seen_ms >= telemetry_error_issues.last_seen_ms THEN excluded.sample_message
    ELSE telemetry_error_issues.sample_message
  END,
  first_release = CASE
    WHEN excluded.first_seen_ms < telemetry_error_issues.first_seen_ms THEN excluded.first_release
    ELSE COALESCE(telemetry_error_issues.first_release, excluded.first_release)
  END,
  last_release = CASE
    WHEN excluded.last_seen_ms >= telemetry_error_issues.last_seen_ms THEN excluded.last_release
    ELSE telemetry_error_issues.last_release
  END,
  first_seen_ms = MIN(telemetry_error_issues.first_seen_ms, excluded.first_seen_ms),
  last_seen_ms = MAX(telemetry_error_issues.last_seen_ms, excluded.last_seen_ms),
  occurrences = telemetry_error_issues.occurrences + 1,
  last_event_id = CASE
    WHEN excluded.last_seen_ms >= telemetry_error_issues.last_seen_ms THEN excluded.last_event_id
    ELSE telemetry_error_issues.last_event_id
  END,
  last_turn_id = CASE
    WHEN excluded.last_seen_ms >= telemetry_error_issues.last_seen_ms AND excluded.last_turn_id IS NOT NULL
      THEN excluded.last_turn_id
    ELSE COALESCE(telemetry_error_issues.last_turn_id, excluded.last_turn_id)
  END,
  last_trace_id = CASE
    WHEN excluded.last_seen_ms >= telemetry_error_issues.last_seen_ms AND excluded.last_trace_id IS NOT NULL
      THEN excluded.last_trace_id
    ELSE COALESCE(telemetry_error_issues.last_trace_id, excluded.last_trace_id)
  END`;

export const INSERT_DIAGNOSTIC_INDEX_SQL = `INSERT OR REPLACE INTO telemetry_diagnostic_index (
  ticket_id, ts, ts_ms, object_key, uploaded_bytes, app, release, platform, user_id, org_id, req_id, turn_id, trace_id, metadata_json
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

export const SELECT_EXPIRED_EVENTS_FOR_ARCHIVE_SQL = `SELECT
  seq, event_id, ts_ms, day_key, stream, severity_num, app, service, release,
  event, actor_id, org_id, req_id, turn_id, trace_id, message,
  duration_ms, http_route, status_code, extra_json
FROM telemetry_events
WHERE stream = ?
  AND ts_ms < ?
ORDER BY ts_ms ASC, seq ASC
LIMIT ?`;

export const SELECT_EXPIRED_EVENT_SEQS_SQL = `SELECT seq, ts_ms
FROM telemetry_events
WHERE stream = ?
  AND ts_ms < ?
ORDER BY ts_ms ASC, seq ASC
LIMIT ?`;

// Strictly 5 bind parameters (never `IN (?, ?, ..., 5000)` which exceeds D1's 100-parameter limit).
// Uses idx_events_stream_ts (stream, ts_ms) directly with zero temp B-tree sort, and `seq <= maxSeq`
// ensures any concurrent newly-inserted backdated row during R2 upload is never deleted unarchived.
export const DELETE_EXPIRED_EVENTS_BATCH_SQL = `DELETE FROM telemetry_events
WHERE stream = ?
  AND ts_ms <= ?
  AND (ts_ms < ? OR seq <= ?)
  AND seq <= ?`;

export const DELETE_EXPIRED_ERROR_ISSUES_BATCH_SQL = `DELETE FROM telemetry_error_issues
WHERE rowid IN (
  SELECT rowid
  FROM telemetry_error_issues
  WHERE last_seen_ms < ?
  ORDER BY last_seen_ms ASC
  LIMIT ?
)`;

export const DELETE_EXPIRED_DIAGNOSTIC_INDEX_BATCH_SQL = `DELETE FROM telemetry_diagnostic_index
WHERE rowid IN (
  SELECT rowid
  FROM telemetry_diagnostic_index
  WHERE ts_ms < ?
  ORDER BY ts_ms ASC
  LIMIT ?
)`;

export const QUERY_DAU_SQL = `SELECT
  day_key,
  app,
  COUNT(DISTINCT actor_id) AS dau,
  COUNT(*) AS total_events
FROM telemetry_events
WHERE stream = 'posthog_event'
  AND ts_ms >= ?
GROUP BY day_key, app
ORDER BY day_key DESC, dau DESC`;

export const QUERY_TOP_ERRORS_SQL = `SELECT
  i.fingerprint AS fingerprint,
  i.app AS app,
  i.service AS service,
  COALESCE(i.last_release, 'unknown') AS release,
  i.first_release AS first_release,
  i.source_file AS source_file,
  i.source_line AS source_line,
  i.fn_name AS fn_name,
  i.symbolicated AS symbolicated,
  i.first_seen_ms AS first_seen_ms,
  MAX(e.ts_ms) AS last_seen_ms,
  i.sample_message AS sample_message,
  COUNT(*) AS occurrences,
  i.occurrences AS total_occurrences
FROM telemetry_events e
JOIN telemetry_error_issues i ON i.fingerprint = e.event
WHERE e.stream = 'client_error'
  AND e.ts_ms >= ?
GROUP BY i.fingerprint
ORDER BY occurrences DESC, last_seen_ms DESC
LIMIT ?`;

export const QUERY_TURN_TIMELINE_SQL = `SELECT
  ts_ms,
  severity_num,
  stream,
  service,
  CASE stream
    WHEN 'posthog_event' THEN COALESCE(event, '')
    WHEN 'client_error' THEN COALESCE(message, '')
    WHEN 'diagnostic_index' THEN COALESCE(NULLIF(event, ''), event_id, '')
    WHEN 'server' THEN COALESCE(NULLIF(event, ''), message, '')
    ELSE COALESCE(message, event, '')
  END AS summary,
  req_id,
  trace_id
FROM telemetry_events
WHERE turn_id IS NOT NULL
  AND turn_id = ?
ORDER BY ts_ms ASC, seq ASC
LIMIT ?`;

export const QUERY_TRACE_TIMELINE_SQL = `SELECT
  ts_ms,
  severity_num,
  stream,
  service,
  CASE stream
    WHEN 'posthog_event' THEN COALESCE(event, '')
    WHEN 'client_error' THEN COALESCE(message, '')
    WHEN 'diagnostic_index' THEN COALESCE(NULLIF(event, ''), event_id, '')
    WHEN 'server' THEN COALESCE(NULLIF(event, ''), message, '')
    ELSE COALESCE(message, event, '')
  END AS summary,
  req_id,
  turn_id,
  trace_id
FROM telemetry_events
WHERE trace_id IS NOT NULL
  AND trace_id = ?
ORDER BY ts_ms ASC, seq ASC
LIMIT ?`;

export const QUERY_SUMMARY_POSTHOG_SQL = `SELECT
  COUNT(*) AS count,
  COUNT(DISTINCT actor_id) AS unique_users
FROM telemetry_events
WHERE stream = 'posthog_event'
  AND ts_ms >= ?`;

export const QUERY_SUMMARY_ERRORS_SQL = `SELECT
  COUNT(*) AS count,
  COUNT(DISTINCT actor_id) AS affected_users
FROM telemetry_events
WHERE stream = 'client_error'
  AND ts_ms >= ?`;

export const QUERY_SUMMARY_DIAGNOSTICS_SQL = `SELECT
  COUNT(*) AS count,
  COALESCE(SUM(uploaded_bytes), 0) AS total_bytes
FROM telemetry_diagnostic_index
WHERE ts_ms >= ?`;

export const QUERY_SUMMARY_SERVER_SQL = `SELECT
  COUNT(*) AS count,
  COALESCE(
    SUM(CASE WHEN severity_num >= 17 THEN 1 ELSE 0 END),
    0
  ) AS error_count
FROM telemetry_events
WHERE stream = 'server'
  AND ts_ms >= ?`;

export const QUERY_EVENTS_BASE_SQL = `SELECT
  seq,
  event_id,
  ts_ms,
  stream,
  severity_num,
  app,
  service,
  release,
  event,
  actor_id,
  org_id,
  req_id,
  turn_id,
  trace_id,
  message,
  duration_ms,
  http_route,
  status_code,
  extra_json
FROM telemetry_events
WHERE stream = ?
  AND ts_ms >= ?
ORDER BY ts_ms DESC, seq DESC
LIMIT ?`;

export interface ArchivePruneError {
  stream: TelemetryStream;
  key: string;
  rowCount: number;
  error: string;
}

export interface PruneTelemetryResult {
  skipped: boolean;
  retentionDays: number;
  errorRetentionDays: number;
  batchSize: number;
  maxBatches: number;
  cutoffMs: number;
  errorCutoffMs: number;
  archivedObjects: string[];
  archivedRows: number;
  archiveErrors: ArchivePruneError[];
  deleted: {
    posthog_events: number;
    client_errors: number;
    diagnostic_index: number;
    diagnostic_events: number;
    server_logs: number;
    error_issues: number;
  };
}

export interface DauQueryRow {
  day: string;
  app: string;
  dau: number;
  total_events: number;
}

export interface TopErrorQueryRow {
  fingerprint: string;
  app: string;
  service: string;
  release: string;
  first_release: string | null;
  source_file: string | null;
  source_line: number | null;
  fn_name: string | null;
  symbolicated: number;
  first_seen: string;
  last_seen: string;
  sample_message: string;
  occurrences: number;
  total_occurrences: number;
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

export interface TraceTimelineRow extends TurnTimelineRow {
  turn_id: string | null;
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

export interface QueryEventsOptions {
  stream: TelemetryStream;
  hours: number;
  limit: number;
  minSeverityNum?: number;
  service?: string;
  event?: string;
  q?: string;
  beforeSeq?: number;
  nowMs?: number;
}

export interface EventQueryRow {
  seq: number;
  event_id: string | null;
  ts: string;
  ts_ms: number;
  stream: TelemetryStream;
  severity: GcpLogSeverity;
  severity_num: number;
  app: string;
  service: string;
  release: string | null;
  event: string | null;
  actor_id: string | null;
  org_id: string | null;
  req_id: string | null;
  turn_id: string | null;
  trace_id: string | null;
  message: string | null;
  duration_ms: number | null;
  http_route: string | null;
  status_code: number | null;
  extra_json: string | null;
}

export interface QueryEventsResult {
  since: string;
  hasMore: boolean;
  nextBeforeSeq: number | null;
  rows: EventQueryRow[];
}

export interface WriteRecordsToD1Options {
  posthogMode?: D1PosthogMode;
  normalizedEvents?: NormalizedTelemetryEvent[];
}

/**
 * Serializes a value to JSON while guaranteeing the resulting UTF-8 byte length
 * does not exceed `maxBytes` (default 32 KiB) AND remains valid JSON.
 */
export function serializeJsonWithLimit(
  value: unknown,
  maxBytes = D1_MAX_EXTRA_JSON_BYTES,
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

export function buildD1InsertStatementsForNormalizedEvent(
  db: D1DatabaseLike,
  ev: NormalizedTelemetryEvent,
): D1PreparedStatementLike[] {
  const extraJson =
    ev.extra !== null ? serializeJsonWithLimit(ev.extra, D1_MAX_EXTRA_JSON_BYTES) : null;

  const eventStmt = db
    .prepare(INSERT_TELEMETRY_EVENT_SQL)
    .bind(
      ev.eventId,
      ev.tsMs,
      ev.dayKey,
      ev.stream,
      ev.severityNum,
      ev.app,
      ev.service,
      ev.release,
      ev.event,
      ev.actorId,
      ev.orgId,
      ev.reqId,
      ev.turnId,
      ev.traceId,
      ev.message,
      ev.durationMs,
      ev.httpRoute,
      ev.statusCode,
      extraJson,
    );

  const statements: D1PreparedStatementLike[] = [eventStmt];

  if (ev.stream === 'client_error' && ev.errorIssue) {
    statements.push(
      db
        .prepare(UPSERT_ERROR_ISSUE_SQL)
        .bind(
          ev.errorIssue.fingerprint,
          ev.app,
          ev.service,
          ev.severityNum,
          ev.errorIssue.sourceFile,
          ev.errorIssue.sourceLine,
          ev.errorIssue.fnName,
          ev.errorIssue.symbolicated,
          ev.errorIssue.sampleMessage,
          ev.release,
          ev.release,
          ev.tsMs,
          ev.tsMs,
          ev.eventId,
          ev.turnId,
          ev.traceId,
        ),
    );
  } else if (ev.stream === 'diagnostic_index' && ev.diagnostic) {
    const metadataJson = serializeJsonWithLimit(ev.diagnostic.metadata, D1_MAX_EXTRA_JSON_BYTES);
    statements.push(
      db
        .prepare(INSERT_DIAGNOSTIC_INDEX_SQL)
        .bind(
          ev.diagnostic.ticketId,
          ev.diagnostic.ts,
          ev.tsMs,
          ev.diagnostic.objectKey,
          ev.diagnostic.uploadedBytes,
          ev.diagnostic.app,
          ev.diagnostic.release,
          ev.diagnostic.platform,
          ev.actorId,
          ev.orgId,
          ev.reqId,
          ev.turnId,
          ev.traceId,
          metadataJson,
        ),
    );
  }

  return statements;
}

export async function writeRecordsToD1(
  records: GcpTelemetryLogRecord[],
  db: D1DatabaseLike,
  options?: WriteRecordsToD1Options,
): Promise<number> {
  if (records.length === 0) return 0;

  const posthogMode = options?.posthogMode ?? 'all';
  const normalizedEvents =
    options?.normalizedEvents ?? (await Promise.all(records.map((r) => extractNormalizedEvent(r))));

  const filteredEvents = normalizedEvents.filter((ev) =>
    shouldWriteNormalizedEventToD1(ev, posthogMode),
  );
  if (filteredEvents.length === 0) return 0;

  const statements: D1PreparedStatementLike[] = [];
  for (const ev of filteredEvents) {
    statements.push(...buildD1InsertStatementsForNormalizedEvent(db, ev));
  }

  for (let i = 0; i < statements.length; i += D1_MAX_BATCH_SIZE) {
    const chunk = statements.slice(i, i + D1_MAX_BATCH_SIZE);
    const results = await db.batch(chunk);
    for (const res of results) {
      if (res && res.success === false) {
        throw new Error(res.error || 'D1 batch write returned success=false');
      }
    }
  }

  return filteredEvents.length;
}

interface ArchivedEventRow extends Record<string, unknown> {
  seq: number;
  ts_ms: number;
  day_key: number;
}

async function pruneEventStreamBatched(params: {
  db: D1DatabaseLike;
  stream: TelemetryStream;
  cutoffMs: number;
  batchSize: number;
  maxBatches: number;
  archiveEnabled: boolean;
  r2Prefix: string;
  env: TelemetryWorkerEnv;
  archivedObjects: string[];
  archiveErrors: ArchivePruneError[];
}): Promise<{ deleted: number; archivedRows: number; archiveFailed: boolean }> {
  const {
    db,
    stream,
    cutoffMs,
    batchSize,
    maxBatches,
    archiveEnabled,
    r2Prefix,
    env,
    archivedObjects,
    archiveErrors,
  } = params;

  let deleted = 0;
  let archivedRows = 0;

  for (let batch = 0; batch < maxBatches; batch += 1) {
    if (archiveEnabled && env.R2_BUCKET) {
      const selRes = await db
        .prepare(SELECT_EXPIRED_EVENTS_FOR_ARCHIVE_SQL)
        .bind(stream, cutoffMs, batchSize)
        .all<ArchivedEventRow>();
      if (selRes.success === false) {
        throw new Error(selRes.error || `D1 archive select failed for stream ${stream}`);
      }
      const rows = selRes.results ?? [];
      if (rows.length === 0) break;

      let minSeq = Number(rows[0]!.seq);
      let maxSeq = minSeq;
      for (let i = 1; i < rows.length; i += 1) {
        const s = Number(rows[i]!.seq);
        if (s < minSeq) minSeq = s;
        if (s > maxSeq) maxSeq = s;
      }
      const lastRow = rows[rows.length - 1]!;
      const lastTsMs = Number(lastRow.ts_ms);
      const lastSeq = Number(lastRow.seq);
      const dt = formatDayKey(Number(rows[0]!.day_key), Number(rows[0]!.ts_ms));
      const archiveKey = `${r2Prefix}/archive/dt=${dt}/${stream}-${minSeq}-${maxSeq}.ndjson.gz`;

      try {
        const ndjson = `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;
        const compressed = await gzipCompress(utf8Encode(ndjson));
        await env.R2_BUCKET.put(archiveKey, toArrayBuffer(compressed), {
          httpMetadata: {
            contentType: 'application/x-ndjson',
            contentEncoding: 'gzip',
            cacheControl: 'private, no-store',
          },
          customMetadata: {
            stream,
            min_seq: String(minSeq),
            max_seq: String(maxSeq),
            row_count: String(rows.length),
          },
        });
      } catch (err) {
        // NEVER delete D1 rows when R2 cold archive PUT fails!
        archiveErrors.push({
          stream,
          key: archiveKey,
          rowCount: rows.length,
          error: err instanceof Error ? err.message : String(err),
        });
        return { deleted, archivedRows, archiveFailed: true };
      }

      const delRes = await db
        .prepare(DELETE_EXPIRED_EVENTS_BATCH_SQL)
        .bind(stream, lastTsMs, lastTsMs, lastSeq, maxSeq)
        .run();
      if (delRes.success === false) {
        throw new Error(delRes.error || `D1 batch delete failed for stream ${stream}`);
      }
      deleted += delRes.meta?.changes ?? rows.length;
      archivedObjects.push(archiveKey);
      archivedRows += rows.length;

      if (rows.length < batchSize) break;
    } else {
      const selRes = await db
        .prepare(SELECT_EXPIRED_EVENT_SEQS_SQL)
        .bind(stream, cutoffMs, batchSize)
        .all<{ seq: number; ts_ms: number }>();
      if (selRes.success === false) {
        throw new Error(selRes.error || `D1 prune seq select failed for stream ${stream}`);
      }
      const rows = selRes.results ?? [];
      if (rows.length === 0) break;

      let maxSeq = Number(rows[0]!.seq);
      for (let i = 1; i < rows.length; i += 1) {
        const s = Number(rows[i]!.seq);
        if (s > maxSeq) maxSeq = s;
      }
      const lastRow = rows[rows.length - 1]!;
      const lastTsMs = Number(lastRow.ts_ms);
      const lastSeq = Number(lastRow.seq);
      const delRes = await db
        .prepare(DELETE_EXPIRED_EVENTS_BATCH_SQL)
        .bind(stream, lastTsMs, lastTsMs, lastSeq, maxSeq)
        .run();
      if (delRes.success === false) {
        throw new Error(delRes.error || `D1 batch delete failed for stream ${stream}`);
      }
      deleted += delRes.meta?.changes ?? rows.length;

      if (rows.length < batchSize) break;
    }
  }

  return { deleted, archivedRows, archiveFailed: false };
}

async function pruneAuxiliaryTableBatched(
  db: D1DatabaseLike,
  sql: string,
  cutoffMs: number,
  batchSize: number,
  maxBatches: number,
): Promise<number> {
  let deleted = 0;
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const res = await db.prepare(sql).bind(cutoffMs, batchSize).run();
    if (res.success === false) {
      throw new Error(res.error || 'D1 auxiliary prune batch failed');
    }
    const changes = res.meta?.changes ?? 0;
    deleted += changes;
    if (changes < batchSize) break;
  }
  return deleted;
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
  const batchSize = parsePositiveInt(
    env.TELEMETRY_D1_PRUNE_BATCH_SIZE,
    DEFAULT_D1_PRUNE_BATCH_SIZE,
  );
  const maxBatches = parsePositiveInt(
    env.TELEMETRY_D1_PRUNE_MAX_BATCHES,
    DEFAULT_D1_PRUNE_MAX_BATCHES,
  );
  const cutoffMs = nowMs - retentionDays * DAY_MS;
  const errorCutoffMs = nowMs - errorRetentionDays * DAY_MS;

  if (!env.TELEMETRY_DB) {
    return {
      skipped: true,
      retentionDays,
      errorRetentionDays,
      batchSize,
      maxBatches,
      cutoffMs,
      errorCutoffMs,
      archivedObjects: [],
      archivedRows: 0,
      archiveErrors: [],
      deleted: {
        posthog_events: 0,
        client_errors: 0,
        diagnostic_index: 0,
        diagnostic_events: 0,
        server_logs: 0,
        error_issues: 0,
      },
    };
  }

  const db = env.TELEMETRY_DB;
  const archiveEnabled = isR2ArchiveOnPruneEnabled(env);
  const r2Prefix = normalizeR2Prefix(env.R2_PREFIX);
  const archivedObjects: string[] = [];
  const archiveErrors: ArchivePruneError[] = [];
  let totalArchivedRows = 0;

  const phRes = await pruneEventStreamBatched({
    db,
    stream: 'posthog_event',
    cutoffMs,
    batchSize,
    maxBatches,
    archiveEnabled,
    r2Prefix,
    env,
    archivedObjects,
    archiveErrors,
  });
  totalArchivedRows += phRes.archivedRows;

  const srvRes = await pruneEventStreamBatched({
    db,
    stream: 'server',
    cutoffMs,
    batchSize,
    maxBatches,
    archiveEnabled,
    r2Prefix,
    env,
    archivedObjects,
    archiveErrors,
  });
  totalArchivedRows += srvRes.archivedRows;

  const errRes = await pruneEventStreamBatched({
    db,
    stream: 'client_error',
    cutoffMs: errorCutoffMs,
    batchSize,
    maxBatches,
    archiveEnabled,
    r2Prefix,
    env,
    archivedObjects,
    archiveErrors,
  });
  totalArchivedRows += errRes.archivedRows;

  const diagEvtRes = await pruneEventStreamBatched({
    db,
    stream: 'diagnostic_index',
    cutoffMs: errorCutoffMs,
    batchSize,
    maxBatches,
    archiveEnabled,
    r2Prefix,
    env,
    archivedObjects,
    archiveErrors,
  });
  totalArchivedRows += diagEvtRes.archivedRows;

  // Keep auxiliary tables intact if their corresponding event stream failed archival
  const deletedErrorIssues = errRes.archiveFailed
    ? 0
    : await pruneAuxiliaryTableBatched(
        db,
        DELETE_EXPIRED_ERROR_ISSUES_BATCH_SQL,
        errorCutoffMs,
        batchSize,
        maxBatches,
      );

  const deletedDiagnosticIndex = diagEvtRes.archiveFailed
    ? 0
    : await pruneAuxiliaryTableBatched(
        db,
        DELETE_EXPIRED_DIAGNOSTIC_INDEX_BATCH_SQL,
        errorCutoffMs,
        batchSize,
        maxBatches,
      );

  return {
    skipped: false,
    retentionDays,
    errorRetentionDays,
    batchSize,
    maxBatches,
    cutoffMs,
    errorCutoffMs,
    archivedObjects,
    archivedRows: totalArchivedRows,
    archiveErrors,
    deleted: {
      posthog_events: phRes.deleted,
      server_logs: srvRes.deleted,
      client_errors: errRes.deleted,
      diagnostic_events: diagEvtRes.deleted,
      diagnostic_index: deletedDiagnosticIndex,
      error_issues: deletedErrorIssues,
    },
  };
}

export async function queryDau(
  db: D1DatabaseLike,
  days: number,
  nowMs = Date.now(),
): Promise<{ since: string; rows: DauQueryRow[] }> {
  const sinceMs = nowMs - days * DAY_MS;
  const res = await db
    .prepare(QUERY_DAU_SQL)
    .bind(sinceMs)
    .all<{ day_key: number; app: string; dau: number; total_events: number }>();
  if (res.success === false) {
    throw new Error(res.error || 'D1 DAU query failed');
  }
  const rows: DauQueryRow[] = (res.results ?? []).map((row) => ({
    day: formatDayKey(Number(row.day_key)),
    app: String(row.app ?? 'unknown'),
    dau: Number(row.dau ?? 0),
    total_events: Number(row.total_events ?? 0),
  }));
  return {
    since: new Date(sinceMs).toISOString(),
    rows,
  };
}

interface RawTopErrorRow {
  fingerprint: string;
  app: string;
  service: string;
  release: string;
  first_release: string | null;
  source_file: string | null;
  source_line: number | null;
  fn_name: string | null;
  symbolicated: number;
  first_seen_ms: number;
  last_seen_ms: number;
  sample_message: string;
  occurrences: number;
  total_occurrences: number;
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
    .all<RawTopErrorRow>();
  if (res.success === false) {
    throw new Error(res.error || 'D1 top-errors query failed');
  }
  const rows: TopErrorQueryRow[] = (res.results ?? []).map((row) => ({
    fingerprint: String(row.fingerprint),
    app: String(row.app),
    service: String(row.service),
    release: String(row.release ?? 'unknown'),
    first_release: row.first_release ?? null,
    source_file: row.source_file ?? null,
    source_line: row.source_line === null || row.source_line === undefined ? null : Number(row.source_line),
    fn_name: row.fn_name ?? null,
    symbolicated: Number(row.symbolicated ?? 0),
    first_seen: new Date(Number(row.first_seen_ms)).toISOString(),
    last_seen: new Date(Number(row.last_seen_ms)).toISOString(),
    sample_message: String(row.sample_message ?? ''),
    occurrences: Number(row.occurrences ?? 0),
    total_occurrences: Number(row.total_occurrences ?? 0),
  }));
  return {
    since: new Date(sinceMs).toISOString(),
    rows,
  };
}

interface RawTimelineRow {
  ts_ms: number;
  severity_num: number;
  stream: string;
  service: string;
  summary: string;
  req_id: string | null;
  turn_id?: string | null;
  trace_id: string | null;
}

export async function queryTurnTimeline(
  db: D1DatabaseLike,
  turnId: string,
  limit = 500,
): Promise<{ rows: TurnTimelineRow[] }> {
  const res = await db
    .prepare(QUERY_TURN_TIMELINE_SQL)
    .bind(turnId, limit)
    .all<RawTimelineRow>();
  if (res.success === false) {
    throw new Error(res.error || 'D1 turn timeline query failed');
  }
  const rows: TurnTimelineRow[] = (res.results ?? []).map((row) => {
    const tsMs = Number(row.ts_ms);
    return {
      ts: new Date(tsMs).toISOString(),
      ts_ms: tsMs,
      severity: severityNumberToName(Number(row.severity_num ?? 9)),
      stream: String(row.stream),
      service: String(row.service),
      summary: String(row.summary ?? ''),
      req_id: row.req_id ?? null,
      trace_id: row.trace_id ?? null,
    };
  });
  return { rows };
}

export async function queryTraceTimeline(
  db: D1DatabaseLike,
  traceId: string,
  limit = 500,
): Promise<{ rows: TraceTimelineRow[] }> {
  const res = await db
    .prepare(QUERY_TRACE_TIMELINE_SQL)
    .bind(traceId, limit)
    .all<RawTimelineRow>();
  if (res.success === false) {
    throw new Error(res.error || 'D1 trace timeline query failed');
  }
  const rows: TraceTimelineRow[] = (res.results ?? []).map((row) => {
    const tsMs = Number(row.ts_ms);
    return {
      ts: new Date(tsMs).toISOString(),
      ts_ms: tsMs,
      severity: severityNumberToName(Number(row.severity_num ?? 9)),
      stream: String(row.stream),
      service: String(row.service),
      summary: String(row.summary ?? ''),
      req_id: row.req_id ?? null,
      turn_id: row.turn_id ?? null,
      trace_id: row.trace_id ?? null,
    };
  });
  return { rows };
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

interface RawEventQueryRow {
  seq: number;
  event_id: string | null;
  ts_ms: number;
  stream: string;
  severity_num: number;
  app: string;
  service: string;
  release: string | null;
  event: string | null;
  actor_id: string | null;
  org_id: string | null;
  req_id: string | null;
  turn_id: string | null;
  trace_id: string | null;
  message: string | null;
  duration_ms: number | null;
  http_route: string | null;
  status_code: number | null;
  extra_json: string | null;
}

function escapeSqlLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export async function queryEvents(
  db: D1DatabaseLike,
  options: QueryEventsOptions,
): Promise<QueryEventsResult> {
  const nowMs = options.nowMs ?? Date.now();
  const sinceMs = nowMs - options.hours * HOUR_MS;
  const conditions: string[] = ['stream = ?', 'ts_ms >= ?'];
  const params: unknown[] = [options.stream, sinceMs];

  if (options.beforeSeq !== undefined) {
    conditions.push('seq < ?');
    params.push(options.beforeSeq);
  }
  if (options.minSeverityNum !== undefined) {
    conditions.push('severity_num >= ?');
    params.push(options.minSeverityNum);
  }
  if (options.service) {
    conditions.push('service = ?');
    params.push(options.service);
  }
  if (options.event) {
    conditions.push('event = ?');
    params.push(options.event);
  }
  if (options.q) {
    const pattern = `%${escapeSqlLikePattern(options.q.toLowerCase())}%`;
    conditions.push(
      `(LOWER(COALESCE(message, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(http_route, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(event, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(req_id, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(turn_id, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(trace_id, '')) LIKE ? ESCAPE '\\')`,
    );
    params.push(pattern, pattern, pattern, pattern, pattern, pattern);
  }

  const fetchLimit = options.limit + 1;
  params.push(fetchLimit);

  const sql = `SELECT
  seq,
  event_id,
  ts_ms,
  stream,
  severity_num,
  app,
  service,
  release,
  event,
  actor_id,
  org_id,
  req_id,
  turn_id,
  trace_id,
  message,
  duration_ms,
  http_route,
  status_code,
  extra_json
FROM telemetry_events
WHERE ${conditions.join('\n  AND ')}
ORDER BY ts_ms DESC, seq DESC
LIMIT ?`;

  const res = await db
    .prepare(sql)
    .bind(...params)
    .all<RawEventQueryRow>();
  if (res.success === false) {
    throw new Error(res.error || 'D1 events query failed');
  }

  const rawRows = res.results ?? [];
  const hasMore = rawRows.length > options.limit;
  const pageRows = hasMore ? rawRows.slice(0, options.limit) : rawRows;
  const rows: EventQueryRow[] = pageRows.map((row) => {
    const tsMs = Number(row.ts_ms);
    const severityNum = Number(row.severity_num ?? 9);
    return {
      seq: Number(row.seq),
      event_id: row.event_id ?? null,
      ts: new Date(tsMs).toISOString(),
      ts_ms: tsMs,
      stream: String(row.stream) as TelemetryStream,
      severity: severityNumberToName(severityNum),
      severity_num: severityNum,
      app: String(row.app ?? ''),
      service: String(row.service ?? ''),
      release: row.release ?? null,
      event: row.event ?? null,
      actor_id: row.actor_id ?? null,
      org_id: row.org_id ?? null,
      req_id: row.req_id ?? null,
      turn_id: row.turn_id ?? null,
      trace_id: row.trace_id ?? null,
      message: row.message ?? null,
      duration_ms:
        row.duration_ms === null || row.duration_ms === undefined
          ? null
          : Number(row.duration_ms),
      http_route: row.http_route ?? null,
      status_code:
        row.status_code === null || row.status_code === undefined
          ? null
          : Number(row.status_code),
      extra_json: row.extra_json ?? null,
    };
  });

  const nextBeforeSeq = hasMore && rows.length > 0 ? rows[rows.length - 1]!.seq : null;

  return {
    since: new Date(sinceMs).toISOString(),
    hasMore,
    nextBeforeSeq,
    rows,
  };
}
