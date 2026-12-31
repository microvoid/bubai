import { Injectable, Optional, type OnModuleDestroy } from '@nestjs/common';
import {
  GCP_SPAN_ID_FIELD,
  GCP_TRACE_FIELD,
  GCP_TRACE_SAMPLED_FIELD,
  type GcpReportedErrorEvent,
  type GcpServerLogRecord,
} from '@bubai/telemetry/gcp-schema';
import {
  REDACTED_VALUE,
  sanitizeRecord,
  sanitizeString,
} from '@bubai/telemetry/sanitize';
import { TURN_ID_LOG_FIELD, formatGcpTrace } from '@bubai/telemetry/trace';
import type { GcpLogSeverity } from '@bubai/telemetry/types';
import pino, { type DestinationStream, type Logger as PinoInstance } from 'pino';
import { AppConfigService } from '../config/app-config.service.js';
import { GcpApiLogForwarderService } from './gcp-api-log-forwarder.service.js';
import { RequestContextService } from './request-context.service.js';
import { TelemetryServerLogForwarderService } from './telemetry-server-log-forwarder.service.js';

export const PINO_REDACT_PATHS = [
  'authorization',
  'cookie',
  'set-cookie',
  'password',
  'token',
  'secret',
  'sign',
  '*.authorization',
  '*.cookie',
  '*.set-cookie',
  '*.password',
  '*.token',
  '*.secret',
  '*.sign',
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
];

export interface SlowQueryLogInput {
  sqlOperation: string;
  table?: string;
  durationMs: number;
  driver: 'postgres' | 'pglite';
}

export interface AgentTurnStartedLogInput {
  turnId: string;
  cliId?: string;
  adapterType?: string;
  triggerMode?: string;
  botId?: string;
  channelId?: string;
}

export interface AgentTurnFinishedLogInput {
  turnId: string;
  status: string;
  durationMs: number;
  cliId?: string;
  adapterType?: string;
  botId?: string;
  channelId?: string;
  errorClass?: string;
  errorCode?: string;
  failurePhase?: string;
  usedFallback?: boolean;
}

