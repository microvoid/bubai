import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import {
  GCP_REPORTED_ERROR_EVENT_TYPE,
  GCP_SPAN_ID_FIELD,
  GCP_TRACE_FIELD,
  GCP_TRACE_SAMPLED_FIELD,
} from '@bubai/telemetry/gcp-schema';
import { REDACTED_JWT_VALUE, REDACTED_VALUE } from '@bubai/telemetry/sanitize';
import { TURN_ID_LOG_FIELD } from '@bubai/telemetry/trace';
import type { Request } from 'express';
import type { AppConfigService } from '../config/app-config.service.js';
import { GcpErrorReporterService } from './gcp-error-reporter.service.js';
import { createPinoHttpOptions, normalizeHttpRoute } from './logging.module.js';
import { RequestContextService } from './request-context.service.js';
import { ServerLoggerService } from './server-logger.service.js';

function createStubConfig(): AppConfigService {
  return {
    logLevel: 'info',
    appVersion: '0.9.0-test',
    gcpProjectId: 'bubai-test-proj',
  } as unknown as AppConfigService;
}

function createCaptureLogger(requestContext: RequestContextService) {
  const logger = new ServerLoggerService(createStubConfig(), requestContext);
  const lines: Array<Record<string, unknown>> = [];
  logger.setDestinationForTest({
    write(chunk: string) {
      const trimmed = chunk.trim();
      if (trimmed) {
        lines.push(JSON.parse(trimmed) as Record<string, unknown>);
      }
    },
  });
  return { logger, lines };
}

