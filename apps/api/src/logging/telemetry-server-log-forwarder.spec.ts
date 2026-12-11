import type { Request } from 'express';
import {
  GCP_REPORTED_ERROR_EVENT_TYPE,
  GCP_TRACE_FIELD,
  type GcpReportedErrorEvent,
  type GcpServerLogRecord,
} from '@bubai/telemetry/gcp-schema';
import { TURN_ID_LOG_FIELD } from '@bubai/telemetry/trace';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AppConfigService,
  type TelemetryServerLogsConfig,
} from '../config/app-config.service.js';
import { DEFAULT_TELEMETRY_SERVER_LOG_EVENTS, EnvSchema } from '../config/env.schema.js';
import { GcpErrorReporterService } from './gcp-error-reporter.service.js';
import { LoggingModule } from './logging.module.js';
import { RequestContextService } from './request-context.service.js';
import { ServerLoggerService } from './server-logger.service.js';
import {
  TELEMETRY_AUTH_COOLDOWN_MS,
  TELEMETRY_BASE_BACKOFF_MS,
  TELEMETRY_MAX_BACKOFF_MS,
  TELEMETRY_MAX_BATCH_BYTES,
  TELEMETRY_MAX_BATCH_SIZE,
  TELEMETRY_MAX_QUEUE_SIZE,
  TELEMETRY_MAX_RETRIES,
  TelemetryServerLogForwarderService,
} from './telemetry-server-log-forwarder.service.js';

function createStubConfig(
  overrides?: Partial<TelemetryServerLogsConfig> & {
    gcpProjectId?: string;
    nodeEnv?: string;
  },
): AppConfigService {
  const telemetryServerLogs: TelemetryServerLogsConfig = {
    endpoint: overrides?.endpoint ?? 'https://telemetry.bubai.app',
    token: overrides?.token ?? 'server-secret-token',
    enabled: overrides?.enabled ?? true,
    allowedInfoEvents: overrides?.allowedInfoEvents ?? [...DEFAULT_TELEMETRY_SERVER_LOG_EVENTS],
  };

  return {
    nodeEnv: overrides?.nodeEnv ?? 'production',
    logLevel: 'info',
    appVersion: '1.2.3-test',
    gcpProjectId: overrides?.gcpProjectId,
    telemetryServerLogs,
  } as unknown as AppConfigService;
}

function makeServerRecord(
  overrides?: Partial<GcpServerLogRecord> & Record<string, unknown>,
): GcpServerLogRecord {
  return {
    severity: 'ERROR',
    stream: 'server',
    timestamp: '2026-12-12T01:00:00.000Z',
    serviceContext: { service: 'bubai-api', version: '1.2.3-test' },
    message: 'sample log message',
    ...overrides,
  };
}

const activeForwarders: TelemetryServerLogForwarderService[] = [];

function trackForwarder(
  forwarder: TelemetryServerLogForwarderService,
): TelemetryServerLogForwarderService {
  activeForwarders.push(forwarder);
  return forwarder;
}

afterEach(async () => {
  while (activeForwarders.length > 0) {
    const f = activeForwarders.pop()!;
    // Disable network in teardown unless the test already flushed
    f.configureTransportForTest({
      fetchFn: vi.fn(async () => new Response('{"ok":true}', { status: 202 })),
    });
    await f.onModuleDestroy();
  }
});

