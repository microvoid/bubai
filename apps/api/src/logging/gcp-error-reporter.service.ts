import { Injectable } from '@nestjs/common';
import {
  GCP_REPORTED_ERROR_EVENT_TYPE,
  GCP_SPAN_ID_FIELD,
  GCP_TRACE_FIELD,
  GCP_TRACE_SAMPLED_FIELD,
  type GcpErrorContext,
  type GcpReportedErrorEvent,
  type GcpSourceLocation,
} from '@bubai/telemetry/gcp-schema';
import {
  sanitizePath,
  sanitizeString,
  sanitizeUrl,
} from '@bubai/telemetry/sanitize';
import { TURN_ID_LOG_FIELD, formatGcpTrace } from '@bubai/telemetry/trace';
import type { Request } from 'express';
import { AppConfigService } from '../config/app-config.service.js';
import { RequestContextService } from './request-context.service.js';
import { ServerLoggerService } from './server-logger.service.js';

interface MaybeAuthRequest extends Request {
  bubai?: {
    authUserId?: string | null;
    authOrgId?: string | null;
  };
}

const STACK_FRAME_WITH_FN_RE = /^\s*at\s+(.+?)\s+\((.+?):(\d+):(\d+)\)\s*$/;
const STACK_FRAME_ANON_RE = /^\s*at\s+(.+?):(\d+):(\d+)\s*$/;

function parseFirstReportLocation(stack: string | undefined): GcpSourceLocation | undefined {
  if (!stack) return undefined;
  const lines = stack.split('\n');
  let fallback: GcpSourceLocation | undefined;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith('at ')) continue;

    let functionName: string | undefined;
    let rawFile: string | undefined;
    let lineNumber: number | undefined;

    const withFn = STACK_FRAME_WITH_FN_RE.exec(line);
    if (withFn) {
      functionName = withFn[1]?.trim();
      rawFile = withFn[2]?.trim();
      lineNumber = Number.parseInt(withFn[3]!, 10);
    } else {
      const anon = STACK_FRAME_ANON_RE.exec(line);
      if (anon) {
        rawFile = anon[1]?.trim();
        lineNumber = Number.parseInt(anon[2]!, 10);
      }
    }

    if (!rawFile || !Number.isFinite(lineNumber)) continue;
    const cleanedPath = sanitizePath(rawFile.replace(/^file:\/\//, ''));
    const location: GcpSourceLocation = {
      filePath: cleanedPath,
      lineNumber,
      ...(functionName ? { functionName: sanitizeString(functionName, 256) } : {}),
    };

    if (!fallback) {
      fallback = location;
    }

    const isInternal =
      cleanedPath.startsWith('node:') ||
      cleanedPath.includes('/node_modules/') ||
      cleanedPath.includes('\\node_modules\\');
    if (!isInternal) {
      return location;
    }
  }

  return fallback;
}

function readSingleHeader(req: Request, name: string): string | undefined {
  const raw = req.headers?.[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function extractRemoteIp(req: Request): string | undefined {
  const forwarded = readSingleHeader(req, 'x-forwarded-for');
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return sanitizeString(first, 128);
  }
  const ip = typeof req.ip === 'string' ? req.ip.trim() : undefined;
  return ip ? sanitizeString(ip, 128) : undefined;
}

@Injectable()
export class GcpErrorReporterService {
  constructor(
    private readonly config: AppConfigService,
    private readonly requestContext: RequestContextService,
    private readonly serverLogger: ServerLoggerService,
  ) {}

  buildReportedErrorEvent(
    exception: unknown,
    req: Request,
    status: number,
  ): GcpReportedErrorEvent {
    const ctx = this.requestContext.get();
    const authReq = req as MaybeAuthRequest;
    const err = exception instanceof Error ? exception : undefined;
    const rawMessage = err
      ? err.stack || `${err.name}: ${err.message}`
      : typeof exception === 'string'
        ? exception
        : JSON.stringify(exception) || 'Unhandled server exception';
    const message = sanitizeString(rawMessage, 16_384);

    const rawUrl = req.originalUrl || req.url || '';
    const sanitizedUrl = rawUrl ? sanitizeUrl(rawUrl) : undefined;
    const userAgent = readSingleHeader(req, 'user-agent');
    const referrer = readSingleHeader(req, 'referer') ?? readSingleHeader(req, 'referrer');
    const remoteIp = extractRemoteIp(req);
    const userId = ctx?.userId ?? authReq.bubai?.authUserId ?? undefined;
    const orgId = ctx?.orgId ?? authReq.bubai?.authOrgId ?? undefined;
    const reportLocation = parseFirstReportLocation(err?.stack);

    const errorContext: GcpErrorContext = {
      httpRequest: {
        ...(req.method ? { method: req.method } : {}),
        ...(sanitizedUrl ? { url: sanitizedUrl } : {}),
        ...(userAgent ? { userAgent: sanitizeString(userAgent, 512) } : {}),
        ...(referrer ? { referrer: sanitizeUrl(referrer) } : {}),
        responseStatusCode: status,
        ...(remoteIp ? { remoteIp } : {}),
      },
      ...(userId ? { user: userId } : {}),
      ...(reportLocation ? { reportLocation } : {}),
    };

    const projectId = this.config.gcpProjectId;
    const gcpTrace =
      projectId && ctx?.traceId ? formatGcpTrace(projectId, ctx.traceId) : undefined;

    return {
      '@type': GCP_REPORTED_ERROR_EVENT_TYPE,
      severity: 'ERROR',
      stream: 'server',
      timestamp: new Date().toISOString(),
      serviceContext: {
        service: 'bubai-api',
        version: this.config.appVersion,
      },
      message,
      context: errorContext,
      ...(ctx?.reqId ? { req_id: ctx.reqId } : {}),
      ...(userId ? { user_id: userId } : {}),
      ...(orgId ? { org_id: orgId } : {}),
      ...(ctx?.turnId ? { [TURN_ID_LOG_FIELD]: ctx.turnId } : {}),
      ...(ctx?.traceId ? { trace_id: ctx.traceId } : {}),
      ...(gcpTrace ? { [GCP_TRACE_FIELD]: gcpTrace } : {}),
      ...(ctx?.spanId ? { [GCP_SPAN_ID_FIELD]: ctx.spanId } : {}),
      ...(typeof ctx?.sampled === 'boolean'
        ? { [GCP_TRACE_SAMPLED_FIELD]: ctx.sampled }
        : {}),
    };
  }

  reportHttpError(
    exception: unknown,
    req: Request,
    status: number,
  ): GcpReportedErrorEvent {
    const event = this.buildReportedErrorEvent(exception, req, status);
    this.serverLogger.emitReportedError(event);
    return event;
  }
}
