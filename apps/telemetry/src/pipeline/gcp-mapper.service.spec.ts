import { describe, expect, it } from 'vitest';
import { GCP_REPORTED_ERROR_EVENT_TYPE, GCP_TRACE_FIELD } from '@bubai/telemetry';
import { TelemetryConfigService } from '../config/telemetry-config.service.js';
import { GcpApiSink, toCloudLoggingApiEntry } from '../sinks/gcp-api.sink.js';
import { GcpMapperService } from './gcp-mapper.service.js';

describe('GcpMapperService & GcpApiSink', () => {
  it('maps symbolicated Sentry event to Cloud Error Reporting ReportedErrorEvent', () => {
    const config = new TelemetryConfigService({
      GCP_PROJECT_ID: 'bubai-prod-123',
    });
    const mapper = new GcpMapperService(config);

    const record = mapper.mapSentryEventToGcp(
      {
        event_id: '9ec79c33ec9942ab8353589fcb2e04dc',
        platform: 'javascript',
        release: 'bubai-desktop@0.1.17',
        level: 'error',
        user: { id: 'usr_01JXYZ' },
        tags: { bridge_state: 'running' },
        extra: { turn_id: 'turn_01JABC', request_id: 'req_01JDEF' },
        exception: {
          values: [
            {
              type: 'TypeError',
              value: "Cannot read properties of undefined (reading 'id')",
              stacktrace: {
                frames: [
                  {
                    filename: 'src/App.tsx',
                    function: 'render',
                    lineno: 20,
                    colno: 5,
                    in_app: true,
                  },
                  {
                    filename: 'src/features/chat/Composer.tsx',
                    function: 'handleSend',
                    lineno: 142,
                    colno: 18,
                    in_app: true,
                  },
                ],
              },
            },
          ],
        },
      },
      {
        projectId: 3,
        symbolicated: true,
        traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      },
    );

    expect(record.severity).toBe('ERROR');
    expect(record.stream).toBe('client_error');
    expect(record['@type']).toBe(GCP_REPORTED_ERROR_EVENT_TYPE);
    expect(record.serviceContext).toEqual({
      service: 'bubai-desktop',
      version: '0.1.17',
    });
    expect(record.context.user).toBe('usr_01JXYZ');
    expect(record.context.reportLocation).toEqual({
      filePath: 'src/features/chat/Composer.tsx',
      lineNumber: 142,
      functionName: 'handleSend',
    });
    expect(record.message).toContain(
      'at handleSend (src/features/chat/Composer.tsx:142:18)',
    );
    expect(record[GCP_TRACE_FIELD]).toBe(
      'projects/bubai-prod-123/traces/4bf92f3577b34da6a3ce929d0e0e4736',
    );
    expect(record['bubai.turn_id']).toBe('turn_01JABC');
    expect(record.req_id).toBe('req_01JDEF');
    expect(record.sentry?.symbolicated).toBe(true);

    // Verify Cloud Logging API v2 entry conversion preserves @type, serviceContext, message, context
    const apiEntry = toCloudLoggingApiEntry(record);
    expect(apiEntry.severity).toBe('ERROR');
    expect(apiEntry.trace).toBe('projects/bubai-prod-123/traces/4bf92f3577b34da6a3ce929d0e0e4736');
    expect(apiEntry.labels).toEqual({
      stream: 'client_error',
      service: 'bubai-desktop',
    });
    expect(apiEntry.jsonPayload['@type']).toBe(GCP_REPORTED_ERROR_EVENT_TYPE);
    expect(apiEntry.jsonPayload.serviceContext).toEqual({
      service: 'bubai-desktop',
      version: '0.1.17',
    });
    expect(apiEntry.jsonPayload.context).toEqual(record.context);
  });

  it('batches and writes entries to Cloud Logging REST API via GcpApiSink', async () => {
    const config = new TelemetryConfigService({
      TELEMETRY_SINK: 'gcp-api',
      GCP_PROJECT_ID: 'bubai-preview',
      GCP_LOG_NAME: 'bubai-telemetry',
    });

    const requests: Array<{ url: string; body: Record<string, unknown>; auth: string | null }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      requests.push({
        url: String(input),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        auth: headers.get('authorization'),
      });
      return new Response('{}', { status: 200 });
    };

    const sink = new GcpApiSink(config, {
      fetchFn: mockFetch,
      tokenProvider: async () => 'fake-access-token',
      flushIntervalMs: 0,
      maxBatchSize: 10,
    });

    const mapper = new GcpMapperService(config);
    sink.write(
      mapper.mapPosthogEventToGcp({
        event: 'message_sent',
        distinct_id: 'usr_1',
        properties: {
          $lib: 'bubai-web',
          $groups: { organization: 'org_1' },
          turn_id: 'turn_1',
        },
      }),
    );

    await sink.onModuleDestroy();

    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe('https://logging.googleapis.com/v2/entries:write');
    expect(requests[0]?.auth).toBe('Bearer fake-access-token');
    expect(requests[0]?.body.logName).toBe('projects/bubai-preview/logs/bubai-telemetry');
    expect(requests[0]?.body.resource).toEqual({
      type: 'global',
      labels: { project_id: 'bubai-preview' },
    });
    const entries = requests[0]?.body.entries as Array<Record<string, unknown>>;
    expect(entries).toHaveLength(1);
    expect(entries[0]?.labels).toEqual({ stream: 'posthog_event', service: 'bubai-web' });
    expect(sink.getHealth().healthy).toBe(true);
  });
});
