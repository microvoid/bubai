import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { REDACTED_VALUE } from '@bubai/telemetry';
import { describe, expect, it, vi } from 'vitest';
import {
  gzipCompress,
  toArrayBuffer,
  utf8ByteLength,
  utf8Decode,
  utf8Encode,
} from './crypto-utils.js';
import {
  D1_MAX_BATCH_SIZE,
  D1_MAX_JSON_PAYLOAD_BYTES,
  QUERY_DAU_SQL,
  QUERY_SUMMARY_DIAGNOSTICS_SQL,
  QUERY_SUMMARY_ERRORS_SQL,
  QUERY_SUMMARY_POSTHOG_SQL,
  QUERY_SUMMARY_SERVER_SQL,
  QUERY_TOP_ERRORS_SQL,
  QUERY_TURN_TIMELINE_SQL,
  pruneExpiredTelemetry,
  serializeJsonWithLimit,
  writeRecordsToD1,
} from './d1-sink.js';
import { CLOUD_LOGGING_WRITE_URL } from './gcp-logging.js';
import defaultWorker, { createTelemetryWorker } from './index.js';
import {
  type D1DatabaseLike,
  type D1ExecResultLike,
  type D1PreparedStatementLike,
  type D1ResultLike,
  INGEST_MAX_BODY_BYTES,
  type R2BucketLike,
  type R2ObjectLike,
  type R2PutOptions,
  type TelemetryWorkerEnv,
} from './types.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const MIGRATION_0001_PATH = resolve(THIS_DIR, '../../migrations/0001_telemetry.sql');
const MIGRATION_0001_SQL = readFileSync(MIGRATION_0001_PATH, 'utf8');

class InMemoryR2Bucket implements R2BucketLike {
  readonly store = new Map<string, Uint8Array>();

  async get(key: string): Promise<R2ObjectLike | null> {
    const bytes = this.store.get(key);
    if (!bytes) return null;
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
    _options?: R2PutOptions,
  ): Promise<R2ObjectLike | null> {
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
      bytes = new Uint8Array(0);
    }
    this.store.set(key, bytes);
    return {
      size: bytes.byteLength,
      body: bytes,
      async text() {
        return utf8Decode(bytes);
      },
      async arrayBuffer() {
        return toArrayBuffer(bytes);
      },
    };
  }

  async head(key: string): Promise<R2ObjectLike | null> {
    const bytes = this.store.get(key);
    if (!bytes) return null;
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

class SqliteD1Statement implements D1PreparedStatementLike {
  readonly sql: string;
  readonly params: SQLInputValue[];
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync, sql: string, params: SQLInputValue[] = []) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }

  bind(...values: unknown[]): D1PreparedStatementLike {
    const normalized: SQLInputValue[] = values.map((v) => {
      if (v === undefined || v === null) return null;
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint') return v;
      if (v instanceof Uint8Array) return v;
      return String(v);
    });
    return new SqliteD1Statement(this.db, this.sql, normalized);
  }

  private isReadQuery(): boolean {
    const trimmed = this.sql.trimStart().toUpperCase();
    return trimmed.startsWith('SELECT') || trimmed.startsWith('PRAGMA') || trimmed.startsWith('WITH');
  }

  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    const stmt = this.db.prepare(this.sql);
    const row = stmt.get(...this.params) as Record<string, unknown> | undefined;
    if (!row) return null;
    if (colName) {
      return (row[colName] ?? null) as T | null;
    }
    return { ...row } as T;
  }

  async all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
    const stmt = this.db.prepare(this.sql);
    if (this.isReadQuery()) {
      const rows = stmt.all(...this.params).map((r) => ({ ...(r as Record<string, unknown>) }) as T);
      return {
        results: rows,
        success: true,
        meta: { rows_read: rows.length, changes: 0 },
      };
    }
    const info = stmt.run(...this.params);
    return {
      results: [],
      success: true,
      meta: {
        changed_db: Number(info.changes) > 0,
        changes: Number(info.changes),
        last_row_id: Number(info.lastInsertRowid),
      },
    };
  }

  async run<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
    return this.all<T>();
  }
}

class SqliteD1Database implements D1DatabaseLike {
  readonly sqlite: DatabaseSync;
  readonly batchSizes: number[] = [];

  constructor(initialSql = MIGRATION_0001_SQL) {
    this.sqlite = new DatabaseSync(':memory:');
    if (initialSql) {
      this.sqlite.exec(initialSql);
    }
  }

  prepare(query: string): D1PreparedStatementLike {
    return new SqliteD1Statement(this.sqlite, query);
  }

  async batch<T = Record<string, unknown>>(
    statements: D1PreparedStatementLike[],
  ): Promise<Array<D1ResultLike<T>>> {
    this.batchSizes.push(statements.length);
    const results: Array<D1ResultLike<T>> = [];
    this.sqlite.exec('BEGIN');
    try {
      for (const stmt of statements) {
        results.push(await stmt.all<T>());
      }
      this.sqlite.exec('COMMIT');
    } catch (err) {
      this.sqlite.exec('ROLLBACK');
      throw err;
    }
    return results;
  }

  async exec(query: string): Promise<D1ExecResultLike> {
    this.sqlite.exec(query);
    return { count: 1, duration: 0 };
  }

  close(): void {
    this.sqlite.close();
  }
}

function makeD1Env(
  db: D1DatabaseLike | undefined,
  overrides?: Partial<TelemetryWorkerEnv>,
): TelemetryWorkerEnv {
  return {
    TELEMETRY_ENV: 'test',
    TELEMETRY_SINK: 'd1',
    TELEMETRY_DB: db,
    SENTRY_WEB_KEY: 'web-secret-key',
    POSTHOG_API_KEYS: 'phc_web_key,phc_cli_key',
    TELEMETRY_CI_TOKEN: 'ci-token-123',
    TELEMETRY_DIAGNOSTICS_TOKEN: 'diag-token-123',
    TELEMETRY_SERVER_TOKEN: 'server-token-123',
    TELEMETRY_ADMIN_TOKEN: 'admin-token-123',
    R2_PREFIX: 'bubai/telemetry',
    CORS_ORIGINS: 'https://bubai.app',
    TELEMETRY_DAILY_BYTE_BUDGET: '10485760',
    TELEMETRY_RATE_LIMIT_PER_MIN: '120',
    SOURCEMAP_MAX_PARSE_BYTES: '16777216',
    ...overrides,
  };
}

