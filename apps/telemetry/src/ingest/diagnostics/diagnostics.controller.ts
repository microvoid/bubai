import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import {
  BadRequestException,
  Controller,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import {
  GCP_SPAN_ID_FIELD,
  GCP_TRACE_FIELD,
  GCP_TRACE_SAMPLED_FIELD,
  type GcpDiagnosticIndexRecord,
  REQUEST_ID_HEADER,
  TRACEPARENT_HEADER,
  TURN_ID_HEADER,
  type TelemetryApp,
  formatGcpTrace,
  parseTraceparent,
} from '@bubai/telemetry';
import { TelemetryConfigService } from '../../config/telemetry-config.service.js';
import {
  type TelemetryHttpRequest,
  extractBearerToken,
  extractClientIp,
  readHeaderString,
  timingSafeTokenEqual,
} from '../../http/http-utils.js';
import { BudgetGuardService } from '../../pipeline/budget-guard.service.js';
import { SanitizeService } from '../../pipeline/sanitize.service.js';
import { TELEMETRY_SINK, type TelemetrySink } from '../../sinks/sink.interface.js';
import { R2ArtifactService } from '../../storage/r2-artifact.service.js';

const gzipAsync = promisify(zlib.gzip);
const TICKET_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const VALID_APPS = new Set<TelemetryApp>(['web', 'mobile', 'desktop', 'cli', 'api']);

function generateTicketId(length = 6): string {
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += TICKET_ALPHABET[bytes[i]! % TICKET_ALPHABET.length];
  }
  return out;
}

function isGzipMagic(buf: Buffer): boolean {
  return buf.byteLength >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

@Controller('v1/diagnostics')
export class DiagnosticsController {
  constructor(
    private readonly config: TelemetryConfigService,
    private readonly budgetGuard: BudgetGuardService,
    private readonly sanitizeService: SanitizeService,
    private readonly storage: R2ArtifactService,
    @Inject(TELEMETRY_SINK) private readonly sink: TelemetrySink,
  ) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async uploadDiagnostic(@Req() req: TelemetryHttpRequest): Promise<{
    ok: true;
    ticketId: string;
    key: string;
    uploadedBytes: number;
    uploadedAt: string;
  }> {
    const providedToken =
      extractBearerToken(req) ??
      readHeaderString(req, 'x-bubai-diagnostics-token') ??
      readHeaderString(req, 'x-diagnostics-key');
    if (!timingSafeTokenEqual(providedToken, this.config.diagnosticsToken)) {
      throw new UnauthorizedException('Invalid diagnostics upload credentials');
    }

    this.budgetGuard.assertRateLimit(extractClientIp(req), 'diagnostics');

    const rawBody = req.rawBody ?? Buffer.alloc(0);
    if (rawBody.byteLength === 0) {
      throw new BadRequestException('Empty diagnostics payload');
    }

    const contentType = (readHeaderString(req, 'content-type') ?? '').toLowerCase();
    const isJson =
      contentType.includes('application/json') ||
      (!isGzipMagic(rawBody) && rawBody.toString('utf8').trim().startsWith('{'));

    let uploadBuffer: Buffer;
    let extension = 'tar.gz';
    let uploadContentType = 'application/gzip';
    let rawMetadata: Record<string, unknown> = {
      app: readHeaderString(req, 'x-telemetry-app') ?? readHeaderString(req, 'x-bubai-app'),
      release:
        readHeaderString(req, 'x-telemetry-release') ?? readHeaderString(req, 'x-bubai-release'),
      platform:
        readHeaderString(req, 'x-telemetry-platform') ?? readHeaderString(req, 'x-bubai-platform'),
    };

    if (isJson) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody.toString('utf8'));
      } catch {
        throw new BadRequestException('Invalid JSON diagnostics payload');
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new BadRequestException('Diagnostics JSON payload must be an object');
      }
      const sanitizedPayload = this.sanitizeService.sanitizeRecord(
        parsed as Record<string, unknown>,
      );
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
      uploadBuffer = await gzipAsync(Buffer.from(JSON.stringify(sanitizedPayload), 'utf8'));
      extension = 'json.gz';
      uploadContentType = 'application/gzip';
    } else if (isGzipMagic(rawBody)) {
      uploadBuffer = rawBody;
      extension = 'tar.gz';
      uploadContentType = 'application/gzip';
    } else {
      // Sanitize plain text / JSONL bundles and compress before writing to private R2
      const sanitizedText = this.sanitizeService.sanitizeString(
        rawBody.toString('utf8'),
        rawBody.byteLength,
      );
      uploadBuffer = await gzipAsync(Buffer.from(sanitizedText, 'utf8'));
      extension = 'gz';
      uploadContentType = 'application/gzip';
    }

    const sanitizedMeta = this.sanitizeService.sanitizeRecord(rawMetadata);
    const ticketId = generateTicketId(6);
    const uploadedAt = new Date().toISOString();
    const dateStr = uploadedAt.slice(0, 10);

    const stored = await this.storage.putDiagnostic(ticketId, uploadBuffer, {
      dateStr,
      extension,
      contentType: uploadContentType,
    });

    const appCandidate = typeof sanitizedMeta.app === 'string' ? sanitizedMeta.app : undefined;
    const app = appCandidate && VALID_APPS.has(appCandidate as TelemetryApp)
      ? (appCandidate as TelemetryApp)
      : undefined;

    const reqId = readHeaderString(req, REQUEST_ID_HEADER);
    const turnId =
      readHeaderString(req, TURN_ID_HEADER) ??
      (typeof sanitizedMeta.turn_id === 'string' ? sanitizedMeta.turn_id : undefined);
    const traceparent = readHeaderString(req, TRACEPARENT_HEADER);
    const parsedTrace = parseTraceparent(traceparent);
    const gcpTrace =
      parsedTrace && this.config.gcpProjectId
        ? formatGcpTrace(this.config.gcpProjectId, parsedTrace.traceId)
        : undefined;

    const indexRecord: GcpDiagnosticIndexRecord = {
      severity: 'INFO',
      stream: 'diagnostic_index',
      timestamp: uploadedAt,
      ticket_id: ticketId,
      object_key: stored.key,
      uploaded_bytes: stored.bytes,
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

    const indexBytes = Buffer.byteLength(JSON.stringify(indexRecord), 'utf8');
    // diagnostic_index is ALWAYS accepted even when daily budget circuit is open
    this.budgetGuard.checkAndRecordBytes('diagnostic_index', indexBytes);
    await this.sink.write(indexRecord);

    return {
      ok: true,
      ticketId,
      key: stored.key,
      uploadedBytes: stored.bytes,
      uploadedAt,
    };
  }
}
