import crypto from 'node:crypto';
import {
  BadRequestException,
  Controller,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  REQUEST_ID_HEADER,
  type SentryEventLike,
  TRACEPARENT_HEADER,
  TURN_ID_HEADER,
} from '@bubai/telemetry';
import {
  type TelemetryHttpRequest,
  extractClientIp,
  readHeaderString,
} from '../../http/http-utils.js';
import { BudgetGuardService } from '../../pipeline/budget-guard.service.js';
import { GcpMapperService } from '../../pipeline/gcp-mapper.service.js';
import { SanitizeService } from '../../pipeline/sanitize.service.js';
import { SymbolicateService } from '../../pipeline/symbolicate.service.js';
import { TELEMETRY_SINK, type TelemetrySink } from '../../sinks/sink.interface.js';
import { SentryAuthGuard } from './sentry-auth.guard.js';
import { parseSentryEnvelope } from './sentry-envelope.parser.js';

@Controller('api/:projectId')
@UseGuards(SentryAuthGuard)
export class SentryController {
  constructor(
    private readonly budgetGuard: BudgetGuardService,
    private readonly sanitizeService: SanitizeService,
    private readonly symbolicateService: SymbolicateService,
    private readonly gcpMapper: GcpMapperService,
    @Inject(TELEMETRY_SINK) private readonly sink: TelemetrySink,
  ) {}

  @Post('envelope')
  @HttpCode(HttpStatus.OK)
  async ingestEnvelope(@Req() req: TelemetryHttpRequest): Promise<{ id: string }> {
    const projectId = req.telemetryProjectId!;
    this.budgetGuard.assertRateLimit(extractClientIp(req), `sentry:${projectId}`);

    const rawBody = req.rawBody ?? Buffer.alloc(0);
    if (rawBody.byteLength === 0) {
      throw new BadRequestException('Empty Sentry envelope body');
    }

    let parsed;
    try {
      parsed = parseSentryEnvelope(rawBody);
    } catch (err) {
      throw new BadRequestException(
        err instanceof Error ? err.message : 'Malformed Sentry envelope',
      );
    }

    for (const event of parsed.events) {
      await this.processEvent(event, req);
    }

    return { id: parsed.eventId };
  }

  @Post('store')
  @HttpCode(HttpStatus.OK)
  async ingestStore(@Req() req: TelemetryHttpRequest): Promise<{ id: string }> {
    const projectId = req.telemetryProjectId!;
    this.budgetGuard.assertRateLimit(extractClientIp(req), `sentry:${projectId}`);

    const rawBody = req.rawBody ?? Buffer.alloc(0);
    if (rawBody.byteLength === 0) {
      throw new BadRequestException('Empty Sentry store payload');
    }

    let event: SentryEventLike;
    try {
      const parsed = JSON.parse(rawBody.toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Store payload must be a JSON object');
      }
      event = parsed as SentryEventLike;
    } catch (err) {
      throw new BadRequestException(
        err instanceof Error ? err.message : 'Invalid Sentry store JSON',
      );
    }

    if (!event.event_id) {
      event.event_id = crypto.randomBytes(16).toString('hex');
    }

    await this.processEvent(event, req);
    return { id: event.event_id };
  }

  private async processEvent(event: SentryEventLike, req: TelemetryHttpRequest): Promise<void> {
    const projectId = req.telemetryProjectId!;
    const sanitized = this.sanitizeService.sanitizeSentryEvent(event);
    const { event: symbolicatedEvent, symbolicated } =
      await this.symbolicateService.symbolicate(sanitized);

    const record = this.gcpMapper.mapSentryEventToGcp(symbolicatedEvent, {
      projectId,
      symbolicated,
      traceparent: readHeaderString(req, TRACEPARENT_HEADER),
      requestId: readHeaderString(req, REQUEST_ID_HEADER),
      turnId: readHeaderString(req, TURN_ID_HEADER),
      userAgent: readHeaderString(req, 'user-agent'),
    });

    const byteLength = Buffer.byteLength(JSON.stringify(record), 'utf8');
    // client_error is ALWAYS accepted even when daily budget circuit breaker is open
    this.budgetGuard.checkAndRecordBytes('client_error', byteLength);
    await this.sink.write(record);
  }
}
