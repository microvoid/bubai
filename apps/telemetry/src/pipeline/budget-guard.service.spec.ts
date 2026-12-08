import { describe, expect, it } from 'vitest';
import { TelemetryConfigService } from '../config/telemetry-config.service.js';
import { BudgetGuardService } from './budget-guard.service.js';

describe('BudgetGuardService', () => {
  it('enforces per-IP + scope sliding window rate limit and throws 429', () => {
    const config = new TelemetryConfigService({
      TELEMETRY_RATE_LIMIT_PER_MIN: '3',
    });
    const guard = new BudgetGuardService(config);
    const t0 = Date.UTC(2026, 11, 8, 10, 0, 0);

    guard.assertRateLimit('1.2.3.4', 'sentry:1', t0);
    guard.assertRateLimit('1.2.3.4', 'sentry:1', t0 + 1000);
    guard.assertRateLimit('1.2.3.4', 'sentry:1', t0 + 2000);

    expect(() => guard.assertRateLimit('1.2.3.4', 'sentry:1', t0 + 3000)).toThrow();
    try {
      guard.assertRateLimit('1.2.3.4', 'sentry:1', t0 + 3000);
    } catch (err) {
      expect((err as { getStatus?: () => number }).getStatus?.()).toBe(429);
    }

    // Different scope or IP is unaffected
    expect(guard.checkRateLimit('1.2.3.4', 'sentry:2', t0 + 3000).allowed).toBe(true);
    expect(guard.checkRateLimit('5.6.7.8', 'sentry:1', t0 + 3000).allowed).toBe(true);

    // After 60s window expires, requests are allowed again
    expect(guard.checkRateLimit('1.2.3.4', 'sentry:1', t0 + 61_000).allowed).toBe(true);
  });

  it('trips soft circuit breaker at dailyByteBudget: drops posthog_event but ALWAYS allows client_error & diagnostic_index', () => {
    const config = new TelemetryConfigService({
      TELEMETRY_DAILY_BYTE_BUDGET: '1000',
    });
    const guard = new BudgetGuardService(config);
    const day1 = Date.UTC(2026, 11, 8, 12, 0, 0);

    expect(guard.checkAndRecordBytes('posthog_event', 600, day1)).toMatchObject({
      accepted: true,
      circuitOpen: false,
      dailyBytesUsed: 600,
    });

    // Reaching 1000 bytes opens the circuit
    expect(guard.checkAndRecordBytes('posthog_event', 500, day1)).toMatchObject({
      accepted: true,
      circuitOpen: true,
      dailyBytesUsed: 1100,
    });

    // Subsequent posthog_event is dropped and counted
    expect(guard.checkAndRecordBytes('posthog_event', 200, day1)).toMatchObject({
      accepted: false,
      circuitOpen: true,
      dailyBytesUsed: 1100,
    });

    // client_error and diagnostic_index MUST still pass through
    expect(guard.checkAndRecordBytes('client_error', 300, day1)).toMatchObject({
      accepted: true,
      circuitOpen: true,
      dailyBytesUsed: 1400,
    });
    expect(guard.checkAndRecordBytes('diagnostic_index', 150, day1)).toMatchObject({
      accepted: true,
      circuitOpen: true,
      dailyBytesUsed: 1550,
    });

    expect(guard.getMetrics(day1)).toMatchObject({
      circuitOpen: true,
      droppedEventsCount: 1,
      dailyBytesUsed: 1550,
    });

    // Next UTC day resets counters and closes circuit
    const day2 = Date.UTC(2026, 11, 9, 0, 0, 5);
    expect(guard.getMetrics(day2)).toMatchObject({
      circuitOpen: false,
      droppedEventsCount: 0,
      dailyBytesUsed: 0,
    });
  });
});
