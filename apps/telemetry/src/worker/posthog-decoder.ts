import { type PosthogEventLike, isBlockedPosthogEvent } from '@bubai/telemetry';
import {
  PayloadTooLargeError,
  base64Decode,
  decompressWithLimit,
  isGzipMagic,
  timingSafeEqual,
  utf8Decode,
} from './crypto-utils.js';
import { INGEST_MAX_BODY_BYTES } from './types.js';

export const POSTHOG_MAX_BATCH_SIZE = 50;

export const STATIC_DECIDE_RESPONSE = Object.freeze({
  config: { enable_collect_everything: false },
  featureFlags: {},
  sessionRecording: false,
  autocaptureExceptions: false,
  surveys: false,
  heatmaps: false,
});

export class PosthogDecodeError extends Error {
  readonly status: number;
  readonly limitBytes?: number;

  constructor(status: number, message: string, limitBytes?: number) {
    super(message);
    this.name = 'PosthogDecodeError';
    this.status = status;
    this.limitBytes = limitBytes;
  }
}

export interface PosthogDecodeInput {
  rawBody: Uint8Array;
  contentType?: string;
  authorization?: string;
  searchParams: URLSearchParams;
}

export interface DecodedPosthogPayload {
  apiKey: string;
  events: PosthogEventLike[];
  droppedBlockedCount: number;
}

function getQueryString(params: URLSearchParams, key: string): string | undefined {
  const value = params.get(key);
  return value && value.trim() ? value.trim() : undefined;
}

function extractBearerFromHeader(authorization?: string): string | undefined {
  if (typeof authorization !== 'string') return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  return match?.[1]?.trim() || undefined;
}

function isValidApiKey(candidate: string, allowedKeys: ReadonlySet<string>): boolean {
  if (allowedKeys.size === 0) return false;
  for (const allowed of allowedKeys) {
    if (timingSafeEqual(candidate, allowed)) {
      return true;
    }
  }
  return false;
}

async function decodeRawToJsonText(
  rawBody: Uint8Array,
  contentType: string,
  compression: string,
  maxBytes: number,
): Promise<string> {
  if (rawBody.byteLength === 0) {
    return '';
  }

  // Handle form-urlencoded payloads (`data=...`), common with sendBeacon / older PostHog transport
  if (contentType.includes('application/x-www-form-urlencoded')) {
    const params = new URLSearchParams(utf8Decode(rawBody));
    const dataField = params.get('data');
    if (dataField !== null) {
      const trimmedData = dataField.trim();
      if (compression === 'gzip-js' || compression === 'gzip') {
        const decodedBytes = base64Decode(trimmedData);
        const gunzipped = await decompressWithLimit(decodedBytes, 'gzip', maxBytes);
        return utf8Decode(gunzipped);
      }
      if (compression === 'base64' || (!trimmedData.startsWith('{') && !trimmedData.startsWith('['))) {
        const decoded = base64Decode(trimmedData);
        if (decoded.byteLength > maxBytes) {
          throw new PayloadTooLargeError(maxBytes);
        }
        if (isGzipMagic(decoded)) {
          const gunzipped = await decompressWithLimit(decoded, 'gzip', maxBytes);
          return utf8Decode(gunzipped);
        }
        return utf8Decode(decoded);
      }
      return trimmedData;
    }
  }

  // Handle compression=gzip-js (raw gzip binary OR base64-encoded gzip)
  if (compression === 'gzip-js' || compression === 'gzip') {
    if (isGzipMagic(rawBody)) {
      const gunzipped = await decompressWithLimit(rawBody, 'gzip', maxBytes);
      return utf8Decode(gunzipped);
    }
    const asText = utf8Decode(rawBody).trim();
    if (asText.startsWith('{') || asText.startsWith('[')) {
      return asText;
    }
    const base64Bytes = base64Decode(asText);
    if (isGzipMagic(base64Bytes)) {
      const gunzipped = await decompressWithLimit(base64Bytes, 'gzip', maxBytes);
      return utf8Decode(gunzipped);
    }
    throw new Error('Invalid gzip-js payload');
  }

  // Handle compression=base64
  if (compression === 'base64') {
    const asText = utf8Decode(rawBody).trim();
    const decoded = base64Decode(asText);
    if (decoded.byteLength > maxBytes) {
      throw new PayloadTooLargeError(maxBytes);
    }
    return utf8Decode(decoded);
  }

  // Auto-detect raw gzip bytes even if query param was omitted
  if (isGzipMagic(rawBody)) {
    const gunzipped = await decompressWithLimit(rawBody, 'gzip', maxBytes);
    return utf8Decode(gunzipped);
  }

  return utf8Decode(rawBody);
}

export async function decodePosthogPayload(
  input: PosthogDecodeInput,
  allowedKeys: ReadonlySet<string>,
  maxBodyBytes = INGEST_MAX_BODY_BYTES,
): Promise<DecodedPosthogPayload> {
  const compression = (getQueryString(input.searchParams, 'compression') ?? '').toLowerCase();
  const contentType = (input.contentType ?? '').toLowerCase();

  let jsonText: string;
  try {
    jsonText = await decodeRawToJsonText(input.rawBody, contentType, compression, maxBodyBytes);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      throw new PosthogDecodeError(413, 'Payload Too Large', err.limitBytes);
    }
    throw new PosthogDecodeError(
      400,
      err instanceof Error ? err.message : 'Failed to decode PostHog payload',
    );
  }

  if (!jsonText.trim()) {
    throw new PosthogDecodeError(400, 'Empty PostHog payload');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new PosthogDecodeError(400, 'Invalid PostHog JSON payload');
  }

  const bearerApiKey = extractBearerFromHeader(input.authorization);
  const queryApiKey =
    getQueryString(input.searchParams, 'api_key') ?? getQueryString(input.searchParams, 'token');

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
      throw new PosthogDecodeError(400, 'PostHog payload must contain "event" or "batch" array');
    }
  } else {
    throw new PosthogDecodeError(400, 'PostHog payload must be a JSON object or array');
  }

  if (rawEvents.length > POSTHOG_MAX_BATCH_SIZE) {
    throw new PosthogDecodeError(
      400,
      `PostHog batch exceeds maximum of ${POSTHOG_MAX_BATCH_SIZE} events (got ${rawEvents.length})`,
    );
  }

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

    // Strip write token from properties after extraction so it never leaks into logs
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
    throw new PosthogDecodeError(401, 'Missing PostHog api_key');
  }

  let matchedKey: string | undefined;
  for (const candidateKey of discoveredKeys) {
    if (!isValidApiKey(candidateKey, allowedKeys)) {
      throw new PosthogDecodeError(401, 'Invalid PostHog api_key');
    }
    matchedKey = candidateKey;
  }

  return {
    apiKey: matchedKey!,
    events: normalizedEvents,
    droppedBlockedCount,
  };
}
