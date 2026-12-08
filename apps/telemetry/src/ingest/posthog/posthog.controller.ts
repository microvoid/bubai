import {
  Controller,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  Req,
} from '@nestjs/common';
import {
  REQUEST_ID_HEADER,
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
import { TELEMETRY_SINK, type TelemetrySink } from '../../sinks/sink.interface.js';
import {
  type DecodedPosthogPayload,
  PosthogPayloadDecoder,
} from './posthog-payload.decoder.js';

export const STATIC_DECIDE_RESPONSE = Object.freeze({
  config: { enable_collect_everything: false },
  featureFlags: {},
  sessionRecording: false,
  autocaptureExceptions: false,
  surveys: false,
  heatmaps: false,
});

@Controller()
export class PosthogController {
  constructor(
    private readonly decoder: PosthogPayloadDecoder,
    private readonly budgetGuard: BudgetGuardService,
    private readonly sanitizeService: SanitizeService,
    private readonly gcpMapper: GcpMapperService,
    @Inject(TELEMETRY_SINK) private readonly sink: TelemetrySink,
  ) {}

  @Post(['e', 'i/v0/e', 'batch', 'capture'])
  @HttpCode(HttpStatus.OK)
  async ingestEvents(@Req() req: TelemetryHttpRequest): Promise<{ status: number }> {
    await this.handleIngest(req);
    return { status: 1 };
  }

  @Post('i/v1/analytics/events')
  @HttpCode(HttpStatus.OK)
  async ingestCaptureV1Events(
    @Req() req: TelemetryHttpRequest,
  ): Promise<{ results: Record<string, { result: 'ok' }> }> {
    const decoded = await this.handleIngest(req);
    const results: Record<string, { result: 'ok' }> = {};
    for (const ev of decoded.events) {
      if (typeof ev.uuid === 'string' && ev.uuid.trim()) {
        results[ev.uuid.trim()] = { result: 'ok' };
      }
    }
    return { results };
  }

  private async handleIngest(req: TelemetryHttpRequest): Promise<DecodedPosthogPayload> {
    this.budgetGuard.assertRateLimit(extractClientIp(req), 'posthog');

    const decoded = await this.decoder.decode({
      rawBody: req.rawBody ?? Buffer.alloc(0),
      contentType: readHeaderString(req, 'content-type'),
      authorization: readHeaderString(req, 'authorization'),
      query: (req.query ?? {}) as Record<string, unknown>,
    });

    const traceparent = readHeaderString(req, TRACEPARENT_HEADER);
    const requestId = readHeaderString(req, REQUEST_ID_HEADER);
    const turnId = readHeaderString(req, TURN_ID_HEADER);

    for (const ev of decoded.events) {
      const sanitized = this.sanitizeService.sanitizePosthogEvent(ev);
      const record = this.gcpMapper.mapPosthogEventToGcp(sanitized, {
        traceparent,
        requestId,
        turnId,
      });

      const bytes = Buffer.byteLength(JSON.stringify(record), 'utf8');
      const budget = this.budgetGuard.checkAndRecordBytes('posthog_event', bytes);
      if (budget.accepted) {
        await this.sink.write(record);
      }
    }

    return decoded;
  }

  @Post(['decide', 'flags'])
  @HttpCode(HttpStatus.OK)
  decideFallback(): typeof STATIC_DECIDE_RESPONSE {
    return STATIC_DECIDE_RESPONSE;
  }

  @Post('s')
  @HttpCode(HttpStatus.OK)
  sessionRecordingDiscard(): { status: number } {
    // Intentionally drop any accidental Session Recording traffic
    return { status: 1 };
  }
}
