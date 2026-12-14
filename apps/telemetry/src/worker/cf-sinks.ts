import {
  GCP_SPAN_ID_FIELD,
  GCP_TRACE_FIELD,
  GCP_TRACE_SAMPLED_FIELD,
  type GcpDiagnosticIndexRecord,
  type GcpLogSeverity,
  type GcpPosthogEventRecord,
  type GcpReportedErrorEvent,
  type GcpServerLogRecord,
  type GcpTelemetryLogRecord,
  type TelemetryStream,
  parseTraceparent,
} from '@bubai/telemetry';
import { randomHex, toArrayBuffer, utf8ByteLength, utf8Encode } from './crypto-utils.js';
import {
  type AnalyticsEngineDataPoint,
  type AnalyticsEngineDatasetLike,
  type AnalyticsSqlBindingLike,
  type D1PosthogMode,
  DEFAULT_AE_DATASET,
  type PipelineBindingLike,
  type TelemetryWorkerEnv,
  getRecordTraceId,
} from './types.js';

export const AE_MAX_DATAPOINTS_PER_REQUEST = 250;
export const AE_MAX_INDEX_BYTES = 96;
export const AE_MAX_BLOBS = 20;
export const AE_MAX_DOUBLES = 20;
export const AE_MAX_TOTAL_BLOB_BYTES = 16 * 1024; // 16 KiB

export const D1_MAX_EXTRA_JSON_BYTES = 32 * 1024; // 32 KiB
export const D1_MAX_MESSAGE_BYTES = 16 * 1024; // 16 KiB

const DAY_MS = 24 * 60 * 60 * 1000;
const TRACE_ID_HEX_RE = /^[0-9a-f]{32}$/;
const ALL_ZEROS_TRACE_ID = '00000000000000000000000000000000';
const GCP_TRACE_SUFFIX_RE = /\/traces\/([0-9a-f]{32})$/i;
export const AE_DATASET_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const ISO_TS_RE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g;
const HEX_PREFIX_RE = /\b0x[0-9a-f]+\b/gi;
const LONG_HEX_RE = /\b[0-9a-f]{16,}\b/gi;
const LINE_COL_RE = /:\d+(?::\d+)?/g;
const NUMBER_RE = /(?<![a-zA-Z])\d+(?:\.\d+)?/g;
const ERROR_CLASS_RE = /^([A-Za-z_$][\w$.]{0,60}(?:Error|Exception|Panic))(?::|\s|$)/;

const PROMOTED_EXTRA_KEYS = new Set<string>([
  'id',
  'event_id',
  'uuid',
  'timestamp',
  'ts',
  'ts_ms',
  'time',
  'day',
  'day_key',
  'severity',
  'severity_num',
  'level',
  'stream',
  'app',
  'service',
  'release',
  'version',
  'event',
  'event_name',
  'distinct_id',
  'actor_id',
  'user_id',
  'userId',
  'org_id',
  'orgId',
  'req_id',
  'reqId',
  'request_id',
  'requestId',
  'bubai.turn_id',
  'turn_id',
  'turnId',
  'trace_id',
  'traceId',
  'traceparent',
  GCP_TRACE_FIELD,
  GCP_SPAN_ID_FIELD,
  GCP_TRACE_SAMPLED_FIELD,
  'message',
  'msg',
  'duration_ms',
  'durationMs',
  'latency_ms',
  'http_route',
  'httpRoute',
  'route',
  'status_code',
  'statusCode',
  '@type',
  'serviceContext',
]);

export interface NormalizedErrorIssueMeta {
  fingerprint: string;
  sourceFile: string | null;
  sourceLine: number | null;
  fnName: string | null;
  symbolicated: number;
  sampleMessage: string;
}

export interface NormalizedDiagnosticMeta {
  ticketId: string;
  ts: string;
  objectKey: string;
  uploadedBytes: number;
  app: string | null;
  release: string | null;
  platform: string | null;
  metadata: Record<string, unknown>;
}

export interface NormalizedTelemetryEvent {
  eventId: string;
  ts: string;
  tsMs: number;
  day: string;
  dayKey: number;
  stream: TelemetryStream;
  severity: GcpLogSeverity;
  severityNum: number;
  app: string;
  service: string;
  release: string | null;
  event: string | null;
  actorId: string | null;
  orgId: string | null;
  reqId: string | null;
  turnId: string | null;
  traceId: string | null;
  message: string | null;
  durationMs: number | null;
  httpRoute: string | null;
  statusCode: number | null;
  extra: Record<string, unknown> | null;
  errorIssue?: NormalizedErrorIssueMeta;
  diagnostic?: NormalizedDiagnosticMeta;
}

