import type { SentryEventLike } from '@bubai/telemetry';
import { randomHex, utf8Decode, utf8Encode } from './crypto-utils.js';

export interface SentryEnvelopeHeader {
  event_id?: string;
  dsn?: string;
  sent_at?: string;
  sdk?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface SentryEnvelopeItemHeader {
  type: string;
  length?: number;
  content_type?: string;
  filename?: string;
  [key: string]: unknown;
}

export interface ParsedSentryEnvelope {
  header: SentryEnvelopeHeader;
  eventId: string;
  events: SentryEventLike[];
  droppedTypes: string[];
}

export const DROPPED_SENTRY_ITEM_TYPES: ReadonlySet<string> = new Set([
  'transaction',
  'session',
  'sessions',
  'replay_event',
  'replay_recording',
  'profile',
  'profile_chunk',
  'check_in',
  'attachment',
  'client_report',
  'user_report',
  'feedback',
  'statsd',
  'metric_buckets',
]);

export function extractSentryKeyFromAuthHeader(headerValue: string | null | undefined): string | undefined {
  if (!headerValue || typeof headerValue !== 'string') {
    return undefined;
  }
  const match = /\bsentry_key\s*=\s*([^,\s]+)/i.exec(headerValue);
  if (!match?.[1]) return undefined;
  return match[1].trim().replace(/^["']|["']$/g, '');
}

function findNextNewline(buf: Uint8Array, start: number): number {
  for (let i = start; i < buf.byteLength; i += 1) {
    if (buf[i] === 0x0a) return i;
  }
  return -1;
}

function readLine(buf: Uint8Array, offset: number): { line: string; nextOffset: number } | null {
  if (offset >= buf.byteLength) return null;
  const nlIdx = findNextNewline(buf, offset);
  if (nlIdx === -1) {
    return {
      line: utf8Decode(buf.subarray(offset)).replace(/\r$/, ''),
      nextOffset: buf.byteLength,
    };
  }
  const end = nlIdx > offset && buf[nlIdx - 1] === 0x0d ? nlIdx - 1 : nlIdx;
  return {
    line: utf8Decode(buf.subarray(offset, end)),
    nextOffset: nlIdx + 1,
  };
}

function skipEmptyLines(buf: Uint8Array, offset: number): number {
  let cursor = offset;
  while (cursor < buf.byteLength) {
    const byte = buf[cursor];
    if (byte === 0x0a || byte === 0x0d) {
      cursor += 1;
    } else {
      break;
    }
  }
  return cursor;
}

export function parseSentryEnvelope(input: Uint8Array | string): ParsedSentryEnvelope {
  const buf = typeof input === 'string' ? utf8Encode(input) : input;
  let offset = skipEmptyLines(buf, 0);

  const headerLine = readLine(buf, offset);
  if (!headerLine || !headerLine.line.trim()) {
    throw new Error('Empty Sentry envelope');
  }

  let header: SentryEnvelopeHeader;
  try {
    const parsed = JSON.parse(headerLine.line);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Envelope header must be a JSON object');
    }
    header = parsed as SentryEnvelopeHeader;
  } catch (err) {
    throw new Error(
      `Invalid Sentry envelope header JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  offset = headerLine.nextOffset;

  const events: SentryEventLike[] = [];
  const droppedTypes: string[] = [];

  while (offset < buf.byteLength) {
    offset = skipEmptyLines(buf, offset);
    if (offset >= buf.byteLength) break;

    const itemHeaderLine = readLine(buf, offset);
    if (!itemHeaderLine || !itemHeaderLine.line.trim()) {
      break;
    }

    let itemHeader: SentryEnvelopeItemHeader;
    try {
      const parsed = JSON.parse(itemHeaderLine.line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.type !== 'string') {
        throw new Error('Item header missing string "type"');
      }
      itemHeader = parsed as SentryEnvelopeItemHeader;
    } catch (err) {
      throw new Error(
        `Invalid Sentry envelope item header JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    offset = itemHeaderLine.nextOffset;

    let payloadBuf: Uint8Array;
    if (
      typeof itemHeader.length === 'number' &&
      Number.isInteger(itemHeader.length) &&
      itemHeader.length >= 0
    ) {
      const endOffset = offset + itemHeader.length;
      if (endOffset > buf.byteLength) {
        throw new Error(
          `Sentry envelope item truncated: declared length=${itemHeader.length}, remaining=${buf.byteLength - offset}`,
        );
      }
      payloadBuf = buf.subarray(offset, endOffset);
      offset = endOffset;
      if (offset < buf.byteLength && buf[offset] === 0x0d && buf[offset + 1] === 0x0a) {
        offset += 2;
      } else if (offset < buf.byteLength && buf[offset] === 0x0a) {
        offset += 1;
      }
    } else {
      const nlIdx = findNextNewline(buf, offset);
      if (nlIdx === -1) {
        payloadBuf = buf.subarray(offset);
        offset = buf.byteLength;
      } else {
        const end = nlIdx > offset && buf[nlIdx - 1] === 0x0d ? nlIdx - 1 : nlIdx;
        payloadBuf = buf.subarray(offset, end);
        offset = nlIdx + 1;
      }
    }

    const itemType = itemHeader.type.trim().toLowerCase();
    if (itemType !== 'event') {
      droppedTypes.push(itemType);
      continue;
    }

    try {
      const parsedEvent = JSON.parse(utf8Decode(payloadBuf));
      if (parsedEvent && typeof parsedEvent === 'object' && !Array.isArray(parsedEvent)) {
        const eventObj = parsedEvent as SentryEventLike;
        if (!eventObj.event_id && typeof header.event_id === 'string') {
          eventObj.event_id = header.event_id;
        }
        events.push(eventObj);
      }
    } catch (err) {
      throw new Error(
        `Invalid Sentry event payload JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const eventId =
    (typeof header.event_id === 'string' && header.event_id.trim()) ||
    events.find((e) => typeof e.event_id === 'string' && e.event_id.trim())?.event_id ||
    randomHex(16);

  return {
    header,
    eventId,
    events,
    droppedTypes,
  };
}
