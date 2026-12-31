import {
  GCP_SPAN_ID_FIELD,
  GCP_TRACE_FIELD,
  GCP_TRACE_SAMPLED_FIELD,
  type GcpDiagnosticIndexRecord,
  type GcpLogSeverity,
  type GcpServerLogRecord,
  type GcpTelemetryLogRecord,
  REQUEST_ID_HEADER,
  type SentryEventLike,
  TRACEPARENT_HEADER,
  TURN_ID_HEADER,
  type TelemetryApp,
  type TelemetryProjectId,
  type TelemetryStream,
  formatGcpTrace,
  parseTelemetryProjectId,
  parseTraceparent,
  sanitizePosthogEvent,
  sanitizeRecord,
  sanitizeSentryEvent,
  sanitizeString,
} from '@bubai/telemetry';
import { WorkerBudgetGuard } from './budget-guard.js';
import {
  InvalidEncodingError,
  PayloadTooLargeError,
  decompressWithLimit,
  generateTicketId,
  gzipCompress,
  isGzipMagic,
  randomHex,
  readBodyWithLimit,
  timingSafeEqual,
  toArrayBuffer,
  utf8ByteLength,
  utf8Decode,
  utf8Encode,
} from './crypto-utils.js';
import { queryDauFromAnalyticsEngine, severityToNumber } from './cf-sinks.js';
import {
  pruneExpiredTelemetry,
  queryDau,
  queryEvents,
  querySummary,
  queryTopErrors,
  queryTraceTimeline,
  queryTurnTimeline,
} from './d1-sink.js';
import { WorkerLogSink } from './gcp-logging.js';
import { mapPosthogEventToGcp, mapSentryEventToGcp } from './gcp-mapper.js';
import {
  PosthogDecodeError,
  STATIC_DECIDE_RESPONSE,
  decodePosthogPayload,
} from './posthog-decoder.js';
import { extractSentryKeyFromAuthHeader, parseSentryEnvelope } from './sentry-envelope.js';
import {
  WorkerSymbolicator,
  buildDiagnosticKey,
  buildSourceMapKey,
  normalizeR2Prefix,
} from './symbolicate.js';
import {
  DEFAULT_CORS_ORIGINS,
  DEFAULT_DAILY_BYTE_BUDGET,
  DEFAULT_RATE_LIMIT_PER_MIN,
  DEFAULT_SOURCEMAP_MAX_PARSE_BYTES,
  DIAGNOSTICS_MAX_BODY_BYTES,
  type ExecutionContextLike,
  INGEST_MAX_BODY_BYTES,
  SOURCEMAPS_MAX_BODY_BYTES,
  type ScheduledEventLike,
  type TelemetryWorkerEnv,
  attachRecordTraceId,
  parsePositiveInt,
} from './types.js';

const ALLOWED_CORS_HEADERS = [
  'X-Sentry-Auth',
  'Content-Type',
  'Authorization',
  'X-Request-Id',
  'traceparent',
  'X-Telemetry-Release',
  'X-Telemetry-Filename',
  'X-Diagnostics-Key',
  'X-Bubai-Diagnostics-Token',
  'X-Telemetry-App',
  'X-Telemetry-Platform',
  'X-Bubai-App',
  'X-Bubai-Release',
  'X-Bubai-Platform',
  'X-Bubai-Turn-Id',
  'X-Telemetry-Sync',
].join(', ');

const VALID_APPS = new Set<TelemetryApp>(['web', 'mobile', 'desktop', 'cli', 'api']);
const VALID_QUERY_STREAMS = new Set<TelemetryStream>([
  'server',
  'posthog_event',
  'client_error',
  'diagnostic_index',
]);
const SERVER_LOGS_MAX_BATCH = 100;
const TRACE_ID_HEX_RE = /^[0-9a-f]{32}$/;
const ALL_ZEROS_TRACE_ID = '00000000000000000000000000000000';
const SEVERITY_MAP: Readonly<Record<string, GcpLogSeverity>> = {
  DEFAULT: 'DEFAULT',
  TRACE: 'DEBUG',
  DEBUG: 'DEBUG',
  INFO: 'INFO',
  LOG: 'INFO',
  NOTICE: 'NOTICE',
  WARN: 'WARNING',
  WARNING: 'WARNING',
  ERROR: 'ERROR',
  ERR: 'ERROR',
  FATAL: 'CRITICAL',
  CRITICAL: 'CRITICAL',
  ALERT: 'ALERT',
  EMERGENCY: 'EMERGENCY',
};
const CRITICAL_SERVER_SEVERITIES = new Set<GcpLogSeverity>([
  'ERROR',
  'CRITICAL',
  'ALERT',
  'EMERGENCY',
]);

function readNonEmptyString(...candidates: unknown[]): string | undefined {
  for (const val of candidates) {
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed) return trimmed;
    }
  }
  return undefined;
}

function normalizeIsoTimestamp(value: unknown): string {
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

function extractTraceIdFromCandidate(candidate: string | undefined): string | undefined {
  if (!candidate) return undefined;
  const parsed = parseTraceparent(candidate);
  if (parsed) return parsed.traceId;
  const trimmed = candidate.trim().toLowerCase();
  if (TRACE_ID_HEX_RE.test(trimmed) && trimmed !== ALL_ZEROS_TRACE_ID) {
    return trimmed;
  }
  const suffixMatch = /\/traces\/([0-9a-f]{32})$/i.exec(trimmed);
  if (suffixMatch?.[1] && suffixMatch[1] !== ALL_ZEROS_TRACE_ID) {
    return suffixMatch[1];
  }
  return undefined;
}

function parseBoundedIntQueryParam(
  raw: string | null,
  defaultValue: number,
  min: number,
  max: number,
  name: string,
): { ok: true; value: number } | { ok: false; error: string } {
  if (raw === null || raw.trim() === '') {
    return { ok: true, value: defaultValue };
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return {
      ok: false,
      error: `Invalid "${name}" query parameter: must be an integer between ${min} and ${max}`,
    };
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    return {
      ok: false,
      error: `"${name}" query parameter must be between ${min} and ${max}`,
    };
  }
  return { ok: true, value: parsed };
}

export interface TelemetryWorkerOptions {
  fetchFn?: typeof fetch;
  budgetGuard?: WorkerBudgetGuard;
  symbolicator?: WorkerSymbolicator;
  sink?: WorkerLogSink;
}

function normalizePathname(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, '');
  return trimmed || '/';
}

