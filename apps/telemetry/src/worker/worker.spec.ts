import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  base64Decode,
  base64Encode,
  createGcpWifAccessToken,
  gzipCompress,
  invalidateGcpTokenCache,
  normalizePrivateKeyPem,
  normalizeWifAudiences,
  toArrayBuffer,
  utf8Decode,
  utf8Encode,
} from './crypto-utils.js';
import { CLOUD_LOGGING_WRITE_URL, hasGcpWifConfig } from './gcp-logging.js';
import { createTelemetryWorker } from './index.js';
import { STATIC_DECIDE_RESPONSE } from './posthog-decoder.js';
import {
  INGEST_MAX_BODY_BYTES,
  type R2BucketLike,
  type R2ObjectLike,
  type R2PutOptions,
  type TelemetryWorkerEnv,
} from './types.js';

interface StoredR2Entry {
  bytes: Uint8Array;
  options?: R2PutOptions;
}

class InMemoryR2Bucket implements R2BucketLike {
  readonly store = new Map<string, StoredR2Entry>();
  getCalls = 0;
  putCalls = 0;

  async get(key: string): Promise<R2ObjectLike | null> {
    this.getCalls += 1;
    const entry = this.store.get(key);
    if (!entry) return null;
    const bytes = entry.bytes;
    return {
      size: bytes.byteLength,
      body: bytes,
      async text() {
        return utf8Decode(bytes);
      },
      async arrayBuffer() {
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        return copy.buffer;
      },
    };
  }

  async put(
    key: string,
    value: ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView | string | null,
    options?: R2PutOptions,
  ): Promise<R2ObjectLike | null> {
    this.putCalls += 1;
    let bytes: Uint8Array;
    if (value === null) {
      bytes = new Uint8Array(0);
    } else if (typeof value === 'string') {
      bytes = utf8Encode(value);
    } else if (value instanceof ArrayBuffer) {
      bytes = new Uint8Array(value.slice(0));
    } else if (ArrayBuffer.isView(value)) {
      bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
    } else {
      const reader = value.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { done, value: chunk } = await reader.read();
        if (done) break;
        if (chunk) {
          chunks.push(chunk);
          total += chunk.byteLength;
        }
      }
      bytes = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        bytes.set(c, offset);
        offset += c.byteLength;
      }
    }

    this.store.set(key, { bytes, options });
    return {
      size: bytes.byteLength,
      body: bytes,
      async text() {
        return utf8Decode(bytes);
      },
      async arrayBuffer() {
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        return copy.buffer;
      },
    };
  }

  async head(key: string): Promise<R2ObjectLike | null> {
    const entry = this.store.get(key);
    if (!entry) return null;
    const bytes = entry.bytes;
    return {
      size: bytes.byteLength,
      body: null,
      async text() {
        return '';
      },
      async arrayBuffer() {
        return new ArrayBuffer(0);
      },
    };
  }
}

function makeBaseEnv(overrides?: Partial<TelemetryWorkerEnv>): TelemetryWorkerEnv {
  return {
    TELEMETRY_ENV: 'test',
    TELEMETRY_SINK: 'gcp-api',
    GCP_PROJECT_ID: 'bubai-test-proj',
    GCP_LOG_NAME: 'bubai-telemetry',
    GCP_ACCESS_TOKEN: 'ya29.test-static-token',
    SENTRY_WEB_KEY: 'web-secret-key',
    SENTRY_MOBILE_KEY: 'mobile-secret-key',
    SENTRY_DESKTOP_KEY: 'desktop-secret-key',
    SENTRY_CLI_KEY: 'cli-secret-key',
    POSTHOG_API_KEYS: 'phc_web_key,phc_cli_key',
    TELEMETRY_CI_TOKEN: 'ci-sourcemap-token',
    TELEMETRY_DIAGNOSTICS_TOKEN: 'diag-upload-token',
    R2_PREFIX: 'bubai/telemetry',
    CORS_ORIGINS: 'https://bubai.app,tauri://localhost',
    TELEMETRY_DAILY_BYTE_BUDGET: '10485760',
    TELEMETRY_RATE_LIMIT_PER_MIN: '120',
    SOURCEMAP_MAX_PARSE_BYTES: '16777216',
    ...overrides,
  };
}

function buildSentryEnvelope(event: Record<string, unknown>, extraItems?: string[]): string {
  const header = JSON.stringify({
    event_id: event.event_id ?? 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
    sent_at: '2026-12-08T10:00:00.000Z',
  });
  const payload = JSON.stringify(event);
  const itemHeader = JSON.stringify({ type: 'event', length: utf8Encode(payload).byteLength });
  const lines = [header, itemHeader, payload];
  if (extraItems && extraItems.length > 0) {
    lines.push(...extraItems);
  }
  return `${lines.join('\n')}\n`;
}

async function generateEphemeralRsaKeyPair(): Promise<{
  privateKeyPem: string;
  publicKey: CryptoKey;
}> {
  const keyPair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  );
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', keyPair.privateKey));
  const b64 = base64Encode(pkcs8);
  const lines = b64.match(/.{1,64}/g) ?? [];
  const privateKeyPem = `-----BEGIN PRIVATE KEY-----\n${lines.join('\n')}\n-----END PRIVATE KEY-----\n`;
  return { privateKeyPem, publicKey: keyPair.publicKey };
}

async function generateEphemeralRsaServiceAccount(): Promise<{
  saJson: string;
  publicKey: CryptoKey;
  clientEmail: string;
}> {
  const { privateKeyPem, publicKey } = await generateEphemeralRsaKeyPair();
  const clientEmail = `telemetry-worker-${Math.random().toString(16).slice(2)}@bubai-test-proj.iam.gserviceaccount.com`;
  const saJson = JSON.stringify({
    client_email: clientEmail,
    private_key: privateKeyPem,
    token_uri: 'https://oauth2.googleapis.com/token',
  });
  return { saJson, publicKey, clientEmail };
}

