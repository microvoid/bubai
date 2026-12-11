import type { IncomingMessage, ServerResponse } from 'node:http';
import { Global, Module, type OnApplicationBootstrap } from '@nestjs/common';
import {
  GCP_SPAN_ID_FIELD,
  GCP_TRACE_FIELD,
  GCP_TRACE_SAMPLED_FIELD,
} from '@bubai/telemetry/gcp-schema';
import { REDACTED_VALUE, sanitizeString, sanitizeUrl } from '@bubai/telemetry/sanitize';
import {
  REQUEST_ID_HEADER,
  TURN_ID_LOG_FIELD,
  formatGcpTrace,
  generateRequestId,
} from '@bubai/telemetry/trace';
import { LoggerModule } from 'nestjs-pino';
import { AppConfigService } from '../config/app-config.service.js';
import { GcpApiLogForwarderService } from './gcp-api-log-forwarder.service.js';
import { GcpErrorReporterService } from './gcp-error-reporter.service.js';
import { RequestContextMiddleware } from './request-context.middleware.js';
import { RequestContextService } from './request-context.service.js';
import { PINO_REDACT_PATHS, ServerLoggerService } from './server-logger.service.js';
import { TelemetryServerLogForwarderService } from './telemetry-server-log-forwarder.service.js';

function mapLevelToGcpSeverity(label: string): string {
  switch (label) {
    case 'trace':
    case 'debug':
      return 'DEBUG';
    case 'info':
      return 'INFO';
    case 'warn':
      return 'WARNING';
    case 'error':
      return 'ERROR';
    case 'fatal':
      return 'CRITICAL';
    default:
      return 'DEFAULT';
  }
}

const UUID_SEGMENT_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMERIC_SEGMENT_RE = /^\d+$/;
const LONG_MIXED_ID_SEGMENT_RE = /^[A-Za-z0-9_-]{16,}$/;
const HAS_ALPHA_RE = /[A-Za-z]/;
const HAS_DIGIT_RE = /\d/;

function isDynamicRouteIdSegment(segment: string): boolean {
  if (!segment) return false;
  if (UUID_SEGMENT_RE.test(segment)) return true;
  if (NUMERIC_SEGMENT_RE.test(segment)) return true;
  if (
    LONG_MIXED_ID_SEGMENT_RE.test(segment) &&
    HAS_ALPHA_RE.test(segment) &&
    HAS_DIGIT_RE.test(segment)
  ) {
    return true;
  }
  return false;
}

function isHealthCheckPath(url: string | undefined): boolean {
  if (!url) return false;
  const pathname = url.split('?')[0];
  return pathname === '/healthz' || pathname === '/health';
}

@Global()
@Module({
  imports: [
    LoggerModule.forRootAsync({
      inject: [AppConfigService, RequestContextService],
      useFactory: (
        config: AppConfigService,
        requestContext: RequestContextService,
      ) => LoggingModule.createPinoHttpOptions(config, requestContext),
    }),
  ],
  providers: [
    RequestContextService,
    RequestContextMiddleware,
    GcpApiLogForwarderService,
    TelemetryServerLogForwarderService,
    ServerLoggerService,
    GcpErrorReporterService,
  ],
  exports: [
    LoggerModule,
    RequestContextService,
    RequestContextMiddleware,
    GcpApiLogForwarderService,
    TelemetryServerLogForwarderService,
    ServerLoggerService,
    GcpErrorReporterService,
  ],
})
export class LoggingModule implements OnApplicationBootstrap {
  constructor(
    private readonly config: AppConfigService,
    private readonly serverLogger: ServerLoggerService,
  ) {}

  onApplicationBootstrap(): void {
    this.serverLogger.info('API server started', {
      event: 'api_started',
      node_env: this.config.nodeEnv,
    });
  }
  static normalizeHttpRoute(url: string | undefined): string {
    if (typeof url !== 'string') return '/';
    let raw = url.trim();
    if (!raw) return '/';

    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) {
      try {
        raw = new URL(raw).pathname;
      } catch {
        // Fall through to manual stripping
      }
    }