function parseCsvSet(raw: string | undefined): Set<string> {
  const set = new Set<string>();
  if (!raw) return set;
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (trimmed) set.add(trimmed);
  }
  return set;
}

function isOriginAllowed(origin: string, env: TelemetryWorkerEnv): boolean {
  const allowed = parseCsvSet(env.CORS_ORIGINS ?? DEFAULT_CORS_ORIGINS);
  return allowed.has('*') || allowed.has(origin);
}

function buildCorsHeaders(request: Request, env: TelemetryWorkerEnv): Record<string, string> {
  const origin = request.headers.get('origin');
  const headers: Record<string, string> = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  };
  if (origin && isOriginAllowed(origin, env)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Vary'] = 'Origin';
    headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
    headers['Access-Control-Allow-Headers'] = ALLOWED_CORS_HEADERS;
    headers['Access-Control-Max-Age'] = '86400';
  } else if (!origin) {
    headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
    headers['Access-Control-Allow-Headers'] = ALLOWED_CORS_HEADERS;
  }
  return headers;
}

function jsonResponse(
  status: number,
  body: unknown,
  corsHeaders: Record<string, string>,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders,
      ...(extraHeaders ?? {}),
    },
  });
}

function extractClientIp(request: Request): string {
  const cfIp = request.headers.get('cf-connecting-ip')?.trim();
  if (cfIp) return cfIp;
  const realIp = request.headers.get('x-real-ip')?.trim();
  if (realIp) return realIp;
  const xff = request.headers.get('x-forwarded-for');
  if (xff) {
    const first = xff.split(',')[0]?.trim();
    if (first) return first;
  }
  return 'unknown';
}

function extractBearerToken(request: Request): string | undefined {
  const auth = request.headers.get('authorization');
  if (!auth) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return match?.[1]?.trim() || undefined;
}

function readHeader(request: Request, name: string): string | undefined {
  const val = request.headers.get(name)?.trim();
  return val || undefined;
}

function getSentryKeyForProject(
  env: TelemetryWorkerEnv,
  projectId: TelemetryProjectId,
): string | undefined {
  switch (projectId) {
    case 1:
      return env.SENTRY_WEB_KEY?.trim() || undefined;
    case 2:
      return env.SENTRY_MOBILE_KEY?.trim() || undefined;
    case 3:
      return env.SENTRY_DESKTOP_KEY?.trim() || undefined;
    case 4:
      return env.SENTRY_CLI_KEY?.trim() || undefined;
  }
}

function resolveMaxBodyBytes(normalizedPath: string): number {
  if (normalizedPath === '/v1/sourcemaps') return SOURCEMAPS_MAX_BODY_BYTES;
  if (normalizedPath === '/v1/diagnostics') return DIAGNOSTICS_MAX_BODY_BYTES;
  return INGEST_MAX_BODY_BYTES;
}

function isSafePathValue(value: string, allowSlash: boolean): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\')) return false;
  const parts = trimmed.replace(/^\/+|\/+$/g, '').split('/');
  if (!allowSlash && parts.length > 1) return false;
  return parts.every((p) => p.length > 0 && p !== '.' && p !== '..');
}

function validateSourceMapJson(raw: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('SourceMap body is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('SourceMap must be a JSON object');
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 3 || typeof obj.mappings !== 'string') {
    throw new Error('SourceMap must be a valid v3 SourceMap with "version": 3 and "mappings"');
  }
  return raw;
}

async function scheduleFlush(
  ctx: ExecutionContextLike | undefined,
  request: Request,
  promise: Promise<void>,
): Promise<void> {
  const forceSync = request.headers.get('x-telemetry-sync') === '1';
  if (forceSync || !ctx?.waitUntil) {
    await promise;
  } else {
    ctx.waitUntil(promise);
  }
}

async function readAndDecompressBody(
  request: Request,
  maxBytes: number,
  corsHeaders: Record<string, string>,
): Promise<{ ok: true; body: Uint8Array } | { ok: false; response: Response }> {
  const encodingHeader = (request.headers.get('content-encoding') ?? '').trim().toLowerCase();
  try {
    const rawWire = await readBodyWithLimit(request, maxBytes);
    if (encodingHeader === 'gzip' || encodingHeader === 'x-gzip') {
      const body = await decompressWithLimit(rawWire, 'gzip', maxBytes);
      return { ok: true, body };
    }
    if (encodingHeader === 'deflate') {
      const body = await decompressWithLimit(rawWire, 'deflate', maxBytes);
      return { ok: true, body };
    }
    if (encodingHeader && encodingHeader !== 'identity') {
      return {
        ok: false,
        response: jsonResponse(
          415,
          { error: `Unsupported Content-Encoding: ${encodingHeader}` },
          corsHeaders,
        ),
      };
    }
    return { ok: true, body: rawWire };
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return {
        ok: false,
        response: jsonResponse(
          413,
          { error: 'Payload Too Large', limitBytes: err.limitBytes },
          corsHeaders,
        ),
      };
    }
    if (err instanceof InvalidEncodingError) {
      return {
        ok: false,
        response: jsonResponse(400, { error: err.message }, corsHeaders),
      };
    }
    return {
      ok: false,
      response: jsonResponse(
        400,
        { error: err instanceof Error ? err.message : 'Failed to read request body' },
        corsHeaders,
      ),
    };
  }
}