describe('Cloudflare Telemetry Worker', () => {
  beforeEach(() => {
    invalidateGcpTokenCache();
  });

  it('signs RS256 JWT with WebCrypto ephemeral key, exchanges OAuth2 token, and writes GCP entries:write', async () => {
    const { saJson, publicKey, clientEmail } = await generateEphemeralRsaServiceAccount();
    let oauthCalls = 0;
    const gcpPayloads: Array<Record<string, unknown>> = [];

    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://oauth2.googleapis.com/token') {
        oauthCalls += 1;
        const bodyText = String(init?.body ?? '');
        const params = new URLSearchParams(bodyText);
        expect(params.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
        const assertion = params.get('assertion') ?? '';
        const parts = assertion.split('.');
        expect(parts).toHaveLength(3);

        const header = JSON.parse(utf8Decode(base64Decode(parts[0]!))) as Record<string, unknown>;
        const claims = JSON.parse(utf8Decode(base64Decode(parts[1]!))) as Record<string, unknown>;
        expect(header).toEqual({ alg: 'RS256', typ: 'JWT' });
        expect(claims.iss).toBe(clientEmail);
        expect(claims.scope).toBe('https://www.googleapis.com/auth/logging.write');
        expect(claims.aud).toBe('https://oauth2.googleapis.com/token');
        expect(typeof claims.iat).toBe('number');
        expect(typeof claims.exp).toBe('number');
        expect((claims.exp as number) - (claims.iat as number)).toBe(3600);

        const sigBytes = base64Decode(parts[2]!);
        const signingInput = utf8Encode(`${parts[0]}.${parts[1]}`);
        const verified = await crypto.subtle.verify(
          'RSASSA-PKCS1-v1_5',
          publicKey,
          toArrayBuffer(sigBytes),
          toArrayBuffer(signingInput),
        );
        expect(verified).toBe(true);

        return new Response(
          JSON.stringify({ access_token: `ya29.minted-${oauthCalls}`, expires_in: 3600 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url === CLOUD_LOGGING_WRITE_URL) {
        const headers = new Headers(init?.headers);
        expect(headers.get('authorization')).toBe(`Bearer ya29.minted-${oauthCalls}`);
        const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        gcpPayloads.push(parsed);
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const worker = createTelemetryWorker({ fetchFn: mockFetch });
    const env = makeBaseEnv({
      GCP_ACCESS_TOKEN: undefined,
      GCP_SERVICE_ACCOUNT_JSON: saJson,
    });

    const sendEvent = async (eventName: string) =>
      worker.fetch(
        new Request('https://telemetry.bubai.app/e/', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Telemetry-Sync': '1',
            traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
            'X-Request-Id': 'req-jwt-1',
          },
          body: JSON.stringify({
            api_key: 'phc_web_key',
            event: eventName,
            distinct_id: 'usr_123',
            properties: { $lib: 'web', plan: 'pro' },
          }),
        }),
        env,
      );

    const res1 = await sendEvent('session_started');
    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({ status: 1 });

    // Second write must reuse cached OAuth2 access token
    const res2 = await sendEvent('message_sent');
    expect(res2.status).toBe(200);
    expect(oauthCalls).toBe(1);
    expect(gcpPayloads).toHaveLength(2);

    const firstBatch = gcpPayloads[0]!;
    expect(firstBatch.logName).toBe('projects/bubai-test-proj/logs/bubai-telemetry');
    expect(firstBatch.partialSuccess).toBe(true);
    const entries = firstBatch.entries as Array<Record<string, unknown>>;
    expect(entries).toHaveLength(1);
    expect(entries[0]!.trace).toBe('projects/bubai-test-proj/traces/4bf92f3577b34da6a3ce929d0e0e4736');
    expect(entries[0]!.spanId).toBe('00f067aa0ba902b7');
    expect(entries[0]!.traceSampled).toBe(true);
    expect(entries[0]!.labels).toEqual({ stream: 'posthog_event', service: 'web' });
  });

  it('parses Sentry Envelope, symbolicates via R2 SourceMap, and invalidates cache after re-upload', async () => {
    const r2 = new InMemoryR2Bucket();
    const writtenEntries: Array<Record<string, unknown>> = [];

    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === CLOUD_LOGGING_WRITE_URL) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as {
          entries: Array<Record<string, unknown>>;
        };
        writtenEntries.push(...parsed.entries);
        return new Response('{}', { status: 200 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const worker = createTelemetryWorker({ fetchFn: mockFetch });
    const env = makeBaseEnv({ R2_BUCKET: r2 });

    // Upload SourceMap v1: gen(1,1) -> src/crash-target.ts:7:3 (boomHandler)
    const mapV1 = {
      version: 3,
      file: 'assets/app.js',
      sources: ['webpack:///../src/crash-target.ts'],
      names: ['boomHandler'],
      mappings: 'AAMEA',
    };
    const uploadV1 = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/sourcemaps', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ci-sourcemap-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          release: 'bubai-web@1.2.3',
          filename: 'assets/app.js.map',
          map: mapV1,
        }),
      }),
      env,
    );
    expect(uploadV1.status).toBe(201);
    const uploadV1Json = (await uploadV1.json()) as { ok: boolean; key: string };
    expect(uploadV1Json.ok).toBe(true);
    expect(uploadV1Json.key).toBe('bubai/telemetry/sourcemaps/bubai-web@1.2.3/assets/app.js.map');

    const makeCrashEnvelope = (eventId: string) =>
      buildSentryEnvelope(
        {
          event_id: eventId,
          platform: 'javascript',
          level: 'error',
          release: 'bubai-web@1.2.3',
          exception: {
            values: [
              {
                type: 'TypeError',
                value: 'Cannot read properties of undefined',
                stacktrace: {
                  frames: [
                    {
                      filename: 'https://bubai.app/assets/app.js',
                      abs_path: 'https://bubai.app/assets/app.js',
                      function: 't',
                      lineno: 1,
                      colno: 1,
                    },
                  ],
                },
              },
            ],
          },
        },
        // Non-event item (session) should be ignored cleanly
        [JSON.stringify({ type: 'session' }), JSON.stringify({ sid: 'abc', status: 'ok' })],
      );

    const sentryRes1 = await worker.fetch(
      new Request('https://telemetry.bubai.app/api/1/envelope/', {
        method: 'POST',
        headers: {
          'X-Sentry-Auth': 'Sentry sentry_version=7, sentry_key=web-secret-key',
          'Content-Type': 'application/x-sentry-envelope',
          'X-Telemetry-Sync': '1',
        },
        body: makeCrashEnvelope('11111111111111111111111111111111'),
      }),
      env,
    );
    expect(sentryRes1.status).toBe(200);
    expect(await sentryRes1.json()).toEqual({ id: '11111111111111111111111111111111' });
    expect(writtenEntries).toHaveLength(1);
    const payload1 = writtenEntries[0]!.jsonPayload as Record<string, unknown>;
    expect(payload1.stream).toBe('client_error');
    expect((payload1.sentry as Record<string, unknown>).symbolicated).toBe(true);
    expect(String(payload1.message)).toContain('src/crash-target.ts:7:3');
    expect(String(payload1.message)).toContain('boomHandler');

    const r2GetsAfterFirst = r2.getCalls;
    expect(r2GetsAfterFirst).toBe(1);

    // Second identical crash should hit in-memory LRU cache without extra R2 get
    const sentryResCached = await worker.fetch(
      new Request('https://telemetry.bubai.app/api/1/envelope/', {
        method: 'POST',
        headers: {
          'X-Sentry-Auth': 'Sentry sentry_version=7, sentry_key=web-secret-key',
          'X-Telemetry-Sync': '1',
        },
        body: makeCrashEnvelope('22222222222222222222222222222222'),
      }),
      env,
    );
    expect(sentryResCached.status).toBe(200);
    expect(r2.getCalls).toBe(r2GetsAfterFirst);

    // Re-upload updated SourceMap v2: gen(1,1) -> src/crash-target-v2.ts:8:5 (boomHandlerV2)
    const mapV2 = {
      version: 3,
      file: 'assets/app.js',
      sources: ['webpack:///../src/crash-target-v2.ts'],
      names: ['boomHandlerV2'],
      mappings: 'AAOIA',
    };
    const uploadV2 = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/sourcemaps', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ci-sourcemap-token',
          'X-Telemetry-Release': 'bubai-web@1.2.3',
          'X-Telemetry-Filename': 'assets/app.js.map',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(mapV2),
      }),
      env,
    );
    expect(uploadV2.status).toBe(201);

    // Next crash must reload from R2 (cache invalidated) and reflect v2 mapping
    const sentryRes2 = await worker.fetch(
      new Request('https://telemetry.bubai.app/api/1/envelope/', {
        method: 'POST',
        headers: {
          'X-Sentry-Auth': 'Sentry sentry_version=7, sentry_key=web-secret-key',
          'X-Telemetry-Sync': '1',
        },
        body: makeCrashEnvelope('33333333333333333333333333333333'),
      }),
      env,
    );
    expect(sentryRes2.status).toBe(200);
    expect(r2.getCalls).toBe(r2GetsAfterFirst + 1);
    const payload3 = writtenEntries[2]!.jsonPayload as Record<string, unknown>;
    expect(String(payload3.message)).toContain('src/crash-target-v2.ts:8:5');
    expect(String(payload3.message)).toContain('boomHandlerV2');
  });

  it('supports PostHog v0 (gzip-js, base64, form-urlencoded, blocked event filter) & Capture V1 & static /decide /flags /s', async () => {
    const writtenEntries: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === CLOUD_LOGGING_WRITE_URL) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as {
          entries: Array<Record<string, unknown>>;
        };
        writtenEntries.push(...parsed.entries);
        return new Response('{}', { status: 200 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const worker = createTelemetryWorker({ fetchFn: mockFetch });
    const env = makeBaseEnv();

    // Static fallback endpoints
    const decideRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/decide/?v=3', { method: 'POST' }),
      env,
    );
    expect(decideRes.status).toBe(200);
    expect(await decideRes.json()).toEqual(STATIC_DECIDE_RESPONSE);

    const flagsRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/flags/', { method: 'POST' }),
      env,
    );
    expect(flagsRes.status).toBe(200);
    expect(await flagsRes.json()).toEqual(STATIC_DECIDE_RESPONSE);

    const sessionRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/s/', { method: 'POST' }),
      env,
    );
    expect(sessionRes.status).toBe(200);
    expect(await sessionRes.json()).toEqual({ status: 1 });

    // PostHog v0 with gzip-js + blocked $autocapture filtering + token stripping
    const v0Payload = JSON.stringify({
      api_key: 'phc_web_key',
      batch: [
        {
          event: '$autocapture',
          distinct_id: 'u1',
          properties: { token: 'phc_web_key' },
        },
        {
          event: 'turn_completed',
          distinct_id: 'u1',
          properties: { token: 'phc_web_key', latency_ms: 420 },
        },
      ],
    });
    const gzippedV0 = await gzipCompress(utf8Encode(v0Payload));
    const v0Res = await worker.fetch(
      new Request('https://telemetry.bubai.app/i/v0/e/?compression=gzip-js', {
        method: 'POST',
        headers: { 'X-Telemetry-Sync': '1' },
        body: toArrayBuffer(gzippedV0),
      }),
      env,
    );
    expect(v0Res.status).toBe(200);
    expect(await v0Res.json()).toEqual({ status: 1 });
    expect(writtenEntries).toHaveLength(1);
    const v0Logged = writtenEntries[0]!.jsonPayload as Record<string, unknown>;
    expect(v0Logged.event).toBe('turn_completed');
    expect((v0Logged.properties as Record<string, unknown>).token).toBeUndefined();

    // PostHog Capture V1 with Bearer token
    const v1Res = await worker.fetch(
      new Request('https://telemetry.bubai.app/i/v1/analytics/events', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer phc_cli_key',
          'Content-Type': 'application/json',
          'X-Telemetry-Sync': '1',
        },
        body: JSON.stringify({
          batch: [
            {
              uuid: 'evt-uuid-1',
              event: 'cli_command_run',
              distinct_id: 'cli-user',
              properties: { cmd: 'delegate' },
            },
            {
              uuid: 'evt-uuid-2',
              event: 'cli_command_done',
              distinct_id: 'cli-user',
              properties: { exitCode: 0 },
            },
          ],
        }),
      }),
      env,
    );
    expect(v1Res.status).toBe(200);
    expect(await v1Res.json()).toEqual({
      results: {
        'evt-uuid-1': { result: 'ok' },
        'evt-uuid-2': { result: 'ok' },
      },
    });
    expect(writtenEntries).toHaveLength(3);
  });

  it('handles /v1/diagnostics (JSON & gzip binary) and /v1/sourcemaps (multipart & traversal guard & *.map 404)', async () => {
    const r2 = new InMemoryR2Bucket();
    const writtenEntries: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === CLOUD_LOGGING_WRITE_URL) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as {
          entries: Array<Record<string, unknown>>;
        };
        writtenEntries.push(...parsed.entries);
        return new Response('{}', { status: 200 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const worker = createTelemetryWorker({ fetchFn: mockFetch });
    const env = makeBaseEnv({ R2_BUCKET: r2 });

    // GET *.map must always return 404
    const mapGet = await worker.fetch(
      new Request('https://telemetry.bubai.app/assets/app.js.map', { method: 'GET' }),
      env,
    );
    expect(mapGet.status).toBe(404);

    // /v1/sourcemaps path traversal rejected with 400
    const badMapRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/sourcemaps', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ci-sourcemap-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          release: '../evil',
          filename: 'app.js.map',
          map: { version: 3, mappings: 'AAAA' },
        }),
      }),
      env,
    );
    expect(badMapRes.status).toBe(400);

    // /v1/sourcemaps multipart upload succeeds
    const form = new FormData();
    form.set('release', 'bubai-desktop@2.0.0');
    form.set('filename', 'main.js.map');
    form.set(
      'file',
      new Blob([JSON.stringify({ version: 3, sources: ['src/main.ts'], mappings: 'AAAA' })], {
        type: 'application/json',
      }),
      'main.js.map',
    );
    const multiRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/sourcemaps', {
        method: 'POST',
        headers: { Authorization: 'Bearer ci-sourcemap-token' },
        body: form,
      }),
      env,
    );
    expect(multiRes.status).toBe(201);

    // /v1/diagnostics JSON upload sanitizes secrets, gzips to R2, and writes diagnostic_index
    const diagRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/diagnostics', {
        method: 'POST',
        headers: {
          'X-Bubai-Diagnostics-Token': 'diag-upload-token',
          'Content-Type': 'application/json',
          'X-Telemetry-App': 'desktop',
          'X-Telemetry-Release': 'bubai-desktop@2.0.0',
          'X-Bubai-Turn-Id': 'turn_abc_123',
          'X-Telemetry-Sync': '1',
        },
        body: JSON.stringify({
          platform: 'darwin-arm64',
          logs: ['Authorization: Bearer super-secret-jwt-token'],
        }),
      }),
      env,
    );
    expect(diagRes.status).toBe(201);
    const diagJson = (await diagRes.json()) as {
      ok: boolean;
      ticketId: string;
      key: string;
      uploadedBytes: number;
    };
    expect(diagJson.ok).toBe(true);
    expect(diagJson.ticketId).toMatch(/^[A-Z2-9]{6}$/);
    expect(diagJson.key).toMatch(/^bubai\/telemetry\/diagnostics\/\d{4}-\d{2}-\d{2}\/[A-Z2-9]{6}\.json\.gz$/);
    expect(r2.store.has(diagJson.key)).toBe(true);
    expect(writtenEntries).toHaveLength(1);
    const indexPayload = writtenEntries[0]!.jsonPayload as Record<string, unknown>;
    expect(indexPayload.stream).toBe('diagnostic_index');
    expect(indexPayload.ticket_id).toBe(diagJson.ticketId);
    expect(indexPayload['bubai.turn_id']).toBe('turn_abc_123');
    expect(indexPayload.app).toBe('desktop');
  });

  it('enforces ORIGIN_SECRET (403) and endpoint auth credentials (401)', async () => {
    const worker = createTelemetryWorker();
    const envWithOrigin = makeBaseEnv({
      ORIGIN_SECRET: 'edge-origin-secret-123',
      TELEMETRY_SINK: 'console',
    });

    // Missing X-Origin-Secret -> 403
    const noOrigin = await worker.fetch(
      new Request('https://bubai-telemetry-worker.whistleyz.workers.dev/healthz'),
      envWithOrigin,
    );
    expect(noOrigin.status).toBe(403);

    // Wrong X-Origin-Secret -> 403
    const wrongOrigin = await worker.fetch(
      new Request('https://bubai-telemetry-worker.whistleyz.workers.dev/healthz', {
        headers: { 'X-Origin-Secret': 'wrong-secret' },
      }),
      envWithOrigin,
    );
    expect(wrongOrigin.status).toBe(403);

    // Valid X-Origin-Secret -> 200
    const validOrigin = await worker.fetch(
      new Request('https://bubai-telemetry-worker.whistleyz.workers.dev/healthz', {
        headers: { 'X-Origin-Secret': 'edge-origin-secret-123' },
      }),
      envWithOrigin,
    );
    expect(validOrigin.status).toBe(200);
    const health = (await validOrigin.json()) as { ok: boolean; runtime: string };
    expect(health.ok).toBe(true);
    expect(health.runtime).toBe('cloudflare-worker');

    // 401 checks across all protected endpoints
    const env = makeBaseEnv({ TELEMETRY_SINK: 'console', R2_BUCKET: new InMemoryR2Bucket() });

    const badSentry = await worker.fetch(
      new Request('https://telemetry.bubai.app/api/1/envelope/', {
        method: 'POST',
        headers: { 'X-Sentry-Auth': 'Sentry sentry_key=wrong-key' },
        body: '{}',
      }),
      env,
    );
    expect(badSentry.status).toBe(401);

    const badPosthog = await worker.fetch(
      new Request('https://telemetry.bubai.app/e/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_key: 'phc_invalid', event: 'test', distinct_id: 'u1' }),
      }),
      env,
    );
    expect(badPosthog.status).toBe(401);

    const badSourcemaps = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/sourcemaps', {
        method: 'POST',
        headers: { Authorization: 'Bearer wrong-ci-token' },
        body: '{}',
      }),
      env,
    );
    expect(badSourcemaps.status).toBe(401);

    const badDiagnostics = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/diagnostics', {
        method: 'POST',
        headers: { 'X-Bubai-Diagnostics-Token': 'wrong-diag-token' },
        body: '{}',
      }),
      env,
    );
    expect(badDiagnostics.status).toBe(401);
  });

  it('rejects oversized bodies & gzip zip-bombs with 413, enforces 429 rate limit, and triggers daily byte budget soft circuit breaker', async () => {
    const writtenEntries: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === CLOUD_LOGGING_WRITE_URL) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as {
          entries: Array<Record<string, unknown>>;
        };
        writtenEntries.push(...parsed.entries);
        return new Response('{}', { status: 200 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const worker = createTelemetryWorker({ fetchFn: mockFetch });
    const env = makeBaseEnv({
      TELEMETRY_RATE_LIMIT_PER_MIN: '3',
      TELEMETRY_DAILY_BYTE_BUDGET: '300',
    });

    // 1) Plain oversized body (> 256 KiB) -> 413
    const oversizedBody = 'x'.repeat(INGEST_MAX_BODY_BYTES + 1024);
    const plain413 = await worker.fetch(
      new Request('https://telemetry.bubai.app/e/', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'CF-Connecting-IP': '10.0.0.1',
        },
        body: oversizedBody,
      }),
      env,
    );
    expect(plain413.status).toBe(413);

    // 2) Gzip zip-bomb (tiny compressed wire size, > 256 KiB decompressed) -> 413
    const repetitive = utf8Encode('A'.repeat(INGEST_MAX_BODY_BYTES + 64 * 1024));
    const zipBomb = await gzipCompress(repetitive);
    expect(zipBomb.byteLength).toBeLessThan(10_000);
    const bomb413 = await worker.fetch(
      new Request('https://telemetry.bubai.app/e/', {
        method: 'POST',
        headers: {
          'Content-Encoding': 'gzip',
          'Content-Type': 'application/json',
          'CF-Connecting-IP': '10.0.0.2',
        },
        body: toArrayBuffer(zipBomb),
      }),
      env,
    );
    expect(bomb413.status).toBe(413);

    // 3) Rate limit (TELEMETRY_RATE_LIMIT_PER_MIN=3) -> 4th request from same IP gets 429 + Retry-After
    for (let i = 0; i < 3; i += 1) {
      const okRes = await worker.fetch(
        new Request('https://telemetry.bubai.app/e/', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'CF-Connecting-IP': '10.0.0.3',
            'X-Telemetry-Sync': '1',
          },
          body: JSON.stringify({
            api_key: 'phc_web_key',
            event: `ev_${i}`,
            distinct_id: 'u_rl',
            properties: { pad: 'z'.repeat(120) },
          }),
        }),
        env,
      );
      expect(okRes.status).toBe(200);
    }

    const rateLimited = await worker.fetch(
      new Request('https://telemetry.bubai.app/e/', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'CF-Connecting-IP': '10.0.0.3',
        },
        body: JSON.stringify({
          api_key: 'phc_web_key',
          event: 'ev_blocked_by_rl',
          distinct_id: 'u_rl',
        }),
      }),
      env,
    );
    expect(rateLimited.status).toBe(429);
    expect(Number(rateLimited.headers.get('retry-after'))).toBeGreaterThan(0);

    // 4) Daily byte budget soft circuit breaker (budget=300 already exceeded by first posthog event)
    // Subsequent posthog events from a fresh IP return 200 but are dropped; client_error is still written!
    const countBeforeDrop = writtenEntries.length;
    const droppedPh = await worker.fetch(
      new Request('https://telemetry.bubai.app/e/', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'CF-Connecting-IP': '10.0.0.4',
          'X-Telemetry-Sync': '1',
        },
        body: JSON.stringify({
          api_key: 'phc_web_key',
          event: 'dropped_due_to_budget',
          distinct_id: 'u_budget',
        }),
      }),
      env,
    );
    expect(droppedPh.status).toBe(200);
    expect(writtenEntries.length).toBe(countBeforeDrop);

    const errorStillAccepted = await worker.fetch(
      new Request('https://telemetry.bubai.app/api/1/envelope/', {
        method: 'POST',
        headers: {
          'X-Sentry-Auth': 'Sentry sentry_key=web-secret-key',
          'CF-Connecting-IP': '10.0.0.5',
          'X-Telemetry-Sync': '1',
        },
        body: buildSentryEnvelope({
          event_id: '44444444444444444444444444444444',
          platform: 'javascript',
          level: 'error',
          message: 'Critical crash during budget breaker',
        }),
      }),
      env,
    );
    expect(errorStillAccepted.status).toBe(200);
    expect(writtenEntries.length).toBe(countBeforeDrop + 1);
    expect((writtenEntries.at(-1)!.jsonPayload as Record<string, unknown>).stream).toBe(
      'client_error',
    );

    // /healthz exposes circuitOpen=true and droppedEventsCount > 0
    const healthRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/healthz'),
      env,
    );
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as {
      circuitOpen: boolean;
      droppedEventsCount: number;
    };
    expect(health.circuitOpen).toBe(true);
    expect(health.droppedEventsCount).toBeGreaterThan(0);
  });

  it('normalizes WIF audiences and PEM encodings (raw, literal \\n, base64)', async () => {
    const providerPath =
      'iam.googleapis.com/projects/804831850424/locations/global/workloadIdentityPools/bubai-telemetry-pool/providers/cf-worker-oidc';

    expect(normalizeWifAudiences(`//${providerPath}`)).toEqual({
      stsAudience: `//${providerPath}`,
      jwtAudience: `https://${providerPath}`,
    });
    expect(normalizeWifAudiences(`https://${providerPath}`)).toEqual({
      stsAudience: `//${providerPath}`,
      jwtAudience: `https://${providerPath}`,
    });
    expect(normalizeWifAudiences('https://custom.audience.example/oidc')).toEqual({
      stsAudience: 'https://custom.audience.example/oidc',
      jwtAudience: 'https://custom.audience.example/oidc',
    });

    const { privateKeyPem } = await generateEphemeralRsaKeyPair();
    const escapedPem = privateKeyPem.replace(/\n/g, '\\n');
    const base64Pem = base64Encode(utf8Encode(privateKeyPem));

    expect(normalizePrivateKeyPem(privateKeyPem)).toBe(privateKeyPem.trim());
    expect(normalizePrivateKeyPem(escapedPem)).toBe(privateKeyPem.trim());
    expect(normalizePrivateKeyPem(base64Pem)).toBe(privateKeyPem.trim());
    expect(() => normalizePrivateKeyPem('not-a-pem-at-all')).toThrow();
  });

  it('signs 5-min OIDC JWT via WebCrypto, exchanges via STS + IAM Credentials, supports escaped & base64 PEM, and caches token', async () => {
    const { privateKeyPem, publicKey } = await generateEphemeralRsaKeyPair();
    const saEmail = 'bubai-telemetry-writer@project-32b300ea-2c6c-47eb-8d3.iam.gserviceaccount.com';
    const rawAudience =
      '//iam.googleapis.com/projects/804831850424/locations/global/workloadIdentityPools/bubai-telemetry-pool/providers/cf-worker-oidc';
    const expectedJwtAudience = `https:${rawAudience}`;
    const expectedIamUrl = `https://iam.mock.local/v1/projects/-/serviceAccounts/${encodeURIComponent(saEmail)}:generateAccessToken`;

    let stsCalls = 0;
    let iamCalls = 0;

    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://sts.mock.local/v1/token') {
        stsCalls += 1;
        const headers = new Headers(init?.headers);
        expect(headers.get('content-type')).toBe('application/json');
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        expect(body.grantType).toBe('urn:ietf:params:oauth:grant-type:token-exchange');
        expect(body.audience).toBe(rawAudience);
        expect(body.scope).toBe('https://www.googleapis.com/auth/cloud-platform');
        expect(body.requestedTokenType).toBe('urn:ietf:params:oauth:token-type:access_token');
        expect(body.subjectTokenType).toBe('urn:ietf:params:oauth:token-type:jwt');

        const oidcJwt = String(body.subjectToken ?? '');
        const parts = oidcJwt.split('.');
        expect(parts).toHaveLength(3);

        const header = JSON.parse(utf8Decode(base64Decode(parts[0]!))) as Record<string, unknown>;
        const claims = JSON.parse(utf8Decode(base64Decode(parts[1]!))) as Record<string, unknown>;
        expect(header).toEqual({ alg: 'RS256', typ: 'JWT', kid: 'cf-worker-v1' });
        expect(claims.iss).toBe('https://telemetry.bubai.app/oidc');
        expect(claims.sub).toBe('bubai-telemetry-worker');
        expect(claims.aud).toBe(expectedJwtAudience);
        expect(typeof claims.iat).toBe('number');
        expect(typeof claims.exp).toBe('number');
        expect((claims.exp as number) - (claims.iat as number)).toBe(300);

        const sigBytes = base64Decode(parts[2]!);
        const signingInput = utf8Encode(`${parts[0]}.${parts[1]}`);
        const verified = await crypto.subtle.verify(
          'RSASSA-PKCS1-v1_5',
          publicKey,
          toArrayBuffer(sigBytes),
          toArrayBuffer(signingInput),
        );
        expect(verified).toBe(true);

        return new Response(
          JSON.stringify({ access_token: `sts-fed-token-${stsCalls}`, expires_in: 3600 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url === expectedIamUrl) {
        iamCalls += 1;
        const headers = new Headers(init?.headers);
        expect(headers.get('authorization')).toBe(`Bearer sts-fed-token-${stsCalls}`);
        expect(headers.get('content-type')).toBe('application/json');
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        expect(body).toEqual({
          scope: ['https://www.googleapis.com/auth/logging.write'],
          lifetime: '3600s',
        });

        const expireTime = new Date(Date.now() + 3600_000).toISOString();
        return new Response(
          JSON.stringify({ accessToken: `ya29.wif-minted-${iamCalls}`, expireTime }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    // 1) Literal \n escaped PEM + https:// audience input
    const escapedPem = privateKeyPem.replace(/\n/g, '\\n');
    const token1 = await createGcpWifAccessToken(
      {
        audience: expectedJwtAudience,
        issuer: 'https://telemetry.bubai.app/oidc',
        serviceAccountEmail: saEmail,
        signingKey: escapedPem,
        stsTokenUri: 'https://sts.mock.local/v1/token',
        iamCredentialsBaseUrl: 'https://iam.mock.local',
      },
      mockFetch,
    );
    expect(token1).toBe('ya29.wif-minted-1');
    expect(stsCalls).toBe(1);
    expect(iamCalls).toBe(1);

    // 2) Cache hit: second call must NOT re-invoke STS or IAM Credentials
    const token1Cached = await createGcpWifAccessToken(
      {
        audience: rawAudience,
        issuer: 'https://telemetry.bubai.app/oidc',
        serviceAccountEmail: saEmail,
        signingKey: escapedPem,
        stsTokenUri: 'https://sts.mock.local/v1/token',
        iamCredentialsBaseUrl: 'https://iam.mock.local',
      },
      mockFetch,
    );
    expect(token1Cached).toBe('ya29.wif-minted-1');
    expect(stsCalls).toBe(1);
    expect(iamCalls).toBe(1);

    // 3) After cache invalidation, Base64-encoded PEM re-exchanges cleanly
    invalidateGcpTokenCache();
    const base64Pem = base64Encode(utf8Encode(privateKeyPem));
    const token2 = await createGcpWifAccessToken(
      {
        audience: rawAudience,
        issuer: 'https://telemetry.bubai.app/oidc',
        serviceAccountEmail: saEmail,
        signingKey: base64Pem,
        stsTokenUri: 'https://sts.mock.local/v1/token',
        iamCredentialsBaseUrl: 'https://iam.mock.local',
      },
      mockFetch,
    );
    expect(token2).toBe('ya29.wif-minted-2');
    expect(stsCalls).toBe(2);
    expect(iamCalls).toBe(2);
  });

  it('runs end-to-end WorkerLogSink + fetch() with WIF only (/healthz, PostHog, Sentry, and 401 token refresh)', async () => {
    const { privateKeyPem, publicKey } = await generateEphemeralRsaKeyPair();
    const saEmail = 'bubai-telemetry-writer@project-32b300ea-2c6c-47eb-8d3.iam.gserviceaccount.com';
    const stsUrl = 'https://sts.worker-e2e.local/v1/token';
    const iamBaseUrl = 'https://iam.worker-e2e.local';
    const iamUrl = `${iamBaseUrl}/v1/projects/-/serviceAccounts/${encodeURIComponent(saEmail)}:generateAccessToken`;

    let stsCalls = 0;
    let iamCalls = 0;
    let failNextLoggingWith401 = false;
    const gcpBatches: Array<{ auth: string | null; entries: Array<Record<string, unknown>> }> = [];

    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (url === stsUrl) {
        stsCalls += 1;
        const body = JSON.parse(String(init?.body ?? '{}')) as { subjectToken: string; audience: string };
        expect(body.audience).toBe(
          '//iam.googleapis.com/projects/804831850424/locations/global/workloadIdentityPools/bubai-telemetry-pool/providers/cf-worker-oidc',
        );
        const parts = body.subjectToken.split('.');
        const verified = await crypto.subtle.verify(
          'RSASSA-PKCS1-v1_5',
          publicKey,
          toArrayBuffer(base64Decode(parts[2]!)),
          toArrayBuffer(utf8Encode(`${parts[0]}.${parts[1]}`)),
        );
        expect(verified).toBe(true);
        return new Response(JSON.stringify({ access_token: `fed-${stsCalls}` }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url === iamUrl) {
        iamCalls += 1;
        const expireTime = new Date(Date.now() + 3600_000).toISOString();
        return new Response(
          JSON.stringify({ accessToken: `ya29.e2e-wif-${iamCalls}`, expireTime }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url === CLOUD_LOGGING_WRITE_URL) {
        const headers = new Headers(init?.headers);
        if (failNextLoggingWith401) {
          failNextLoggingWith401 = false;
          return new Response('Invalid Credentials', { status: 401 });
        }
        const parsed = JSON.parse(String(init?.body ?? '{}')) as {
          entries: Array<Record<string, unknown>>;
        };
        gcpBatches.push({ auth: headers.get('authorization'), entries: parsed.entries });
        return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const worker = createTelemetryWorker({ fetchFn: mockFetch });
    const wifOnlyEnv = makeBaseEnv({
      GCP_ACCESS_TOKEN: undefined,
      GCP_SERVICE_ACCOUNT_JSON: undefined,
      GCP_WIF_AUDIENCE:
        '//iam.googleapis.com/projects/804831850424/locations/global/workloadIdentityPools/bubai-telemetry-pool/providers/cf-worker-oidc',
      GCP_WIF_ISSUER: 'https://telemetry.bubai.app/oidc',
      GCP_WIF_SUBJECT: 'bubai-telemetry-worker',
      GCP_WIF_KEY_ID: 'cf-worker-v1',
      GCP_WIF_SERVICE_ACCOUNT_EMAIL: saEmail,
      GCP_WIF_SIGNING_KEY: privateKeyPem,
      GCP_STS_TOKEN_URI: stsUrl,
      GCP_IAM_CREDENTIALS_BASE_URL: iamBaseUrl,
    });

    expect(hasGcpWifConfig(wifOnlyEnv)).toBe(true);
    expect(hasGcpWifConfig({ ...wifOnlyEnv, GCP_WIF_SIGNING_KEY: undefined })).toBe(false);

    // 1) /healthz reports sinkHealthy: true with WIF-only config
    const healthRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/healthz'),
      wifOnlyEnv,
    );
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as {
      ok: boolean;
      sink: string;
      sinkHealthy: boolean;
      sinkLastError?: string;
    };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.sink).toBe('gcp-api');
    expect(healthJson.sinkHealthy).toBe(true);
    expect(healthJson.sinkLastError).toBeUndefined();

    // Missing auth reports sinkHealthy: false
    const unauthHealthRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/healthz'),
      makeBaseEnv({
        GCP_ACCESS_TOKEN: undefined,
        GCP_SERVICE_ACCOUNT_JSON: undefined,
      }),
    );
    expect(unauthHealthRes.status).toBe(200);
    const unauthHealth = (await unauthHealthRes.json()) as {
      sinkHealthy: boolean;
      sinkLastError?: string;
    };
    expect(unauthHealth.sinkHealthy).toBe(false);
    expect(unauthHealth.sinkLastError).toContain('GCP WIF');

    // 2) PostHog event writes to Cloud Logging via WIF token
    const phRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/e/', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telemetry-Sync': '1',
        },
        body: JSON.stringify({
          api_key: 'phc_web_key',
          event: 'wif_posthog_test',
          distinct_id: 'usr_wif',
          properties: { $lib: 'web' },
        }),
      }),
      wifOnlyEnv,
    );
    expect(phRes.status).toBe(200);
    expect(stsCalls).toBe(1);
    expect(iamCalls).toBe(1);
    expect(gcpBatches).toHaveLength(1);
    expect(gcpBatches[0]!.auth).toBe('Bearer ya29.e2e-wif-1');
    expect((gcpBatches[0]!.entries[0]!.jsonPayload as Record<string, unknown>).stream).toBe(
      'posthog_event',
    );

    // 3) Sentry envelope reuses cached WIF token (no extra STS/IAM call)
    const sentryRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/api/1/envelope/', {
        method: 'POST',
        headers: {
          'X-Sentry-Auth': 'Sentry sentry_key=web-secret-key',
          'X-Telemetry-Sync': '1',
        },
        body: buildSentryEnvelope({
          event_id: '55555555555555555555555555555555',
          platform: 'javascript',
          level: 'error',
          message: 'WIF Sentry error test',
        }),
      }),
      wifOnlyEnv,
    );
    expect(sentryRes.status).toBe(200);
    expect(stsCalls).toBe(1);
    expect(iamCalls).toBe(1);
    expect(gcpBatches).toHaveLength(2);
    expect(gcpBatches[1]!.auth).toBe('Bearer ya29.e2e-wif-1');
    expect((gcpBatches[1]!.entries[0]!.jsonPayload as Record<string, unknown>).stream).toBe(
      'client_error',
    );

    // 4) Cloud Logging 401 invalidates cache so next write re-exchanges via STS + IAM
    failNextLoggingWith401 = true;
    const failedWriteRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/e/', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telemetry-Sync': '1',
        },
        body: JSON.stringify({
          api_key: 'phc_web_key',
          event: 'wif_triggers_401',
          distinct_id: 'usr_wif',
        }),
      }),
      wifOnlyEnv,
    );
    expect(failedWriteRes.status).toBe(200);
    expect(stsCalls).toBe(1);
    expect(iamCalls).toBe(1);

    const refreshedWriteRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/e/', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telemetry-Sync': '1',
        },
        body: JSON.stringify({
          api_key: 'phc_web_key',
          event: 'wif_after_401_refresh',
          distinct_id: 'usr_wif',
        }),
      }),
      wifOnlyEnv,
    );
    expect(refreshedWriteRes.status).toBe(200);
    expect(stsCalls).toBe(2);
    expect(iamCalls).toBe(2);
    expect(gcpBatches).toHaveLength(3);
    expect(gcpBatches[2]!.auth).toBe('Bearer ya29.e2e-wif-2');
  });

  it('allows https://tauri.localhost CORS origin and supports X-Telemetry-* with legacy X-Bubai-* diagnostics headers', async () => {
    const r2 = new InMemoryR2Bucket();
    const written: Array<{ jsonPayload?: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://logging.googleapis.com/v2/entries:write') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          entries: Array<{ jsonPayload?: Record<string, unknown> }>;
        };
        written.push(...body.entries);
        return new Response('{}', { status: 200 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });
    const worker = createTelemetryWorker({ fetchFn: mockFetch });
    const env: TelemetryWorkerEnv = {
      R2_BUCKET: r2,
      TELEMETRY_SINK: 'gcp-api',
      GCP_PROJECT_ID: 'bubai-test-proj',
      GCP_ACCESS_TOKEN: 'ya29.test-token',
      TELEMETRY_DIAGNOSTICS_TOKEN: 'diag-token-xyz',
      // Omit CORS_ORIGINS to verify DEFAULT_CORS_ORIGINS directly
    };

    // 1) Preflight from https://tauri.localhost
    const preflight = await worker.fetch(
      new Request('https://telemetry.bubai.app/e/', {
        method: 'OPTIONS',
        headers: { Origin: 'https://tauri.localhost' },
      }),
      env,
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('https://tauri.localhost');
    const allowedHeaders = preflight.headers.get('access-control-allow-headers') ?? '';
    expect(allowedHeaders).toContain('X-Telemetry-App');
    expect(allowedHeaders).toContain('X-Telemetry-Release');
    expect(allowedHeaders).toContain('X-Telemetry-Platform');
    expect(allowedHeaders).toContain('X-Bubai-App');
    expect(allowedHeaders).toContain('X-Bubai-Release');
    expect(allowedHeaders).toContain('X-Bubai-Platform');

    // 2) Diagnostics upload with X-Telemetry-* prioritized over legacy X-Bubai-*
    const primaryRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/diagnostics', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer diag-token-xyz',
          'Content-Type': 'text/plain',
          'X-Telemetry-App': 'desktop',
          'X-Telemetry-Release': 'bubai-desktop@0.1.20',
          'X-Telemetry-Platform': 'macos',
          'X-Bubai-App': 'cli',
          'X-Bubai-Release': 'legacy@0.0.1',
          'X-Bubai-Platform': 'legacy-os',
          'X-Telemetry-Sync': '1',
        },
        body: 'desktop diagnostic line',
      }),
      env,
    );
    expect(primaryRes.status).toBe(201);
    const firstPayload = written[0]!.jsonPayload as Record<string, unknown>;
    expect(firstPayload.stream).toBe('diagnostic_index');
    expect(firstPayload.app).toBe('desktop');
    expect(firstPayload.release).toBe('bubai-desktop@0.1.20');
    expect(firstPayload.platform).toBe('macos');

    // 3) Diagnostics upload with legacy X-Bubai-* headers still accepted for older clients
    const legacyRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/diagnostics', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer diag-token-xyz',
          'Content-Type': 'text/plain',
          'X-Bubai-App': 'cli',
          'X-Bubai-Release': 'bubai-cli@0.1.29',
          'X-Bubai-Platform': 'darwin',
          'X-Telemetry-Sync': '1',
        },
        body: 'legacy cli diagnostic line',
      }),
      env,
    );
    expect(legacyRes.status).toBe(201);
    const secondPayload = written[1]!.jsonPayload as Record<string, unknown>;
    expect(secondPayload.stream).toBe('diagnostic_index');
    expect(secondPayload.app).toBe('cli');
    expect(secondPayload.release).toBe('bubai-cli@0.1.29');
    expect(secondPayload.platform).toBe('darwin');
  });
});
