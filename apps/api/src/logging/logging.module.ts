import type { IncomingMessage } from 'node:http';
import { Global, Module } from '@nestjs/common';
import {
  GCP_SPAN_ID_FIELD,
  GCP_TRACE_FIELD,
  GCP_TRACE_SAMPLED_FIELD,
} from '@bubai/telemetry/gcp-schema';
import { REDACTED_VALUE, sanitizeUrl } from '@bubai/telemetry/sanitize';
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
      ) => ({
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
          },
          customProps: () => {
            const ctx = requestContext.get();
            const projectId = config.gcpProjectId;
            const gcpTrace =
              projectId && ctx?.traceId
                ? formatGcpTrace(projectId, ctx.traceId)
                : undefined;
            return {
              stream: 'server',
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
      }),
    }),
  ],
  providers: [
    RequestContextService,
    RequestContextMiddleware,
    GcpApiLogForwarderService,
    ServerLoggerService,
    GcpErrorReporterService,
  ],
  exports: [
    LoggerModule,
    RequestContextService,
    RequestContextMiddleware,
    GcpApiLogForwarderService,
    ServerLoggerService,
    GcpErrorReporterService,
  ],
})
export class LoggingModule {}