function buildSentryEnvelope(event: Record<string, unknown>): string {
  const header = JSON.stringify({
    event_id: event.event_id ?? 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
    sent_at: '2026-12-12T00:00:00.000Z',
  });
  const payload = JSON.stringify(event);
  const itemHeader = JSON.stringify({ type: 'event', length: utf8Encode(payload).byteLength });
  return `${header}\n${itemHeader}\n${payload}\n`;
}

describe('Cloudflare D1 Telemetry Sink, Server Logs & Query API', () => {
  it('writes all 4 telemetry streams into D1 without triggering any GCP HTTP requests', async () => {
    const db = new SqliteD1Database();
    const r2 = new InMemoryR2Bucket();
    const mockFetch = vi.fn(async () => {
      throw new Error('GCP fetch must NOT be invoked in d1-only mode');
    }) as unknown as typeof fetch;

    const worker = createTelemetryWorker({ fetchFn: mockFetch });
    // Intentionally omit GCP_PROJECT_ID and GCP credentials to prove D1 works standalone
    const env = makeD1Env(db, { R2_BUCKET: r2 });

    // /healthz reports d1 sink healthy and d1Configured: true
    const healthRes = await worker.fetch(new Request('https://telemetry.bubai.app/healthz'), env);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as Record<string, unknown>;
    expect(healthJson.sink).toBe('d1');
    expect(healthJson.sinkHealthy).toBe(true);
    expect(healthJson.d1Configured).toBe(true);

    // Without TELEMETRY_DB binding, /healthz reports d1Configured: false and sinkHealthy: false
    const unconfiguredHealthRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/healthz'),
      makeD1Env(undefined),
    );
    const unconfiguredHealth = (await unconfiguredHealthRes.json()) as Record<string, unknown>;
    expect(unconfiguredHealth.sink).toBe('d1');
    expect(unconfiguredHealth.sinkHealthy).toBe(false);
    expect(unconfiguredHealth.d1Configured).toBe(false);

    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const turnId = 'turn_d1_all_4_streams';

    // 1) PostHog event -> telemetry_posthog_events
    const phRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/e/', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telemetry-Sync': '1',
          'X-Request-Id': 'req-ph-1',
          'X-Bubai-Turn-Id': turnId,
          traceparent,
        },
        body: JSON.stringify({
          api_key: 'phc_web_key',
          uuid: 'ph-uuid-1',
          event: 'turn_started',
          distinct_id: 'usr_alice',
          timestamp: '2026-12-12T01:00:00.000Z',
          properties: { $lib: 'web', release: '1.4.0', org_id: 'org_1', plan: 'pro' },
        }),
      }),
      env,
    );
    expect(phRes.status).toBe(200);

    // 2) Upload sourcemap + Sentry envelope -> telemetry_client_errors
    const mapRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/sourcemaps', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ci-token-123',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          release: 'bubai-web@1.4.0',
          filename: 'assets/app.js.map',
          map: {
            version: 3,
            file: 'assets/app.js',
            sources: ['webpack:///../src/chat.ts'],
            names: ['sendMessage'],
            mappings: 'AAMEA',
          },
        }),
      }),
      env,
    );
    expect(mapRes.status).toBe(201);

    const sentryRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/api/1/envelope/', {
        method: 'POST',
        headers: {
          'X-Sentry-Auth': 'Sentry sentry_version=7, sentry_key=web-secret-key',
          'X-Telemetry-Sync': '1',
          'X-Request-Id': 'req-err-1',
          'X-Bubai-Turn-Id': turnId,
          traceparent,
        },
        body: buildSentryEnvelope({
          event_id: 'err-evt-001',
          platform: 'javascript',
          level: 'error',
          release: 'bubai-web@1.4.0',
          timestamp: '2026-12-12T01:00:02.000Z',
          user: { id: 'usr_alice' },
          tags: { org_id: 'org_1' },
          exception: {
            values: [
              {
                type: 'TypeError',
                value: 'boom in chat',
                stacktrace: {
                  frames: [
                    {
                      filename: 'https://bubai.app/assets/app.js',
                      function: 't',
                      lineno: 1,
                      colno: 1,
                    },
                  ],
                },
              },
            ],
          },
        }),
      }),
      env,
    );
    expect(sentryRes.status).toBe(200);

    // 3) Diagnostics upload -> telemetry_diagnostic_index
    const diagRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/diagnostics', {
        method: 'POST',
        headers: {
          'X-Bubai-Diagnostics-Token': 'diag-token-123',
          'Content-Type': 'application/json',
          'X-Telemetry-App': 'desktop',
          'X-Telemetry-Release': 'bubai-desktop@1.4.0',
          'X-Telemetry-Platform': 'darwin-arm64',
          'X-Request-Id': 'req-diag-1',
          'X-Bubai-Turn-Id': turnId,
          'X-Telemetry-Sync': '1',
          traceparent,
        },
        body: JSON.stringify({
          user_id: 'usr_alice',
          org_id: 'org_1',
          note: 'diagnostic snapshot',
        }),
      }),
      env,
    );
    expect(diagRes.status).toBe(201);
    const diagJson = (await diagRes.json()) as { ticketId: string; key: string };

    // 4) Server logs upload -> telemetry_server_logs
    const srvRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/server-logs', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer server-token-123',
          'Content-Type': 'application/json',
          'X-Request-Id': 'req-srv-1',
          'X-Bubai-Turn-Id': turnId,
          'X-Telemetry-Sync': '1',
          traceparent,
        },
        body: JSON.stringify({
          records: [
            {
              id: 'srv-log-1',
              severity: 'INFO',
              service: 'bubai-api',
              release: '1.4.0',
              event: 'agent_turn_completed',
              message: 'Turn completed cleanly',
              duration_ms: 412.5,
              http_route: 'POST /api/chat/turns',
              status_code: 200,
              user_id: 'usr_alice',
              org_id: 'org_1',
              timestamp: '2026-12-12T01:00:05.000Z',
            },
          ],
        }),
      }),
      env,
    );
    expect(srvRes.status).toBe(202);
    expect(await srvRes.json()).toEqual({ ok: true, accepted: 1, dropped: 0 });

    // Confirm ZERO GCP fetch calls occurred
    expect(mockFetch).not.toHaveBeenCalled();

    // Verify all 4 tables in real SQLite
    const phRows = db.sqlite.prepare('SELECT * FROM telemetry_posthog_events').all() as Array<
      Record<string, unknown>
    >;
    expect(phRows).toHaveLength(1);
    expect(phRows[0]).toMatchObject({
      id: 'ph-uuid-1',
      day: '2026-12-12',
      event: 'turn_started',
      distinct_id: 'usr_alice',
      app: 'web',
      release: '1.4.0',
      org_id: 'org_1',
      req_id: 'req-ph-1',
      turn_id: turnId,
      trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
    });

    const errRows = db.sqlite.prepare('SELECT * FROM telemetry_client_errors').all() as Array<
      Record<string, unknown>
    >;
    expect(errRows).toHaveLength(1);
    expect(errRows[0]).toMatchObject({
      id: 'err-evt-001',
      day: '2026-12-12',
      severity: 'ERROR',
      app: 'web',
      service: 'bubai-web',
      release: '1.4.0',
      source_file: 'src/chat.ts',
      source_line: 7,
      fn_name: 'sendMessage',
      symbolicated: 1,
      user_id: 'usr_alice',
      org_id: 'org_1',
      req_id: 'req-err-1',
      turn_id: turnId,
      trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
    });

    const diagRows = db.sqlite.prepare('SELECT * FROM telemetry_diagnostic_index').all() as Array<
      Record<string, unknown>
    >;
    expect(diagRows).toHaveLength(1);
    expect(diagRows[0]).toMatchObject({
      ticket_id: diagJson.ticketId,
      object_key: diagJson.key,
      app: 'desktop',
      release: 'bubai-desktop@1.4.0',
      platform: 'darwin-arm64',
      user_id: 'usr_alice',
      org_id: 'org_1',
      req_id: 'req-diag-1',
      turn_id: turnId,
      trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
    });

    const srvRows = db.sqlite.prepare('SELECT * FROM telemetry_server_logs').all() as Array<
      Record<string, unknown>
    >;
    expect(srvRows).toHaveLength(1);
    expect(srvRows[0]).toMatchObject({
      id: 'srv-log-1',
      severity: 'INFO',
      service: 'bubai-api',
      release: '1.4.0',
      event: 'agent_turn_completed',
      message: 'Turn completed cleanly',
      duration_ms: 412.5,
      http_route: 'POST /api/chat/turns',
      status_code: 200,
      user_id: 'usr_alice',
      org_id: 'org_1',
      req_id: 'req-srv-1',
      turn_id: turnId,
      trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
    });

    db.close();
  });

  it('chunks D1 writes into batches of at most 50 and truncates JSON payloads over 64 KiB safely', async () => {
    const db = new SqliteD1Database();
    const records = Array.from({ length: 123 }, (_, i) => ({
      severity: 'INFO' as const,
      stream: 'posthog_event' as const,
      event: `batch_evt_${i}`,
      distinct_id: `u_${i}`,
      timestamp: '2026-12-12T02:00:00.000Z',
      properties: {
        $lib: 'cli',
        // First record carries an oversized 90 KiB UTF-8 payload with multi-byte chars & emojis
        ...(i === 0 ? { big: '🚀中文Payload'.repeat(9000) } : { idx: i }),
      },
    }));

    const written = await writeRecordsToD1(records, db);
    expect(written).toBe(123);
    expect(db.batchSizes).toEqual([D1_MAX_BATCH_SIZE, D1_MAX_BATCH_SIZE, 23]);

    const row0 = db.sqlite
      .prepare('SELECT properties_json FROM telemetry_posthog_events WHERE event = ?')
      .get('batch_evt_0') as { properties_json: string };
    expect(utf8ByteLength(row0.properties_json)).toBeLessThanOrEqual(D1_MAX_JSON_PAYLOAD_BYTES);
    const parsed0 = JSON.parse(row0.properties_json) as {
      _truncated: boolean;
      _originalBytes: number;
      preview: string;
    };
    expect(parsed0._truncated).toBe(true);
    expect(parsed0._originalBytes).toBeGreaterThan(D1_MAX_JSON_PAYLOAD_BYTES);
    expect(typeof parsed0.preview).toBe('string');

    // Direct serializeJsonWithLimit check with tight limit
    const tiny = serializeJsonWithLimit({ msg: '🔥'.repeat(500) }, 128);
    expect(utf8ByteLength(tiny)).toBeLessThanOrEqual(128);
    expect(() => JSON.parse(tiny)).not.toThrow();

    db.close();
  });

  it('supports d1+gcp-api dual-write with Promise.allSettled isolation on partial failure', async () => {
    const db = new SqliteD1Database();
    let gcpShouldFail = false;
    const gcpBatches: Array<Record<string, unknown>> = [];

    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === CLOUD_LOGGING_WRITE_URL) {
        if (gcpShouldFail) {
          return new Response('Upstream Logging 503', { status: 503 });
        }
        gcpBatches.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return new Response('{}', { status: 200 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const worker = createTelemetryWorker({ fetchFn: mockFetch });
    const env = makeD1Env(db, {
      TELEMETRY_SINK: 'd1+gcp-api',
      GCP_PROJECT_ID: 'bubai-dual-proj',
      GCP_ACCESS_TOKEN: 'ya29.dual-token',
    });

    // 1) Both sinks succeed
    const res1 = await worker.fetch(
      new Request('https://telemetry.bubai.app/e/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Telemetry-Sync': '1' },
        body: JSON.stringify({
          api_key: 'phc_web_key',
          uuid: 'dual-1',
          event: 'dual_ok',
          distinct_id: 'u1',
        }),
      }),
      env,
    );
    expect(res1.status).toBe(200);
    expect(gcpBatches).toHaveLength(1);
    expect(
      (db.sqlite.prepare('SELECT COUNT(*) AS c FROM telemetry_posthog_events').get() as { c: number }).c,
    ).toBe(1);

    const h1 = (await (
      await worker.fetch(new Request('https://telemetry.bubai.app/healthz'), env)
    ).json()) as Record<string, unknown>;
    expect(h1.sink).toBe('d1+gcp-api');
    expect(h1.sinkHealthy).toBe(true);
    expect(h1.d1Configured).toBe(true);

    // 2) GCP fails with 503 -> D1 STILL receives row, /healthz surfaces gcp-api error
    gcpShouldFail = true;
    const res2 = await worker.fetch(
      new Request('https://telemetry.bubai.app/e/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Telemetry-Sync': '1' },
        body: JSON.stringify({
          api_key: 'phc_web_key',
          uuid: 'dual-2',
          event: 'dual_gcp_fails',
          distinct_id: 'u2',
        }),
      }),
      env,
    );
    expect(res2.status).toBe(200);
    expect(
      (db.sqlite.prepare('SELECT COUNT(*) AS c FROM telemetry_posthog_events').get() as { c: number }).c,
    ).toBe(2);
    const h2 = (await (
      await worker.fetch(new Request('https://telemetry.bubai.app/healthz'), env)
    ).json()) as Record<string, unknown>;
    expect(h2.sinkHealthy).toBe(false);
    expect(String(h2.sinkLastError)).toContain('gcp-api:');

    // 3) D1 fails while GCP recovers -> GCP STILL receives row, /healthz surfaces d1 error
    gcpShouldFail = false;
    const failingDb: D1DatabaseLike = {
      prepare: (q) => db.prepare(q),
      exec: (q) => db.exec(q),
      batch: async () => {
        throw new Error('D1 transient write timeout');
      },
    };
    const failingD1Env = makeD1Env(failingDb, {
      TELEMETRY_SINK: 'd1+gcp-api',
      GCP_PROJECT_ID: 'bubai-dual-proj',
      GCP_ACCESS_TOKEN: 'ya29.dual-token',
    });
    const res3 = await worker.fetch(
      new Request('https://telemetry.bubai.app/e/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Telemetry-Sync': '1' },
        body: JSON.stringify({
          api_key: 'phc_web_key',
          uuid: 'dual-3',
          event: 'dual_d1_fails',
          distinct_id: 'u3',
        }),
      }),
      failingD1Env,
    );
    expect(res3.status).toBe(200);
    expect(gcpBatches).toHaveLength(2);
    const h3 = (await (
      await worker.fetch(new Request('https://telemetry.bubai.app/healthz'), failingD1Env)
    ).json()) as Record<string, unknown>;
    expect(h3.sinkHealthy).toBe(false);
    expect(String(h3.sinkLastError)).toContain('d1: D1 transient write timeout');
    expect(String(h3.sinkLastError)).not.toContain('gcp-api:');

    db.close();
  });

  it('prunes expired rows per retention policy via pruneExpiredTelemetry and worker.scheduled', async () => {
    // 1) Safe no-op when TELEMETRY_DB is not bound
    const skipped = await pruneExpiredTelemetry(makeD1Env(undefined));
    expect(skipped.skipped).toBe(true);
    expect(skipped.retentionDays).toBe(30);
    expect(skipped.errorRetentionDays).toBe(90);

    const db = new SqliteD1Database();
    const nowMs = Date.parse('2026-12-12T00:00:00.000Z');
    const dayMs = 24 * 60 * 60 * 1000;
    const tsIso = (daysAgo: number) => new Date(nowMs - daysAgo * dayMs).toISOString();

    // Seed old & fresh rows in all 4 tables
    await writeRecordsToD1(
      [
        {
          severity: 'INFO',
          stream: 'posthog_event',
          uuid: 'ph-old',
          event: 'old_ev',
          distinct_id: 'u1',
          timestamp: tsIso(35), // > 30d -> delete
          properties: { $lib: 'web' },
        },
        {
          severity: 'INFO',
          stream: 'posthog_event',
          uuid: 'ph-fresh',
          event: 'fresh_ev',
          distinct_id: 'u1',
          timestamp: tsIso(5), // < 30d -> keep
          properties: { $lib: 'web' },
        },
        {
          severity: 'INFO',
          stream: 'server',
          id: 'srv-old',
          message: 'old server log',
          timestamp: tsIso(31), // > 30d -> delete
        },
        {
          severity: 'INFO',
          stream: 'server',
          id: 'srv-fresh',
          message: 'fresh server log',
          timestamp: tsIso(10), // < 30d -> keep
        },
        {
          severity: 'ERROR',
          stream: 'client_error',
          '@type': 'type.googleapis.com/google.devtools.clouderrorreporting.v1beta1.ReportedErrorEvent',
          serviceContext: { service: 'bubai-web', version: '1.0.0' },
          message: 'old crash',
          context: {},
          timestamp: tsIso(95), // > 90d -> delete
          sentry: { event_id: 'err-old', app: 'web' },
        },
        {
          severity: 'ERROR',
          stream: 'client_error',
          '@type': 'type.googleapis.com/google.devtools.clouderrorreporting.v1beta1.ReportedErrorEvent',
          serviceContext: { service: 'bubai-web', version: '1.0.0' },
          message: 'mid-age crash',
          context: {},
          timestamp: tsIso(45), // 45d < 90d -> keep even though > 30d!
          sentry: { event_id: 'err-keep', app: 'web' },
        },
        {
          severity: 'INFO',
          stream: 'diagnostic_index',
          ticket_id: 'OLD001',
          object_key: 'k/old.gz',
          uploaded_bytes: 100,
          uploaded_at: tsIso(100), // > 90d -> delete
          timestamp: tsIso(100),
        },
        {
          severity: 'INFO',
          stream: 'diagnostic_index',
          ticket_id: 'NEW001',
          object_key: 'k/new.gz',
          uploaded_bytes: 200,
          uploaded_at: tsIso(60), // < 90d -> keep
          timestamp: tsIso(60),
        },
      ],
      db,
    );

    const pruneRes = await pruneExpiredTelemetry(makeD1Env(db), nowMs);
    expect(pruneRes.skipped).toBe(false);
    expect(pruneRes.deleted).toEqual({
      posthog_events: 1,
      server_logs: 1,
      client_errors: 1,
      diagnostic_index: 1,
    });

    expect(
      (db.sqlite.prepare('SELECT id FROM telemetry_posthog_events').all() as Array<{ id: string }>).map(
        (r) => r.id,
      ),
    ).toEqual(['ph-fresh']);
    expect(
      (db.sqlite.prepare('SELECT id FROM telemetry_server_logs').all() as Array<{ id: string }>).map(
        (r) => r.id,
      ),
    ).toEqual(['srv-fresh']);
    expect(
      (db.sqlite.prepare('SELECT id FROM telemetry_client_errors').all() as Array<{ id: string }>).map(
        (r) => r.id,
      ),
    ).toEqual(['err-keep']);
    expect(
      (
        db.sqlite
          .prepare('SELECT ticket_id FROM telemetry_diagnostic_index')
          .all() as Array<{ ticket_id: string }>
      ).map((r) => r.ticket_id),
    ).toEqual(['NEW001']);

    // Verify Worker scheduled() handler runs via ctx.waitUntil and default export exposes scheduled
    expect(typeof defaultWorker.scheduled).toBe('function');
    const pending: Promise<unknown>[] = [];
    const customEnv = makeD1Env(db, {
      TELEMETRY_D1_RETENTION_DAYS: '1',
      TELEMETRY_D1_ERROR_RETENTION_DAYS: '1',
    });
    await defaultWorker.scheduled(
      { scheduledTime: Date.now(), cron: '17 3 * * *' },
      customEnv,
      { waitUntil: (p) => pending.push(p) },
    );
    expect(pending).toHaveLength(1);
    await Promise.all(pending);

    // All remaining rows were > 1 day old relative to Date.now()
    expect(
      (db.sqlite.prepare('SELECT COUNT(*) AS c FROM telemetry_posthog_events').get() as { c: number }).c,
    ).toBe(0);
    expect(
      (db.sqlite.prepare('SELECT COUNT(*) AS c FROM telemetry_client_errors').get() as { c: number }).c,
    ).toBe(0);

    db.close();
  });

  it('enforces POST /v1/server-logs auth, batch limit, sanitization, stream forcing, and budget bypass for ERROR/CRITICAL', async () => {
    const db = new SqliteD1Database();
    const worker = createTelemetryWorker();
    const env = makeD1Env(db, {
      TELEMETRY_DAILY_BYTE_BUDGET: '250',
      TELEMETRY_RATE_LIMIT_PER_MIN: '50',
    });

    // 1) Auth checks: missing token / wrong token / unconfigured token -> 401
    const noAuth = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/server-logs', {
        method: 'POST',
        body: JSON.stringify([{ message: 'hi' }]),
      }),
      env,
    );
    expect(noAuth.status).toBe(401);

    const wrongToken = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/server-logs', {
        method: 'POST',
        headers: { Authorization: 'Bearer ci-token-123' }, // SERVER_TOKEN is configured, so CI_TOKEN must not match
        body: JSON.stringify([{ message: 'hi' }]),
      }),
      env,
    );
    expect(wrongToken.status).toBe(401);

    const unconfiguredToken = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/server-logs', {
        method: 'POST',
        headers: { Authorization: 'Bearer anything' },
        body: JSON.stringify([{ message: 'hi' }]),
      }),
      makeD1Env(db, { TELEMETRY_SERVER_TOKEN: undefined, TELEMETRY_CI_TOKEN: undefined }),
    );
    expect(unconfiguredToken.status).toBe(401);

    // Fallback to TELEMETRY_CI_TOKEN when TELEMETRY_SERVER_TOKEN is unset
    const fallbackRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/server-logs', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ci-token-123',
          'Content-Type': 'application/json',
          'X-Telemetry-Sync': '1',
        },
        body: JSON.stringify([]),
      }),
      makeD1Env(db, { TELEMETRY_SERVER_TOKEN: undefined }),
    );
    expect(fallbackRes.status).toBe(202);
    expect(await fallbackRes.json()).toEqual({ ok: true, accepted: 0, dropped: 0 });

    // 2) Batch > 100 -> 400
    const tooMany = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/server-logs', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer server-token-123',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(Array.from({ length: 101 }, (_, i) => ({ message: `m${i}` }))),
      }),
      env,
    );
    expect(tooMany.status).toBe(400);

    // 3) Oversized decompressed gzip payload (> 256 KiB) -> 413
    const bomb = await gzipCompress(utf8Encode('B'.repeat(INGEST_MAX_BODY_BYTES + 32 * 1024)));
    const bombRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/server-logs', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer server-token-123',
          'Content-Encoding': 'gzip',
          'Content-Type': 'application/json',
        },
        body: toArrayBuffer(bomb),
      }),
      env,
    );
    expect(bombRes.status).toBe(413);

    // 4) Accepts top-level array, sanitizes secrets, forces stream='server', and enforces budget circuit breaker
    // Budget is 250 bytes: first INFO consumes > 250 bytes (opens circuit), second INFO is dropped,
    // third ERROR and fourth CRITICAL bypass circuit breaker and are accepted!
    const ingestRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/server-logs', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer server-token-123',
          'Content-Type': 'application/json',
          'X-Telemetry-Sync': '1',
        },
        body: JSON.stringify([
          {
            id: 'srv-1-info-ok',
            stream: 'client_error', // must be overwritten to 'server'
            severity: 'INFO',
            message: 'Auth header Bearer super-secret-abc',
            password: 'my-secret-password',
            message_content: 'private chat text',
            pad: 'x'.repeat(180),
          },
          {
            id: 'srv-2-info-dropped',
            severity: 'INFO',
            message: 'Should be dropped by budget guard',
          },
          {
            id: 'srv-3-error-bypass',
            severity: 'ERROR',
            message: 'Database connection lost',
          },
          {
            id: 'srv-4-critical-bypass',
            level: 'fatal',
            message: 'Worker OOM imminent',
          },
        ]),
      }),
      env,
    );
    expect(ingestRes.status).toBe(202);
    expect(await ingestRes.json()).toEqual({ ok: true, accepted: 3, dropped: 1 });

    const rows = db.sqlite
      .prepare('SELECT id, severity, message, payload_json FROM telemetry_server_logs ORDER BY id ASC')
      .all() as Array<{ id: string; severity: string; message: string; payload_json: string }>;
    expect(rows.map((r) => [r.id, r.severity])).toEqual([
      ['srv-1-info-ok', 'INFO'],
      ['srv-3-error-bypass', 'ERROR'],
      ['srv-4-critical-bypass', 'CRITICAL'],
    ]);
    // Verify stream forced to 'server' and PII/secrets redacted
    expect(rows[0]!.message).toBe(`Auth header Bearer ${REDACTED_VALUE}`);
    const payload0 = JSON.parse(rows[0]!.payload_json) as Record<string, unknown>;
    expect(payload0.stream).toBe('server');
    expect(payload0.password).toBe(REDACTED_VALUE);
    expect(payload0.message_content).toBe(REDACTED_VALUE);

    db.close();
  });

  it('extracts http_route, status_code, and trace_id when writing a 5xx GcpReportedErrorEvent into telemetry_server_logs', async () => {
    const db = new SqliteD1Database();
    const worker = createTelemetryWorker();
    const env = makeD1Env(db);
    const traceId = 'abcdef0123456789abcdef0123456789';

    // 1) Via POST /v1/server-logs (production API forwarder path, without GCP_PROJECT_ID)
    const ingestRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/server-logs', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer server-token-123',
          'Content-Type': 'application/json',
          'X-Telemetry-Sync': '1',
        },
        body: JSON.stringify({
          records: [
            {
              id: 'srv-5xx-reported-1',
              '@type':
                'type.googleapis.com/google.devtools.clouderrorreporting.v1beta1.ReportedErrorEvent',
              severity: 'ERROR',
              stream: 'server',
              timestamp: '2026-12-12T02:15:00.000Z',
              serviceContext: { service: 'bubai-api', version: '1.5.0' },
              message: 'Error: Upstream DB failed',
              req_id: 'req-5xx-1',
              user_id: 'usr_500',
              org_id: 'org_500',
              'bubai.turn_id': 'turn_5xx_1',
              trace_id: traceId,
              context: {
                httpRequest: {
                  method: 'POST',
                  url: '/api/channels/ch-1/messages?channel=general',
                  responseStatusCode: 502,
                },
                user: 'usr_500',
                reportLocation: {
                  filePath: '~/Projects/bubai/apps/api/src/modules/chat.ts',
                  lineNumber: 88,
                  functionName: 'sendMessage',
                },
              },
            },
          ],
        }),
      }),
      env,
    );
    expect(ingestRes.status).toBe(202);
    expect(await ingestRes.json()).toEqual({ ok: true, accepted: 1, dropped: 0 });

    // 2) Direct writeRecordsToD1 with a 5xx GcpReportedErrorEvent
    await writeRecordsToD1(
      [
        {
          '@type':
            'type.googleapis.com/google.devtools.clouderrorreporting.v1beta1.ReportedErrorEvent',
          severity: 'ERROR',
          stream: 'server',
          timestamp: '2026-12-12T02:16:00.000Z',
          serviceContext: { service: 'bubai-api', version: '1.5.0' },
          message: 'Error: Unhandled 500',
          req_id: 'req-5xx-2',
          trace_id: traceId,
          context: {
            httpRequest: {
              method: 'GET',
              url: '/api/agents/runs',
              responseStatusCode: 500,
            },
            user: 'usr_fallback_ctx',
          },
        },
      ],
      db,
    );

    const rows = db.sqlite
      .prepare(
        'SELECT id, severity, service, release, http_route, status_code, user_id, org_id, req_id, turn_id, trace_id FROM telemetry_server_logs ORDER BY ts_ms ASC',
      )
      .all() as Array<Record<string, unknown>>;

    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      id: 'srv-5xx-reported-1',
      severity: 'ERROR',
      service: 'bubai-api',
      release: '1.5.0',
      http_route: '/api/channels/ch-1/messages?channel=general',
      status_code: 502,
      user_id: 'usr_500',
      org_id: 'org_500',
      req_id: 'req-5xx-1',
      turn_id: 'turn_5xx_1',
      trace_id: traceId,
    });
    expect(rows[1]).toMatchObject({
      severity: 'ERROR',
      service: 'bubai-api',
      release: '1.5.0',
      http_route: '/api/agents/runs',
      status_code: 500,
      user_id: 'usr_fallback_ctx',
      req_id: 'req-5xx-2',
      trace_id: traceId,
    });

    db.close();
  });

  it('serves GET /v1/query/{dau,top-errors,turn,summary} with auth, 503 check, param validation, and SQL injection safety', async () => {
    const db = new SqliteD1Database();
    const worker = createTelemetryWorker();
    const env = makeD1Env(db);

    // 1) Auth checks -> 401
    const unauth = await worker.fetch(new Request('https://telemetry.bubai.app/v1/query/dau'), env);
    expect(unauth.status).toBe(401);

    // 2) Missing D1 binding -> 503
    const noDb = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/query/summary', {
        headers: { Authorization: 'Bearer admin-token-123' },
      }),
      makeD1Env(undefined),
    );
    expect(noDb.status).toBe(503);

    // 3) Fallback to TELEMETRY_CI_TOKEN when TELEMETRY_ADMIN_TOKEN is unset (also tests empty DB summary COALESCE)
    const emptySummaryRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/query/summary?hours=24', {
        headers: { Authorization: 'Bearer ci-token-123' },
      }),
      makeD1Env(db, { TELEMETRY_ADMIN_TOKEN: undefined }),
    );
    expect(emptySummaryRes.status).toBe(200);
    const emptySummary = (await emptySummaryRes.json()) as {
      ok: boolean;
      summary: Record<string, number>;
    };
    expect(emptySummary.ok).toBe(true);
    expect(emptySummary.summary).toEqual({
      posthogEvents: 0,
      uniqueUsers: 0,
      clientErrors: 0,
      affectedUsers: 0,
      diagnosticBundles: 0,
      diagnosticBytes: 0,
      serverLogs: 0,
      serverErrors: 0,
    });

    // 4) Query param validation -> 400
    const badQueries = [
      '/v1/query/dau?days=0',
      '/v1/query/dau?days=91',
      '/v1/query/dau?days=7;DROP%20TABLE%20telemetry_posthog_events',
      '/v1/query/top-errors?hours=-1',
      '/v1/query/top-errors?limit=101',
      '/v1/query/turn',
      '/v1/query/turn?turnId=%20%20',
      '/v1/query/summary?hours=abc',
    ];
    for (const path of badQueries) {
      const badRes = await worker.fetch(
        new Request(`https://telemetry.bubai.app${path}`, {
          headers: { Authorization: 'Bearer admin-token-123' },
        }),
        env,
      );
      expect(badRes.status, `Expected 400 for ${path}`).toBe(400);
    }

    // 5) Seed realistic multi-stream data strictly on the same UTC day within the current window
    const nowMs = Date.now();
    const utcMidnightMs = Date.parse(`${new Date(nowMs).toISOString().slice(0, 10)}T00:00:00.000Z`);
    const baseMs = Math.max(utcMidnightMs + 60_000, nowMs - 60_000);
    const offsetSec = (secs: number) => new Date(baseMs - secs * 1_000).toISOString();
    const sharedTurn = 'turn_01JXYZ_TIMELINE';

    await writeRecordsToD1(
      [
        // PostHog events
        {
          severity: 'INFO',
          stream: 'posthog_event',
          uuid: 'q-ph-1',
          event: 'turn_started',
          distinct_id: 'u_1',
          timestamp: offsetSec(30),
          req_id: 'req-1',
          'bubai.turn_id': sharedTurn,
          properties: { $lib: 'web' },
        },
        {
          severity: 'INFO',
          stream: 'posthog_event',
          uuid: 'q-ph-2',
          event: 'message_sent',
          distinct_id: 'u_1',
          timestamp: offsetSec(20),
          properties: { $lib: 'web' },
        },
        {
          severity: 'INFO',
          stream: 'posthog_event',
          uuid: 'q-ph-3',
          event: 'message_sent',
          distinct_id: 'u_2',
          timestamp: offsetSec(15),
          properties: { $lib: 'web' },
        },
        {
          severity: 'INFO',
          stream: 'posthog_event',
          uuid: 'q-ph-4',
          event: 'cli_run',
          distinct_id: 'u_3',
          timestamp: offsetSec(10),
          properties: { $lib: 'cli' },
        },
        // Client errors (2 identical + 1 different)
        {
          severity: 'ERROR',
          stream: 'client_error',
          '@type': 'type.googleapis.com/google.devtools.clouderrorreporting.v1beta1.ReportedErrorEvent',
          serviceContext: { service: 'bubai-web', version: '2.0.0' },
          message: 'TypeError: null ref',
          context: {
            user: 'u_1',
            reportLocation: {
              filePath: 'src/composer.ts',
              lineNumber: 42,
              functionName: 'handleSend',
            },
          },
          timestamp: offsetSec(25),
          req_id: 'req-2',
          'bubai.turn_id': sharedTurn,
          user_id: 'u_1',
          sentry: { event_id: 'q-err-1', app: 'web', symbolicated: true },
        },
        {
          severity: 'ERROR',
          stream: 'client_error',
          '@type': 'type.googleapis.com/google.devtools.clouderrorreporting.v1beta1.ReportedErrorEvent',
          serviceContext: { service: 'bubai-web', version: '2.0.0' },
          message: 'TypeError: null ref',
          context: {
            user: 'u_2',
            reportLocation: {
              filePath: 'src/composer.ts',
              lineNumber: 42,
              functionName: 'handleSend',
            },
          },
          timestamp: offsetSec(12),
          user_id: 'u_2',
          sentry: { event_id: 'q-err-2', app: 'web', symbolicated: true },
        },
        {
          severity: 'CRITICAL',
          stream: 'client_error',
          '@type': 'type.googleapis.com/google.devtools.clouderrorreporting.v1beta1.ReportedErrorEvent',
          serviceContext: { service: 'bubai-desktop', version: '2.0.0' },
          message: 'IPC crash',
          context: {
            reportLocation: {
              filePath: 'src/ipc.ts',
              lineNumber: 99,
              functionName: 'invokeBridge',
            },
          },
          timestamp: offsetSec(8),
          user_id: 'u_1',
          sentry: { event_id: 'q-err-3', app: 'desktop', symbolicated: false },
        },
        // Diagnostics
        {
          severity: 'INFO',
          stream: 'diagnostic_index',
          ticket_id: 'DIAG99',
          object_key: 'bubai/telemetry/diagnostics/DIAG99.json.gz',
          uploaded_bytes: 4096,
          uploaded_at: offsetSec(18),
          timestamp: offsetSec(18),
          app: 'web',
          req_id: 'req-3',
          'bubai.turn_id': sharedTurn,
        },
        // Server logs
        {
          severity: 'INFO',
          stream: 'server',
          id: 'q-srv-1',
          service: 'bubai-api',
          event: 'turn_dispatched',
          message: 'Dispatched turn',
          timestamp: offsetSec(28),
          req_id: 'req-1',
          'bubai.turn_id': sharedTurn,
        },
        {
          severity: 'ERROR',
          stream: 'server',
          id: 'q-srv-2',
          service: 'bubai-api',
          event: 'llm_timeout',
          message: 'Upstream LLM timeout',
          timestamp: offsetSec(5),
          req_id: 'req-4',
          'bubai.turn_id': sharedTurn,
        },
      ],
      db,
    );

    const authHeaders = { Authorization: 'Bearer admin-token-123' };

    // GET /v1/query/dau
    const dauRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/query/dau?days=7', { headers: authHeaders }),
      env,
    );
    expect(dauRes.status).toBe(200);
    const dauJson = (await dauRes.json()) as {
      ok: boolean;
      days: number;
      rows: Array<{ day: string; app: string; dau: number; total_events: number }>;
    };
    expect(dauJson.ok).toBe(true);
    expect(dauJson.days).toBe(7);
    const webDau = dauJson.rows.find((r) => r.app === 'web');
    const cliDau = dauJson.rows.find((r) => r.app === 'cli');
    expect(webDau).toMatchObject({ app: 'web', dau: 2, total_events: 3 });
    expect(cliDau).toMatchObject({ app: 'cli', dau: 1, total_events: 1 });

    // GET /v1/query/top-errors
    const topErrRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/query/top-errors?hours=24&limit=10', {
        headers: authHeaders,
      }),
      env,
    );
    expect(topErrRes.status).toBe(200);
    const topErrJson = (await topErrRes.json()) as {
      ok: boolean;
      rows: Array<{
        app: string;
        source_file: string;
        source_line: number;
        fn_name: string;
        occurrences: number;
      }>;
    };
    expect(topErrJson.rows).toHaveLength(2);
    expect(topErrJson.rows[0]).toMatchObject({
      app: 'web',
      source_file: 'src/composer.ts',
      source_line: 42,
      fn_name: 'handleSend',
      occurrences: 2,
    });
    expect(topErrJson.rows[1]).toMatchObject({
      app: 'desktop',
      source_file: 'src/ipc.ts',
      source_line: 99,
      occurrences: 1,
    });

    // GET /v1/query/turn (cross-stream chronological timeline)
    const turnRes = await worker.fetch(
      new Request(
        `https://telemetry.bubai.app/v1/query/turn?turnId=${encodeURIComponent(sharedTurn)}`,
        { headers: authHeaders },
      ),
      env,
    );
    expect(turnRes.status).toBe(200);
    const turnJson = (await turnRes.json()) as {
      ok: boolean;
      turnId: string;
      rows: Array<{ stream: string; summary: string; severity: string }>;
    };
    expect(turnJson.turnId).toBe(sharedTurn);
    expect(turnJson.rows.map((r) => [r.stream, r.summary])).toEqual([
      ['posthog_event', 'turn_started'],
      ['server', 'turn_dispatched'],
      ['client_error', 'TypeError: null ref'],
      ['diagnostic_index', 'DIAG99'],
      ['server', 'llm_timeout'],
    ]);

    // SQL injection attempt on turnId returns 0 rows safely (parameterized bind)
    const sqliRes = await worker.fetch(
      new Request(
        `https://telemetry.bubai.app/v1/query/turn?turnId=${encodeURIComponent("' OR '1'='1")}`,
        { headers: authHeaders },
      ),
      env,
    );
    expect(sqliRes.status).toBe(200);
    const sqliJson = (await sqliRes.json()) as { rows: unknown[] };
    expect(sqliJson.rows).toHaveLength(0);

    // GET /v1/query/summary
    const summaryRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/query/summary?hours=24', {
        headers: authHeaders,
      }),
      env,
    );
    expect(summaryRes.status).toBe(200);
    const summaryJson = (await summaryRes.json()) as {
      ok: boolean;
      summary: Record<string, number>;
    };
    expect(summaryJson.summary).toEqual({
      posthogEvents: 4,
      uniqueUsers: 3,
      clientErrors: 3,
      affectedUsers: 2,
      diagnosticBundles: 1,
      diagnosticBytes: 4096,
      serverLogs: 2,
      serverErrors: 1,
    });

    db.close();
  });

  it('validates 0001_telemetry.sql migration and all dashboard SQL queries against local sqlite3 CLI', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bubai-d1-sqlite-test-'));
    const dbFile = join(tempDir, 'telemetry.sqlite');
    try {
      // 1) Apply migration script via real sqlite3 CLI
      execFileSync('sqlite3', [dbFile], { input: MIGRATION_0001_SQL, stdio: 'pipe' });

      // 2) Confirm all 4 tables exist
      const tablesOut = execFileSync(
        'sqlite3',
        [dbFile, "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name;"],
        { encoding: 'utf8' },
      )
        .trim()
        .split('\n');
      expect(tablesOut).toEqual([
        'telemetry_client_errors',
        'telemetry_diagnostic_index',
        'telemetry_posthog_events',
        'telemetry_server_logs',
      ]);

      // 3) Run EXPLAIN QUERY PLAN for every dashboard SQL query via sqlite3 CLI (substituting literals for ?)
      const sampleQueries = [
        QUERY_DAU_SQL.replace('?', '0'),
        QUERY_TOP_ERRORS_SQL.replace('?', '0').replace('?', '10'),
        QUERY_TURN_TIMELINE_SQL.replace('?', "'turn_1'")
          .replace('?', "'turn_1'")
          .replace('?', "'turn_1'")
          .replace('?', "'turn_1'")
          .replace('?', '100'),
        QUERY_SUMMARY_POSTHOG_SQL.replace('?', '0'),
        QUERY_SUMMARY_ERRORS_SQL.replace('?', '0'),
        QUERY_SUMMARY_DIAGNOSTICS_SQL.replace('?', '0'),
        QUERY_SUMMARY_SERVER_SQL.replace('?', '0'),
      ];

      const verifyScript = sampleQueries.map((q) => `EXPLAIN QUERY PLAN ${q};`).join('\n');
      const planOut = execFileSync('sqlite3', [dbFile], {
        input: verifyScript,
        encoding: 'utf8',
      });
      // Confirm partial turn_id indexes are recognized by SQLite planner
      expect(planOut).toContain('idx_posthog_turn_id');
      expect(planOut).toContain('idx_client_errors_turn_id');
      expect(planOut).toContain('idx_diagnostic_index_turn_id');
      expect(planOut).toContain('idx_server_logs_turn_id');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
