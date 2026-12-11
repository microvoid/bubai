import 'reflect-metadata';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  GCP_REPORTED_ERROR_EVENT_TYPE,
  type GcpTelemetryLogRecord,
  REDACTED_VALUE,
} from '@bubai/telemetry';
import { AppModule } from './app.module.js';
import {
  TELEMETRY_ENV_OVERRIDES,
  TelemetryConfigService,
} from './config/telemetry-config.service.js';
import { configureTelemetryApp } from './http/setup-telemetry-app.js';
import { BudgetGuardService } from './pipeline/budget-guard.service.js';
import { TELEMETRY_SINK, type TelemetrySink } from './sinks/sink.interface.js';
import { R2ArtifactService } from './storage/r2-artifact.service.js';

class MemoryTestSink implements TelemetrySink {
  readonly name = 'gcp-api' as const;
  readonly records: GcpTelemetryLogRecord[] = [];

  write(entry: GcpTelemetryLogRecord): void {
    this.records.push(entry);
  }

  async flush(): Promise<void> {}

  getHealth() {
    return { name: this.name, healthy: true };
  }

  clear(): void {
    this.records.length = 0;
  }
}

const VALID_SOURCEMAP = JSON.stringify({
  version: 3,
  file: 'app-deadbeef.js',
  sources: ['../../src/demo/TriggerCrash.ts'],
  names: ['triggerIntentionalCrash'],
  mappings: 'UA6IkBA',
});