export function createTelemetryWorker(options?: TelemetryWorkerOptions) {
  const budgetGuard = options?.budgetGuard ?? new WorkerBudgetGuard();
  const symbolicator = options?.symbolicator ?? new WorkerSymbolicator();
  const sink = options?.sink ?? new WorkerLogSink(options?.fetchFn);

  async function fetch(
    request: Request,
    env: TelemetryWorkerEnv,
    ctx?: ExecutionContextLike,
  ): Promise<Response> {
    const corsHeaders = buildCorsHeaders(request, env);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const url = new URL(request.url);
    const rawPath = url.pathname;
    const normalizedPath = normalizePathname(rawPath);

    // Explicitly block any GET/HEAD request for *.map files
    if ((request.method === 'GET' || request.method === 'HEAD') && /\.map$/i.test(rawPath)) {
      return jsonResponse(404, { error: 'Not Found' }, corsHeaders);
    }

    // Optional ORIGIN_SECRET guard (prevents bypassing GCE Caddy to hit *.workers.dev directly)
    const originSecret = env.ORIGIN_SECRET?.trim();
    if (originSecret) {
      const providedOriginSecret = request.headers.get('x-origin-secret');
      if (!timingSafeEqual(providedOriginSecret, originSecret)) {
        return jsonResponse(403, { error: 'Forbidden' }, corsHeaders);
      }
    }

    const dailyByteBudget = parsePositiveInt(
      env.TELEMETRY_DAILY_BYTE_BUDGET,
      DEFAULT_DAILY_BYTE_BUDGET,
    );
    const rateLimitPerMin = parsePositiveInt(
      env.TELEMETRY_RATE_LIMIT_PER_MIN,
      DEFAULT_RATE_LIMIT_PER_MIN,
    );
    const maxParseBytes = parsePositiveInt(
      env.SOURCEMAP_MAX_PARSE_BYTES,
      DEFAULT_SOURCEMAP_MAX_PARSE_BYTES,
    );
    const r2Prefix = normalizeR2Prefix(env.R2_PREFIX);

    // 1) Health check
    if (request.method === 'GET' && normalizedPath === '/healthz') {
      const sinkHealth = sink.getHealth(env);
      const budget = budgetGuard.getMetrics(dailyByteBudget);
      return jsonResponse(
        200,
        {
          ok: true,
          service: 'bubai-telemetry',
          runtime: 'cloudflare-worker',
          env: env.TELEMETRY_ENV?.trim() || 'production',
          sink: sinkHealth.sink,
          sinkHealthy: sinkHealth.healthy,
          ...(sinkHealth.lastError ? { sinkLastError: sinkHealth.lastError } : {}),
          d1Configured: sinkHealth.d1Configured,
          analyticsEngineConfigured: sinkHealth.analyticsEngineConfigured,
          analyticsSqlConfigured: sinkHealth.analyticsSqlConfigured,
          pipelineConfigured: sinkHealth.pipelineConfigured,
          d1PosthogMode: sinkHealth.d1PosthogMode,
          r2ArchiveOnPrune: sinkHealth.r2ArchiveOnPrune,
          storage: 'r2-binding',
          storageConfigured: Boolean(env.R2_BUCKET),
          dailyBytesUsed: budget.dailyBytesUsed,
          dailyByteBudget: budget.dailyByteBudget,
          circuitOpen: budget.circuitOpen,
          droppedEventsCount: budget.droppedEventsCount,
        },
        corsHeaders,
      );
    }

    // 1b) Built-in Telemetry Query Dashboard Endpoints: GET /v1/query/*
    if (
      request.method === 'GET' &&
      (normalizedPath === '/v1/query/dau' ||
        normalizedPath === '/v1/query/top-errors' ||
        normalizedPath === '/v1/query/turn' ||
        normalizedPath === '/v1/query/trace' ||
        normalizedPath === '/v1/query/summary' ||
        normalizedPath === '/v1/query/events')
    ) {
      const expectedAdminToken =
        env.TELEMETRY_ADMIN_TOKEN?.trim() || env.TELEMETRY_CI_TOKEN?.trim();
      const providedToken = extractBearerToken(request);
      if (!timingSafeEqual(providedToken, expectedAdminToken)) {
        return jsonResponse(
          401,
          { error: 'Invalid admin token for telemetry query' },
          corsHeaders,
        );
      }

      const canQueryDauViaAe =
        normalizedPath === '/v1/query/dau' && Boolean(env.ANALYTICS_SQL && env.TELEMETRY_AE);

      if (!env.TELEMETRY_DB && !canQueryDauViaAe) {
        return jsonResponse(
          503,
          { error: 'TELEMETRY_DB D1 binding is not configured' },
          corsHeaders,
        );
      }

      try {
        if (normalizedPath === '/v1/query/dau') {
          const daysParam = parseBoundedIntQueryParam(
            url.searchParams.get('days'),
            7,
            1,
            90,
            'days',
          );
          if (!daysParam.ok) {
            return jsonResponse(400, { error: daysParam.error }, corsHeaders);
          }

          if (env.ANALYTICS_SQL && env.TELEMETRY_AE) {
            try {
              const aeResult = await queryDauFromAnalyticsEngine(
                env.ANALYTICS_SQL,
                daysParam.value,
                env.TELEMETRY_AE_DATASET,
              );
              return jsonResponse(
                200,
                {
                  ok: true,
                  days: daysParam.value,
                  since: aeResult.since,
                  source: 'analytics_engine',
                  rows: aeResult.rows,
                },
                corsHeaders,
              );
            } catch (aeErr) {
              if (!env.TELEMETRY_DB) {
                throw aeErr;
              }
              // Fall back cleanly to D1 telemetry_events when Analytics Engine SQL fails
            }
          }

          const result = await queryDau(env.TELEMETRY_DB!, daysParam.value);
          return jsonResponse(
            200,
            {
              ok: true,
              days: daysParam.value,
              since: result.since,
              source: 'd1',
              rows: result.rows,
            },
            corsHeaders,
          );
        }

        if (normalizedPath === '/v1/query/top-errors') {
          const hoursParam = parseBoundedIntQueryParam(
            url.searchParams.get('hours'),
            24,
            1,
            2160,
            'hours',
          );
          if (!hoursParam.ok) {
            return jsonResponse(400, { error: hoursParam.error }, corsHeaders);
          }
          const limitParam = parseBoundedIntQueryParam(
            url.searchParams.get('limit'),
            10,
            1,
            100,
            'limit',
          );
          if (!limitParam.ok) {
            return jsonResponse(400, { error: limitParam.error }, corsHeaders);
          }
          const result = await queryTopErrors(
            env.TELEMETRY_DB!,
            hoursParam.value,
            limitParam.value,
          );
          return jsonResponse(
            200,
            {
              ok: true,
              hours: hoursParam.value,
              limit: limitParam.value,
              since: result.since,
              rows: result.rows,
            },
            corsHeaders,
          );
        }

        if (normalizedPath === '/v1/query/turn') {
          const turnId = url.searchParams.get('turnId')?.trim();
          if (!turnId || turnId.length > 256) {
            return jsonResponse(
              400,
              { error: 'Missing or invalid "turnId" query parameter' },
              corsHeaders,
            );
          }
          const limitParam = parseBoundedIntQueryParam(
            url.searchParams.get('limit'),
            500,
            1,
            1000,
            'limit',
          );
          if (!limitParam.ok) {
            return jsonResponse(400, { error: limitParam.error }, corsHeaders);
          }
          const result = await queryTurnTimeline(env.TELEMETRY_DB!, turnId, limitParam.value);
          return jsonResponse(200, { ok: true, turnId, rows: result.rows }, corsHeaders);
        }

        if (normalizedPath === '/v1/query/trace') {
          const rawTraceId = url.searchParams.get('traceId')?.trim().toLowerCase();
          if (
            !rawTraceId ||
            !TRACE_ID_HEX_RE.test(rawTraceId) ||
            rawTraceId === ALL_ZEROS_TRACE_ID
          ) {
            return jsonResponse(
              400,
              {
                error:
                  'Invalid "traceId" query parameter: must be a non-zero 32-character hex W3C trace ID',
              },
              corsHeaders,
            );
          }
          const limitParam = parseBoundedIntQueryParam(
            url.searchParams.get('limit'),
            500,
            1,
            1000,
            'limit',
          );
          if (!limitParam.ok) {
            return jsonResponse(400, { error: limitParam.error }, corsHeaders);
          }
          const result = await queryTraceTimeline(env.TELEMETRY_DB!, rawTraceId, limitParam.value);
          return jsonResponse(
            200,
            { ok: true, traceId: rawTraceId, rows: result.rows },
            corsHeaders,
          );
        }

        if (normalizedPath === '/v1/query/events') {
          const rawStream = url.searchParams.get('stream')?.trim() || 'server';
          if (!VALID_QUERY_STREAMS.has(rawStream as TelemetryStream)) {
            return jsonResponse(
              400,
              {
                error:
                  'Invalid "stream" query parameter: must be one of server, posthog_event, client_error, diagnostic_index',
              },
              corsHeaders,
            );
          }

          const hoursParam = parseBoundedIntQueryParam(
            url.searchParams.get('hours'),
            24,
            1,
            2160,
            'hours',
          );
          if (!hoursParam.ok) {
            return jsonResponse(400, { error: hoursParam.error }, corsHeaders);
          }

          const limitParam = parseBoundedIntQueryParam(
            url.searchParams.get('limit'),
            50,
            1,
            200,
            'limit',
          );
          if (!limitParam.ok) {
            return jsonResponse(400, { error: limitParam.error }, corsHeaders);
          }

          const rawMinSeverity = url.searchParams.get('minSeverity')?.trim();
          let minSeverityNum: number | undefined;
          if (rawMinSeverity) {
            const mapped = SEVERITY_MAP[rawMinSeverity.toUpperCase()];
            if (!mapped) {
              return jsonResponse(
                400,
                {
                  error:
                    'Invalid "minSeverity" query parameter: expected DEBUG, INFO, NOTICE, WARNING, ERROR, CRITICAL, ALERT, or EMERGENCY',
                },
                corsHeaders,
              );
            }
            minSeverityNum = severityToNumber(mapped);
          }

          const rawBeforeSeq = url.searchParams.get('beforeSeq')?.trim();
          let beforeSeq: number | undefined;
          if (rawBeforeSeq) {
            const beforeSeqParam = parseBoundedIntQueryParam(
              rawBeforeSeq,
              1,
              1,
              Number.MAX_SAFE_INTEGER,
              'beforeSeq',
            );
            if (!beforeSeqParam.ok) {
              return jsonResponse(400, { error: beforeSeqParam.error }, corsHeaders);
            }
            beforeSeq = beforeSeqParam.value;
          }

          const service = url.searchParams.get('service')?.trim() || undefined;
          if (service && service.length > 64) {
            return jsonResponse(
              400,
              { error: '"service" query parameter must be at most 64 characters' },
              corsHeaders,
            );
          }

          const eventName = url.searchParams.get('event')?.trim() || undefined;
          if (eventName && eventName.length > 128) {
            return jsonResponse(
              400,
              { error: '"event" query parameter must be at most 128 characters' },
              corsHeaders,
            );
          }

          const q = url.searchParams.get('q')?.trim() || undefined;
          if (q && q.length > 128) {
            return jsonResponse(
              400,
              { error: '"q" query parameter must be at most 128 characters' },
              corsHeaders,
            );
          }

          const result = await queryEvents(env.TELEMETRY_DB!, {
            stream: rawStream as TelemetryStream,
            hours: hoursParam.value,
            limit: limitParam.value,
            minSeverityNum,
            service,
            event: eventName,
            q,
            beforeSeq,
          });

          return jsonResponse(
            200,
            {
              ok: true,
              stream: rawStream,
              hours: hoursParam.value,
              limit: limitParam.value,
              since: result.since,
              hasMore: result.hasMore,
              nextBeforeSeq: result.nextBeforeSeq,
              rows: result.rows,
            },
            corsHeaders,
          );
        }

        // /v1/query/summary
        const hoursParam = parseBoundedIntQueryParam(
          url.searchParams.get('hours'),
          24,
          1,
          2160,
          'hours',
        );
        if (!hoursParam.ok) {
          return jsonResponse(400, { error: hoursParam.error }, corsHeaders);
        }
        const result = await querySummary(env.TELEMETRY_DB!, hoursParam.value);
        return jsonResponse(
          200,
          { ok: true, hours: hoursParam.value, since: result.since, summary: result.summary },
          corsHeaders,
        );
      } catch (err) {
        return jsonResponse(
          500,
          {
            error: 'Telemetry query failed',
            detail: err instanceof Error ? err.message : String(err),
          },
          corsHeaders,
        );
      }
    }

    if (request.method !== 'POST') {
      return jsonResponse(404, { error: 'Not Found' }, corsHeaders);
    }

    // 2) Static PostHog fallback endpoints (no body needed)
    if (normalizedPath === '/decide' || normalizedPath === '/flags') {
      return jsonResponse(200, STATIC_DECIDE_RESPONSE, corsHeaders);
    }
    if (normalizedPath === '/s') {
      return jsonResponse(200, { status: 1 }, corsHeaders);
    }

    const clientIp = extractClientIp(request);

    // 3) Sentry Envelope / Store: POST /api/:projectId/(envelope|store)
    const sentryMatch = /^\/api\/([^/]+)\/(envelope|store)$/.exec(normalizedPath);
    if (sentryMatch) {
      const projectId = parseTelemetryProjectId(sentryMatch[1]);
      if (!projectId) {
        return jsonResponse(401, { error: 'Invalid Sentry projectId' }, corsHeaders);
      }
      const expectedKey = getSentryKeyForProject(env, projectId);
      if (!expectedKey) {
        return jsonResponse(
          401,
          { error: `Sentry project ${projectId} is not configured` },
          corsHeaders,
        );
      }
      const providedKey =
        extractSentryKeyFromAuthHeader(request.headers.get('x-sentry-auth')) ??
        url.searchParams.get('sentry_key')?.trim();
      if (!timingSafeEqual(providedKey, expectedKey)) {
        return jsonResponse(401, { error: 'Invalid Sentry DSN key' }, corsHeaders);
      }

      const rl = budgetGuard.checkRateLimit(clientIp, `sentry:${projectId}`, rateLimitPerMin);
      if (!rl.allowed) {
        return jsonResponse(
          429,
          { error: 'Too Many Requests', retryAfterSec: rl.retryAfterSec },
          corsHeaders,
          { 'Retry-After': String(rl.retryAfterSec) },
        );
      }

      const readRes = await readAndDecompressBody(
        request,
        resolveMaxBodyBytes(normalizedPath),
        corsHeaders,
      );
      if (!readRes.ok) return readRes.response;

      const rawBody = readRes.body;
      if (rawBody.byteLength === 0) {
        return jsonResponse(400, { error: 'Empty Sentry payload' }, corsHeaders);
      }

      const mode = sentryMatch[2];
      let eventId: string;
      let events: SentryEventLike[];

      if (mode === 'envelope') {
        try {
          const parsed = parseSentryEnvelope(rawBody);
          eventId = parsed.eventId;
          events = parsed.events;
        } catch (err) {
          return jsonResponse(
            400,
            { error: err instanceof Error ? err.message : 'Malformed Sentry envelope' },
            corsHeaders,
          );
        }
      } else {
        try {
          const parsed = JSON.parse(utf8Decode(rawBody));
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('Store payload must be a JSON object');
          }
          const ev = parsed as SentryEventLike;
          if (!ev.event_id) {
            ev.event_id = randomHex(16);
          }
          eventId = ev.event_id;
          events = [ev];
        } catch (err) {
          return jsonResponse(
            400,
            { error: err instanceof Error ? err.message : 'Invalid Sentry store JSON' },
            corsHeaders,
          );
        }
      }

      const traceparent = readHeader(request, TRACEPARENT_HEADER);
      const requestId = readHeader(request, REQUEST_ID_HEADER);
      const turnId = readHeader(request, TURN_ID_HEADER);
      const userAgent = readHeader(request, 'user-agent');
      const records: GcpTelemetryLogRecord[] = [];

      for (const ev of events) {
        const sanitized = sanitizeSentryEvent(ev);
        const { event: symbolicatedEvent, symbolicated } = await symbolicator.symbolicate(
          sanitized,
          env.R2_BUCKET,
          r2Prefix,
          maxParseBytes,
        );
        const record = mapSentryEventToGcp(
          symbolicatedEvent,
          {
            projectId,
            symbolicated,
            traceparent,
            requestId,
            turnId,
            userAgent,
          },
          env.GCP_PROJECT_ID?.trim(),
        );
        const byteLength = utf8ByteLength(JSON.stringify(record));
        // client_error is ALWAYS accepted even when daily budget circuit breaker is open
        budgetGuard.checkAndRecordBytes('client_error', byteLength, dailyByteBudget);
        records.push(record);
      }

      if (records.length > 0) {
        await scheduleFlush(ctx, request, sink.writeRecords(records, env));
      }

      return jsonResponse(200, { id: eventId }, corsHeaders);
    }

    // 4) PostHog v0 & Capture V1 Ingest
    const isPosthogV0 =
      normalizedPath === '/e' ||
      normalizedPath === '/i/v0/e' ||
      normalizedPath === '/batch' ||
      normalizedPath === '/capture';
    const isPosthogV1 = normalizedPath === '/i/v1/analytics/events';

    if (isPosthogV0 || isPosthogV1) {
      const rl = budgetGuard.checkRateLimit(clientIp, 'posthog', rateLimitPerMin);
      if (!rl.allowed) {
        return jsonResponse(
          429,
          { error: 'Too Many Requests', retryAfterSec: rl.retryAfterSec },
          corsHeaders,
          { 'Retry-After': String(rl.retryAfterSec) },
        );
      }

      const readRes = await readAndDecompressBody(
        request,
        resolveMaxBodyBytes(normalizedPath),
        corsHeaders,
      );
      if (!readRes.ok) return readRes.response;

      const allowedKeys = parseCsvSet(env.POSTHOG_API_KEYS);
      let decoded;
      try {
        decoded = await decodePosthogPayload(
          {
            rawBody: readRes.body,
            contentType: request.headers.get('content-type') ?? undefined,
            authorization: request.headers.get('authorization') ?? undefined,
            searchParams: url.searchParams,
          },
          allowedKeys,
          INGEST_MAX_BODY_BYTES,
        );
      } catch (err) {
        if (err instanceof PosthogDecodeError) {
          return jsonResponse(
            err.status,
            err.limitBytes
              ? { error: err.message, limitBytes: err.limitBytes }
              : { error: err.message },
            corsHeaders,
          );
        }
        return jsonResponse(
          400,
          { error: err instanceof Error ? err.message : 'Failed to decode PostHog payload' },
          corsHeaders,
        );
      }

      const traceparent = readHeader(request, TRACEPARENT_HEADER);
      const requestId = readHeader(request, REQUEST_ID_HEADER);
      const turnId = readHeader(request, TURN_ID_HEADER);
      const acceptedRecords: GcpTelemetryLogRecord[] = [];

      for (const ev of decoded.events) {
        const sanitized = sanitizePosthogEvent(ev);
        const record = mapPosthogEventToGcp(
          sanitized,
          { traceparent, requestId, turnId },
          env.GCP_PROJECT_ID?.trim(),
        );
        const byteLength = utf8ByteLength(JSON.stringify(record));
        const budget = budgetGuard.checkAndRecordBytes('posthog_event', byteLength, dailyByteBudget);
        if (budget.accepted) {
          acceptedRecords.push(record);
        }
      }

      if (acceptedRecords.length > 0) {
        await scheduleFlush(ctx, request, sink.writeRecords(acceptedRecords, env));
      }

      if (isPosthogV1) {
        const results: Record<string, { result: 'ok' }> = {};
        for (const ev of decoded.events) {
          if (typeof ev.uuid === 'string' && ev.uuid.trim()) {
            results[ev.uuid.trim()] = { result: 'ok' };
          }
        }
        return jsonResponse(200, { results }, corsHeaders);
      }

      return jsonResponse(200, { status: 1 }, corsHeaders);
    }

    // 5) CI SourceMap Upload: POST /v1/sourcemaps
    if (normalizedPath === '/v1/sourcemaps') {
      const token = extractBearerToken(request);
      if (!timingSafeEqual(token, env.TELEMETRY_CI_TOKEN?.trim())) {
        return jsonResponse(401, { error: 'Invalid CI token for sourcemap upload' }, corsHeaders);
      }

      if (!env.R2_BUCKET) {
        return jsonResponse(503, { error: 'R2_BUCKET binding is not configured' }, corsHeaders);
      }

      const readRes = await readAndDecompressBody(
        request,
        resolveMaxBodyBytes(normalizedPath),
        corsHeaders,
      );
      if (!readRes.ok) return readRes.response;

      const rawBody = readRes.body;
      if (rawBody.byteLength === 0) {
        return jsonResponse(400, { error: 'Empty sourcemap payload' }, corsHeaders);
      }

      const contentType = (request.headers.get('content-type') ?? '').trim();
      const headerRelease =
        readHeader(request, 'x-telemetry-release') ?? url.searchParams.get('release')?.trim();
      const headerFilename =
        readHeader(request, 'x-telemetry-filename') ?? url.searchParams.get('filename')?.trim();

      let release: string;
      let filename: string;
      let mapJson: string;

      try {
        if (contentType.toLowerCase().includes('multipart/form-data')) {
          const form = await new Response(toArrayBuffer(rawBody), {
            headers: { 'content-type': contentType },
          }).formData();
          const formRelease = form.get('release');
          const formFilename = form.get('filename');
          const formMap = form.get('map') ?? form.get('file');

          release =
            (typeof formRelease === 'string' && formRelease.trim()) || headerRelease || '';
          if (typeof formFilename === 'string' && formFilename.trim()) {
            filename = formFilename.trim();
          } else if (formMap && typeof formMap !== 'string' && formMap.name) {
            filename = formMap.name;
          } else {
            filename = headerFilename || '';
          }

          if (!release || !filename) {
            throw new Error('Missing required "release" or "filename" in multipart upload');
          }
          if (typeof formMap === 'string') {
            mapJson = validateSourceMapJson(formMap);
          } else if (formMap) {
            mapJson = validateSourceMapJson(await formMap.text());
          } else {
            throw new Error('Missing required "map" or "file" field in multipart upload');
          }
        } else if (headerRelease && headerFilename) {
          release = headerRelease;
          filename = headerFilename;
          mapJson = validateSourceMapJson(utf8Decode(rawBody));
        } else {
          let parsed: unknown;
          try {
            parsed = JSON.parse(utf8Decode(rawBody));
          } catch {
            throw new Error(
              'Expected JSON body { release, filename, map } or raw map with X-Telemetry-Release and X-Telemetry-Filename headers',
            );
          }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('SourceMap upload JSON body must be an object');
          }
          const body = parsed as Record<string, unknown>;
          if (typeof body.release !== 'string' || typeof body.filename !== 'string') {
            throw new Error('Missing required "release" or "filename"');
          }
          release = body.release.trim();
          filename = body.filename.trim();
          if (typeof body.map === 'string') {
            mapJson = validateSourceMapJson(body.map);
          } else if (body.map && typeof body.map === 'object' && !Array.isArray(body.map)) {
            mapJson = validateSourceMapJson(JSON.stringify(body.map));
          } else {
            throw new Error('Missing required "map" field');
          }
        }
      } catch (err) {
        return jsonResponse(
          400,
          { error: err instanceof Error ? err.message : 'Invalid sourcemap upload payload' },
          corsHeaders,
        );
      }

      if (!isSafePathValue(release, false)) {
        return jsonResponse(
          400,
          { error: 'Invalid "release" value (path traversal or slash not allowed)' },
          corsHeaders,
        );
      }
      if (!isSafePathValue(filename, true)) {
        return jsonResponse(
          400,
          { error: 'Invalid "filename" value (path traversal not allowed)' },
          corsHeaders,
        );
      }

      const key = buildSourceMapKey(r2Prefix, release, filename);
      const mapBytes = utf8Encode(mapJson);
      await env.R2_BUCKET.put(key, toArrayBuffer(mapBytes), {
        httpMetadata: {
          contentType: 'application/json; charset=utf-8',
          cacheControl: 'private, no-store',
        },
      });
      symbolicator.invalidate(release, filename);

      return jsonResponse(
        201,
        {
          ok: true,
          key,
          bytes: mapBytes.byteLength,
        },
        corsHeaders,
      );
    }

    // 6) Diagnostics Bundle Upload: POST /v1/diagnostics
    if (normalizedPath === '/v1/diagnostics') {
      const providedToken =
        extractBearerToken(request) ??
        readHeader(request, 'x-bubai-diagnostics-token') ??
        readHeader(request, 'x-diagnostics-key');
      if (!timingSafeEqual(providedToken, env.TELEMETRY_DIAGNOSTICS_TOKEN?.trim())) {
        return jsonResponse(
          401,
          { error: 'Invalid diagnostics upload credentials' },
          corsHeaders,
        );
      }

      const rl = budgetGuard.checkRateLimit(clientIp, 'diagnostics', rateLimitPerMin);
      if (!rl.allowed) {
        return jsonResponse(
          429,
          { error: 'Too Many Requests', retryAfterSec: rl.retryAfterSec },
          corsHeaders,
          { 'Retry-After': String(rl.retryAfterSec) },
        );
      }

      if (!env.R2_BUCKET) {
        return jsonResponse(503, { error: 'R2_BUCKET binding is not configured' }, corsHeaders);
      }

      const readRes = await readAndDecompressBody(
        request,
        resolveMaxBodyBytes(normalizedPath),
        corsHeaders,
      );
      if (!readRes.ok) return readRes.response;

      const rawBody = readRes.body;
      if (rawBody.byteLength === 0) {
        return jsonResponse(400, { error: 'Empty diagnostics payload' }, corsHeaders);
      }

      const contentType = (request.headers.get('content-type') ?? '').toLowerCase();
      const rawAsText = isGzipMagic(rawBody) ? '' : utf8Decode(rawBody);
      const isJson =
        contentType.includes('application/json') ||
        (!isGzipMagic(rawBody) && rawAsText.trim().startsWith('{'));

      let uploadBytes: Uint8Array;
      let extension = 'tar.gz';
      let rawMetadata: Record<string, unknown> = {
        app: readHeader(request, 'x-telemetry-app') ?? readHeader(request, 'x-bubai-app'),
        release:
          readHeader(request, 'x-telemetry-release') ?? readHeader(request, 'x-bubai-release'),
        platform:
          readHeader(request, 'x-telemetry-platform') ?? readHeader(request, 'x-bubai-platform'),
      };

      if (isJson) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawAsText);
        } catch {
          return jsonResponse(400, { error: 'Invalid JSON diagnostics payload' }, corsHeaders);
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return jsonResponse(
            400,
            { error: 'Diagnostics JSON payload must be an object' },
            corsHeaders,
          );
        }
        const sanitizedPayload = sanitizeRecord(parsed as Record<string, unknown>);
        if (
          sanitizedPayload.metadata &&
          typeof sanitizedPayload.metadata === 'object' &&
          !Array.isArray(sanitizedPayload.metadata)
        ) {
          rawMetadata = {
            ...rawMetadata,
            ...(sanitizedPayload.metadata as Record<string, unknown>),
          };
        }
        for (const field of ['app', 'release', 'platform', 'user_id', 'org_id', 'turn_id']) {
          if (sanitizedPayload[field] !== undefined && rawMetadata[field] === undefined) {
            rawMetadata[field] = sanitizedPayload[field];
          }
        }
        uploadBytes = await gzipCompress(utf8Encode(JSON.stringify(sanitizedPayload)));
        extension = 'json.gz';
      } else if (isGzipMagic(rawBody)) {
        uploadBytes = rawBody;
        extension = 'tar.gz';
      } else {
        const sanitizedText = sanitizeString(rawAsText, rawBody.byteLength);
        uploadBytes = await gzipCompress(utf8Encode(sanitizedText));
        extension = 'gz';
      }

      const sanitizedMeta = sanitizeRecord(rawMetadata);
      const ticketId = generateTicketId(6);
      const uploadedAt = new Date().toISOString();
      const dateStr = uploadedAt.slice(0, 10);
      const key = buildDiagnosticKey(r2Prefix, ticketId, dateStr, extension);

      await env.R2_BUCKET.put(key, toArrayBuffer(uploadBytes), {
        httpMetadata: {
          contentType: 'application/gzip',
          cacheControl: 'private, no-store',
        },
      });

      const appCandidate = typeof sanitizedMeta.app === 'string' ? sanitizedMeta.app : undefined;
      const app =
        appCandidate && VALID_APPS.has(appCandidate as TelemetryApp)
          ? (appCandidate as TelemetryApp)
          : undefined;

      const reqId = readHeader(request, REQUEST_ID_HEADER);
      const turnId =
        readHeader(request, TURN_ID_HEADER) ??
        (typeof sanitizedMeta.turn_id === 'string' ? sanitizedMeta.turn_id : undefined);
      const traceparent = readHeader(request, TRACEPARENT_HEADER);
      const parsedTrace = parseTraceparent(traceparent);
      const gcpProjectId = env.GCP_PROJECT_ID?.trim();
      const gcpTrace =
        parsedTrace && gcpProjectId ? formatGcpTrace(gcpProjectId, parsedTrace.traceId) : undefined;

      const indexRecord: GcpDiagnosticIndexRecord = {
        severity: 'INFO',
        stream: 'diagnostic_index',
        timestamp: uploadedAt,
        ticket_id: ticketId,
        object_key: key,
        uploaded_bytes: uploadBytes.byteLength,
        uploaded_at: uploadedAt,
        ...(app ? { app } : {}),
        ...(typeof sanitizedMeta.release === 'string' ? { release: sanitizedMeta.release } : {}),
        ...(typeof sanitizedMeta.platform === 'string' ? { platform: sanitizedMeta.platform } : {}),
        ...(typeof sanitizedMeta.user_id === 'string' ? { user_id: sanitizedMeta.user_id } : {}),
        ...(typeof sanitizedMeta.org_id === 'string' ? { org_id: sanitizedMeta.org_id } : {}),
        ...(reqId ? { req_id: reqId } : {}),
        ...(turnId ? { 'bubai.turn_id': turnId } : {}),
        ...(gcpTrace ? { [GCP_TRACE_FIELD]: gcpTrace } : {}),
        ...(parsedTrace ? { [GCP_SPAN_ID_FIELD]: parsedTrace.parentSpanId } : {}),
        ...(parsedTrace ? { [GCP_TRACE_SAMPLED_FIELD]: parsedTrace.sampled } : {}),
        metadata: sanitizedMeta,
      };
      attachRecordTraceId(indexRecord, parsedTrace?.traceId);

      const indexBytes = utf8ByteLength(JSON.stringify(indexRecord));
      // diagnostic_index is ALWAYS accepted even when daily budget circuit is open
      budgetGuard.checkAndRecordBytes('diagnostic_index', indexBytes, dailyByteBudget);
      await scheduleFlush(ctx, request, sink.writeRecords([indexRecord], env));

      return jsonResponse(
        201,
        {
          ok: true,
          ticketId,
          key,
          uploadedBytes: uploadBytes.byteLength,
          uploadedAt,
        },
        corsHeaders,
      );
    }

    // 7) Server Structured Logs Ingest: POST /v1/server-logs
    if (normalizedPath === '/v1/server-logs') {
      const expectedServerToken =
        env.TELEMETRY_SERVER_TOKEN?.trim() || env.TELEMETRY_CI_TOKEN?.trim();
      const providedToken = extractBearerToken(request);
      if (!timingSafeEqual(providedToken, expectedServerToken)) {
        return jsonResponse(
          401,
          { error: 'Invalid server logs token' },
          corsHeaders,
        );
      }

      const rl = budgetGuard.checkRateLimit(clientIp, 'server-logs', rateLimitPerMin);
      if (!rl.allowed) {
        return jsonResponse(
          429,
          { error: 'Too Many Requests', retryAfterSec: rl.retryAfterSec },
          corsHeaders,
          { 'Retry-After': String(rl.retryAfterSec) },
        );
      }

      const readRes = await readAndDecompressBody(
        request,
        resolveMaxBodyBytes(normalizedPath),
        corsHeaders,
      );
      if (!readRes.ok) return readRes.response;

      const rawBody = readRes.body;
      if (rawBody.byteLength === 0) {
        return jsonResponse(400, { error: 'Empty server logs payload' }, corsHeaders);
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(utf8Decode(rawBody));
      } catch {
        return jsonResponse(400, { error: 'Invalid JSON server logs payload' }, corsHeaders);
      }

      let rawRecords: unknown[];
      if (Array.isArray(parsed)) {
        rawRecords = parsed;
      } else if (
        parsed &&
        typeof parsed === 'object' &&
        Array.isArray((parsed as Record<string, unknown>).records)
      ) {
        rawRecords = (parsed as Record<string, unknown>).records as unknown[];
      } else {
        return jsonResponse(
          400,
          { error: 'Server logs payload must be a JSON array or { records: [...] }' },
          corsHeaders,
        );
      }

      if (rawRecords.length > SERVER_LOGS_MAX_BATCH) {
        return jsonResponse(
          400,
          {
            error: `Batch size exceeds maximum of ${SERVER_LOGS_MAX_BATCH} records`,
            maxRecords: SERVER_LOGS_MAX_BATCH,
          },
          corsHeaders,
        );
      }

      const headerReqId = readHeader(request, REQUEST_ID_HEADER);
      const headerTurnId = readHeader(request, TURN_ID_HEADER);
      const headerTraceparent = readHeader(request, TRACEPARENT_HEADER);
      const gcpProjectId = env.GCP_PROJECT_ID?.trim();

      const acceptedRecords: GcpServerLogRecord[] = [];
      let dropped = 0;

      for (const item of rawRecords) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          return jsonResponse(
            400,
            { error: 'Each server log record must be a JSON object' },
            corsHeaders,
          );
        }

        const sanitized = sanitizeRecord(item as Record<string, unknown>);
        const rawSeverity = readNonEmptyString(sanitized.severity, sanitized.level) ?? 'INFO';
        const severity: GcpLogSeverity = SEVERITY_MAP[rawSeverity.toUpperCase()] ?? 'INFO';
        const timestamp = normalizeIsoTimestamp(
          sanitized.timestamp ?? sanitized.ts ?? sanitized.time,
        );
        const message =
          readNonEmptyString(sanitized.message, sanitized.msg, sanitized.event) ?? '';
        const reqId =
          readNonEmptyString(
            sanitized.req_id,
            sanitized.reqId,
            sanitized.request_id,
            sanitized.requestId,
          ) ?? headerReqId;
        const turnId =
          readNonEmptyString(
            sanitized['bubai.turn_id'],
            sanitized.turn_id,
            sanitized.turnId,
          ) ?? headerTurnId;
        const traceCandidate =
          readNonEmptyString(
            sanitized.traceparent,
            sanitized.trace_id,
            sanitized[GCP_TRACE_FIELD],
          ) ?? headerTraceparent;
        const parsedTrace = parseTraceparent(traceCandidate);
        const normalizedTraceId = extractTraceIdFromCandidate(traceCandidate);
        const gcpTrace =
          normalizedTraceId && gcpProjectId
            ? formatGcpTrace(gcpProjectId, normalizedTraceId)
            : undefined;

        const record: GcpServerLogRecord = {
          ...sanitized,
          severity,
          stream: 'server',
          timestamp,
          message,
          ...(reqId ? { req_id: reqId } : {}),
          ...(turnId ? { 'bubai.turn_id': turnId } : {}),
          ...(gcpTrace ? { [GCP_TRACE_FIELD]: gcpTrace } : {}),
          ...(parsedTrace ? { [GCP_SPAN_ID_FIELD]: parsedTrace.parentSpanId } : {}),
          ...(parsedTrace ? { [GCP_TRACE_SAMPLED_FIELD]: parsedTrace.sampled } : {}),
        };
        attachRecordTraceId(record, normalizedTraceId);

        const byteLength = utf8ByteLength(JSON.stringify(record));
        const bypassCircuitBreaker = CRITICAL_SERVER_SEVERITIES.has(severity);
        const budget = budgetGuard.checkAndRecordBytes(
          'server',
          byteLength,
          dailyByteBudget,
          Date.now(),
          bypassCircuitBreaker,
        );

        if (budget.accepted) {
          acceptedRecords.push(record);
        } else {
          dropped += 1;
        }
      }

      if (acceptedRecords.length > 0) {
        await scheduleFlush(ctx, request, sink.writeRecords(acceptedRecords, env));
      }

      return jsonResponse(
        202,
        {
          ok: true,
          accepted: acceptedRecords.length,
          dropped,
        },
        corsHeaders,
      );
    }

    return jsonResponse(404, { error: 'Not Found' }, corsHeaders);
  }

  async function scheduled(
    _event: ScheduledEventLike,
    env: TelemetryWorkerEnv,
    ctx?: ExecutionContextLike,
  ): Promise<void> {
    const task = pruneExpiredTelemetry(env).then((result) => {
      if (!result.skipped) {
        console.log(JSON.stringify({ event: 'telemetry_d1_prune', ...result }));
      }
    });
    if (ctx?.waitUntil) {
      ctx.waitUntil(task);
    } else {
      await task;
    }
  }

  return { fetch, scheduled, budgetGuard, symbolicator, sink };
}

export default createTelemetryWorker();