export interface AnalyticsEngineWriteResult {
  written: number;
  droppedByLimit: number;
}

export interface AnalyticsEngineDauRow {
  day: string;
  app: string;
  dau: number;
  total_events: number;
}

export function severityToNumber(severity: string | undefined): number {
  switch ((severity ?? 'INFO').trim().toUpperCase()) {
    case 'DEFAULT':
      return 0;
    case 'TRACE':
    case 'DEBUG':
      return 5;
    case 'INFO':
    case 'LOG':
      return 9;
    case 'NOTICE':
      return 10;
    case 'WARN':
    case 'WARNING':
      return 13;
    case 'ERROR':
    case 'ERR':
      return 17;
    case 'CRITICAL':
    case 'FATAL':
      return 21;
    case 'ALERT':
      return 22;
    case 'EMERGENCY':
      return 23;
    default:
      return 9;
  }
}

export function severityNumberToName(severityNum: number): GcpLogSeverity {
  if (severityNum >= 23) return 'EMERGENCY';
  if (severityNum >= 22) return 'ALERT';
  if (severityNum >= 21) return 'CRITICAL';
  if (severityNum >= 17) return 'ERROR';
  if (severityNum >= 13) return 'WARNING';
  if (severityNum >= 10) return 'NOTICE';
  if (severityNum >= 9) return 'INFO';
  if (severityNum >= 5) return 'DEBUG';
  if (severityNum <= 0) return 'DEFAULT';
  return 'INFO';
}

export function formatDayKey(dayKey: number, fallbackTsMs?: number): string {
  const s = String(Math.trunc(dayKey));
  if (/^\d{8}$/.test(s)) {
    return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  }
  if (typeof fallbackTsMs === 'number' && Number.isFinite(fallbackTsMs)) {
    return new Date(fallbackTsMs).toISOString().slice(0, 10);
  }
  return new Date().toISOString().slice(0, 10);
}

export function normalizeTimestampParts(raw: string | undefined): {
  ts: string;
  tsMs: number;
  day: string;
  dayKey: number;
} {
  let tsMs: number;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    tsMs = Number.isFinite(parsed) ? parsed : Date.now();
  } else {
    tsMs = Date.now();
  }
  const ts = new Date(tsMs).toISOString();
  const day = ts.slice(0, 10);
  const dayKey = Number.parseInt(day.replace(/-/g, ''), 10);
  return { ts, tsMs, day, dayKey };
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

function inferAppFromService(service: string | undefined): string | null {
  if (!service) return null;
  const trimmed = service.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('bubai-')) {
    return trimmed.slice('bubai-'.length) || null;
  }
  return trimmed;
}

export function avoidSplitSurrogate(str: string, endIndex: number): number {
  if (endIndex <= 0 || endIndex >= str.length) return endIndex;
  const code = str.charCodeAt(endIndex - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    return endIndex - 1;
  }
  return endIndex;
}