function mapPinoLevelToSeverity(label: string): GcpLogSeverity {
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

@Injectable()
export class ServerLoggerService implements OnModuleDestroy {
  private pinoLogger: PinoInstance;

  constructor(
    private readonly config: AppConfigService,
    private readonly requestContext: RequestContextService,
    @Optional() private readonly gcpForwarder?: GcpApiLogForwarderService,
    @Optional() private readonly telemetryForwarder?: TelemetryServerLogForwarderService,
  ) {
    this.pinoLogger = this.createPinoLogger();
  }

  /** Test seam to capture structured stdout JSON lines cleanly without patching process.stdout. */
  setDestinationForTest(stream: DestinationStream): void {
    this.pinoLogger = this.createPinoLogger(stream);
  }

  info(message: string, fields?: Record<string, unknown>): void {
    this.emit('info', 'INFO', message, fields);
  }

  warn(message: string, fields?: Record<string, unknown>): void {
    this.emit('warn', 'WARNING', message, fields);
  }

  error(message: string, fields?: Record<string, unknown>): void {
    this.emit('error', 'ERROR', message, fields);
  }

  logSlowQuery(info: SlowQueryLogInput): void {
    this.warn('Slow database query detected', {
      event: 'db_slow_query',
      sql_operation: info.sqlOperation,
      ...(info.table ? { table: info.table } : {}),
      duration_ms: info.durationMs,
      driver: info.driver,
    });
  }

  logAgentTurnStarted(input: AgentTurnStartedLogInput): void {
    this.requestContext.patch({ turnId: input.turnId });
    this.info('Agent turn started', {
      event: 'agent_turn_started',
      [TURN_ID_LOG_FIELD]: input.turnId,
      ...(input.cliId ? { cli_id: input.cliId } : {}),
      ...(input.adapterType ? { adapter_type: input.adapterType } : {}),
      ...(input.triggerMode ? { trigger_mode: input.triggerMode } : {}),
      ...(input.botId ? { bot_id: input.botId } : {}),
      ...(input.channelId ? { channel_id: input.channelId } : {}),
    });
  }

  static extractTurnTelemetryFields(meta: unknown): Pick<
    AgentTurnFinishedLogInput,
    'errorClass' | 'errorCode' | 'failurePhase' | 'usedFallback'
  > {
    if (!meta || typeof meta !== 'object') return {};
    const rec = meta as Record<string, unknown>;
    const errorClass =
      typeof rec.errorClass === 'string' && /^[a-z0-9_]{1,40}$/.test(rec.errorClass)
        ? rec.errorClass
        : undefined;
    const errorCode =
      typeof rec.errorCode === 'string' && /^[a-z0-9_]{1,64}$/.test(rec.errorCode)
        ? rec.errorCode
        : undefined;
    const failurePhase =
      rec.failurePhase === 'cold_start' || rec.failurePhase === 'mid_turn'
        ? rec.failurePhase
        : undefined;
    const usedFallback =
      typeof rec.failoverFrom === 'string' && rec.failoverFrom.trim().length > 0 ? true : undefined;
    return {
      ...(errorClass ? { errorClass } : {}),
      ...(errorCode ? { errorCode } : {}),
      ...(failurePhase ? { failurePhase } : {}),
      ...(usedFallback ? { usedFallback } : {}),
    };
  }

  logAgentTurnFinished(input: AgentTurnFinishedLogInput): void {
    this.requestContext.patch({ turnId: input.turnId });
    this.info('Agent turn finished', {
      event: 'agent_turn_finished',
      [TURN_ID_LOG_FIELD]: input.turnId,
      status: input.status,
      duration_ms: Math.max(0, Math.round(input.durationMs)),
      ...(input.cliId ? { cli_id: input.cliId } : {}),
      ...(input.adapterType ? { adapter_type: input.adapterType } : {}),
      ...(input.botId ? { bot_id: input.botId } : {}),
      ...(input.channelId ? { channel_id: input.channelId } : {}),
      ...(input.errorClass ? { error_class: input.errorClass } : {}),
      ...(input.errorCode ? { error_code: input.errorCode } : {}),
      ...(input.failurePhase ? { failure_phase: input.failurePhase } : {}),
      ...(input.usedFallback ? { used_fallback: true } : {}),
    });
  }

  emitReportedError(event: GcpReportedErrorEvent): void {
    const sanitizedMessage = sanitizeString(event.message, 16_384);
    const { message: _msg, severity: _sev, ...rest } = event;
    const sanitizedRest = sanitizeRecord(rest as Record<string, unknown>, {
      maxDepth: 10,
      maxStringLength: 16_384,
    });
    const record: GcpReportedErrorEvent = {
      ...(sanitizedRest as unknown as GcpReportedErrorEvent),
      severity: event.severity,
      stream: 'server',
      '@type': event['@type'],
      serviceContext: event.serviceContext,
      message: sanitizedMessage,
      context: (sanitizedRest.context as GcpReportedErrorEvent['context']) ?? event.context,
    };

    const { message, ...logFields } = record;
    this.pinoLogger.error(logFields, message);
    this.gcpForwarder?.enqueue(record);
    this.telemetryForwarder?.enqueue(record);
  }

  async flush(): Promise<void> {
    await Promise.all([
      this.gcpForwarder?.flush(),
      this.telemetryForwarder?.flush(),
    ]);
  }

  async onModuleDestroy(): Promise<void> {
    await this.flush();
  }

  private emit(
    level: 'info' | 'warn' | 'error',
    severity: GcpLogSeverity,
    message: string,
    fields?: Record<string, unknown>,
  ): void {
    const ctx = this.requestContext.get();
    const sanitizedFields = fields ? sanitizeRecord(fields) : {};
    const sanitizedMessage = sanitizeString(message, 4_096);

    const turnIdFromFields =
      typeof sanitizedFields[TURN_ID_LOG_FIELD] === 'string'
        ? (sanitizedFields[TURN_ID_LOG_FIELD] as string)
        : typeof sanitizedFields.turn_id === 'string'
          ? (sanitizedFields.turn_id as string)
          : undefined;
    const effectiveTurnId = turnIdFromFields || ctx?.turnId;

    const projectId = this.config.gcpProjectId;
    const gcpTrace =
      projectId && ctx?.traceId ? formatGcpTrace(projectId, ctx.traceId) : undefined;

    const payloadFields: Record<string, unknown> = {
      ...sanitizedFields,
      stream: 'server',
      serviceContext: {
        service: 'bubai-api',
        version: this.config.appVersion,
      },
      ...(ctx?.reqId ? { req_id: ctx.reqId } : {}),
      ...(ctx?.userId && !sanitizedFields.user_id ? { user_id: ctx.userId } : {}),
      ...(ctx?.orgId && !sanitizedFields.org_id ? { org_id: ctx.orgId } : {}),
      ...(effectiveTurnId ? { [TURN_ID_LOG_FIELD]: effectiveTurnId } : {}),
      ...(ctx?.traceId ? { trace_id: ctx.traceId } : {}),
      ...(gcpTrace ? { [GCP_TRACE_FIELD]: gcpTrace } : {}),
      ...(ctx?.spanId ? { [GCP_SPAN_ID_FIELD]: ctx.spanId } : {}),
      ...(typeof ctx?.sampled === 'boolean' ? { [GCP_TRACE_SAMPLED_FIELD]: ctx.sampled } : {}),
    };

    this.pinoLogger[level](payloadFields, sanitizedMessage);

    const forwardGcp = this.gcpForwarder?.isEnabled() ?? false;
    const forwardTelemetry = this.telemetryForwarder?.isEnabled() ?? false;
    if (forwardGcp || forwardTelemetry) {
      const record: GcpServerLogRecord = {
        ...(payloadFields as GcpServerLogRecord),
        severity,
        stream: 'server',
        timestamp: new Date().toISOString(),
        message: sanitizedMessage,
      };
      if (forwardGcp) {
        this.gcpForwarder!.enqueue(record);
      }
      if (forwardTelemetry) {
        this.telemetryForwarder!.enqueue(record);
      }
    }
  }

  private createPinoLogger(destination?: DestinationStream): PinoInstance {
    const options: pino.LoggerOptions = {
      level: this.config.logLevel,
      messageKey: 'message',
      timestamp: () => `,"timestamp":"${new Date().toISOString()}"`,
      redact: {
        paths: PINO_REDACT_PATHS,
        censor: REDACTED_VALUE,
      },
      formatters: {
        level(label: string) {
          return { severity: mapPinoLevelToSeverity(label) };
        },
        bindings() {
          return {};
        },
      },
    };
    return destination ? pino(options, destination) : pino(options);
  }
}
