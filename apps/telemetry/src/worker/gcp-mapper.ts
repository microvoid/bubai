import {
  GCP_REPORTED_ERROR_EVENT_TYPE,
  GCP_SPAN_ID_FIELD,
  GCP_TRACE_FIELD,
  GCP_TRACE_SAMPLED_FIELD,
  type GcpErrorContext,
  type GcpPosthogEventRecord,
  type GcpReportedErrorEvent,
  type GcpSourceLocation,
  type PosthogEventLike,
  type SentryBreadcrumb,
  type SentryEventLike,
  type SentryStackFrame,
  TELEMETRY_PROJECT_ID_TO_APP,
  TELEMETRY_PROJECT_ID_TO_SERVICE,
  type TelemetryProjectId,
  formatGcpTrace,
  parseTraceparent,
} from '@bubai/telemetry';
import { attachRecordTraceId } from './types.js';

export interface WorkerSentryMappingContext {
  projectId: TelemetryProjectId;
  symbolicated?: boolean;
  traceparent?: string;
  requestId?: string;
  turnId?: string;
  userAgent?: string;
}

export interface WorkerPosthogMappingContext {
  traceparent?: string;
  requestId?: string;
  turnId?: string;
}

function normalizeIsoTimestamp(value: number | string | undefined): string {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1000;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    const d = new Date(value);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return new Date().toISOString();
}

function extractReleaseVersion(release: string | undefined): string | undefined {
  if (!release) return undefined;
  const trimmed = release.trim();
  if (!trimmed) return undefined;
  const atIdx = trimmed.lastIndexOf('@');
  if (atIdx >= 0 && atIdx < trimmed.length - 1) {
    return trimmed.slice(atIdx + 1);
  }
  return trimmed;
}

function extractStringTags(tags: Record<string, unknown> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!tags || typeof tags !== 'object') return out;
  for (const [k, v] of Object.entries(tags)) {
    if (v === undefined || v === null) continue;
    out[k] = typeof v === 'string' ? v : String(v);
  }
  return out;
}

function extractBreadcrumbs(event: SentryEventLike): SentryBreadcrumb[] {
  if (Array.isArray(event.breadcrumbs)) {
    return event.breadcrumbs.slice(-30);
  }
  if (event.breadcrumbs && Array.isArray(event.breadcrumbs.values)) {
    return event.breadcrumbs.values.slice(-30);
  }
  return [];
}

function pickPrimaryException(event: SentryEventLike) {
  const values = event.exception?.values;
  if (!Array.isArray(values) || values.length === 0) {
    return undefined;
  }
  return values[values.length - 1];
}

function pickReportFrame(frames: SentryStackFrame[] | undefined): SentryStackFrame | undefined {
  if (!Array.isArray(frames) || frames.length === 0) {
    return undefined;
  }
  for (let i = frames.length - 1; i >= 0; i -= 1) {
    const frame = frames[i]!;
    if (frame.in_app !== false && (frame.filename || frame.abs_path) && typeof frame.lineno === 'number') {
      return frame;
    }
  }
  for (let i = frames.length - 1; i >= 0; i -= 1) {
    const frame = frames[i]!;
    if ((frame.filename || frame.abs_path) && typeof frame.lineno === 'number') {
      return frame;
    }
  }
  return frames[frames.length - 1];
}

function formatStackLine(frame: SentryStackFrame): string {
  const fn = frame.function || '<anonymous>';
  const file = frame.filename || frame.abs_path || '<unknown>';
  const loc =
    typeof frame.lineno === 'number'
      ? typeof frame.colno === 'number'
        ? `${file}:${frame.lineno}:${frame.colno}`
        : `${file}:${frame.lineno}`
      : file;
  return `    at ${fn} (${loc})`;
}