export function truncateUtf8Bytes(input: string, maxBytes: number): string {
  if (maxBytes <= 0 || input.length === 0) return '';
  if (utf8ByteLength(input) <= maxBytes) return input;

  let lo = 0;
  let hi = Math.min(input.length, maxBytes);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const safeMid = avoidSplitSurrogate(input, mid);
    if (utf8ByteLength(input.slice(0, safeMid)) <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  const end = avoidSplitSurrogate(input, lo);
  return input.slice(0, end);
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
  return `${truncateUtf8Bytes(input, budget)}${suffix}`;
}

export function extractTraceIdFromRecord(record: GcpTelemetryLogRecord): string | null {
  const gcpTrace = record[GCP_TRACE_FIELD];
  if (typeof gcpTrace === 'string' && gcpTrace.trim()) {
    const match = GCP_TRACE_SUFFIX_RE.exec(gcpTrace.trim());
    if (match?.[1] && match[1].toLowerCase() !== ALL_ZEROS_TRACE_ID) {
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

export function normalizeErrorMessageForFingerprint(message: string): string {
  const firstLine = (message.split(/\r?\n/, 1)[0] ?? '').trim();
  if (!firstLine) return 'unknown';

  return firstLine
    .replace(UUID_RE, '<uuid>')
    .replace(ISO_TS_RE, '<ts>')
    .replace(HEX_PREFIX_RE, '<hex>')
    .replace(LONG_HEX_RE, '<hex>')
    .replace(LINE_COL_RE, ':<n>')
    .replace(NUMBER_RE, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

function normalizeSourceFileForFingerprint(sourceFile: string): string {
  return sourceFile
    .trim()
    .replace(/\\/g, '/')
    .replace(/[?#].*$/, '')
    .replace(/:\d+(?::\d+)?$/, '');
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', toArrayBuffer(utf8Encode(input)));
  const bytes = new Uint8Array(digest);
  let out = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

/**
 * Computes a deterministic cross-release SHA-256 fingerprint for client errors.
 * - Excludes `release` and volatile line numbers / UUIDs / timestamps / hex / numbers.
 * - Groups errors sharing the same callsite (`sourceFile` + `fnName` + error class) across releases.
 * - Keeps stackless errors (`sourceFile === null`) separated by normalized headline message.
 */
export async function computeErrorFingerprint(input: {
  app: string;
  service: string;
  sourceFile: string | null;
  fnName: string | null;
  message: string;
}): Promise<string> {
  const app = input.app.trim().toLowerCase() || 'unknown';
  const service = input.service.trim().toLowerCase() || 'bubai-telemetry';
  const normHeadline = normalizeErrorMessageForFingerprint(input.message);
  const errClass = ERROR_CLASS_RE.exec(normHeadline)?.[1] ?? '';

  let canonical: string;
  if (input.sourceFile && input.sourceFile.trim()) {
    const normFile = normalizeSourceFileForFingerprint(input.sourceFile);
    const normFn = (input.fnName ?? '').trim();
    const qualifier = errClass || (normFn ? '' : normHeadline);
    canonical = `v2|loc|${app}|${service}|${normFile}|${normFn}|${qualifier}`;
  } else {
    canonical = `v2|msg|${app}|${service}|${normHeadline}`;
  }

  return sha256Hex(canonical);
}

export function stripPromotedExtraFields(
  obj: Record<string, unknown>,
  additionalStripKeys?: Iterable<string>,
): Record<string, unknown> | null {
  const extraStrip = additionalStripKeys ? new Set(additionalStripKeys) : null;
  const out: Record<string, unknown> = {};
  let hasKeys = false;

  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    if (PROMOTED_EXTRA_KEYS.has(k)) continue;
    if (extraStrip && extraStrip.has(k)) continue;
    out[k] = v;
    hasKeys = true;
  }

  return hasKeys ? out : null;
}

async function normalizePosthogRecord(
  record: GcpPosthogEventRecord,
): Promise<NormalizedTelemetryEvent> {
  const { ts, tsMs, day, dayKey } = normalizeTimestampParts(record.timestamp);
  const props =
    record.properties && typeof record.properties === 'object' ? record.properties : {};
  const eventId = readNonEmptyString(record.uuid) ?? generateRecordId();
  const app = readNonEmptyString(props.app, props.$lib) ?? 'unknown';
  const release = readNonEmptyString(props.release, props.$app_version, props.app_version);
  const orgId = readNonEmptyString(record.org_id, props.org_id);
  const reqId = readNonEmptyString(record.req_id);
  const turnId = readNonEmptyString(record['bubai.turn_id']);
  const traceId = extractTraceIdFromRecord(record);
  const durationMs = readFiniteNumber(props.duration_ms, props.latency_ms);
  const extra = stripPromotedExtraFields(props, ['$lib', '$app_version', 'app_version']);

  return {
    eventId,
    ts,
    tsMs,
    day,
    dayKey,
    stream: 'posthog_event',
    severity: 'INFO',
    severityNum: 9,
    app,
    service: app,
    release,
    event: record.event,
    actorId: record.distinct_id || 'anonymous',
    orgId,
    reqId,
    turnId,
    traceId,
    message: null,
    durationMs,
    httpRoute: null,
    statusCode: null,
    extra,
  };
}

async function normalizeClientErrorRecord(
  record: GcpReportedErrorEvent,
): Promise<NormalizedTelemetryEvent> {
  const { ts, tsMs, day, dayKey } = normalizeTimestampParts(record.timestamp);
  const eventId = readNonEmptyString(record.sentry?.event_id) ?? generateRecordId();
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
  const actorId = readNonEmptyString(record.user_id, record.context?.user);
  const orgId = readNonEmptyString(record.org_id);
  const reqId = readNonEmptyString(record.req_id);
  const turnId = readNonEmptyString(record['bubai.turn_id']);
  const traceId = extractTraceIdFromRecord(record);
  const httpRoute = readNonEmptyString(record.context?.httpRequest?.url);
  const statusCode = readFiniteInt(record.context?.httpRequest?.responseStatusCode);
  const severity: GcpLogSeverity = record.severity || 'ERROR';
  const severityNum = severityToNumber(severity);

  const fingerprint = await computeErrorFingerprint({
    app,
    service,
    sourceFile,
    fnName,
    message,
  });

  const extra = stripPromotedExtraFields(record as unknown as Record<string, unknown>);

  return {
    eventId,
    ts,
    tsMs,
    day,
    dayKey,
    stream: 'client_error',
    severity,
    severityNum,
    app,
    service,
    release,
    event: fingerprint,
    actorId,
    orgId,
    reqId,
    turnId,
    traceId,
    message,
    durationMs: null,
    httpRoute,
    statusCode,
    extra,
    errorIssue: {
      fingerprint,
      sourceFile,
      sourceLine,
      fnName,
      symbolicated,
      sampleMessage: message,
    },
  };
}

function normalizeDiagnosticRecord(
  record: GcpDiagnosticIndexRecord,
): NormalizedTelemetryEvent {
  const { ts, tsMs, day, dayKey } = normalizeTimestampParts(record.uploaded_at ?? record.timestamp);
  const uploadedBytes = Math.max(0, readFiniteInt(record.uploaded_bytes) ?? 0);
  const rawApp = readNonEmptyString(record.app);
  const app = rawApp ?? 'diagnostics';
  const release = readNonEmptyString(record.release);
  const platform = readNonEmptyString(record.platform);
  const actorId = readNonEmptyString(record.user_id);
  const orgId = readNonEmptyString(record.org_id);
  const reqId = readNonEmptyString(record.req_id);
  const turnId = readNonEmptyString(record['bubai.turn_id']);
  const traceId = extractTraceIdFromRecord(record);
  const metadata =
    record.metadata && typeof record.metadata === 'object' ? record.metadata : {};

  const extra: Record<string, unknown> = {
    object_key: record.object_key,
    uploaded_bytes: uploadedBytes,
    ...(platform ? { platform } : {}),
  };

  return {
    eventId: record.ticket_id,
    ts,
    tsMs,
    day,
    dayKey,
    stream: 'diagnostic_index',
    severity: 'INFO',
    severityNum: 9,
    app,
    service: app,
    release,
    event: record.ticket_id,
    actorId,
    orgId,
    reqId,
    turnId,
    traceId,
    message: record.ticket_id,
    durationMs: null,
    httpRoute: null,
    statusCode: null,
    extra,
    diagnostic: {
      ticketId: record.ticket_id,
      ts,
      objectKey: record.object_key,
      uploadedBytes,
      app: rawApp,
      release,
      platform,
      metadata,
    },
  };
}

function normalizeServerLogRecord(
  record: GcpServerLogRecord | GcpReportedErrorEvent,
): NormalizedTelemetryEvent {
  const raw = record as Record<string, unknown>;
  const { ts, tsMs, day, dayKey } = normalizeTimestampParts(record.timestamp);
  const eventId = readNonEmptyString(raw.id, raw.event_id, raw.uuid) ?? generateRecordId();
  const severityStr = readNonEmptyString(record.severity) ?? 'INFO';
  const severityNum = severityToNumber(severityStr);
  const severity = severityNumberToName(severityNum);
  const service = readNonEmptyString(record.serviceContext?.service, raw.service) ?? 'bubai-api';
  const app = inferAppFromService(service) ?? 'api';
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
  const actorId = readNonEmptyString(record.user_id, raw.userId, contextObj?.user);
  const orgId = readNonEmptyString(record.org_id, raw.orgId);
  const reqId = readNonEmptyString(record.req_id, raw.reqId, raw.request_id, raw.requestId);
  const turnId = readNonEmptyString(record['bubai.turn_id'], raw.turn_id, raw.turnId);
  const traceId = extractTraceIdFromRecord(record);
  const extra = stripPromotedExtraFields(raw);

  return {
    eventId,
    ts,
    tsMs,
    day,
    dayKey,
    stream: 'server',
    severity,
    severityNum,
    app,
    service,
    release,
    event,
    actorId,
    orgId,
    reqId,
    turnId,
    traceId,
    message,
    durationMs,
    httpRoute,
    statusCode,
    extra,
  };
}

export async function extractNormalizedEvent(
  record: GcpTelemetryLogRecord,
): Promise<NormalizedTelemetryEvent> {
  switch (record.stream) {
    case 'posthog_event':
      return normalizePosthogRecord(record);
    case 'client_error':
      return normalizeClientErrorRecord(record);
    case 'diagnostic_index':
      return normalizeDiagnosticRecord(record);
    case 'server':
      return normalizeServerLogRecord(record);
  }
}

export function resolveD1PosthogMode(
  env: TelemetryWorkerEnv,
  sinkMode?: string,
): D1PosthogMode {
  const raw = env.TELEMETRY_D1_POSTHOG_MODE?.trim().toLowerCase();
  if (raw === 'all' || raw === 'correlated' || raw === 'off') {
    return raw;
  }
  const effectiveSink = (sinkMode ?? env.TELEMETRY_SINK ?? 'cf').trim().toLowerCase();
  if (effectiveSink === 'cf' && env.TELEMETRY_AE && env.ANALYTICS_SQL) {
    return 'correlated';
  }
  return 'all';
}

export function shouldWriteNormalizedEventToD1(
  event: NormalizedTelemetryEvent,
  mode: D1PosthogMode,
): boolean {
  if (event.stream !== 'posthog_event') {
    return true;
  }
  if (mode === 'all') return true;
  if (mode === 'off') return false;
  // correlated mode: persist PostHog event to D1 only when tied to a turn, trace, or request
  return Boolean(event.turnId || event.traceId || event.reqId);
}

/**
 * Water-filling UTF-8 byte budget enforcer for Workers Analytics Engine blobs.
 * Preserves short dimension blobs intact while trimming only oversized blobs so that
 * total UTF-8 byte size across all blobs is strictly <= `maxTotalBytes` (16 KiB).
 */
export function fitBlobsWithinByteLimit(
  rawBlobs: string[],
  maxTotalBytes = AE_MAX_TOTAL_BLOB_BYTES,
): string[] {
  const blobs = rawBlobs.slice(0, AE_MAX_BLOBS);
  const lengths = blobs.map((b) => utf8ByteLength(b));
  let total = lengths.reduce((acc, n) => acc + n, 0);
  if (total <= maxTotalBytes) {
    return blobs;
  }

  let lo = 0;
  let hi = Math.max(...lengths, 0);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    let projected = 0;
    for (const len of lengths) {
      projected += Math.min(len, mid);
    }
    if (projected <= maxTotalBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  const out = blobs.map((b, i) => (lengths[i]! > lo ? truncateUtf8Bytes(b, lo) : b));
  total = out.reduce((acc, b) => acc + utf8ByteLength(b), 0);

  // Safety pass in case surrogate/UTF-8 rounding leaves total > maxTotalBytes
  for (let i = out.length - 1; i >= 0 && total > maxTotalBytes; i -= 1) {
    const curLen = utf8ByteLength(out[i]!);
    if (curLen === 0) continue;
    const excess = total - maxTotalBytes;
    const target = Math.max(0, curLen - excess);
    out[i] = truncateUtf8Bytes(out[i]!, target);
    total -= curLen - utf8ByteLength(out[i]!);
  }

  return out;
}

export function buildAnalyticsEngineDataPoint(
  event: NormalizedTelemetryEvent,
): AnalyticsEngineDataPoint {
  const indexRaw = `${event.stream}:${event.app}`;
  const index = truncateUtf8Bytes(indexRaw, AE_MAX_INDEX_BYTES);

  const rawBlobs: string[] = [
    event.stream, // blob1: stream
    event.app, // blob2: app
    event.service, // blob3: service
    event.event ?? '', // blob4: event name / error fingerprint / ticket_id
    event.actorId ?? '', // blob5: actor_id (distinct_id / user_id)
    event.release ?? '', // blob6: release
    event.orgId ?? '', // blob7: org_id
    event.turnId ?? '', // blob8: turn_id
    event.traceId ?? '', // blob9: trace_id
    event.httpRoute ?? event.errorIssue?.sourceFile ?? '', // blob10: route or source_file
    event.day, // blob11: UTC YYYY-MM-DD
  ];

  const blobs = fitBlobsWithinByteLimit(rawBlobs, AE_MAX_TOTAL_BLOB_BYTES);

  const metricDouble =
    event.stream === 'diagnostic_index'
      ? (event.diagnostic?.uploadedBytes ?? 0)
      : (event.durationMs ?? 0);
  const safeMetric = Number.isFinite(metricDouble) ? metricDouble : 0;
  const safeStatus =
    typeof event.statusCode === 'number' && Number.isFinite(event.statusCode)
      ? event.statusCode
      : 0;

  const doubles: number[] = [
    event.severityNum, // double1: OTel severity_num
    safeMetric, // double2: duration_ms or uploaded_bytes
    safeStatus, // double3: http status_code
    1, // double4: event count weight
  ].slice(0, AE_MAX_DOUBLES);

  return {
    indexes: [index],
    blobs,
    doubles,
  };
}

export async function writeRecordsToAnalyticsEngine(
  records: GcpTelemetryLogRecord[],
  ae: AnalyticsEngineDatasetLike,
  normalizedEvents?: NormalizedTelemetryEvent[],
): Promise<AnalyticsEngineWriteResult> {
  if (records.length === 0) {
    return { written: 0, droppedByLimit: 0 };
  }

  const events =
    normalizedEvents ?? (await Promise.all(records.map((r) => extractNormalizedEvent(r))));
  const capped = events.slice(0, AE_MAX_DATAPOINTS_PER_REQUEST);
  const droppedByLimit = Math.max(0, events.length - capped.length);

  for (const ev of capped) {
    const dp = buildAnalyticsEngineDataPoint(ev);
    ae.writeDataPoint(dp);
  }

  return { written: capped.length, droppedByLimit };
}

export function validateAnalyticsDatasetName(raw?: string): string {
  const dataset = (raw ?? DEFAULT_AE_DATASET).trim() || DEFAULT_AE_DATASET;
  if (!AE_DATASET_NAME_RE.test(dataset)) {
    throw new Error(
      `Invalid Analytics Engine dataset identifier "${dataset}": must match ${AE_DATASET_NAME_RE.source}`,
    );
  }
  return dataset;
}

export async function queryDauFromAnalyticsEngine(
  sqlBinding: AnalyticsSqlBindingLike,
  days: number,
  datasetRaw?: string,
  nowMs = Date.now(),
): Promise<{ since: string; rows: AnalyticsEngineDauRow[] }> {
  const dataset = validateAnalyticsDatasetName(datasetRaw);
  const sinceMs = nowMs - days * DAY_MS;
  const since = new Date(sinceMs).toISOString();

  const sql = `SELECT
  formatDateTime(timestamp, '%Y-%m-%d') AS day,
  blob2 AS app,
  COUNT(DISTINCT blob5) AS dau,
  SUM(_sample_interval) AS total_events
FROM events.analyticsEngine.${dataset}
WHERE blob1 = 'posthog_event'
  AND timestamp >= $since
GROUP BY day, app
ORDER BY day DESC, dau DESC`;

  const result = await sqlBinding.query<Record<string, unknown>>({
    query: sql,
    params: { since },
  });

  const rawRows = Array.isArray(result?.data)
    ? result.data
    : Array.isArray(result?.results)
      ? result.results
      : Array.isArray(result?.rows)
        ? result.rows
        : [];

  const rows: AnalyticsEngineDauRow[] = rawRows.map((row) => ({
    day: String(row.day ?? ''),
    app: String(row.app ?? 'unknown'),
    dau: Number(row.dau ?? 0),
    total_events: Number(row.total_events ?? 0),
  }));

  return { since, rows };
}

export function toPipelineRecord(event: NormalizedTelemetryEvent): Record<string, unknown> {
  return {
    event_id: event.eventId,
    ts: event.ts,
    ts_ms: event.tsMs,
    day_key: event.dayKey,
    stream: event.stream,
    severity: event.severity,
    severity_num: event.severityNum,
    app: event.app,
    service: event.service,
    release: event.release,
    event: event.event,
    actor_id: event.actorId,
    org_id: event.orgId,
    req_id: event.reqId,
    turn_id: event.turnId,
    trace_id: event.traceId,
    message: event.message,
    duration_ms: event.durationMs,
    http_route: event.httpRoute,
    status_code: event.statusCode,
    ...(event.extra ? { extra: event.extra } : {}),
  };
}

export async function writeRecordsToPipeline(
  records: GcpTelemetryLogRecord[],
  pipeline: PipelineBindingLike,
  normalizedEvents?: NormalizedTelemetryEvent[],
): Promise<number> {
  if (records.length === 0) return 0;

  const events =
    normalizedEvents ?? (await Promise.all(records.map((r) => extractNormalizedEvent(r))));
  const payload = events.map(toPipelineRecord);
  await pipeline.send(payload);
  return payload.length;
}