describe('TelemetryServerLogForwarderService & AppConfigService.telemetryServerLogs', () => {
  it('parses EnvSchema & AppConfigService.telemetryServerLogs with empty-string handling, trailing slash normalization, enable flag, and CSV allowlist', () => {
    const saved = {
      TELEMETRY_ENDPOINT: process.env.TELEMETRY_ENDPOINT,
      TELEMETRY_SERVER_TOKEN: process.env.TELEMETRY_SERVER_TOKEN,
      TELEMETRY_SERVER_LOGS_ENABLED: process.env.TELEMETRY_SERVER_LOGS_ENABLED,
      TELEMETRY_SERVER_LOG_EVENTS: process.env.TELEMETRY_SERVER_LOG_EVENTS,
    };

    try {
      // Empty strings preprocess cleanly to undefined -> disabled by default
      process.env.TELEMETRY_ENDPOINT = '   ';
      process.env.TELEMETRY_SERVER_TOKEN = '';
      process.env.TELEMETRY_SERVER_LOGS_ENABLED = '';
      process.env.TELEMETRY_SERVER_LOG_EVENTS = '  ';
      const emptyCfg = new AppConfigService().telemetryServerLogs;
      expect(emptyCfg).toEqual({
        endpoint: undefined,
        token: undefined,
        enabled: false,
        allowedInfoEvents: [...DEFAULT_TELEMETRY_SERVER_LOG_EVENTS],
      });

      // Endpoint + token set -> enabled automatically, trailing slashes stripped
      process.env.TELEMETRY_ENDPOINT = 'https://telemetry.bubai.app///';
      process.env.TELEMETRY_SERVER_TOKEN = '  tok_123  ';
      delete process.env.TELEMETRY_SERVER_LOGS_ENABLED;
      process.env.TELEMETRY_SERVER_LOG_EVENTS = ' api_started , custom_evt , * ';
      const activeCfg = new AppConfigService().telemetryServerLogs;
      expect(activeCfg).toEqual({
        endpoint: 'https://telemetry.bubai.app',
        token: 'tok_123',
        enabled: true,
        allowedInfoEvents: ['api_started', 'custom_evt', '*'],
      });

      // Explicitly disabled via 'false' or '0'
      process.env.TELEMETRY_SERVER_LOGS_ENABLED = 'false';
      expect(new AppConfigService().telemetryServerLogs.enabled).toBe(false);
      process.env.TELEMETRY_SERVER_LOGS_ENABLED = '0';
      expect(new AppConfigService().telemetryServerLogs.enabled).toBe(false);
      process.env.TELEMETRY_SERVER_LOGS_ENABLED = '1';
      expect(new AppConfigService().telemetryServerLogs.enabled).toBe(true);
      process.env.TELEMETRY_SERVER_LOGS_ENABLED = 'true';
      expect(new AppConfigService().telemetryServerLogs.enabled).toBe(true);

      // Invalid TELEMETRY_SERVER_LOGS_ENABLED rejects cleanly in EnvSchema
      expect(() =>
        EnvSchema.parse({ TELEMETRY_SERVER_LOGS_ENABLED: 'maybe' }),
      ).toThrow();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('applies default filtering rules (5xx/error/warn/db_slow_query/agent_turn_*/api_started pass; ws_connected/ws_disconnected/plain info dropped) and supports custom allowlist & wildcard *', async () => {
    const sentRecords: Array<Record<string, unknown>> = [];
    const mockFetch = vi.fn(async (_input, init) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as {
        records: Array<Record<string, unknown>>;
      };
      sentRecords.push(...parsed.records);
      return new Response(JSON.stringify({ ok: true, accepted: parsed.records.length, dropped: 0 }), {
        status: 202,
      });
    }) as unknown as typeof fetch;

    const config = createStubConfig();
    const requestContext = new RequestContextService();
    const forwarder = trackForwarder(new TelemetryServerLogForwarderService(config));
    forwarder.configureTransportForTest({ fetchFn: mockFetch });

    const logger = new ServerLoggerService(config, requestContext, undefined, forwarder);
    logger.setDestinationForTest({ write() {} });
    const reporter = new GcpErrorReporterService(config, requestContext, logger);

    // 1) Should pass by default
    reporter.reportHttpError(
      new Error('DB boom'),
      { method: 'POST', originalUrl: '/api/chat', headers: {}, ip: '127.0.0.1' } as unknown as Request,
      500,
    );
    logger.error('Fatal worker failure', { event: 'worker_crash' });
    logger.warn('Rate limit nearing', { event: 'rate_limit_warn' });
    logger.logSlowQuery({ sqlOperation: 'SELECT', table: 'messages', durationMs: 420, driver: 'postgres' });
    logger.logAgentTurnStarted({ turnId: 'turn-1', cliId: 'cli-1' });
    logger.logAgentTurnFinished({ turnId: 'turn-1', status: 'completed', durationMs: 300 });
    const loggingModule = new LoggingModule(config, logger);
    loggingModule.onApplicationBootstrap(); // emits api_started

    // 2) Should be filtered out by default
    logger.info('WS client connected', { event: 'ws_connected', socket_id: 's1' });
    logger.info('WS client disconnected', { event: 'ws_disconnected', socket_id: 's1' });
    logger.info('Generic noisy info without event');
    logger.info('Unlisted info event', { event: 'cache_miss' });

    await logger.flush();

    expect(sentRecords).toHaveLength(7);
    expect(sentRecords[0]?.['@type']).toBe(GCP_REPORTED_ERROR_EVENT_TYPE);
    expect(sentRecords[1]).toMatchObject({ severity: 'ERROR', event: 'worker_crash' });
    expect(sentRecords[2]).toMatchObject({ severity: 'WARNING', event: 'rate_limit_warn' });
    expect(sentRecords[3]).toMatchObject({ severity: 'WARNING', event: 'db_slow_query' });
    expect(sentRecords[4]).toMatchObject({ severity: 'INFO', event: 'agent_turn_started' });
    expect(sentRecords[5]).toMatchObject({ severity: 'INFO', event: 'agent_turn_finished' });
    expect(sentRecords[6]).toMatchObject({
      severity: 'INFO',
      event: 'api_started',
      node_env: 'production',
    });

    // 3) Custom allowlist
    const customForwarder = trackForwarder(
      new TelemetryServerLogForwarderService(
        createStubConfig({ allowedInfoEvents: ['custom_audit'] }),
      ),
    );
    expect(customForwarder.shouldForward(makeServerRecord({ severity: 'INFO', event: 'custom_audit' }))).toBe(true);
    expect(customForwarder.shouldForward(makeServerRecord({ severity: 'INFO', event: 'api_started' }))).toBe(false);
    expect(customForwarder.shouldForward(makeServerRecord({ severity: 'CRITICAL', event: 'any' }))).toBe(true);
    expect(customForwarder.shouldForward(makeServerRecord({ severity: 'ALERT', event: 'any' }))).toBe(true);
    expect(customForwarder.shouldForward(makeServerRecord({ severity: 'EMERGENCY', event: 'any' }))).toBe(true);

    // 4) Wildcard '*' allows all INFO logs (even without event)
    const wildcardForwarder = trackForwarder(
      new TelemetryServerLogForwarderService(createStubConfig({ allowedInfoEvents: ['*'] })),
    );
    expect(wildcardForwarder.shouldForward(makeServerRecord({ severity: 'INFO', event: 'ws_connected' }))).toBe(true);
    expect(wildcardForwarder.shouldForward(makeServerRecord({ severity: 'INFO' }))).toBe(true);
  });

  it('normalizes endpoint URL, sets Authorization Bearer + Content-Type JSON headers, and passes AbortSignal', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const mockFetch = vi.fn(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, init });
      return new Response('{"ok":true}', { status: 202 });
    }) as unknown as typeof fetch;

    const forwarder = trackForwarder(
      new TelemetryServerLogForwarderService(
        createStubConfig({
          endpoint: 'https://telemetry.bubai.app///',
          token: 'my-secret-token',
        }),
      ),
    );
    forwarder.configureTransportForTest({ fetchFn: mockFetch });

    forwarder.enqueue(makeServerRecord({ message: 'ping' }));
    await forwarder.flush();

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://telemetry.bubai.app/v1/server-logs');
    expect(calls[0]!.init?.method).toBe('POST');
    expect(calls[0]!.init?.headers).toEqual({
      Authorization: 'Bearer my-secret-token',
      'Content-Type': 'application/json',
    });
    expect(calls[0]!.init?.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({
      records: [expect.objectContaining({ message: 'ping' })],
    });
  });

  it('propagates trace_id on both ServerLoggerService and GcpErrorReporterService even when GCP_PROJECT_ID is unset', async () => {
    const sentRecords: Array<Record<string, unknown>> = [];
    const mockFetch = vi.fn(async (_input, init) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as {
        records: Array<Record<string, unknown>>;
      };
      sentRecords.push(...parsed.records);
      return new Response('{"ok":true}', { status: 202 });
    }) as unknown as typeof fetch;

    const config = createStubConfig({ gcpProjectId: undefined });
    const requestContext = new RequestContextService();
    const forwarder = trackForwarder(new TelemetryServerLogForwarderService(config));
    forwarder.configureTransportForTest({ fetchFn: mockFetch });

    const logger = new ServerLoggerService(config, requestContext, undefined, forwarder);
    logger.setDestinationForTest({ write() {} });
    const reporter = new GcpErrorReporterService(config, requestContext, logger);

    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const spanId = '00f067aa0ba902b7';

    requestContext.run(
      {
        reqId: 'req-trace-only',
        traceparent: `00-${traceId}-${spanId}-01`,
        traceId,
        spanId,
        sampled: true,
        userId: 'usr-1',
        orgId: 'org-1',
        turnId: 'turn-trace-1',
      },
      () => {
        logger.logAgentTurnStarted({ turnId: 'turn-trace-1' });
        reporter.reportHttpError(
          new Error('Crash without GCP project'),
          {
            method: 'POST',
            originalUrl: '/api/messages',
            headers: {},
            ip: '127.0.0.1',
          } as unknown as Request,
          502,
        );
      },
    );

    await logger.flush();

    expect(sentRecords).toHaveLength(2);
    expect(sentRecords[0]).toMatchObject({
      event: 'agent_turn_started',
      req_id: 'req-trace-only',
      [TURN_ID_LOG_FIELD]: 'turn-trace-1',
      trace_id: traceId,
    });
    expect(sentRecords[0]).not.toHaveProperty(GCP_TRACE_FIELD);

    expect(sentRecords[1]).toMatchObject({
      '@type': GCP_REPORTED_ERROR_EVENT_TYPE,
      req_id: 'req-trace-only',
      [TURN_ID_LOG_FIELD]: 'turn-trace-1',
      trace_id: traceId,
      context: expect.objectContaining({
        httpRequest: expect.objectContaining({
          url: '/api/messages',
          responseStatusCode: 502,
        }),
      }),
    });
    expect(sentRecords[1]).not.toHaveProperty(GCP_TRACE_FIELD);
  });

  it('chunks batches by MAX_BATCH_SIZE (50), MAX_BATCH_BYTES (200 KiB), and truncates oversized single records safely without blocking queue', async () => {
    const batchRecordCounts: number[] = [];
    const batchByteSizes: number[] = [];
    const allSent: Array<Record<string, unknown>> = [];

    const mockFetch = vi.fn(async (_input, init) => {
      const bodyStr = String(init?.body ?? '');
      batchByteSizes.push(Buffer.byteLength(bodyStr, 'utf8'));
      const parsed = JSON.parse(bodyStr) as { records: Array<Record<string, unknown>> };
      batchRecordCounts.push(parsed.records.length);
      allSent.push(...parsed.records);
      return new Response('{"ok":true}', { status: 202 });
    }) as unknown as typeof fetch;

    const forwarder = trackForwarder(new TelemetryServerLogForwarderService(createStubConfig()));
    forwarder.configureTransportForTest({ fetchFn: mockFetch });

    // 1) > 50 records -> 50 + 50 + 23
    for (let i = 0; i < 123; i += 1) {
      forwarder.enqueue(makeServerRecord({ id: `cnt-${i}`, message: `msg-${i}` }));
    }
    await forwarder.flush();
    expect(batchRecordCounts).toEqual([TELEMETRY_MAX_BATCH_SIZE, TELEMETRY_MAX_BATCH_SIZE, 23]);
    expect(allSent).toHaveLength(123);

    // 2) Byte-based chunking (> 200 KiB total across small record count) + single oversized > 200 KiB record
    batchRecordCounts.length = 0;
    batchByteSizes.length = 0;
    allSent.length = 0;

    // 5 records of ~70 KiB each (~350 KiB total) -> max 2 per batch (140 KiB <= 200 KiB), so [2, 2, 1] + oversized fallback
    const bigPayload = 'A'.repeat(70 * 1024);
    for (let i = 0; i < 5; i += 1) {
      forwarder.enqueue(makeServerRecord({ id: `byte-${i}`, blob: bigPayload }));
    }
    // Single record > 200 KiB -> converted into bounded fallback summary and does NOT block following record
    const hugeRecord: GcpReportedErrorEvent = {
      '@type': GCP_REPORTED_ERROR_EVENT_TYPE,
      severity: 'ERROR',
      stream: 'server',
      timestamp: '2026-12-12T01:05:00.000Z',
      serviceContext: { service: 'bubai-api', version: '1.2.3-test' },
      message: 'X'.repeat(250 * 1024),
      req_id: 'req-huge',
      trace_id: '11112222333344445555666677778888',
      context: {
        httpRequest: { method: 'POST', url: '/api/huge', responseStatusCode: 500 },
      },
    };
    forwarder.enqueue(hugeRecord);
    forwarder.enqueue(makeServerRecord({ id: 'after-huge', message: 'still delivered' }));

    await forwarder.flush();

    expect(batchByteSizes.length).toBeGreaterThanOrEqual(3);
    for (const byteSize of batchByteSizes) {
      expect(byteSize).toBeLessThanOrEqual(TELEMETRY_MAX_BATCH_BYTES);
    }
    expect(allSent).toHaveLength(7);

    const truncatedSent = allSent.find((r) => r._truncated === true);
    expect(truncatedSent).toMatchObject({
      _truncated: true,
      _truncate_reason: 'oversized',
      severity: 'ERROR',
      req_id: 'req-huge',
      trace_id: '11112222333344445555666677778888',
      context: {
        httpRequest: { method: 'POST', url: '/api/huge', responseStatusCode: 500 },
      },
    });
    expect(allSent[allSent.length - 1]).toMatchObject({ id: 'after-huge', message: 'still delivered' });
  });

  it('retries 5xx / network errors with exponential backoff (2s -> 4s -> 8s ... capped at 60s), drops after 3 retries, and resets backoff on 2xx', async () => {
    let now = 1_000_000;
    let statusToReturn = 503;
    const fetchCalls: number[] = [];

    const mockFetch = vi.fn(async () => {
      fetchCalls.push(now);
      if (statusToReturn === 0) {
        throw new Error('ECONNRESET');
      }
      return new Response('upstream error', { status: statusToReturn });
    }) as unknown as typeof fetch;

    const forwarder = trackForwarder(new TelemetryServerLogForwarderService(createStubConfig()));
    forwarder.configureTransportForTest({ fetchFn: mockFetch, nowFn: () => now });

    forwarder.enqueue(makeServerRecord({ id: 'retry-1' }));

    // Attempt 1 (initial) -> 503 -> backoff 2s, item retries=1
    await forwarder.flush();
    expect(fetchCalls).toHaveLength(1);
    expect(forwarder.getQueueLength()).toBe(1);
    expect(forwarder.getLastError()).toContain('HTTP 503');
    expect(forwarder.getBackoffUntilMs()).toBe(now + TELEMETRY_BASE_BACKOFF_MS);

    // Calling flush before backoff expires is a no-op
    now += 1_500;
    await forwarder.flush();
    expect(fetchCalls).toHaveLength(1);

    // Retry #1 at +2s -> 503 -> backoff 4s, item retries=2
    now += 500;
    await forwarder.flush();
    expect(fetchCalls).toHaveLength(2);
    expect(forwarder.getQueueLength()).toBe(1);
    expect(forwarder.getBackoffUntilMs()).toBe(now + 4_000);

    // Retry #2 at +4s -> network error -> backoff 8s, item retries=3
    statusToReturn = 0;
    now += 4_000;
    await forwarder.flush();
    expect(fetchCalls).toHaveLength(3);
    expect(forwarder.getQueueLength()).toBe(1);
    expect(forwarder.getLastError()).toContain('ECONNRESET');
    expect(forwarder.getBackoffUntilMs()).toBe(now + 8_000);

    // Retry #3 at +8s -> 503 -> exceeded MAX_RETRIES (3), item dropped, backoff 16s
    statusToReturn = 503;
    now += 8_000;
    await forwarder.flush();
    expect(fetchCalls).toHaveLength(TELEMETRY_MAX_RETRIES + 1);
    expect(forwarder.getQueueLength()).toBe(0);
    expect(forwarder.getDroppedCount()).toBe(1);
    expect(forwarder.getBackoffUntilMs()).toBe(now + 16_000);

    // Verify exponential backoff caps at 60s across consecutive failures
    forwarder.enqueue(makeServerRecord({ id: 'cap-check' }));
    now += 16_000;
    await forwarder.flush(); // failure #5 -> 32s
    expect(forwarder.getBackoffUntilMs()).toBe(now + 32_000);

    now += 32_000;
    await forwarder.flush(); // failure #6 -> capped at 60s (not 64s)
    expect(forwarder.getBackoffUntilMs()).toBe(now + TELEMETRY_MAX_BACKOFF_MS);

    // Recovery on 202 clears lastError and resets backoff
    statusToReturn = 202;
    now += TELEMETRY_MAX_BACKOFF_MS;
    await forwarder.flush();
    expect(forwarder.getLastError()).toBeNull();
    expect(forwarder.getBackoffUntilMs()).toBe(0);
    expect(forwarder.getQueueLength()).toBe(0);
  });

  it('drops non-retryable 400 immediately without retrying, and applies 30s cooldown on 401/403', async () => {
    let now = 5_000_000;
    let nextStatus = 400;
    const mockFetch = vi.fn(async () => new Response('bad request', { status: nextStatus })) as unknown as typeof fetch;

    const forwarder = trackForwarder(new TelemetryServerLogForwarderService(createStubConfig()));
    forwarder.configureTransportForTest({ fetchFn: mockFetch, nowFn: () => now });

    // 400 -> drop immediately, no backoff cooldown
    forwarder.enqueue(makeServerRecord({ id: 'bad-400' }));
    await forwarder.flush();
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(forwarder.getQueueLength()).toBe(0);
    expect(forwarder.getDroppedCount()).toBe(1);
    expect(forwarder.getLastError()).toContain('HTTP 400');
    expect(forwarder.getBackoffUntilMs()).toBe(0);

    // 401 -> drop batch + 30s cooldown
    nextStatus = 401;
    forwarder.enqueue(makeServerRecord({ id: 'unauth-1' }));
    await forwarder.flush();
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(forwarder.getQueueLength()).toBe(0);
    expect(forwarder.getLastError()).toContain('HTTP 401');
    expect(forwarder.getBackoffUntilMs()).toBe(now + TELEMETRY_AUTH_COOLDOWN_MS);

    // New record during 30s cooldown is queued without calling fetch
    forwarder.enqueue(makeServerRecord({ id: 'after-401' }));
    now += 10_000;
    await forwarder.flush();
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(forwarder.getQueueLength()).toBe(1);

    // After 30s cooldown elapses, flush resumes
    nextStatus = 202;
    now += 20_000;
    await forwarder.flush();
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(forwarder.getQueueLength()).toBe(0);
    expect(forwarder.getLastError()).toBeNull();
  });

  it('evicts oldest entries when queue exceeds MAX_QUEUE_SIZE (1000) and flushes remaining items on onModuleDestroy()', async () => {
    let now = 9_000_000;
    let failFirst = true;
    const deliveredIds: string[] = [];

    const mockFetch = vi.fn(async (_input, init) => {
      if (failFirst) {
        failFirst = false;
        return new Response('unavailable', { status: 503 });
      }
      const parsed = JSON.parse(String(init?.body ?? '{}')) as {
        records: Array<{ id: string }>;
      };
      deliveredIds.push(...parsed.records.map((r) => r.id));
      return new Response('{"ok":true}', { status: 202 });
    }) as unknown as typeof fetch;

    const forwarder = trackForwarder(new TelemetryServerLogForwarderService(createStubConfig()));
    forwarder.configureTransportForTest({ fetchFn: mockFetch, nowFn: () => now });

    // Trigger backoff so subsequent enqueues accumulate in the bounded queue without auto-flushing
    forwarder.enqueue(makeServerRecord({ id: 'seed-0' }));
    await forwarder.flush();
    expect(forwarder.getBackoffUntilMs()).toBe(now + TELEMETRY_BASE_BACKOFF_MS);
    expect(forwarder.getQueueLength()).toBe(1);

    // Enqueue 1,050 more records while in backoff -> queue stays capped at 1,000, oldest 51 evicted
    for (let i = 1; i <= 1_050; i += 1) {
      forwarder.enqueue(makeServerRecord({ id: `rec-${i}` }));
    }
    expect(forwarder.getQueueLength()).toBe(TELEMETRY_MAX_QUEUE_SIZE);
    expect(forwarder.getDroppedCount()).toBe(51);

    // Advance past backoff and call onModuleDestroy() -> drains all 1,000 remaining records
    now += TELEMETRY_BASE_BACKOFF_MS;
    await forwarder.onModuleDestroy();

    expect(forwarder.getQueueLength()).toBe(0);
    expect(deliveredIds).toHaveLength(TELEMETRY_MAX_QUEUE_SIZE);
    expect(deliveredIds[0]).toBe('rec-51');
    expect(deliveredIds[deliveredIds.length - 1]).toBe('rec-1050');
  });
});