function buildErrorMessage(event: SentryEventLike, frames: SentryStackFrame[]): string {
  const primary = pickPrimaryException(event);
  let headline = '';

  if (primary) {
    const type = primary.type?.trim() || 'Error';
    const val = primary.value?.trim() || '';
    headline = val ? `${type}: ${val}` : type;
  } else if (typeof event.message === 'string' && event.message.trim()) {
    headline = event.message.trim();
  } else if (event.message && typeof event.message === 'object') {
    headline = event.message.formatted || event.message.message || 'Client error event';
  } else if (event.logentry) {
    headline = event.logentry.formatted || event.logentry.message || 'Client error event';
  } else {
    headline = 'Client error event';
  }

  if (frames.length === 0) {
    return headline;
  }

  const stackLines = [...frames].reverse().slice(0, 25).map(formatStackLine);
  return `${headline}\n${stackLines.join('\n')}`;
}

function readStringValue(...candidates: unknown[]): string | undefined {
  for (const val of candidates) {
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return undefined;
}

const TRACE_ID_HEX_RE = /^[0-9a-f]{32}$/;
const ALL_ZEROS_TRACE_ID = '00000000000000000000000000000000';

function extractNormalizedTraceId(traceparentOrTraceId: string | undefined): string | undefined {
  if (!traceparentOrTraceId) return undefined;
  const parsed = parseTraceparent(traceparentOrTraceId);
  if (parsed) return parsed.traceId;
  const cleaned = traceparentOrTraceId.trim().toLowerCase();
  if (TRACE_ID_HEX_RE.test(cleaned) && cleaned !== ALL_ZEROS_TRACE_ID) {
    return cleaned;
  }
  return undefined;
}

function buildTraceFields(
  traceparentOrTraceId: string | undefined,
  gcpProjectId: string | undefined,
): Partial<
  Pick<
    GcpReportedErrorEvent,
    typeof GCP_TRACE_FIELD | typeof GCP_SPAN_ID_FIELD | typeof GCP_TRACE_SAMPLED_FIELD
  >
> {
  if (!traceparentOrTraceId || !gcpProjectId) return {};

  const parsed = parseTraceparent(traceparentOrTraceId);
  if (parsed) {
    const trace = formatGcpTrace(gcpProjectId, parsed.traceId);
    return {
      ...(trace ? { [GCP_TRACE_FIELD]: trace } : {}),
      [GCP_SPAN_ID_FIELD]: parsed.parentSpanId,
      [GCP_TRACE_SAMPLED_FIELD]: parsed.sampled,
    };
  }

  const trace = formatGcpTrace(gcpProjectId, traceparentOrTraceId);
  return trace ? { [GCP_TRACE_FIELD]: trace } : {};
}

export function mapSentryEventToGcp(
  event: SentryEventLike,
  ctx: WorkerSentryMappingContext,
  gcpProjectId?: string,
): GcpReportedErrorEvent {
  const app = TELEMETRY_PROJECT_ID_TO_APP[ctx.projectId];
  const service = TELEMETRY_PROJECT_ID_TO_SERVICE[ctx.projectId];
  const version = extractReleaseVersion(event.release) ?? 'unknown';

  const primaryEx = pickPrimaryException(event);
  const frames = primaryEx?.stacktrace?.frames ?? event.stacktrace?.frames ?? [];
  const topFrame = pickReportFrame(frames);

  const message = buildErrorMessage(event, frames);
  const reportLocation: GcpSourceLocation | undefined = topFrame
    ? {
        ...(topFrame.filename || topFrame.abs_path
          ? { filePath: topFrame.filename || topFrame.abs_path }
          : {}),
        ...(typeof topFrame.lineno === 'number' ? { lineNumber: topFrame.lineno } : {}),
        ...(topFrame.function ? { functionName: topFrame.function } : {}),
      }
    : undefined;

  const userId = readStringValue(event.user?.id, event.user?.username);
  const orgId = readStringValue(
    event.tags?.org_id,
    event.extra?.org_id,
    (event.contexts?.organization as Record<string, unknown> | undefined)?.id,
  );

  const errorContext: GcpErrorContext = {
    ...(userId ? { user: userId } : {}),
    ...(reportLocation && Object.keys(reportLocation).length > 0 ? { reportLocation } : {}),
  };

  if (event.request && typeof event.request === 'object') {
    const httpReq: NonNullable<GcpErrorContext['httpRequest']> = {};
    if (typeof event.request.method === 'string') httpReq.method = event.request.method;
    if (typeof event.request.url === 'string') httpReq.url = event.request.url;
    if (ctx.userAgent) httpReq.userAgent = ctx.userAgent;
    if (Object.keys(httpReq).length > 0) {
      errorContext.httpRequest = httpReq;
    }
  }

  const tags: Record<string, string> = {
    app,
    ...extractStringTags(event.tags),
  };

  const reqId = readStringValue(ctx.requestId, event.extra?.request_id, event.extra?.req_id, tags.request_id);
  const turnId = readStringValue(
    ctx.turnId,
    event.extra?.['bubai.turn_id'],
    event.extra?.turn_id,
    tags.turn_id,
  );

  const traceInput =
    ctx.traceparent ??
    readStringValue(
      event.extra?.traceparent,
      (event.contexts?.trace as Record<string, unknown> | undefined)?.trace_id,
    );
  const traceFields = buildTraceFields(traceInput, gcpProjectId);

  const severity = event.level === 'fatal' ? 'CRITICAL' : 'ERROR';

  const record: GcpReportedErrorEvent = {
    severity,
    stream: 'client_error',
    timestamp: normalizeIsoTimestamp(event.timestamp),
    '@type': GCP_REPORTED_ERROR_EVENT_TYPE,
    serviceContext: {
      service,
      version,
    },
    message,
    context: errorContext,
    ...traceFields,
    ...(reqId ? { req_id: reqId } : {}),
    ...(turnId ? { 'bubai.turn_id': turnId } : {}),
    ...(userId ? { user_id: userId } : {}),
    ...(orgId ? { org_id: orgId } : {}),
    sentry: {
      ...(event.event_id ? { event_id: event.event_id } : {}),
      project_id: ctx.projectId,
      app,
      ...(event.platform ? { platform: event.platform } : {}),
      ...(event.release ? { release: event.release } : {}),
      ...(event.environment ? { environment: event.environment } : {}),
      ...(event.level ? { level: event.level } : {}),
      tags,
      breadcrumbs: extractBreadcrumbs(event),
      ...(event.extra ? { extra: event.extra } : {}),
      ...(typeof ctx.symbolicated === 'boolean' ? { symbolicated: ctx.symbolicated } : {}),
    },
  };
  attachRecordTraceId(record, extractNormalizedTraceId(traceInput));
  return record;
}

export function mapPosthogEventToGcp(
  event: PosthogEventLike,
  ctx?: WorkerPosthogMappingContext,
  gcpProjectId?: string,
): GcpPosthogEventRecord {
  const props: Record<string, unknown> = {
    ...(event.properties && typeof event.properties === 'object' ? event.properties : {}),
  };
  if (event.$set && typeof event.$set === 'object') {
    props.$set = event.$set;
  }
  if (event.$set_once && typeof event.$set_once === 'object') {
    props.$set_once = event.$set_once;
  }

  const distinctId = readStringValue(event.distinct_id, props.distinct_id) ?? 'anonymous';
  const reqId = readStringValue(ctx?.requestId, props.request_id, props.req_id);
  const turnId = readStringValue(ctx?.turnId, props['bubai.turn_id'], props.turn_id);
  const groups = props.$groups as Record<string, unknown> | undefined;
  const orgId = readStringValue(props.org_id, groups?.organization);
  const traceInput = ctx?.traceparent ?? readStringValue(props.traceparent);
  const traceFields = buildTraceFields(traceInput, gcpProjectId);

  const record: GcpPosthogEventRecord = {
    severity: 'INFO',
    stream: 'posthog_event',
    event: event.event,
    distinct_id: distinctId,
    timestamp: normalizeIsoTimestamp(event.timestamp),
    ...(typeof event.uuid === 'string' && event.uuid.trim() ? { uuid: event.uuid.trim() } : {}),
    properties: props,
    ...traceFields,
    ...(reqId ? { req_id: reqId } : {}),
    ...(turnId ? { 'bubai.turn_id': turnId } : {}),
    ...(orgId ? { org_id: orgId } : {}),
  };
  attachRecordTraceId(record, extractNormalizedTraceId(traceInput));
  return record;
}