describe('logging module', () => {
  it('propagates RequestContextService ALS context across async boundaries and supports patch()', async () => {
    const requestContext = new RequestContextService();
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const spanId = '00f067aa0ba902b7';
    const traceparent = `00-${traceId}-${spanId}-01`;

    const snapshot = await requestContext.run(
      {
        reqId: 'req-abc-123',
        traceparent,
        traceId,
        spanId,
        sampled: true,
        userId: 'user-1',
        orgId: 'org-1',
      },
      async () => {
        await Promise.resolve();
        requestContext.patch({ turnId: 'turn-xyz-789' });
        await new Promise((resolve) => setTimeout(resolve, 1));
        return requestContext.get();
      },
    );

    expect(snapshot).toEqual({
      reqId: 'req-abc-123',
      traceparent,
      traceId,
      spanId,
      sampled: true,
      userId: 'user-1',
      orgId: 'org-1',
      turnId: 'turn-xyz-789',
    });
    expect(requestContext.get()).toBeUndefined();
  });

  it('builds sanitized GcpReportedErrorEvent for 5xx with @type, serviceContext, reportLocation, and bubai.turn_id', () => {
    const requestContext = new RequestContextService();
    const { logger, lines } = createCaptureLogger(requestContext);
    const reporter = new GcpErrorReporterService(createStubConfig(), requestContext, logger);

    const traceId = '11112222333344445555666677778888';
    const spanId = '9999aaaabbbbcccc';
    const err = new Error('Upstream failed with Bearer super-secret-jwt-token-123456');
    err.stack = [
      'Error: Upstream failed with Bearer super-secret-jwt-token-123456',
      '    at dispatchTurn (/Users/alice/Projects/bubai/apps/api/src/modules/agents/turn.ts:42:11)',
      '    at processTicksAndRejections (node:internal/process/task_queues:95:5)',
    ].join('\n');

    const req = {
      method: 'POST',
      originalUrl: '/api/messages?token=secret-tok&sign=sig-999&channel=general',
      headers: {
        'user-agent': 'BubAI-Test/1.0',
        referer: 'https://bubai.app/chat?access_token=ref-secret&tab=1',
        'x-forwarded-for': '203.0.113.10, 10.0.0.1',
      },
      ip: '127.0.0.1',
    } as unknown as Request;

    const event = requestContext.run(
      {
        reqId: 'req-500-1',
        traceparent: `00-${traceId}-${spanId}-01`,
        traceId,
        spanId,
        sampled: true,
        userId: 'user-42',
        orgId: 'org-9',
        turnId: 'turn-err-500',
      },
      () => reporter.reportHttpError(err, req, 500),
    );

    expect(event['@type']).toBe(GCP_REPORTED_ERROR_EVENT_TYPE);
    expect(event.severity).toBe('ERROR');
    expect(event.stream).toBe('server');
    expect(event.serviceContext).toEqual({
      service: 'bubai-api',
      version: '0.9.0-test',
    });
    expect(event[TURN_ID_LOG_FIELD]).toBe('turn-err-500');
    expect(event[GCP_TRACE_FIELD]).toBe(`projects/bubai-test-proj/traces/${traceId}`);
    expect(event[GCP_SPAN_ID_FIELD]).toBe(spanId);
    expect(event[GCP_TRACE_SAMPLED_FIELD]).toBe(true);

    // Sensitive token, URL query params, and local user home paths must be redacted
    expect(event.message).not.toContain('super-secret-jwt-token-123456');
    expect(event.message).not.toContain('/Users/alice/');
    expect(event.context.httpRequest?.url).not.toContain('secret-tok');
    expect(event.context.httpRequest?.url).not.toContain('sig-999');
    expect(event.context.httpRequest?.url).toContain('channel=general');
    expect(event.context.httpRequest?.referrer).not.toContain('ref-secret');
    expect(event.context.httpRequest?.responseStatusCode).toBe(500);

    expect(event.context.reportLocation).toEqual({
      filePath: '~/Projects/bubai/apps/api/src/modules/agents/turn.ts',
      lineNumber: 42,
      functionName: 'dispatchTurn',
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]?.['@type']).toBe(GCP_REPORTED_ERROR_EVENT_TYPE);
    expect(lines[0]?.severity).toBe('ERROR');
  });

  it('emits structured WARNING for logSlowQuery without SQL parameter plaintext', () => {
    const requestContext = new RequestContextService();
    const { logger, lines } = createCaptureLogger(requestContext);

    requestContext.run(
      {
        reqId: 'req-slow-1',
        traceparent: '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01',
        traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        spanId: 'bbbbbbbbbbbbbbbb',
        sampled: true,
        userId: 'user-7',
      },
      () => {
        logger.logSlowQuery({
          sqlOperation: 'SELECT',
          table: 'messages',
          durationMs: 345,
          driver: 'postgres',
        });
      },
    );

    expect(lines).toHaveLength(1);
    const record = lines[0]!;
    expect(record.severity).toBe('WARNING');
    expect(record.stream).toBe('server');
    expect(record.event).toBe('db_slow_query');
    expect(record.sql_operation).toBe('SELECT');
    expect(record.table).toBe('messages');
    expect(record.duration_ms).toBe(345);
    expect(record.driver).toBe('postgres');
    expect(record.req_id).toBe('req-slow-1');
    expect(record).not.toHaveProperty('params');
    expect(record).not.toHaveProperty('query');
    expect(record).not.toHaveProperty('sql');
    expect(JSON.stringify(record)).not.toContain('WHERE');
  });

  it('emits structured agent turn start/finish logs carrying bubai.turn_id and redacts secrets', () => {
    const requestContext = new RequestContextService();
    const { logger, lines } = createCaptureLogger(requestContext);

    requestContext.run(
      {
        reqId: 'req-turn-1',
        traceparent: '00-cccccccccccccccccccccccccccccccc-dddddddddddddddd-01',
        traceId: 'cccccccccccccccccccccccccccccccc',
        spanId: 'dddddddddddddddd',
        sampled: false,
      },
      () => {
        logger.logAgentTurnStarted({
          turnId: 'turn-001',
          cliId: 'cli-mac-1',
          adapterType: 'gateway',
          triggerMode: 'mention',
          botId: 'bot-1',
          channelId: 'ch-1',
        });

        expect(requestContext.get()?.turnId).toBe('turn-001');

        logger.logAgentTurnFinished({
          turnId: 'turn-001',
          status: 'completed',
          durationMs: 1280.4,
          cliId: 'cli-mac-1',
          adapterType: 'gateway',
          botId: 'bot-1',
          channelId: 'ch-1',
        });

        logger.info('Auth check', { token: 'plain-secret-value' });
      },
    );

    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatchObject({
      severity: 'INFO',
      event: 'agent_turn_started',
      [TURN_ID_LOG_FIELD]: 'turn-001',
      cli_id: 'cli-mac-1',
      adapter_type: 'gateway',
      trigger_mode: 'mention',
      bot_id: 'bot-1',
      channel_id: 'ch-1',
    });
    expect(lines[1]).toMatchObject({
      severity: 'INFO',
      event: 'agent_turn_finished',
      [TURN_ID_LOG_FIELD]: 'turn-001',
      status: 'completed',
      duration_ms: 1280,
      cli_id: 'cli-mac-1',
      adapter_type: 'gateway',
      bot_id: 'bot-1',
      channel_id: 'ch-1',
    });
    expect(lines[2]?.token).toBe(REDACTED_VALUE);
    expect(
      ServerLoggerService.extractTurnTelemetryFields({
        errorClass: 'account_or_quota',
        errorCode: 'verification_required',
        failurePhase: 'mid_turn',
        failoverFrom: 'antigravity',
      }),
    ).toEqual({
      errorClass: 'account_or_quota',
      errorCode: 'verification_required',
      failurePhase: 'mid_turn',
      usedFallback: true,
    });
    expect(
      ServerLoggerService.extractTurnTelemetryFields({
        errorClass: 'DROP TABLE; secrets',
        errorCode: 'https://accounts.google.com/secret',
        failurePhase: 'unknown_phase',
        failoverFrom: '   ',
      }),
    ).toEqual({});
  });

  it('normalizes HTTP routes to low-cardinality labels via normalizeHttpRoute', () => {
    expect(
      normalizeHttpRoute(
        '/api/channels/550e8400-e29b-41d4-a716-446655440000/messages?limit=50&token=secret',
      ),
    ).toBe('/api/channels/:id/messages');

    expect(normalizeHttpRoute('/api/users/123456/sessions/789?cursor=abc')).toBe(
      '/api/users/:id/sessions/:id',
    );

    expect(
      normalizeHttpRoute('/api/channels/cm3a8f9k20001abc123def456/pins/usr_01J9XYZ1234567890'),
    ).toBe('/api/channels/:id/pins/:id');

    // Static kebab-case route segments without digits and short version segments stay intact
    expect(normalizeHttpRoute('/api/v1/channel-preferences/')).toBe(
      '/api/v1/channel-preferences',
    );

    // Fallback sanitization scrubs home paths and embedded JWTs
    expect(normalizeHttpRoute('/Users/alice/private/123')).toBe('~/private/:id');
    const fakeJwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c3JfMTIzIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    expect(normalizeHttpRoute(`/api/auth/${fakeJwt}`)).toBe(`/api/auth/${REDACTED_JWT_VALUE}`);

    // Empty / undefined / root paths normalize cleanly
    expect(normalizeHttpRoute(undefined)).toBe('/');
    expect(normalizeHttpRoute('')).toBe('/');
    expect(normalizeHttpRoute('   ')).toBe('/');
    expect(normalizeHttpRoute('/')).toBe('/');
    expect(normalizeHttpRoute('?foo=bar')).toBe('/');
  });

  it('strips response headers in pinoHttp res serializer to reduce log volume and prevent header leaks', () => {
    const requestContext = new RequestContextService();
    const { pinoHttp } = createPinoHttpOptions(createStubConfig(), requestContext);

    const serialized = pinoHttp.serializers.res({
      statusCode: 201,
      headers: {
        'set-cookie': 'better-auth.session_token=secret',
        'content-type': 'application/json',
        'x-internal-debug': 'noisy-header',
      },
    } as unknown as { statusCode?: number });

    expect(serialized).toEqual({ statusCode: 201 });
    expect(serialized).not.toHaveProperty('headers');
  });

  it('emits standardized HTTP performance query fields from pinoHttp customProps', () => {
    const requestContext = new RequestContextService();
    const { pinoHttp } = createPinoHttpOptions(createStubConfig(), requestContext);
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const spanId = '00f067aa0ba902b7';

    const props200 = requestContext.run(
      {
        reqId: 'req-http-200',
        traceparent: `00-${traceId}-${spanId}-01`,
        traceId,
        spanId,
        sampled: true,
        userId: 'user-10',
        orgId: 'org-2',
        turnId: 'turn-http-1',
      },
      () =>
        pinoHttp.customProps(
          {
            method: 'post',
            url: '/api/channels/550e8400-e29b-41d4-a716-446655440000/messages?token=secret',
          } as IncomingMessage,
          { statusCode: 201 } as ServerResponse,
        ),
    );

    expect(props200).toMatchObject({
      stream: 'server',
      event: 'http_request',
      http_method: 'POST',
      http_route: '/api/channels/:id/messages',
      status_code: 201,
      status_class: '2xx',
      req_id: 'req-http-200',
      user_id: 'user-10',
      org_id: 'org-2',
      [TURN_ID_LOG_FIELD]: 'turn-http-1',
      [GCP_TRACE_FIELD]: `projects/bubai-test-proj/traces/${traceId}`,
      [GCP_SPAN_ID_FIELD]: spanId,
      [GCP_TRACE_SAMPLED_FIELD]: true,
    });

    const props503 = pinoHttp.customProps(
      {
        method: 'GET',
        url: '/api/messages/98765',
      } as IncomingMessage,
      { statusCode: 503 } as ServerResponse,
    );
    expect(props503).toMatchObject({
      event: 'http_request',
      http_method: 'GET',
      http_route: '/api/messages/:id',
      status_code: 503,
      status_class: '5xx',
    });

    const propsMissing = pinoHttp.customProps(
      {} as IncomingMessage,
      {} as ServerResponse,
    );
    expect(propsMissing).toMatchObject({
      event: 'http_request',
      http_method: undefined,
      http_route: '/',
      status_code: undefined,
      status_class: undefined,
    });
  });
});
