import { describe, expect, test } from 'bun:test';
import {
  REQUEST_ID_HEADER,
  TRACEPARENT_HEADER,
  TURN_ID_HEADER,
  formatGcpTrace,
  generateRequestId,
  generateTraceparent,
  parseTraceparent,
} from './trace.js';

describe('trace utilities', () => {
  test('exports canonical header names', () => {
    expect(TRACEPARENT_HEADER).toBe('traceparent');
    expect(REQUEST_ID_HEADER).toBe('x-request-id');
    expect(TURN_ID_HEADER).toBe('x-bubai-turn-id');
  });

  test('generateRequestId returns unique prefixed IDs', () => {
    const a = generateRequestId();
    const b = generateRequestId();
    expect(a.startsWith('req_')).toBe(true);
    expect(b.startsWith('req_')).toBe(true);
    expect(a).not.toBe(b);
  });

  test('generateTraceparent and parseTraceparent round-trip cleanly', () => {
    const tp = generateTraceparent();
    const parsed = parseTraceparent(tp);
    expect(parsed).not.toBeNull();
    expect(parsed?.version).toBe('00');
    expect(parsed?.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(parsed?.parentSpanId).toMatch(/^[0-9a-f]{16}$/);
    expect(parsed?.traceFlags).toBe('01');
    expect(parsed?.sampled).toBe(true);

    const unsampled = generateTraceparent({ sampled: false });
    expect(parseTraceparent(unsampled)?.sampled).toBe(false);
  });

  test('parseTraceparent rejects malformed or invalid W3C values', () => {
    expect(parseTraceparent(null)).toBeNull();
    expect(parseTraceparent('')).toBeNull();
    expect(parseTraceparent('not-a-traceparent')).toBeNull();
    // Version ff is reserved/invalid
    expect(
      parseTraceparent('ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'),
    ).toBeNull();
    // All-zero trace ID or span ID is invalid
    expect(
      parseTraceparent('00-00000000000000000000000000000000-00f067aa0ba902b7-01'),
    ).toBeNull();
    expect(
      parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01'),
    ).toBeNull();
  });

  test('formatGcpTrace formats traceId or traceparent into GCP resource path', () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    expect(formatGcpTrace('bubai-prod', traceId)).toBe(
      `projects/bubai-prod/traces/${traceId}`,
    );
    expect(
      formatGcpTrace(
        'bubai-prod',
        `00-${traceId}-00f067aa0ba902b7-01`,
      ),
    ).toBe(`projects/bubai-prod/traces/${traceId}`);
    expect(formatGcpTrace('', traceId)).toBeUndefined();
    expect(formatGcpTrace('bubai-prod', 'invalid')).toBeUndefined();
  });
});