    const hashIdx = raw.indexOf('#');
    if (hashIdx >= 0) {
      raw = raw.slice(0, hashIdx);
    }
    const queryIdx = raw.indexOf('?');
    if (queryIdx >= 0) {
      raw = raw.slice(0, queryIdx);
    }

    raw = raw.trim();
    if (!raw) return '/';

    const normalizedSegments = raw
      .split('/')
      .filter((segment) => segment.length > 0)
      .map((segment) => (isDynamicRouteIdSegment(segment) ? ':id' : segment));

    const route = normalizedSegments.length > 0 ? `/${normalizedSegments.join('/')}` : '/';
    return sanitizeString(route, 256) || '/';
  }

  static createPinoHttpOptions(
    config: AppConfigService,
    requestContext: RequestContextService,
  ) {
    return {
      pinoHttp: {
        level: config.logLevel,
        messageKey: 'message',
        timestamp: () => `,"timestamp":"${new Date().toISOString()}"`,
        autoLogging: {
          ignore: (req: IncomingMessage) => isHealthCheckPath(req.url),
        },
        genReqId: (req: IncomingMessage) => {
          const fromCtx = requestContext.get()?.reqId;
          if (fromCtx) return fromCtx;
          const existing = (req as IncomingMessage & { id?: string }).id;
          if (typeof existing === 'string' && existing.trim()) return existing.trim();
          const rawHeader = req.headers[REQUEST_ID_HEADER];
          const headerVal = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
          return (typeof headerVal === 'string' && headerVal.trim()) || generateRequestId();
        },
        redact: {
          paths: PINO_REDACT_PATHS,
          censor: REDACTED_VALUE,
        },
        formatters: {
          level(label: string) {
            return { severity: mapLevelToGcpSeverity(label) };
          },
          bindings() {
            return {};
          },
        },
        serializers: {
          req(req: { id?: unknown; method?: string; url?: string }) {
            return {
              id: req.id,
              method: req.method,
              url: typeof req.url === 'string' ? sanitizeUrl(req.url) : undefined,
            };
          },
          res(res: { statusCode?: number }) {
            return {
              statusCode: res.statusCode,
            };
          },
        },
        customProps: (req: IncomingMessage, res: ServerResponse) => {
          const ctx = requestContext.get();
          const projectId = config.gcpProjectId;
          const gcpTrace =
            projectId && ctx?.traceId
              ? formatGcpTrace(projectId, ctx.traceId)
              : undefined;
          const statusCode = typeof res?.statusCode === 'number' ? res.statusCode : undefined;
          return {
            stream: 'server',
            event: 'http_request',
            http_method: typeof req?.method === 'string' ? req.method.toUpperCase() : undefined,
            http_route: LoggingModule.normalizeHttpRoute(req?.url),
            status_code: statusCode,
            status_class:
              statusCode !== undefined ? `${Math.floor(statusCode / 100)}xx` : undefined,
            serviceContext: {
              service: 'bubai-api',
              version: config.appVersion,
            },
            ...(ctx?.reqId ? { req_id: ctx.reqId } : {}),
            ...(ctx?.userId ? { user_id: ctx.userId } : {}),
            ...(ctx?.orgId ? { org_id: ctx.orgId } : {}),
            ...(ctx?.turnId ? { [TURN_ID_LOG_FIELD]: ctx.turnId } : {}),
            ...(gcpTrace ? { [GCP_TRACE_FIELD]: gcpTrace } : {}),
            ...(ctx?.spanId ? { [GCP_SPAN_ID_FIELD]: ctx.spanId } : {}),
            ...(typeof ctx?.sampled === 'boolean'
              ? { [GCP_TRACE_SAMPLED_FIELD]: ctx.sampled }
              : {}),
          };
        },
      },
    };
  }
}

export const normalizeHttpRoute = LoggingModule.normalizeHttpRoute;
export const createPinoHttpOptions = LoggingModule.createPinoHttpOptions;
