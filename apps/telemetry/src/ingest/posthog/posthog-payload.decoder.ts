import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import {
  type PosthogEventLike,
  isBlockedPosthogEvent,
} from '@bubai/telemetry';
import { TelemetryConfigService } from '../../config/telemetry-config.service.js';
import {
  PayloadTooLargeError,
  decompressWithLimit,
  timingSafeTokenEqual,
} from '../../http/http-utils.js';
import { INGEST_MAX_BODY_BYTES } from '../../http/setup-telemetry-app.js';

export const POSTHOG_MAX_BATCH_SIZE = 50;

export interface PosthogDecodeInput {
  rawBody: Buffer;
  contentType?: string;
  authorization?: string;
  query: Record<string, unknown>;
}

export interface DecodedPosthogPayload {
  apiKey: string;
  events: PosthogEventLike[];
  droppedBlockedCount: number;
}

function getQueryString(query: Record<string, unknown>, key: string): string | undefined {
  const value = query[key];
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (Array.isArray(value) && typeof value[0] === 'string' && value[0].trim()) {
    return value[0].trim();
  }
  return undefined;
}

function isGzipBuffer(buf: Buffer): boolean {
  return buf.byteLength >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

function extractBearerFromHeader(authorization?: string): string | undefined {
  if (typeof authorization !== 'string') return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  return match?.[1]?.trim() || undefined;
}

@Injectable()
export class PosthogPayloadDecoder {
  constructor(private readonly config: TelemetryConfigService) {}

  async decode(input: PosthogDecodeInput): Promise<DecodedPosthogPayload> {
    const compression = (getQueryString(input.query, 'compression') ?? '').toLowerCase();
    const contentType = (input.contentType ?? '').toLowerCase();

    let jsonText: string;
    try {
      jsonText = await this.decodeRawToJsonText(input.rawBody, contentType, compression);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        throw new HttpException(
          { error: 'Payload Too Large', limitBytes: err.limitBytes },
          HttpStatus.PAYLOAD_TOO_LARGE,
        );
      }
      throw new BadRequestException(
        err instanceof Error ? err.message : 'Failed to decode PostHog payload',
      );
    }

    if (!jsonText.trim()) {
      throw new BadRequestException('Empty PostHog payload');
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonText);
    } catch {
      throw new BadRequestException('Invalid PostHog JSON payload');
    }

    const bearerApiKey = extractBearerFromHeader(input.authorization);
    const queryApiKey =
      getQueryString(input.query, 'api_key') ?? getQueryString(input.query, 'token');

    let topApiKey: string | undefined = queryApiKey ?? bearerApiKey;
    let topDistinctId: string | undefined;
    let rawEvents: unknown[];

    if (Array.isArray(parsed)) {
      rawEvents = parsed;
    } else if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>;
      if (typeof obj.api_key === 'string' && obj.api_key.trim()) {
        topApiKey = obj.api_key.trim();
      } else if (typeof obj.token === 'string' && obj.token.trim()) {
        topApiKey = obj.token.trim();
      }
      if (typeof obj.distinct_id === 'string' && obj.distinct_id.trim()) {
        topDistinctId = obj.distinct_id.trim();
      }

      if (Array.isArray(obj.batch)) {
        rawEvents = obj.batch;
      } else if (typeof obj.event === 'string') {
        rawEvents = [obj];
      } else {
        throw new BadRequestException('PostHog payload must contain "event" or "batch" array');
      }
    } else {
      throw new BadRequestException('PostHog payload must be a JSON object or array');
    }

    if (rawEvents.length > POSTHOG_MAX_BATCH_SIZE) {
      throw new BadRequestException(
        `PostHog batch exceeds maximum of ${POSTHOG_MAX_BATCH_SIZE} events (got ${rawEvents.length})`,
      );
    }

    // Collect and validate API key(s)
    const discoveredKeys = new Set<string>();
    if (bearerApiKey) discoveredKeys.add(bearerApiKey);
    if (queryApiKey) discoveredKeys.add(queryApiKey);
    if (topApiKey) discoveredKeys.add(topApiKey);

    const normalizedEvents: PosthogEventLike[] = [];
    let droppedBlockedCount = 0;

    for (const item of rawEvents) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        continue;
      }
      const ev = item as Record<string, unknown>;
      const props =
        ev.properties && typeof ev.properties === 'object' && !Array.isArray(ev.properties)
          ? { ...(ev.properties as Record<string, unknown>) }
          : {};

      const itemKey =
        (typeof ev.api_key === 'string' && ev.api_key.trim()) ||
        (typeof ev.token === 'string' && ev.token.trim()) ||
        (typeof props.token === 'string' && props.token.trim()) ||
        (typeof props.api_key === 'string' && props.api_key.trim()) ||
        undefined;

      if (itemKey) {
        discoveredKeys.add(itemKey);
      }

      // Remove write token from properties after extraction so it never leaks into logs
      delete props.token;
      delete props.api_key;

      const eventName = typeof ev.event === 'string' ? ev.event.trim() : '';
      if (!eventName) {
        continue;
      }

      if (isBlockedPosthogEvent(eventName)) {
        droppedBlockedCount += 1;
        continue;
      }

      const distinctId =
        (typeof ev.distinct_id === 'string' && ev.distinct_id.trim()) ||
        (typeof props.distinct_id === 'string' && props.distinct_id.trim()) ||
        topDistinctId ||
        'anonymous';

      normalizedEvents.push({
        event: eventName,
        distinct_id: distinctId,
        ...(typeof ev.timestamp === 'string' ? { timestamp: ev.timestamp } : {}),
        ...(typeof ev.uuid === 'string' ? { uuid: ev.uuid } : {}),
        ...(ev.$set && typeof ev.$set === 'object' && !Array.isArray(ev.$set)
          ? { $set: ev.$set as Record<string, unknown> }
          : {}),
        ...(ev.$set_once && typeof ev.$set_once === 'object' && !Array.isArray(ev.$set_once)
          ? { $set_once: ev.$set_once as Record<string, unknown> }
          : {}),
        properties: props,
      });
    }

    if (discoveredKeys.size === 0) {
      throw new UnauthorizedException('Missing PostHog api_key');
    }

    let matchedKey: string | undefined;
    for (const candidateKey of discoveredKeys) {
      if (!this.isValidApiKey(candidateKey)) {
        throw new UnauthorizedException('Invalid PostHog api_key');
      }
      matchedKey = candidateKey;
    }

    return {
      apiKey: matchedKey!,
      events: normalizedEvents,
      droppedBlockedCount,
    };
  }

  private isValidApiKey(candidate: string): boolean {
    if (this.config.posthogApiKeys.size === 0) {
      return false;
    }
    for (const allowed of this.config.posthogApiKeys) {
      if (timingSafeTokenEqual(candidate, allowed)) {
        return true;
      }
    }
    return false;
  }

  private async decodeRawToJsonText(
    rawBody: Buffer,
    contentType: string,
    compression: string,
  ): Promise<string> {
    if (rawBody.byteLength === 0) {
      return '';
    }

    // Handle form-urlencoded payloads (`data=...`), common with sendBeacon / older PostHog transport
    if (contentType.includes('application/x-www-form-urlencoded')) {
      const params = new URLSearchParams(rawBody.toString('utf8'));
      const dataField = params.get('data');
      if (dataField !== null) {
        const trimmedData = dataField.trim();
        if (compression === 'gzip-js' || compression === 'gzip') {
          const decodedBytes = Buffer.from(trimmedData, 'base64');
          const gunzipped = await decompressWithLimit(decodedBytes, 'gzip', INGEST_MAX_BODY_BYTES);
          return gunzipped.toString('utf8');
        }
        if (compression === 'base64' || (!trimmedData.startsWith('{') && !trimmedData.startsWith('['))) {
          const decoded = Buffer.from(trimmedData, 'base64');
          if (decoded.byteLength > INGEST_MAX_BODY_BYTES) {
            throw new PayloadTooLargeError(INGEST_MAX_BODY_BYTES);
          }
          if (isGzipBuffer(decoded)) {
            const gunzipped = await decompressWithLimit(decoded, 'gzip', INGEST_MAX_BODY_BYTES);
            return gunzipped.toString('utf8');
          }
          return decoded.toString('utf8');
        }
        return trimmedData;
      }
    }

    // Handle compression=gzip-js (raw gzip binary OR base64-encoded gzip)
    if (compression === 'gzip-js' || compression === 'gzip') {
      if (isGzipBuffer(rawBody)) {
        const gunzipped = await decompressWithLimit(rawBody, 'gzip', INGEST_MAX_BODY_BYTES);
        return gunzipped.toString('utf8');
      }
      // Might be base64-encoded gzip string or already decompressed by Content-Encoding middleware
      const asText = rawBody.toString('utf8').trim();
      if (asText.startsWith('{') || asText.startsWith('[')) {
        return asText;
      }
      const base64Bytes = Buffer.from(asText, 'base64');
      if (isGzipBuffer(base64Bytes)) {
        const gunzipped = await decompressWithLimit(base64Bytes, 'gzip', INGEST_MAX_BODY_BYTES);
        return gunzipped.toString('utf8');
      }
      throw new Error('Invalid gzip-js payload');
    }

    // Handle compression=base64
    if (compression === 'base64') {
      const asText = rawBody.toString('utf8').trim();
      const decoded = Buffer.from(asText, 'base64');
      if (decoded.byteLength > INGEST_MAX_BODY_BYTES) {
        throw new PayloadTooLargeError(INGEST_MAX_BODY_BYTES);
      }
      return decoded.toString('utf8');
    }

    // Auto-detect raw gzip bytes even if query param was omitted
    if (isGzipBuffer(rawBody)) {
      const gunzipped = await decompressWithLimit(rawBody, 'gzip', INGEST_MAX_BODY_BYTES);
      return gunzipped.toString('utf8');
    }

    return rawBody.toString('utf8');
  }
}