describe('Telemetry Gateway HTTP integration', () => {
  let app: NestExpressApplication;
  let sink: MemoryTestSink;
  let storage: R2ArtifactService;
  let budgetGuard: BudgetGuardService;
  let demoDir: string;

  beforeAll(async () => {
    demoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bubai-telemetry-demo-'));
    await fs.writeFile(path.join(demoDir, 'index.html'), '<html><body>Preview Demo</body></html>');
    await fs.mkdir(path.join(demoDir, 'assets'), { recursive: true });
    await fs.writeFile(path.join(demoDir, 'assets', 'app-deadbeef.js'), 'console.log(1);');
    await fs.writeFile(path.join(demoDir, 'assets', 'app-deadbeef.js.map'), VALID_SOURCEMAP);

    sink = new MemoryTestSink();

    const envOverrides: Record<string, string> = {
      NODE_ENV: 'test',
      TELEMETRY_ENV: 'preview',
      TELEMETRY_SINK: 'gcp-api',
      TELEMETRY_STORAGE_MODE: 'memory',
      GCP_PROJECT_ID: 'bubai-test-project',
      TELEMETRY_SENTRY_KEY_WEB: 'web_key_123',
      TELEMETRY_SENTRY_KEY_MOBILE: 'mob_key_123',
      TELEMETRY_SENTRY_KEY_DESKTOP: 'desk_key_123',
      TELEMETRY_SENTRY_KEY_CLI: 'cli_key_123',
      TELEMETRY_POSTHOG_API_KEYS: 'phc_bubai_test',
      TELEMETRY_CI_TOKEN: 'ci_secret_token',
      TELEMETRY_DIAGNOSTICS_TOKEN: 'diag_secret_token',
      TELEMETRY_RATE_LIMIT_PER_MIN: '5',
      TELEMETRY_DAILY_BYTE_BUDGET: '2000',
      TELEMETRY_CORS_ORIGINS: 'https://bubai.app,http://127.0.0.1:4100',
      TELEMETRY_PREVIEW_DEMO_DIR: demoDir,
    };

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(TelemetryConfigService)
      .useValue(new TelemetryConfigService(envOverrides))
      .overrideProvider(TELEMETRY_SINK)
      .useValue(sink)
      .overrideProvider(TELEMETRY_ENV_OVERRIDES)
      .useValue(envOverrides)
      .compile();

    app = moduleRef.createNestApplication<NestExpressApplication>({
      bodyParser: false,
      logger: false,
    });
    configureTelemetryApp(app);
    await app.init();

    storage = app.get(R2ArtifactService);
    budgetGuard = app.get(BudgetGuardService);
  });

  beforeEach(() => {
    sink.clear();
    storage.clearMemoryStore();
    budgetGuard.resetForTests();
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
    if (demoDir) {
      await fs.rm(demoDir, { recursive: true, force: true });
    }
  });

  it('GET /healthz returns structured gateway health and metrics', async () => {
    const res = await request(app.getHttpServer()).get('/healthz').expect(200);
    expect(res.body).toMatchObject({
      ok: true,
      service: 'bubai-telemetry',
      sink: 'gcp-api',
      sinkHealthy: true,
      storage: 'memory',
      dailyBytesUsed: 0,
      dailyByteBudget: 2000,
      circuitOpen: false,
      droppedEventsCount: 0,
    });
    expect(typeof res.body.uptimeSec).toBe('number');
  });

  it('handles CORS OPTIONS preflight with 204 and exposes allowed headers', async () => {
    const res = await request(app.getHttpServer())
      .options('/api/1/envelope/')
      .set('Origin', 'https://bubai.app')
      .expect(204);
    expect(res.headers['access-control-allow-origin']).toBe('https://bubai.app');
    expect(res.headers['access-control-allow-headers']).toContain('X-Sentry-Auth');
    expect(res.headers['access-control-allow-headers']).toContain('traceparent');
    expect(res.headers['access-control-allow-headers']).toContain('X-Diagnostics-Key');
  });

  it('serves preview demo HTML/JS but strictly blocks .map files with 404', async () => {
    await request(app.getHttpServer()).get('/demo/').expect(200);
    await request(app.getHttpServer()).get('/demo/assets/app-deadbeef.js').expect(200);
    await request(app.getHttpServer()).get('/demo/assets/app-deadbeef.js.map').expect(404);
  });

  it('uploads sourcemaps via /v1/sourcemaps, symbolicates gzip Sentry envelopes, sanitizes secrets, and drops noise items', async () => {
    // Reject unauthorized CI token & path traversal
    await request(app.getHttpServer())
      .post('/v1/sourcemaps')
      .set('Authorization', 'Bearer wrong')
      .send({ release: 'bubai-web@1.0.0', filename: 'assets/app.js.map', map: VALID_SOURCEMAP })
      .expect(401);

    await request(app.getHttpServer())
      .post('/v1/sourcemaps')
      .set('Authorization', 'Bearer ci_secret_token')
      .set('Content-Type', 'application/json')
      .send(
        JSON.stringify({
          release: 'bubai-web@1.0.0',
          filename: '../escape.js.map',
          map: VALID_SOURCEMAP,
        }),
      )
      .expect(400);

    // Upload valid sourcemap via headers + raw body
    const smRes = await request(app.getHttpServer())
      .post('/v1/sourcemaps')
      .set('Authorization', 'Bearer ci_secret_token')
      .set('X-Telemetry-Release', 'bubai-web@1.0.0')
      .set('X-Telemetry-Filename', 'assets/app-deadbeef.js.map')
      .set('Content-Type', 'application/json')
      .send(VALID_SOURCEMAP)
      .expect(201);
    expect(smRes.body.ok).toBe(true);
    expect(smRes.body.key).toContain('sourcemaps/bubai-web@1.0.0/assets/app-deadbeef.js.map');

    // Invalid Sentry key or projectId returns 401
    await request(app.getHttpServer())
      .post('/api/1/envelope/?sentry_key=wrong')
      .send('{}\n')
      .expect(401);
    await request(app.getHttpServer())
      .post('/api/9/envelope/?sentry_key=web_key_123')
      .send('{}\n')
      .expect(401);

    // Send gzipped Sentry envelope containing 1 real error (with sensitive data + minified stack) + 1 noise transaction
    const eventJson = JSON.stringify({
      event_id: 'aaaa1111bbbb2222cccc3333dddd4444',
      platform: 'javascript',
      release: 'bubai-web@1.0.0',
      level: 'error',
      request: {
        url: 'https://bubai.app/chat?token=leak_me&room=general',
        headers: { Authorization: 'Bearer super_secret_jwt', Cookie: 'sid=abc' },
      },
      extra: {
        message_content: 'private user chat body',
        localPath: '/Users/bytedance/secret/file.ts',
        turn_id: 'turn_e2e_1',
      },
      exception: {
        values: [
          {
            type: 'Error',
            value: 'Intentional boom with Bearer leak_tok',
            stacktrace: {
              frames: [
                {
                  filename: 'http://127.0.0.1:4100/demo/assets/app-deadbeef.js',
                  abs_path: 'http://127.0.0.1:4100/demo/assets/app-deadbeef.js',
                  function: 'minifiedFn',
                  lineno: 1,
                  colno: 11,
                  in_app: true,
                },
              ],
            },
          },
        ],
      },
    });
    const envelopeBuf = Buffer.from(
      [
        JSON.stringify({ event_id: 'aaaa1111bbbb2222cccc3333dddd4444' }),
        JSON.stringify({ type: 'transaction' }),
        JSON.stringify({ type: 'transaction', transaction: '/home' }),
        JSON.stringify({ type: 'replay_event' }),
        JSON.stringify({ segment_id: 1 }),
        JSON.stringify({ type: 'event', length: Buffer.byteLength(eventJson, 'utf8') }),
        eventJson,
      ].join('\n'),
      'utf8',
    );
    const gzipped = zlib.gzipSync(envelopeBuf);

    const envRes = await request(app.getHttpServer())
      .post('/api/1/envelope/')
      .set('X-Sentry-Auth', 'Sentry sentry_version=7, sentry_key=web_key_123')
      .set('Content-Encoding', 'gzip')
      .set('Content-Type', 'application/x-sentry-envelope')
      .set('traceparent', '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01')
      .send(gzipped)
      .expect(200);

    expect(envRes.body).toEqual({ id: 'aaaa1111bbbb2222cccc3333dddd4444' });
    expect(sink.records).toHaveLength(1);

    const written = sink.records[0]!;
    expect(written.stream).toBe('client_error');
    if (written.stream === 'client_error') {
      expect(written['@type']).toBe(GCP_REPORTED_ERROR_EVENT_TYPE);
      expect(written.serviceContext).toEqual({ service: 'bubai-web', version: '1.0.0' });
      expect(written.context.reportLocation).toEqual({
        filePath: 'src/demo/TriggerCrash.ts',
        lineNumber: 142,
        functionName: 'triggerIntentionalCrash',
      });
      expect(written.message).toContain(
        'at triggerIntentionalCrash (src/demo/TriggerCrash.ts:142:19)',
      );
      expect(written.sentry?.symbolicated).toBe(true);
      expect(written['bubai.turn_id']).toBe('turn_e2e_1');

      const serialized = JSON.stringify(written);
      expect(serialized).not.toContain('leak_me');
      expect(serialized).not.toContain('super_secret_jwt');
      expect(serialized).not.toContain('private user chat body');
      expect(serialized).not.toContain('/Users/bytedance');
      expect(serialized).not.toContain('leak_tok');
      expect(written.sentry?.extra?.message_content).toBe(REDACTED_VALUE);
    }

    // Compatible without trailing slash and legacy /store/
    await request(app.getHttpServer())
      .post('/api/1/envelope?sentry_key=web_key_123')
      .set('Content-Type', 'text/plain')
      .send(`${JSON.stringify({ event_id: 'noise1' })}\n${JSON.stringify({ type: 'session' })}\n{"sid":"1"}`)
      .expect(200);
    // Noise-only envelope produces 0 additional sink records
    expect(sink.records).toHaveLength(1);

    await request(app.getHttpServer())
      .post('/api/1/store/?sentry_key=web_key_123')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ message: 'legacy store error', platform: 'javascript' }))
      .expect(200);
    expect(sink.records).toHaveLength(2);
  });

  it('handles all PostHog ingest routes, static /decide & /flags & /s fallbacks, and gzip-js payloads', async () => {
    const decideRes = await request(app.getHttpServer())
      .post('/decide/?v=3')
      .send('{}')
      .expect(200);
    expect(decideRes.body).toEqual({
      config: { enable_collect_everything: false },
      featureFlags: {},
      sessionRecording: false,
      autocaptureExceptions: false,
      surveys: false,
      heatmaps: false,
    });

    await request(app.getHttpServer()).post('/flags/').send('{}').expect(200);
    await request(app.getHttpServer()).post('/s/').send('{}').expect(200, { status: 1 });
    expect(sink.records).toHaveLength(0);

    // Unauthorized PostHog key -> 401
    await request(app.getHttpServer())
      .post('/e/')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ api_key: 'bad', event: 'app_opened', distinct_id: 'u1' }))
      .expect(401);

    // Valid gzip-js batch via /e/ with both real business event and blocked $autocapture
    const gzipJsBody = zlib.gzipSync(
      Buffer.from(
        JSON.stringify([
          {
            event: 'message_sent',
            distinct_id: 'usr_99',
            properties: {
              token: 'phc_bubai_test',
              $lib: 'bubai-web',
              $current_url: 'https://bubai.app/c/1?token=secret&x=1',
              prompt: 'must be redacted',
              has_attachments: false,
              attachment_count: 0,
              mentions_agent: true,
            },
          },
          {
            event: '$autocapture',
            distinct_id: 'usr_99',
            properties: { token: 'phc_bubai_test' },
          },
        ]),
        'utf8',
      ),
    );

    await request(app.getHttpServer())
      .post('/e/?compression=gzip-js')
      .set('Content-Type', 'text/plain')
      .send(gzipJsBody)
      .expect(200, { status: 1 });

    expect(sink.records).toHaveLength(1);
    const ev = sink.records[0]!;
    expect(ev.stream).toBe('posthog_event');
    if (ev.stream === 'posthog_event') {
      expect(ev.event).toBe('message_sent');
      expect(ev.properties.$current_url).toBe('https://bubai.app/c/1?x=1');
      expect(ev.properties.prompt).toBe(REDACTED_VALUE);
      expect(ev.properties.token).toBeUndefined();
    }

    // Verify /i/v0/e/, /batch/, /capture/ routes all work
    for (const route of ['/i/v0/e/', '/batch/', '/capture']) {
      await request(app.getHttpServer())
        .post(route)
        .set('Content-Type', 'application/json')
        .send(
          JSON.stringify({
            api_key: 'phc_bubai_test',
            batch: [{ event: 'app_opened', distinct_id: 'usr_1', properties: { is_authenticated: true } }],
          }),
        )
        .expect(200, { status: 1 });
    }
    expect(sink.records).toHaveLength(4);
  });

  it('handles PostHog Capture V1 /i/v1/analytics/events with Bearer auth and gzipped batch', async () => {
    const captureV1Body = zlib.gzipSync(
      Buffer.from(
        JSON.stringify({
          created_at: '2026-12-08T00:00:00.000Z',
          batch: [
            {
              uuid: '11111111-2222-3333-4444-555555555555',
              event: 'cli_turn_completed',
              distinct_id: 'cli_usr_1',
              timestamp: '2026-12-08T00:00:00.000Z',
              properties: {
                $lib: 'bubai-cli',
                'bubai.turn_id': 'turn_capture_v1_1',
                exit_code: 0,
              },
            },
            {
              uuid: '66666666-7777-8888-9999-aaaaaaaaaaaa',
              event: 'cli_command_run',
              distinct_id: 'cli_usr_1',
              properties: {
                $lib: 'bubai-cli',
              },
            },
          ],
        }),
        'utf8',
      ),
    );

    // Missing Bearer token -> 401
    await request(app.getHttpServer())
      .post('/i/v1/analytics/events')
      .set('Content-Encoding', 'gzip')
      .set('Content-Type', 'application/json')
      .serialize((buf: Buffer) => buf as unknown as string)
      .send(captureV1Body)
      .expect(401);

    // Invalid Bearer token -> 401
    await request(app.getHttpServer())
      .post('/i/v1/analytics/events')
      .set('Authorization', 'Bearer phc_wrong_key')
      .set('Content-Encoding', 'gzip')
      .set('Content-Type', 'application/json')
      .serialize((buf: Buffer) => buf as unknown as string)
      .send(captureV1Body)
      .expect(401);

    expect(sink.records).toHaveLength(0);

    // Valid Bearer token + gzipped batch -> 200 { results: { ... } }
    const res = await request(app.getHttpServer())
      .post('/i/v1/analytics/events')
      .set('Authorization', 'Bearer phc_bubai_test')
      .set('Content-Encoding', 'gzip')
      .set('Content-Type', 'application/json')
      .serialize((buf: Buffer) => buf as unknown as string)
      .send(captureV1Body)
      .expect(200);

    expect(res.body).toEqual({
      results: {
        '11111111-2222-3333-4444-555555555555': { result: 'ok' },
        '66666666-7777-8888-9999-aaaaaaaaaaaa': { result: 'ok' },
      },
    });

    expect(sink.records).toHaveLength(2);
    const first = sink.records[0]!;
    expect(first.stream).toBe('posthog_event');
    if (first.stream === 'posthog_event') {
      expect(first.event).toBe('cli_turn_completed');
      expect(first.uuid).toBe('11111111-2222-3333-4444-555555555555');
      expect(first['bubai.turn_id']).toBe('turn_capture_v1_1');
      expect(first.properties.$lib).toBe('bubai-cli');
    }
  });

  it('handles /v1/diagnostics upload to R2 + diagnostic_index sink record + auth check', async () => {
    await request(app.getHttpServer())
      .post('/v1/diagnostics')
      .set('X-Diagnostics-Key', 'wrong')
      .send('{"logs":[]}')
      .expect(401);

    const res = await request(app.getHttpServer())
      .post('/v1/diagnostics')
      .set('X-Diagnostics-Key', 'diag_secret_token')
      .set('Content-Type', 'application/json')
      .send(
        JSON.stringify({
          app: 'desktop',
          release: 'bubai-desktop@0.1.17',
          authorization: 'Bearer secret_diag_token',
          logs: ['[info] opened /Users/bytedance/.bubai/logs/desktop.log'],
        }),
      )
      .expect(201);

    expect(res.body.ok).toBe(true);
    expect(res.body.ticketId).toMatch(/^[A-Z0-9]{6}$/);
    expect(res.body.key).toContain(`diagnostics/`);
    expect(res.body.uploadedBytes).toBeGreaterThan(0);

    // Verify stored diagnostic blob in R2 is sanitized
    const storedBuf = await storage.getObjectByKey(res.body.key);
    expect(storedBuf).not.toBeNull();
    const storedText = zlib.gunzipSync(storedBuf!).toString('utf8');
    expect(storedText).not.toContain('secret_diag_token');
    expect(storedText).not.toContain('/Users/bytedance');

    // Verify diagnostic_index record written to sink
    expect(sink.records).toHaveLength(1);
    expect(sink.records[0]?.stream).toBe('diagnostic_index');

    // Verify default NestJS CORS config allows https://tauri.localhost & exposes both X-Telemetry-* and legacy X-Bubai-* headers
    const defaultCfg = new TelemetryConfigService({ NODE_ENV: 'production', TELEMETRY_ENV: 'production' });
    expect(defaultCfg.isOriginAllowed('https://tauri.localhost')).toBe(true);
    expect(defaultCfg.isOriginAllowed('http://tauri.localhost')).toBe(true);
    expect(defaultCfg.isOriginAllowed('tauri://localhost')).toBe(true);

    const corsRes = await request(app.getHttpServer())
      .options('/v1/diagnostics')
      .set('Origin', 'https://bubai.app')
      .expect(204);
    expect(corsRes.headers['access-control-allow-origin']).toBe('https://bubai.app');
    expect(String(corsRes.headers['access-control-allow-headers'])).toContain('X-Telemetry-App');
    expect(String(corsRes.headers['access-control-allow-headers'])).toContain('X-Bubai-App');
    expect(String(corsRes.headers['access-control-allow-headers'])).toContain('X-Bubai-Diagnostics-Token');

    // Verify X-Telemetry-* prioritized and legacy X-Bubai-* fallback both populate diagnostic_index metadata
    await request(app.getHttpServer())
      .post('/v1/diagnostics')
      .set('Authorization', 'Bearer diag_secret_token')
      .set('Content-Type', 'text/plain')
      .set('X-Telemetry-App', 'desktop')
      .set('X-Telemetry-Release', 'bubai-desktop@0.1.20')
      .set('X-Telemetry-Platform', 'macos')
      .set('X-Bubai-App', 'cli')
      .send('desktop log')
      .expect(201);
    const telemetryHeaderRec = sink.records.at(-1);
    expect(telemetryHeaderRec?.stream).toBe('diagnostic_index');
    if (telemetryHeaderRec?.stream === 'diagnostic_index') {
      expect(telemetryHeaderRec.app).toBe('desktop');
      expect(telemetryHeaderRec.release).toBe('bubai-desktop@0.1.20');
      expect(telemetryHeaderRec.platform).toBe('macos');
    }

    await request(app.getHttpServer())
      .post('/v1/diagnostics')
      .set('X-Bubai-Diagnostics-Token', 'diag_secret_token')
      .set('Content-Type', 'text/plain')
      .set('X-Bubai-App', 'cli')
      .set('X-Bubai-Release', 'bubai-cli@0.1.29')
      .set('X-Bubai-Platform', 'darwin')
      .send('legacy cli log')
      .expect(201);
    const legacyHeaderRec = sink.records.at(-1);
    expect(legacyHeaderRec?.stream).toBe('diagnostic_index');
    if (legacyHeaderRec?.stream === 'diagnostic_index') {
      expect(legacyHeaderRec.app).toBe('cli');
      expect(legacyHeaderRec.release).toBe('bubai-cli@0.1.29');
      expect(legacyHeaderRec.platform).toBe('darwin');
    }
  });

  it('enforces 413 payload limits (including gzip zip-bomb), 429 rate limits, and soft circuit breaker', async () => {
    // 1) > 256 KB uncompressed payload rejected with 413
    const big = Buffer.alloc(300 * 1024, 'x');
    await request(app.getHttpServer())
      .post('/e/')
      .set('Content-Type', 'application/json')
      .send(big)
      .expect(413);

    // 2) Zip-bomb: small compressed gzip that expands to > 256 KB rejected with 413
    const bomb = zlib.gzipSync(Buffer.alloc(400 * 1024, 'A'));
    expect(bomb.byteLength).toBeLessThan(10 * 1024);
    await request(app.getHttpServer())
      .post('/api/1/envelope/?sentry_key=web_key_123')
      .set('Content-Encoding', 'gzip')
      .set('Content-Type', 'application/x-sentry-envelope')
      .send(bomb)
      .expect(413);

    // 3) Soft circuit breaker: push dailyBytesUsed over 2000 B using PostHog events (with different IPs to avoid rate limit)
    for (let i = 0; i < 4; i += 1) {
      await request(app.getHttpServer())
        .post('/e/')
        .set('X-Forwarded-For', `10.0.0.${i + 1}`)
        .set('Content-Type', 'application/json')
        .send(
          JSON.stringify({
            api_key: 'phc_bubai_test',
            event: 'message_sent',
            distinct_id: `u_${i}`,
            properties: { pad: 'p'.repeat(700) },
          }),
        )
        .expect(200);
    }

    const healthAfterTrip = await request(app.getHttpServer()).get('/healthz').expect(200);
    expect(healthAfterTrip.body.circuitOpen).toBe(true);
    expect(healthAfterTrip.body.droppedEventsCount).toBeGreaterThanOrEqual(1);

    const recordsBeforeError = sink.records.length;
    // Another PostHog event must be dropped
    await request(app.getHttpServer())
      .post('/e/')
      .set('X-Forwarded-For', '10.0.0.99')
      .set('Content-Type', 'application/json')
      .send(
        JSON.stringify({
          api_key: 'phc_bubai_test',
          event: 'app_opened',
          distinct_id: 'u_dropped',
          properties: { is_authenticated: true },
        }),
      )
      .expect(200);
    expect(sink.records.length).toBe(recordsBeforeError);

    // Sentry client_error MUST still be accepted even while circuitOpen === true!
    await request(app.getHttpServer())
      .post('/api/1/store/?sentry_key=web_key_123')
      .set('X-Forwarded-For', '10.0.0.100')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ message: 'critical error while circuit open', platform: 'javascript' }))
      .expect(200);
    expect(sink.records.length).toBe(recordsBeforeError + 1);
    expect(sink.records.at(-1)?.stream).toBe('client_error');

    // 4) Rate limit (limit=5/min per IP + scope) triggers 429 on 6th request
    for (let i = 0; i < 5; i += 1) {
      await request(app.getHttpServer())
        .post('/api/2/store/?sentry_key=mob_key_123')
        .set('X-Forwarded-For', '203.0.113.7')
        .set('Content-Type', 'application/json')
        .send(JSON.stringify({ message: `err ${i}` }))
        .expect(200);
    }
    await request(app.getHttpServer())
      .post('/api/2/store/?sentry_key=mob_key_123')
      .set('X-Forwarded-For', '203.0.113.7')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ message: 'err 6 should 429' }))
      .expect(429);
  });
});
