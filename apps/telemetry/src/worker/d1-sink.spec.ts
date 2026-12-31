import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { REDACTED_VALUE } from '@bubai/telemetry';
import { describe, expect, it, vi } from 'vitest';
import {
  AE_MAX_DATAPOINTS_PER_REQUEST,
  AE_MAX_INDEX_BYTES,
  AE_MAX_TOTAL_BLOB_BYTES,
  buildAnalyticsEngineDataPoint,
  computeErrorFingerprint,
  extractNormalizedEvent,
  fitBlobsWithinByteLimit,
  queryDauFromAnalyticsEngine,
  resolveD1PosthogMode,
  validateAnalyticsDatasetName,
  writeRecordsToAnalyticsEngine,
} from './cf-sinks.js';
import {
  decompressWithLimit,
  gzipCompress,
  toArrayBuffer,
  utf8ByteLength,
  utf8Decode,
  utf8Encode,
} from './crypto-utils.js';
import {
  D1_MAX_BATCH_SIZE,
  D1_MAX_EXTRA_JSON_BYTES,
  DELETE_EXPIRED_EVENTS_BATCH_SQL,
  QUERY_DAU_SQL,
  QUERY_EVENTS_BASE_SQL,
  QUERY_SUMMARY_DIAGNOSTICS_SQL,
  QUERY_SUMMARY_ERRORS_SQL,
  QUERY_SUMMARY_POSTHOG_SQL,
  QUERY_SUMMARY_SERVER_SQL,
  QUERY_TOP_ERRORS_SQL,
  QUERY_TRACE_TIMELINE_SQL,
  QUERY_TURN_TIMELINE_SQL,
  SELECT_EXPIRED_EVENTS_FOR_ARCHIVE_SQL,
  pruneExpiredTelemetry,
  queryTraceTimeline,
  serializeJsonWithLimit,
  writeRecordsToD1,
} from './d1-sink.js';
import { CLOUD_LOGGING_WRITE_URL } from './gcp-logging.js';
import defaultWorker, { createTelemetryWorker } from './index.js';
import {
  type AnalyticsEngineDataPoint,
  type AnalyticsEngineDatasetLike,
  type AnalyticsSqlBindingLike,
  type AnalyticsSqlQueryOptions,
  type AnalyticsSqlQueryResult,
  type D1DatabaseLike,
  type D1ExecResultLike,
  type D1PreparedStatementLike,
  type D1ResultLike,
  INGEST_MAX_BODY_BYTES,
  type PipelineBindingLike,
  type R2BucketLike,
  type R2ObjectLike,
  type R2PutOptions,
  type TelemetryWorkerEnv,
} from './types.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const MIGRATION_0001_PATH = resolve(THIS_DIR, '../../migrations/0001_telemetry.sql');
const MIGRATION_0002_PATH = resolve(THIS_DIR, '../../migrations/0002_cf_telemetry_v2.sql');
const DROP_V1_SCRIPT_PATH = resolve(THIS_DIR, '../../scripts/drop-legacy-v1-tables.sql');
const MIGRATION_0001_SQL = readFileSync(MIGRATION_0001_PATH, 'utf8');
const MIGRATION_0002_SQL = readFileSync(MIGRATION_0002_PATH, 'utf8');
const DROP_V1_SQL = readFileSync(DROP_V1_SCRIPT_PATH, 'utf8');
const FULL_V2_SCHEMA_SQL = `${MIGRATION_0001_SQL}\n${MIGRATION_0002_SQL}`;

class InMemoryR2Bucket implements R2BucketLike {
  readonly store = new Map<string, { bytes: Uint8Array; options?: R2PutOptions }>();
  failPutError: Error | null = null;
  putCalls = 0;

  async get(key: string): Promise<R2ObjectLike | null> {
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
    if (this.failPutError) {
      throw this.failPutError;
    }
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
    this.store.set(key, { bytes, options });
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
    const entry = this.store.get(key);
    if (!entry) return null;
    return {
      size: entry.bytes.byteLength,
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

class InMemoryAnalyticsEngine implements AnalyticsEngineDatasetLike {
  readonly points: AnalyticsEngineDataPoint[] = [];
  failError: Error | null = null;

  writeDataPoint(event?: AnalyticsEngineDataPoint): void {
    if (this.failError) {
      throw this.failError;
    }
    if (event) {
      this.points.push(event);
    }
  }
}

class InMemoryPipeline implements PipelineBindingLike {
  readonly batches: Array<Record<string, unknown>[]> = [];
  failError: Error | null = null;

  async send(records: Record<string, unknown>[]): Promise<void> {
    if (this.failError) {
      throw this.failError;
    }
    this.batches.push(records);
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

  constructor(initialSql = FULL_V2_SCHEMA_SQL) {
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

describe('Pure Cloudflare Telemetry v2 (AE + D1 v2 + R2 Cold Archive + Basin Pipelines)', () => {
  it('writes all 4 streams into D1 v2 (telemetry_events + telemetry_error_issues + diagnostic_index) with zero GCP HTTP calls', async () => {
    const db = new SqliteD1Database();
    const r2 = new InMemoryR2Bucket();
    const ae = new InMemoryAnalyticsEngine();
    const mockFetch = vi.fn(async () => {
      throw new Error('GCP fetch must NOT be invoked in pure CF mode');
    }) as unknown as typeof fetch;

    const worker = createTelemetryWorker({ fetchFn: mockFetch });
    // Default TELEMETRY_SINK omitted -> resolves to "cf"
    const env = makeD1Env(db, {
      TELEMETRY_SINK: undefined,
      R2_BUCKET: r2,
      TELEMETRY_AE: ae,
    });

    // /healthz reports pure CF capabilities
    const healthRes = await worker.fetch(new Request('https://telemetry.bubai.app/healthz'), env);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as Record<string, unknown>;
    expect(healthJson).toMatchObject({
      sink: 'cf',
      sinkHealthy: true,
      d1Configured: true,
      analyticsEngineConfigured: true,
      analyticsSqlConfigured: false,
      pipelineConfigured: false,
      d1PosthogMode: 'all',
      r2ArchiveOnPrune: true,
    });

    // Without TELEMETRY_DB in explicit d1 mode, /healthz reports unhealthy
    const unconfiguredHealthRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/healthz'),
      makeD1Env(undefined),
    );
    const unconfiguredHealth = (await unconfiguredHealthRes.json()) as Record<string, unknown>;
    expect(unconfiguredHealth.sink).toBe('d1');
    expect(unconfiguredHealth.sinkHealthy).toBe(false);
    expect(unconfiguredHealth.d1Configured).toBe(false);

    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const turnId = 'turn_cf_v2_all_4_streams';

    // 1) PostHog event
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
          properties: {
            $lib: 'web',
            release: '1.4.0',
            org_id: 'org_1',
            duration_ms: 88,
            plan: 'pro',
          },
        }),
      }),
      env,
    );
    expect(phRes.status).toBe(200);

    // 2) SourceMap + Sentry envelope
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

    // 3) Diagnostics upload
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

    // 4) Server log upload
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
              custom_tag: 'keep-in-extra',
              timestamp: '2026-12-12T01:00:05.000Z',
            },
          ],
        }),
      }),
      env,
    );
    expect(srvRes.status).toBe(202);
    expect(await srvRes.json()).toEqual({ ok: true, accepted: 1, dropped: 0 });

    // Confirm ZERO GCP fetch calls and 4 AE data points written
    expect(mockFetch).not.toHaveBeenCalled();
    expect(ae.points).toHaveLength(4);

    // Verify unified telemetry_events has all 4 streams
    const events = db.sqlite
      .prepare('SELECT * FROM telemetry_events ORDER BY seq ASC')
      .all() as Array<Record<string, unknown>>;
    expect(events).toHaveLength(4);

    // PostHog event: promoted fields stripped from extra_json, custom prop kept
    expect(events[0]).toMatchObject({
      event_id: 'ph-uuid-1',
      day_key: 20261212,
      stream: 'posthog_event',
      severity_num: 9,
      app: 'web',
      service: 'web',
      release: '1.4.0',
      event: 'turn_started',
      actor_id: 'usr_alice',
      org_id: 'org_1',
      req_id: 'req-ph-1',
      turn_id: turnId,
      trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
      duration_ms: 88,
    });
    const phExtra = JSON.parse(String(events[0]!.extra_json)) as Record<string, unknown>;
    expect(phExtra).toEqual({ plan: 'pro' });
    expect(phExtra.release).toBeUndefined();
    expect(phExtra.org_id).toBeUndefined();
    expect(phExtra.duration_ms).toBeUndefined();

    // Client error: event stores deterministic SHA-256 fingerprint + issue row upserted
    expect(events[1]).toMatchObject({
      event_id: 'err-evt-001',
      day_key: 20261212,
      stream: 'client_error',
      severity_num: 17,
      app: 'web',
      service: 'bubai-web',
      release: '1.4.0',
      actor_id: 'usr_alice',
      turn_id: turnId,
      trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
    });
    expect(String(events[1]!.event)).toMatch(/^[0-9a-f]{64}$/);

    const issues = db.sqlite
      .prepare('SELECT * FROM telemetry_error_issues')
      .all() as Array<Record<string, unknown>>;
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      fingerprint: events[1]!.event,
      app: 'web',
      service: 'bubai-web',
      severity_num: 17,
      source_file: 'src/chat.ts',
      source_line: 7,
      fn_name: 'sendMessage',
      symbolicated: 1,
      first_release: '1.4.0',
      last_release: '1.4.0',
      occurrences: 1,
      last_event_id: 'err-evt-001',
      last_turn_id: turnId,
      last_trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
    });

    // Diagnostic index written both to telemetry_diagnostic_index and marker row in telemetry_events
    expect(events[2]).toMatchObject({
      event_id: diagJson.ticketId,
      stream: 'diagnostic_index',
      severity_num: 9,
      app: 'desktop',
      service: 'desktop',
      event: diagJson.ticketId,
      turn_id: turnId,
      trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
    });
    const diagRows = db.sqlite
      .prepare('SELECT * FROM telemetry_diagnostic_index')
      .all() as Array<Record<string, unknown>>;
    expect(diagRows).toHaveLength(1);
    expect(diagRows[0]).toMatchObject({
      ticket_id: diagJson.ticketId,
      object_key: diagJson.key,
      app: 'desktop',
      release: 'bubai-desktop@1.4.0',
      platform: 'darwin-arm64',
      trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
    });

    // Server log: promoted scalar columns extracted & stripped from extra_json
    expect(events[3]).toMatchObject({
      event_id: 'srv-log-1',
      stream: 'server',
      severity_num: 9,
      app: 'api',
      service: 'bubai-api',
      release: '1.4.0',
      event: 'agent_turn_completed',
      message: 'Turn completed cleanly',
      duration_ms: 412.5,
      http_route: 'POST /api/chat/turns',
      status_code: 200,
      actor_id: 'usr_alice',
      org_id: 'org_1',
      req_id: 'req-srv-1',
      turn_id: turnId,
      trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
    });
    const srvExtra = JSON.parse(String(events[3]!.extra_json)) as Record<string, unknown>;
    expect(srvExtra).toEqual({ custom_tag: 'keep-in-extra' });
    expect(srvExtra.timestamp).toBeUndefined();
    expect(srvExtra.severity).toBeUndefined();
    expect(srvExtra.http_route).toBeUndefined();
    expect(srvExtra.status_code).toBeUndefined();

    db.close();
  });

  it('chunks D1 writes into batches of <=50 and truncates extra_json safely at 32 KiB', async () => {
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
      .prepare("SELECT extra_json FROM telemetry_events WHERE stream = 'posthog_event' AND event = ?")
      .get('batch_evt_0') as { extra_json: string };
    expect(utf8ByteLength(row0.extra_json)).toBeLessThanOrEqual(D1_MAX_EXTRA_JSON_BYTES);
    const parsed0 = JSON.parse(row0.extra_json) as {
      _truncated: boolean;
      _originalBytes: number;
      preview: string;
    };
    expect(parsed0._truncated).toBe(true);
    expect(parsed0._originalBytes).toBeGreaterThan(D1_MAX_EXTRA_JSON_BYTES);
    expect(typeof parsed0.preview).toBe('string');

    const tiny = serializeJsonWithLimit({ msg: '🔥'.repeat(500) }, 128);
    expect(utf8ByteLength(tiny)).toBeLessThanOrEqual(128);
    expect(() => JSON.parse(tiny)).not.toThrow();

    db.close();
  });

  it('[Counterexample 1] preserves D1 rows (0 deleted) and records archiveErrors when R2 cold-archive PUT fails; archives gzipped NDJSON when PUT succeeds', async () => {
    const db = new SqliteD1Database();
    const r2 = new InMemoryR2Bucket();
    const nowMs = Date.parse('2026-12-12T00:00:00.000Z');
    const dayMs = 24 * 60 * 60 * 1000;
    const tsIso = (daysAgo: number) => new Date(nowMs - daysAgo * dayMs).toISOString();

    await writeRecordsToD1(
      [
        {
          severity: 'INFO',
          stream: 'posthog_event',
          uuid: 'arch-ph-old-1',
          event: 'old_ev_1',
          distinct_id: 'u1',
          timestamp: tsIso(40),
          properties: { $lib: 'web', step: 1 },
        },
        {
          severity: 'INFO',
          stream: 'posthog_event',
          uuid: 'arch-ph-old-2',
          event: 'old_ev_2',
          distinct_id: 'u2',
          timestamp: tsIso(35),
          properties: { $lib: 'web', step: 2 },
        },
        {
          severity: 'INFO',
          stream: 'posthog_event',
          uuid: 'arch-ph-fresh',
          event: 'fresh_ev',
          distinct_id: 'u1',
          timestamp: tsIso(2),
          properties: { $lib: 'web' },
        },
        {
          severity: 'ERROR',
          stream: 'client_error',
          '@type': 'type.googleapis.com/google.devtools.clouderrorreporting.v1beta1.ReportedErrorEvent',
          serviceContext: { service: 'bubai-web', version: '1.0.0' },
          message: 'TypeError: old crash',
          context: { reportLocation: { filePath: 'src/old.ts', lineNumber: 12, functionName: 'run' } },
          timestamp: tsIso(95),
          sentry: { event_id: 'arch-err-old', app: 'web' },
        },
      ],
      db,
    );

    // 1) Inject R2 PUT failure -> MUST delete 0 rows and record archiveErrors!
    r2.failPutError = new Error('R2 temporary 503 storage outage');
    const failedPrune = await pruneExpiredTelemetry(
      makeD1Env(db, {
        R2_BUCKET: r2,
        TELEMETRY_R2_ARCHIVE_ON_PRUNE: '1',
      }),
      nowMs,
    );
    expect(failedPrune.skipped).toBe(false);
    expect(failedPrune.deleted).toEqual({
      posthog_events: 0,
      server_logs: 0,
      client_errors: 0,
      diagnostic_events: 0,
      diagnostic_index: 0,
      error_issues: 0,
    });
    expect(failedPrune.archivedObjects).toHaveLength(0);
    expect(failedPrune.archiveErrors).toHaveLength(2); // posthog_event + client_error
    expect(failedPrune.archiveErrors[0]!.error).toContain('R2 temporary 503');
    // Verify 0 D1 rows were deleted
    expect(
      (db.sqlite.prepare('SELECT COUNT(*) AS c FROM telemetry_events').get() as { c: number }).c,
    ).toBe(4);
    expect(
      (db.sqlite.prepare('SELECT COUNT(*) AS c FROM telemetry_error_issues').get() as { c: number })
        .c,
    ).toBe(1);

    // 2) R2 recovers -> archives gzipped NDJSON to `${r2Prefix}/archive/dt=YYYY-MM-DD/${stream}-${minSeq}-${maxSeq}.ndjson.gz` THEN deletes expired rows
    r2.failPutError = null;
    const okPrune = await pruneExpiredTelemetry(
      makeD1Env(db, {
        R2_BUCKET: r2,
        TELEMETRY_R2_ARCHIVE_ON_PRUNE: '1',
      }),
      nowMs,
    );
    expect(okPrune.archiveErrors).toHaveLength(0);
    expect(okPrune.deleted).toEqual({
      posthog_events: 2,
      server_logs: 0,
      client_errors: 1,
      diagnostic_events: 0,
      diagnostic_index: 0,
      error_issues: 1,
    });
    expect(okPrune.archivedRows).toBe(3);
    expect(okPrune.archivedObjects).toHaveLength(2);

    const phArchiveKey = okPrune.archivedObjects.find((k) => k.includes('/posthog_event-'))!;
    expect(phArchiveKey).toMatch(
      /^bubai\/telemetry\/archive\/dt=\d{4}-\d{2}-\d{2}\/posthog_event-\d+-\d+\.ndjson\.gz$/,
    );
    const storedGz = r2.store.get(phArchiveKey)!;
    const gunzipped = utf8Decode(await decompressWithLimit(storedGz.bytes, 'gzip', 1024 * 1024));
    const lines = gunzipped
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toHaveLength(2);
    expect(lines.map((l) => l.event_id)).toEqual(['arch-ph-old-1', 'arch-ph-old-2']);

    // Fresh row survives
    expect(
      (db.sqlite.prepare('SELECT event_id FROM telemetry_events').all() as Array<{ event_id: string }>).map(
        (r) => r.event_id,
      ),
    ).toEqual(['arch-ph-fresh']);
    expect(
      (db.sqlite.prepare('SELECT COUNT(*) AS c FROM telemetry_error_issues').get() as { c: number })
        .c,
    ).toBe(0);

    // 3) TELEMETRY_R2_ARCHIVE_ON_PRUNE = "0" skips R2 PUT and still prunes
    const putsBefore = r2.putCalls;
    const noArchivePrune = await pruneExpiredTelemetry(
      makeD1Env(db, {
        R2_BUCKET: r2,
        TELEMETRY_R2_ARCHIVE_ON_PRUNE: '0',
        TELEMETRY_D1_RETENTION_DAYS: '1',
      }),
      nowMs,
    );
    expect(r2.putCalls).toBe(putsBefore);
    expect(noArchivePrune.deleted.posthog_events).toBe(1);
    expect(noArchivePrune.archivedObjects).toHaveLength(0);

    db.close();
  });

  it('[Counterexample 2] merges same-callsite errors across releases (1.4.0 vs 1.5.0) into 1 fingerprint while keeping distinct stackless errors separate', async () => {
    const db = new SqliteD1Database();
    const worker = createTelemetryWorker();
    const env = makeD1Env(db);
    const nowMs = Date.now();
    const t1 = new Date(nowMs - 60_000).toISOString();
    const t2 = new Date(nowMs - 30_000).toISOString();
    const t3 = new Date(nowMs - 20_000).toISOString();
    const t4 = new Date(nowMs - 10_000).toISOString();

    await writeRecordsToD1(
      [
        // Cross-release same callsite (release 1.4.0 line 42 vs release 1.5.0 line 57) -> MUST merge!
        {
          severity: 'ERROR',
          stream: 'client_error',
          '@type': 'type.googleapis.com/google.devtools.clouderrorreporting.v1beta1.ReportedErrorEvent',
          serviceContext: { service: 'bubai-web', version: '1.4.0' },
          message: 'TypeError: Cannot read properties of undefined (req 1001)',
          context: {
            reportLocation: {
              filePath: 'src/composer.ts',
              lineNumber: 42,
              functionName: 'handleSend',
            },
          },
          timestamp: t1,
          sentry: { event_id: 'fp-err-1', app: 'web', symbolicated: true },
        },
        {
          severity: 'ERROR',
          stream: 'client_error',
          '@type': 'type.googleapis.com/google.devtools.clouderrorreporting.v1beta1.ReportedErrorEvent',
          serviceContext: { service: 'bubai-web', version: '1.5.0' },
          message: 'TypeError: Cannot read properties of undefined (req 9999)',
          context: {
            reportLocation: {
              filePath: 'src/composer.ts',
              lineNumber: 57,
              functionName: 'handleSend',
            },
          },
          timestamp: t2,
          sentry: { event_id: 'fp-err-2', app: 'web', symbolicated: true },
        },
        // Two DIFFERENT stackless errors (source_file = NULL) -> MUST NOT merge!
        {
          severity: 'ERROR',
          stream: 'client_error',
          '@type': 'type.googleapis.com/google.devtools.clouderrorreporting.v1beta1.ReportedErrorEvent',
          serviceContext: { service: 'bubai-web', version: '1.5.0' },
          message: 'NetworkError: Failed to connect to gateway',
          context: {},
          timestamp: t3,
          sentry: { event_id: 'fp-stackless-1', app: 'web', symbolicated: false },
        },
        {
          severity: 'ERROR',
          stream: 'client_error',
          '@type': 'type.googleapis.com/google.devtools.clouderrorreporting.v1beta1.ReportedErrorEvent',
          serviceContext: { service: 'bubai-web', version: '1.5.0' },
          message: 'QuotaExceededError: IndexedDB storage quota exceeded',
          context: {},
          timestamp: t4,
          sentry: { event_id: 'fp-stackless-2', app: 'web', symbolicated: false },
        },
      ],
      db,
    );

    // Direct fingerprint check: volatile UUID / hex / number normalized to same fingerprint
    const fpVolatileA = await computeErrorFingerprint({
      app: 'web',
      service: 'bubai-web',
      sourceFile: null,
      fnName: null,
      message:
        'Request 550e8400-e29b-41d4-a716-446655440000 failed at 0xdeadbeef1234 after 300ms',
    });
    const fpVolatileB = await computeErrorFingerprint({
      app: 'web',
      service: 'bubai-web',
      sourceFile: null,
      fnName: null,
      message:
        'Request 123e4567-e89b-12d3-a456-426614174000 failed at 0xcafebabe9876 after 950ms',
    });
    expect(fpVolatileA).toBe(fpVolatileB);
    expect(fpVolatileA).toMatch(/^[0-9a-f]{64}$/);

    // Query /v1/query/top-errors
    const res = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/query/top-errors?hours=24&limit=10', {
        headers: { Authorization: 'Bearer admin-token-123' },
      }),
      env,
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      rows: Array<{
        fingerprint: string;
        app: string;
        service: string;
        release: string;
        first_release: string | null;
        source_file: string | null;
        source_line: number | null;
        fn_name: string | null;
        first_seen: string;
        last_seen: string;
        occurrences: number;
        total_occurrences: number;
        sample_message: string;
      }>;
    };

    // 3 distinct issues: 1 merged cross-release callsite + 2 separate stackless errors
    expect(json.rows).toHaveLength(3);
    expect(json.rows[0]).toMatchObject({
      app: 'web',
      service: 'bubai-web',
      first_release: '1.4.0',
      release: '1.5.0',
      source_file: 'src/composer.ts',
      source_line: 57,
      fn_name: 'handleSend',
      occurrences: 2,
      total_occurrences: 2,
      first_seen: t1,
      last_seen: t2,
    });
    expect(json.rows[0]!.fingerprint).toMatch(/^[0-9a-f]{64}$/);

    const stacklessRows = json.rows.filter((r) => r.source_file === null);
    expect(stacklessRows).toHaveLength(2);
    expect(stacklessRows[0]!.fingerprint).not.toBe(stacklessRows[1]!.fingerprint);
    expect(stacklessRows.every((r) => r.occurrences === 1)).toBe(true);

    db.close();
  });

  it('[Counterexample 3] enforces batched prune cap (12 expired rows, batchSize=5, maxBatches=2 -> deletes 10, leaves 2) and uses strictly 5 bounded bind params without losing out-of-order rows', async () => {
    // Assert DELETE_EXPIRED_EVENTS_BATCH_SQL uses strictly 5 `?` placeholders (never IN(..., 5000))
    const placeholderCount = (DELETE_EXPIRED_EVENTS_BATCH_SQL.match(/\?/g) ?? []).length;
    expect(placeholderCount).toBe(5);
    expect(DELETE_EXPIRED_EVENTS_BATCH_SQL).toContain('WHERE stream = ?');
    expect(DELETE_EXPIRED_EVENTS_BATCH_SQL).toContain('AND ts_ms <= ?');
    expect(DELETE_EXPIRED_EVENTS_BATCH_SQL).toContain('AND (ts_ms < ? OR seq <= ?)');
    expect(DELETE_EXPIRED_EVENTS_BATCH_SQL).toContain('AND seq <= ?');

    const db = new SqliteD1Database();
    const r2 = new InMemoryR2Bucket();
    const nowMs = Date.parse('2026-12-12T00:00:00.000Z');
    const dayMs = 24 * 60 * 60 * 1000;

    // Seed 12 expired PostHog rows with deliberately out-of-order timestamps + 1 fresh row
    const records = Array.from({ length: 12 }, (_, i) => ({
      severity: 'INFO' as const,
      stream: 'posthog_event' as const,
      uuid: `exp-${i + 1}`,
      event: `expired_${i + 1}`,
      distinct_id: `u_${i + 1}`,
      // Out-of-order ts_ms across days 35..46 ago
      timestamp: new Date(nowMs - (46 - (i % 6) * 2) * dayMs).toISOString(),
      properties: { $lib: 'web' },
    }));
    records.push({
      severity: 'INFO',
      stream: 'posthog_event',
      uuid: 'fresh-keep',
      event: 'fresh_ev',
      distinct_id: 'u_fresh',
      timestamp: new Date(nowMs - 2 * dayMs).toISOString(),
      properties: { $lib: 'web' },
    });
    await writeRecordsToD1(records, db);

    const env = makeD1Env(db, {
      R2_BUCKET: r2,
      TELEMETRY_D1_PRUNE_BATCH_SIZE: '5',
      TELEMETRY_D1_PRUNE_MAX_BATCHES: '2',
      TELEMETRY_R2_ARCHIVE_ON_PRUNE: '1',
    });

    const pruneRes = await pruneExpiredTelemetry(env, nowMs);
    expect(pruneRes.batchSize).toBe(5);
    expect(pruneRes.maxBatches).toBe(2);
    expect(pruneRes.deleted.posthog_events).toBe(10);
    expect(pruneRes.archivedRows).toBe(10);
    expect(pruneRes.archivedObjects).toHaveLength(2);

    // Exactly 2 newest expired rows (exp-6, exp-12 at -36d) + 1 fresh row remain!
    const remaining = db.sqlite
      .prepare('SELECT event_id FROM telemetry_events ORDER BY seq ASC')
      .all() as Array<{ event_id: string }>;
    expect(remaining.map((r) => r.event_id)).toEqual(['exp-6', 'exp-12', 'fresh-keep']);

    // Verify every archived row across both R2 objects equals the exact 10 oldest expired rows
    // in chronological (ts_ms ASC, seq ASC) order (0 unarchived rows deleted, 0 duplicates!)
    const archivedIds: string[] = [];
    for (const key of pruneRes.archivedObjects) {
      const gz = r2.store.get(key)!.bytes;
      const text = utf8Decode(await decompressWithLimit(gz, 'gzip', 1024 * 1024));
      for (const line of text.trim().split('\n')) {
        archivedIds.push(String((JSON.parse(line) as { event_id: string }).event_id));
      }
    }
    expect(archivedIds).toEqual([
      'exp-1',
      'exp-7',
      'exp-2',
      'exp-8',
      'exp-3',
      'exp-9',
      'exp-4',
      'exp-10',
      'exp-5',
      'exp-11',
    ]);

    // Second Cron tick cleans up the remaining 2 expired rows via defaultWorker.scheduled
    expect(typeof defaultWorker.scheduled).toBe('function');
    const pending: Promise<unknown>[] = [];
    await defaultWorker.scheduled(
      { scheduledTime: nowMs, cron: '17 3 * * *' },
      env,
      { waitUntil: (p) => pending.push(p) },
    );
    await Promise.all(pending);

    const afterSecondRun = db.sqlite
      .prepare('SELECT event_id FROM telemetry_events ORDER BY seq ASC')
      .all() as Array<{ event_id: string }>;
    expect(afterSecondRun.map((r) => r.event_id)).toEqual(['fresh-keep']);

    // Safe no-op when TELEMETRY_DB is missing
    const skipped = await pruneExpiredTelemetry(makeD1Env(undefined), nowMs);
    expect(skipped.skipped).toBe(true);

    db.close();
  });

  it('[Counterexample 4] isolates single-sink failures (AE/Pipeline/D1) in TELEMETRY_SINK="cf", enforces AE limits, and validates /v1/query/trace auth/400/SQLi', async () => {
    const db = new SqliteD1Database();
    const ae = new InMemoryAnalyticsEngine();
    const pipeline = new InMemoryPipeline();
    const worker = createTelemetryWorker();

    const makeCfEnv = (overrides?: Partial<TelemetryWorkerEnv>) =>
      makeD1Env(db, {
        TELEMETRY_SINK: 'cf',
        TELEMETRY_AE: ae,
        TELEMETRY_PIPELINE: pipeline,
        ...overrides,
      });

    const postEvent = (env: TelemetryWorkerEnv, uuid: string) =>
      worker.fetch(
        new Request('https://telemetry.bubai.app/e/', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Telemetry-Sync': '1' },
          body: JSON.stringify({
            api_key: 'phc_web_key',
            uuid,
            event: `cf_evt_${uuid}`,
            distinct_id: 'u1',
            properties: { $lib: 'web' },
          }),
        }),
        env,
      );

    // 1) AE throws -> Pipeline and D1 still succeed, /healthz exposes sinkHealthy: false + ae error
    ae.failError = new Error('AE writeDataPoint quota exceeded');
    const r1 = await postEvent(makeCfEnv(), 'iso-ae-fail');
    expect(r1.status).toBe(200);
    expect(pipeline.batches).toHaveLength(1);
    expect(
      (db.sqlite.prepare('SELECT COUNT(*) AS c FROM telemetry_events').get() as { c: number }).c,
    ).toBe(1);
    const h1 = (await (
      await worker.fetch(new Request('https://telemetry.bubai.app/healthz'), makeCfEnv())
    ).json()) as Record<string, unknown>;
    expect(h1.sinkHealthy).toBe(false);
    expect(String(h1.sinkLastError)).toContain('ae: AE writeDataPoint quota exceeded');
    expect(h1.pipelineConfigured).toBe(true);

    // 2) Pipeline throws while AE recovers -> AE and D1 still succeed, /healthz exposes pipeline error
    ae.failError = null;
    pipeline.failError = new Error('Basin pipeline timeout');
    const r2 = await postEvent(makeCfEnv(), 'iso-pipe-fail');
    expect(r2.status).toBe(200);
    expect(ae.points).toHaveLength(1);
    expect(
      (db.sqlite.prepare('SELECT COUNT(*) AS c FROM telemetry_events').get() as { c: number }).c,
    ).toBe(2);
    const h2 = (await (
      await worker.fetch(new Request('https://telemetry.bubai.app/healthz'), makeCfEnv())
    ).json()) as Record<string, unknown>;
    expect(h2.sinkHealthy).toBe(false);
    expect(String(h2.sinkLastError)).toContain('pipeline: Basin pipeline timeout');
    expect(String(h2.sinkLastError)).not.toContain('ae:');

    // 3) D1 throws while Pipeline recovers -> AE and Pipeline still succeed, /healthz exposes d1 error
    pipeline.failError = null;
    const failingDb: D1DatabaseLike = {
      prepare: (q) => db.prepare(q),
      exec: (q) => db.exec(q),
      batch: async () => {
        throw new Error('D1 overloaded');
      },
    };
    const failingD1Env = makeCfEnv({ TELEMETRY_DB: failingDb });
    const r3 = await postEvent(failingD1Env, 'iso-d1-fail');
    expect(r3.status).toBe(200);
    expect(ae.points).toHaveLength(2);
    expect(pipeline.batches).toHaveLength(2);
    const h3 = (await (
      await worker.fetch(new Request('https://telemetry.bubai.app/healthz'), failingD1Env)
    ).json()) as Record<string, unknown>;
    expect(h3.sinkHealthy).toBe(false);
    expect(String(h3.sinkLastError)).toContain('d1: D1 overloaded');
    expect(String(h3.sinkLastError)).not.toContain('pipeline:');

    // 4) AE hard limit validation: 250 dp/req, index <= 96B, blobs <= 16 KiB
    const limitAe = new InMemoryAnalyticsEngine();
    const bigBatch = Array.from({ length: 265 }, (_, i) => ({
      severity: 'INFO' as const,
      stream: 'posthog_event' as const,
      event: i === 0 ? 'e'.repeat(20_000) : `evt_${i}`,
      distinct_id: 'u1',
      timestamp: '2026-12-12T00:00:00.000Z',
      properties: { $lib: i === 0 ? 'app-中文-'.repeat(30) : 'web' },
    }));
    const aeRes = await writeRecordsToAnalyticsEngine(bigBatch, limitAe);
    expect(aeRes).toEqual({ written: AE_MAX_DATAPOINTS_PER_REQUEST, droppedByLimit: 15 });
    expect(limitAe.points).toHaveLength(AE_MAX_DATAPOINTS_PER_REQUEST);

    const dp0 = limitAe.points[0]!;
    expect(utf8ByteLength(dp0.indexes![0]!)).toBeLessThanOrEqual(AE_MAX_INDEX_BYTES);
    const totalBlobBytes = (dp0.blobs as string[]).reduce((acc, b) => acc + utf8ByteLength(b), 0);
    expect(totalBlobBytes).toBeLessThanOrEqual(AE_MAX_TOTAL_BLOB_BYTES);
    // Verify short dimension blobs survived water-filling untouched!
    expect(dp0.blobs![0]).toBe('posthog_event');
    expect(dp0.blobs![10]).toBe('2026-12-12');

    // Direct helper check for buildAnalyticsEngineDataPoint + fitBlobsWithinByteLimit
    const fitted = fitBlobsWithinByteLimit(['short', '🚀'.repeat(6000), 'keep'], 1024);
    expect(fitted[0]).toBe('short');
    expect(fitted[2]).toBe('keep');
    expect(fitted.reduce((acc, b) => acc + utf8ByteLength(b), 0)).toBeLessThanOrEqual(1024);
    const evSample = await extractNormalizedEvent(bigBatch[0]!);
    const dpSample = buildAnalyticsEngineDataPoint(evSample);
    expect(utf8ByteLength(dpSample.indexes![0]!)).toBeLessThanOrEqual(AE_MAX_INDEX_BYTES);

    // 5) /v1/query/trace auth (401), invalid/all-zeros (400), and SQLi safety
    const env = makeCfEnv();
    const unauthTrace = await worker.fetch(
      new Request(
        'https://telemetry.bubai.app/v1/query/trace?traceId=4bf92f3577b34da6a3ce929d0e0e4736',
      ),
      env,
    );
    expect(unauthTrace.status).toBe(401);

    const authHeaders = { Authorization: 'Bearer admin-token-123' };
    const invalidTracePaths = [
      '/v1/query/trace',
      '/v1/query/trace?traceId=',
      '/v1/query/trace?traceId=not-a-hex-trace-id',
      '/v1/query/trace?traceId=00000000000000000000000000000000',
      `/v1/query/trace?traceId=${encodeURIComponent("' OR '1'='1")}`,
    ];
    for (const p of invalidTracePaths) {
      const bad = await worker.fetch(
        new Request(`https://telemetry.bubai.app${p}`, { headers: authHeaders }),
        env,
      );
      expect(bad.status, `Expected 400 for ${p}`).toBe(400);
    }

    // Valid unseen 32-hex traceId -> 200 empty array
    const emptyTrace = await worker.fetch(
      new Request(
        'https://telemetry.bubai.app/v1/query/trace?traceId=deadbeefdeadbeefdeadbeefdeadbeef',
        { headers: authHeaders },
      ),
      env,
    );
    expect(emptyTrace.status).toBe(200);
    expect(await emptyTrace.json()).toEqual({
      ok: true,
      traceId: 'deadbeefdeadbeefdeadbeefdeadbeef',
      rows: [],
    });

    // Direct function-layer SQLi payload on queryTraceTimeline returns empty rows safely (parameterized ?)
    const sqliDirect = await queryTraceTimeline(db, "' OR '1'='1");
    expect(sqliDirect.rows).toEqual([]);

    // HTTP SQLi payload on /v1/query/turn returns 200 empty array safely
    const sqliTurnRes = await worker.fetch(
      new Request(
        `https://telemetry.bubai.app/v1/query/turn?turnId=${encodeURIComponent("' OR '1'='1")}`,
        { headers: authHeaders },
      ),
      env,
    );
    expect(sqliTurnRes.status).toBe(200);
    expect((await sqliTurnRes.json()) as { rows: unknown[] }).toMatchObject({ rows: [] });

    db.close();
  });

  it('[Counterexample 5] enforces TELEMETRY_D1_POSTHOG_MODE (correlated / auto / off) and Analytics Engine SQL DAU primary with SQLi allowlist & D1 fallback', async () => {
    const db = new SqliteD1Database();
    const ae = new InMemoryAnalyticsEngine();
    const worker = createTelemetryWorker();

    // Verify auto-resolution rules:
    // AE + ANALYTICS_SQL bound -> auto 'correlated'; missing ANALYTICS_SQL -> auto 'all'
    const mockSql: AnalyticsSqlBindingLike = {
      query: async <T = Record<string, unknown>>(
        opts: AnalyticsSqlQueryOptions | string,
      ): Promise<AnalyticsSqlQueryResult<T>> => {
        const sqlText = typeof opts === 'string' ? opts : opts.query;
        expect(sqlText).toContain('FROM events.analyticsEngine.bubai_telemetry');
        return {
          data: [{ day: '2026-12-12', app: 'web', dau: 42, total_events: 120 }] as unknown as T[],
          rows: 1,
        };
      },
    };
    expect(
      resolveD1PosthogMode(makeD1Env(db, { TELEMETRY_SINK: 'cf', TELEMETRY_AE: ae })),
    ).toBe('all');
    expect(
      resolveD1PosthogMode(
        makeD1Env(db, { TELEMETRY_SINK: 'cf', TELEMETRY_AE: ae, ANALYTICS_SQL: mockSql }),
      ),
    ).toBe('correlated');

    const correlatedEnv = makeD1Env(db, {
      TELEMETRY_SINK: 'cf',
      TELEMETRY_AE: ae,
      TELEMETRY_D1_POSTHOG_MODE: 'correlated',
    });

    // 1) Uncorrelated PostHog event -> written to AE, NOT written to D1
    const uncorrRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/e/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Telemetry-Sync': '1' },
        body: JSON.stringify({
          api_key: 'phc_web_key',
          uuid: 'ph-uncorrelated',
          event: 'page_viewed',
          distinct_id: 'u_anon',
          properties: { $lib: 'web' },
        }),
      }),
      correlatedEnv,
    );
    expect(uncorrRes.status).toBe(200);
    expect(ae.points).toHaveLength(1);
    expect(
      (db.sqlite.prepare('SELECT COUNT(*) AS c FROM telemetry_events').get() as { c: number }).c,
    ).toBe(0);

    // 2) Correlated PostHog event (has turn_id) -> written to BOTH AE and D1, appears in /v1/query/turn!
    const corrRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/e/', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telemetry-Sync': '1',
          'X-Bubai-Turn-Id': 'turn_corr_01',
        },
        body: JSON.stringify({
          api_key: 'phc_web_key',
          uuid: 'ph-correlated',
          event: 'turn_started',
          distinct_id: 'u_alice',
          properties: { $lib: 'web' },
        }),
      }),
      correlatedEnv,
    );
    expect(corrRes.status).toBe(200);
    expect(ae.points).toHaveLength(2);
    expect(
      (db.sqlite.prepare('SELECT COUNT(*) AS c FROM telemetry_events').get() as { c: number }).c,
    ).toBe(1);

    const turnRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/query/turn?turnId=turn_corr_01', {
        headers: { Authorization: 'Bearer admin-token-123' },
      }),
      correlatedEnv,
    );
    expect(turnRes.status).toBe(200);
    const turnJson = (await turnRes.json()) as { rows: Array<{ stream: string; summary: string }> };
    expect(turnJson.rows).toHaveLength(1);
    expect(turnJson.rows[0]).toMatchObject({ stream: 'posthog_event', summary: 'turn_started' });

    // 3) TELEMETRY_D1_POSTHOG_MODE = "off" drops even correlated PostHog from D1, still writes AE
    const offEnv = makeD1Env(db, {
      TELEMETRY_SINK: 'cf',
      TELEMETRY_AE: ae,
      TELEMETRY_D1_POSTHOG_MODE: 'off',
    });
    await worker.fetch(
      new Request('https://telemetry.bubai.app/e/', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telemetry-Sync': '1',
          'X-Bubai-Turn-Id': 'turn_off_01',
        },
        body: JSON.stringify({
          api_key: 'phc_web_key',
          uuid: 'ph-off',
          event: 'ignored_in_d1',
          distinct_id: 'u_bob',
          properties: { $lib: 'cli' },
        }),
      }),
      offEnv,
    );
    expect(ae.points).toHaveLength(3);
    expect(
      (db.sqlite.prepare('SELECT COUNT(*) AS c FROM telemetry_events').get() as { c: number }).c,
    ).toBe(1);

    // 4) /v1/query/dau prefers ANALYTICS_SQL when ANALYTICS_SQL + TELEMETRY_AE are bound
    const aeDauRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/query/dau?days=7', {
        headers: { Authorization: 'Bearer admin-token-123' },
      }),
      makeD1Env(db, {
        TELEMETRY_SINK: 'cf',
        TELEMETRY_AE: ae,
        ANALYTICS_SQL: mockSql,
      }),
    );
    expect(aeDauRes.status).toBe(200);
    expect(await aeDauRes.json()).toMatchObject({
      ok: true,
      days: 7,
      source: 'analytics_engine',
      rows: [{ day: '2026-12-12', app: 'web', dau: 42, total_events: 120 }],
    });

    // 5) Strict dataset identifier allowlist rejects SQLi -> throws directly AND /v1/query/dau falls back safely to D1!
    expect(() => validateAnalyticsDatasetName('bubai_telemetry; DROP TABLE users')).toThrow(
      /Invalid Analytics Engine dataset identifier/,
    );
    await expect(
      queryDauFromAnalyticsEngine(mockSql, 7, 'bad-dataset" OR 1=1'),
    ).rejects.toThrow(/Invalid Analytics Engine dataset identifier/);

    const sqliDatasetFallbackRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/query/dau?days=7', {
        headers: { Authorization: 'Bearer admin-token-123' },
      }),
      makeD1Env(db, {
        TELEMETRY_SINK: 'cf',
        TELEMETRY_AE: ae,
        ANALYTICS_SQL: mockSql,
        TELEMETRY_AE_DATASET: 'bubai_telemetry; DROP TABLE telemetry_events',
      }),
    );
    expect(sqliDatasetFallbackRes.status).toBe(200);
    const fallbackJson = (await sqliDatasetFallbackRes.json()) as {
      ok: boolean;
      source: string;
      rows: Array<{ app: string; dau: number }>;
    };
    expect(fallbackJson.source).toBe('d1');
    expect(fallbackJson.rows).toHaveLength(1);
    expect(fallbackJson.rows[0]).toMatchObject({ app: 'web', dau: 1 });

    // 6) Runtime ANALYTICS_SQL error also automatically falls back to D1
    const failingSql: AnalyticsSqlBindingLike = {
      query: async () => {
        throw new Error('Analytics SQL 503');
      },
    };
    const runtimeFallbackRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/query/dau?days=7', {
        headers: { Authorization: 'Bearer admin-token-123' },
      }),
      makeD1Env(db, {
        TELEMETRY_SINK: 'cf',
        TELEMETRY_AE: ae,
        ANALYTICS_SQL: failingSql,
      }),
    );
    expect(runtimeFallbackRes.status).toBe(200);
    expect(await runtimeFallbackRes.json()).toMatchObject({
      ok: true,
      source: 'd1',
      rows: [{ app: 'web', dau: 1, total_events: 1 }],
    });

    db.close();
  });

  it('retains backward-compatible d1+gcp-api dual-write with Promise.allSettled isolation', async () => {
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
      (db.sqlite.prepare('SELECT COUNT(*) AS c FROM telemetry_events').get() as { c: number }).c,
    ).toBe(1);

    // GCP fails -> D1 still receives row, /healthz exposes gcp-api error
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
      (db.sqlite.prepare('SELECT COUNT(*) AS c FROM telemetry_events').get() as { c: number }).c,
    ).toBe(2);
    const h2 = (await (
      await worker.fetch(new Request('https://telemetry.bubai.app/healthz'), env)
    ).json()) as Record<string, unknown>;
    expect(h2.sinkHealthy).toBe(false);
    expect(String(h2.sinkLastError)).toContain('gcp-api:');

    db.close();
  });

  it('enforces POST /v1/server-logs auth, batch limit, sanitization, stream forcing, 5xx ReportedErrorEvent extraction, and budget bypass for ERROR/CRITICAL', async () => {
    const db = new SqliteD1Database();
    const worker = createTelemetryWorker();
    const env = makeD1Env(db, {
      TELEMETRY_DAILY_BYTE_BUDGET: '250',
      TELEMETRY_RATE_LIMIT_PER_MIN: '50',
    });

    const noAuth = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/server-logs', {
        method: 'POST',
        body: JSON.stringify([{ message: 'hi' }]),
      }),
      env,
    );
    expect(noAuth.status).toBe(401);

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

    const traceId = 'abcdef0123456789abcdef0123456789';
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
            stream: 'client_error', // forced to 'server'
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
            '@type':
              'type.googleapis.com/google.devtools.clouderrorreporting.v1beta1.ReportedErrorEvent',
            severity: 'ERROR',
            serviceContext: { service: 'bubai-api', version: '1.5.0' },
            message: 'Error: Upstream DB failed',
            trace_id: traceId,
            context: {
              httpRequest: {
                method: 'POST',
                url: '/api/channels/ch-1/messages',
                responseStatusCode: 502,
              },
              user: 'usr_500',
            },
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
      .prepare(
        "SELECT event_id, stream, severity_num, message, http_route, status_code, actor_id, trace_id, extra_json FROM telemetry_events WHERE stream = 'server' ORDER BY seq ASC",
      )
      .all() as Array<Record<string, unknown>>;

    expect(rows.map((r) => [r.event_id, r.severity_num])).toEqual([
      ['srv-1-info-ok', 9],
      ['srv-3-error-bypass', 17],
      ['srv-4-critical-bypass', 21],
    ]);
    expect(rows[0]!.message).toBe(`Auth header Bearer ${REDACTED_VALUE}`);
    const extra0 = JSON.parse(String(rows[0]!.extra_json)) as Record<string, unknown>;
    expect(extra0.password).toBe(REDACTED_VALUE);
    expect(extra0.message_content).toBe(REDACTED_VALUE);
    expect(rows[1]).toMatchObject({
      http_route: '/api/channels/ch-1/messages',
      status_code: 502,
      actor_id: 'usr_500',
      trace_id: traceId,
    });

    db.close();
  });

  it('serves GET /v1/query/{dau,top-errors,turn,trace,summary} with full cross-stream fidelity and severity_num >= 17 summary counting', async () => {
    const db = new SqliteD1Database();
    const worker = createTelemetryWorker();
    const env = makeD1Env(db);
    const authHeaders = { Authorization: 'Bearer admin-token-123' };

    // Missing D1 binding -> 503
    const noDb = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/query/summary', { headers: authHeaders }),
      makeD1Env(undefined),
    );
    expect(noDb.status).toBe(503);

    const nowMs = Date.now();
    const utcMidnightMs = Date.parse(`${new Date(nowMs).toISOString().slice(0, 10)}T00:00:00.000Z`);
    const baseMs = Math.max(utcMidnightMs + 60_000, nowMs - 60_000);
    const offsetSec = (secs: number) => new Date(baseMs - secs * 1_000).toISOString();
    const sharedTurn = 'turn_01JXYZ_TIMELINE';
    const sharedTrace = '4bf92f3577b34da6a3ce929d0e0e4736';

    await writeRecordsToD1(
      [
        {
          severity: 'INFO',
          stream: 'posthog_event',
          uuid: 'q-ph-1',
          event: 'turn_started',
          distinct_id: 'u_1',
          timestamp: offsetSec(30),
          req_id: 'req-1',
          'bubai.turn_id': sharedTurn,
          trace_id: sharedTrace,
          properties: { $lib: 'web' },
        },
        {
          severity: 'INFO',
          stream: 'posthog_event',
          uuid: 'q-ph-2',
          event: 'message_sent',
          distinct_id: 'u_2',
          timestamp: offsetSec(15),
          properties: { $lib: 'web' },
        },
        {
          severity: 'ERROR',
          stream: 'client_error',
          '@type': 'type.googleapis.com/google.devtools.clouderrorreporting.v1beta1.ReportedErrorEvent',
          serviceContext: { service: 'bubai-web', version: '2.0.0' },
          message: 'TypeError: null ref',
          context: {
            user: 'u_1',
            reportLocation: { filePath: 'src/composer.ts', lineNumber: 42, functionName: 'handleSend' },
          },
          timestamp: offsetSec(25),
          req_id: 'req-2',
          'bubai.turn_id': sharedTurn,
          trace_id: sharedTrace,
          user_id: 'u_1',
          sentry: { event_id: 'q-err-1', app: 'web', symbolicated: true },
        },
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
          trace_id: sharedTrace,
        },
        {
          severity: 'WARNING',
          stream: 'server',
          id: 'q-srv-warn',
          service: 'bubai-api',
          event: 'slow_query',
          message: 'Slow SQL warning (severity_num=13, not an error)',
          timestamp: offsetSec(28),
          req_id: 'req-1',
          'bubai.turn_id': sharedTurn,
          trace_id: sharedTrace,
        },
        {
          severity: 'ERROR',
          stream: 'server',
          id: 'q-srv-err',
          service: 'bubai-api',
          event: 'llm_timeout',
          message: 'Upstream LLM timeout',
          timestamp: offsetSec(5),
          req_id: 'req-4',
          'bubai.turn_id': sharedTurn,
          trace_id: sharedTrace,
        },
      ],
      db,
    );

    // /v1/query/turn (single table telemetry_events)
    const turnRes = await worker.fetch(
      new Request(`https://telemetry.bubai.app/v1/query/turn?turnId=${sharedTurn}`, {
        headers: authHeaders,
      }),
      env,
    );
    expect(turnRes.status).toBe(200);
    const turnJson = (await turnRes.json()) as {
      rows: Array<{ stream: string; summary: string; severity: string }>;
    };
    expect(turnJson.rows.map((r) => [r.stream, r.summary, r.severity])).toEqual([
      ['posthog_event', 'turn_started', 'INFO'],
      ['server', 'slow_query', 'WARNING'],
      ['client_error', 'TypeError: null ref', 'ERROR'],
      ['diagnostic_index', 'DIAG99', 'INFO'],
      ['server', 'llm_timeout', 'ERROR'],
    ]);

    // /v1/query/trace (single table telemetry_events via idx_events_trace_ts)
    const traceRes = await worker.fetch(
      new Request(`https://telemetry.bubai.app/v1/query/trace?traceId=${sharedTrace.toUpperCase()}`, {
        headers: authHeaders,
      }),
      env,
    );
    expect(traceRes.status).toBe(200);
    const traceJson = (await traceRes.json()) as {
      ok: boolean;
      traceId: string;
      rows: Array<{ stream: string; summary: string; turn_id: string | null }>;
    };
    expect(traceJson.ok).toBe(true);
    expect(traceJson.traceId).toBe(sharedTrace);
    expect(traceJson.rows.map((r) => [r.stream, r.summary, r.turn_id])).toEqual([
      ['posthog_event', 'turn_started', sharedTurn],
      ['server', 'slow_query', sharedTurn],
      ['client_error', 'TypeError: null ref', sharedTurn],
      ['diagnostic_index', 'DIAG99', sharedTurn],
      ['server', 'llm_timeout', sharedTurn],
    ]);

    // /v1/query/summary counts only severity_num >= 17 as serverErrors (WARNING=13 excluded, ERROR=17 counted)
    const summaryRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/query/summary?hours=24', {
        headers: authHeaders,
      }),
      env,
    );
    expect(summaryRes.status).toBe(200);
    expect(await summaryRes.json()).toMatchObject({
      ok: true,
      summary: {
        posthogEvents: 2,
        uniqueUsers: 2,
        clientErrors: 1,
        affectedUsers: 1,
        diagnosticBundles: 1,
        diagnosticBytes: 4096,
        serverLogs: 2,
        serverErrors: 1,
      },
    });

    db.close();
  });

  it('[Real sqlite3 CLI] validates 0001 -> seed v1 -> 0002 idempotent backfill, EXPLAIN QUERY PLAN index hits without COMPOUND SUBQUERIES, and drop-legacy-v1-tables.sql', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bubai-d1-v2-sqlite-test-'));
    const dbFile = join(tempDir, 'telemetry.sqlite');
    try {
      // 1) Apply 0001 v1 migration
      execFileSync('sqlite3', [dbFile], { input: MIGRATION_0001_SQL, stdio: 'pipe' });

      // 2) Insert realistic v1 rows across all 4 legacy tables
      const seedV1Sql = `
        INSERT INTO telemetry_posthog_events VALUES
          ('v1-ph-1', '2026-12-12T01:00:00.000Z', 1797037200000, '2026-12-12', 'turn_started', 'u1', 'web', '1.4.0', 'org1', 'req1', 'turn_v1', '4bf92f3577b34da6a3ce929d0e0e4736', '{"plan":"pro"}');
        INSERT INTO telemetry_client_errors VALUES
          ('v1-err-1', '2026-12-12T01:00:01.000Z', 1797037201000, '2026-12-12', 'ERROR', 'web', 'bubai-web', '1.4.0', 'TypeError: boom', 'src/chat.ts', 42, 'send', 1, 'u1', 'org1', 'req2', 'turn_v1', '4bf92f3577b34da6a3ce929d0e0e4736', '{}'),
          ('v1-err-2', '2026-12-12T01:00:02.000Z', 1797037202000, '2026-12-12', 'CRITICAL', 'web', 'bubai-web', '1.5.0', 'TypeError: boom again', 'src/chat.ts', 58, 'send', 1, 'u2', 'org1', 'req3', 'turn_v1', '4bf92f3577b34da6a3ce929d0e0e4736', '{}');
        INSERT INTO telemetry_diagnostic_index VALUES
          ('TKV101', '2026-12-12T01:00:03.000Z', 1797037203000, 'bubai/telemetry/diagnostics/2026-12-12/TKV101.tar.gz', 2048, 'desktop', '1.4.0', 'macos', 'u1', 'org1', 'req4', 'turn_v1', '4bf92f3577b34da6a3ce929d0e0e4736', '{}');
        INSERT INTO telemetry_server_logs VALUES
          ('v1-srv-1', '2026-12-12T01:00:04.000Z', 1797037204000, 'ERROR', 'bubai-api', '1.4.0', 'turn_failed', 'API error', 120.5, '/api/turns', 500, 'u1', 'org1', 'req5', 'turn_v1', '4bf92f3577b34da6a3ce929d0e0e4736', '{}');
      `;
      execFileSync('sqlite3', [dbFile], { input: seedV1Sql, stdio: 'pipe' });

      // 3) Apply 0002 v2 migration TWICE to verify zero data loss AND strict idempotency
      execFileSync('sqlite3', [dbFile], { input: MIGRATION_0002_SQL, stdio: 'pipe' });
      execFileSync('sqlite3', [dbFile], { input: MIGRATION_0002_SQL, stdio: 'pipe' });

      // Verify exact counts: 5 events (1 ph + 2 err + 1 diag marker + 1 srv) & 1 cross-release error issue
      const countsOut = execFileSync(
        'sqlite3',
        [
          dbFile,
          `SELECT COUNT(*) FROM telemetry_events;
           SELECT COUNT(*), first_release, last_release, occurrences, severity_num FROM telemetry_error_issues;
           SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='telemetry_events' ORDER BY name;
           SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='idx_client_errors_ts_ms';
           SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='idx_diagnostic_index_trace_id';`,
        ],
        { encoding: 'utf8' },
      )
        .trim()
        .split('\n');

      expect(countsOut[0]).toBe('5');
      expect(countsOut[1]).toBe('1|1.4.0|1.5.0|2|21');
      // Exact 4 restrained indexes on telemetry_events
      expect(countsOut.slice(2, 6)).toEqual([
        'idx_events_req_id',
        'idx_events_stream_ts',
        'idx_events_trace_ts',
        'idx_events_turn_ts',
      ]);
      // Redundant v1 index dropped, diagnostic trace index added
      expect(countsOut[6]).toBe('0');
      expect(countsOut[7]).toBe('1');

      // 4) Run EXPLAIN QUERY PLAN for all v2 queries via real sqlite3 CLI
      const sampleQueries = [
        QUERY_DAU_SQL.replace('?', '0'),
        QUERY_TOP_ERRORS_SQL.replace('?', '0').replace('?', '10'),
        QUERY_TURN_TIMELINE_SQL.replace('?', "'turn_v1'").replace('?', '100'),
        QUERY_TRACE_TIMELINE_SQL.replace('?', "'4bf92f3577b34da6a3ce929d0e0e4736'").replace(
          '?',
          '100',
        ),
        QUERY_SUMMARY_POSTHOG_SQL.replace('?', '0'),
        QUERY_SUMMARY_ERRORS_SQL.replace('?', '0'),
        QUERY_SUMMARY_DIAGNOSTICS_SQL.replace('?', '0'),
        QUERY_SUMMARY_SERVER_SQL.replace('?', '0'),
        SELECT_EXPIRED_EVENTS_FOR_ARCHIVE_SQL.replace('?', "'posthog_event'")
          .replace('?', '9999999999999')
          .replace('?', '5000'),
        DELETE_EXPIRED_EVENTS_BATCH_SQL.replace('?', "'posthog_event'")
          .replace('?', '9999999999999')
          .replace('?', '9999999999999')
          .replace('?', '100')
          .replace('?', '100'),
      ];

      const verifyScript = sampleQueries.map((q) => `EXPLAIN QUERY PLAN ${q};`).join('\n');
      const planOut = execFileSync('sqlite3', [dbFile], {
        input: verifyScript,
        encoding: 'utf8',
      });

      expect(planOut).toContain('idx_events_turn_ts');
      expect(planOut).toContain('idx_events_trace_ts');
      expect(planOut).toContain('idx_events_stream_ts');
      // 4-table UNION ALL has been completely eliminated!
      expect(planOut).not.toContain('COMPOUND SUBQUERIES');

      // Prune archive SELECT must stream directly from idx_events_stream_ts with ZERO temp B-tree sort
      const prunePlanOut = execFileSync(
        'sqlite3',
        [
          dbFile,
          `EXPLAIN QUERY PLAN ${SELECT_EXPIRED_EVENTS_FOR_ARCHIVE_SQL.replace('?', "'posthog_event'")
            .replace('?', '9999999999999')
            .replace('?', '5000')};`,
        ],
        { encoding: 'utf8' },
      );
      expect(prunePlanOut).toContain('idx_events_stream_ts');
      expect(prunePlanOut).not.toContain('TEMP B-TREE');

      // /v1/query/events base query must reverse-scan idx_events_stream_ts with ZERO temp B-tree sort
      const eventsPlanOut = execFileSync(
        'sqlite3',
        [
          dbFile,
          `EXPLAIN QUERY PLAN ${QUERY_EVENTS_BASE_SQL.replace('?', "'server'")
            .replace('?', '0')
            .replace('?', '50')};`,
        ],
        { encoding: 'utf8' },
      );
      expect(eventsPlanOut).toContain('idx_events_stream_ts');
      expect(eventsPlanOut).not.toContain('TEMP B-TREE');

      // 5) Verify manual cleanup script drops legacy v1 3 tables while preserving v2 + diagnostic_index
      execFileSync('sqlite3', [dbFile], { input: DROP_V1_SQL, stdio: 'pipe' });
      const remainingTables = execFileSync(
        'sqlite3',
        [dbFile, "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name;"],
        { encoding: 'utf8' },
      )
        .trim()
        .split('\n');
      expect(remainingTables).toEqual([
        'telemetry_diagnostic_index',
        'telemetry_error_issues',
        'telemetry_events',
      ]);

      // Backfilled data remains 100% intact and queryable via JOIN after v1 tables are dropped!
      const postCleanupTopErr = execFileSync(
        'sqlite3',
        [dbFile, `${QUERY_TOP_ERRORS_SQL.replace('?', '0').replace('?', '10')};`],
        { encoding: 'utf8' },
      ).trim();
      expect(postCleanupTopErr).toContain('bubai-web|1.5.0|1.4.0|src/chat.ts');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('GET /v1/query/events queries server logs and frontend events with severity/service/event/q filters, cursor pagination, and strict validation counterexamples', async () => {
    const db = new SqliteD1Database(FULL_V2_SCHEMA_SQL);
    const worker = createTelemetryWorker();
    const env: TelemetryWorkerEnv = {
      TELEMETRY_SINK: 'd1',
      TELEMETRY_DB: db,
      TELEMETRY_ADMIN_TOKEN: 'admin-events-secret',
    };
    const authHeaders = { Authorization: 'Bearer admin-events-secret' };
    const now = Date.now();

    await writeRecordsToD1(
      [
        {
          severity: 'INFO',
          stream: 'server',
          timestamp: new Date(now - 30_000).toISOString(),
          service: 'bubai-api',
          event: 'http_request',
          message: 'GET /api/channels completed 100% ok',
          http_route: '/api/channels',
          status_code: 200,
          duration_ms: 14.2,
          req_id: 'req-srv-1',
          'bubai.turn_id': 'turn-ev-1',
        },
        {
          severity: 'WARNING',
          stream: 'server',
          timestamp: new Date(now - 20_000).toISOString(),
          service: 'bubai-api',
          event: 'slow_query',
          message: 'Slow SQL query on messages_v2',
          http_route: '/api/messages',
          status_code: 200,
          duration_ms: 820.5,
          req_id: 'req-srv-2',
          'bubai.turn_id': 'turn-ev-2',
        },
        {
          severity: 'ERROR',
          stream: 'server',
          timestamp: new Date(now - 10_000).toISOString(),
          service: 'bubai-worker',
          event: 'webhook_failed',
          message: 'Feishu webhook returned 502 Bad Gateway',
          http_route: '/api/feishu/webhook',
          status_code: 502,
          duration_ms: 1500,
          req_id: 'req-srv-3',
          'bubai.turn_id': 'turn-ev-3',
        },
        {
          severity: 'INFO',
          stream: 'posthog_event',
          timestamp: new Date(now - 5_000).toISOString(),
          event: 'web_vital',
          distinct_id: 'user-web-1',
          properties: {
            app: 'bubai-web',
            metric_name: 'LCP',
            metric_value: 1420,
            metric_rating: 'good',
          },
        },
      ],
      db,
    );

    // 1) Counterexample: unauthenticated / wrong token -> 401
    const unauthRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/query/events?stream=server'),
      env,
    );
    expect(unauthRes.status).toBe(401);

    const wrongTokenRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/query/events?stream=server', {
        headers: { Authorization: 'Bearer wrong-token' },
      }),
      env,
    );
    expect(wrongTokenRes.status).toBe(401);

    // 2) Counterexample: invalid query params -> 400
    for (const qs of [
      'stream=evil',
      'stream=server&hours=0',
      'stream=server&hours=9999',
      'stream=server&limit=0',
      'stream=server&limit=201',
      'stream=server&minSeverity=INVALID',
      'stream=server&beforeSeq=abc',
      `stream=server&q=${'a'.repeat(129)}`,
    ]) {
      const badRes = await worker.fetch(
        new Request(`https://telemetry.bubai.app/v1/query/events?${qs}`, { headers: authHeaders }),
        env,
      );
      expect(badRes.status, `expected 400 for ?${qs}`).toBe(400);
    }

    // 3) Counterexample: missing TELEMETRY_DB -> 503
    const noDbRes = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/query/events?stream=server', {
        headers: authHeaders,
      }),
      { TELEMETRY_SINK: 'd1', TELEMETRY_ADMIN_TOKEN: 'admin-events-secret' },
    );
    expect(noDbRes.status).toBe(503);

    // 4) Paginated server log list (cross-stream isolated: never returns posthog_event)
    const page1Res = await worker.fetch(
      new Request('https://telemetry.bubai.app/v1/query/events?stream=server&hours=24&limit=2', {
        headers: authHeaders,
      }),
      env,
    );
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as {
      ok: boolean;
      stream: string;
      hasMore: boolean;
      nextBeforeSeq: number | null;
      rows: Array<{
        seq: number;
        stream: string;
        severity: string;
        service: string;
        http_route: string | null;
        status_code: number | null;
        duration_ms: number | null;
        req_id: string | null;
        message: string | null;
      }>;
    };
    expect(page1.ok).toBe(true);
    expect(page1.stream).toBe('server');
    expect(page1.hasMore).toBe(true);
    expect(page1.nextBeforeSeq).toBeTypeOf('number');
    expect(page1.rows).toHaveLength(2);
    expect(page1.rows.map((r) => [r.severity, r.service, r.status_code])).toEqual([
      ['ERROR', 'bubai-worker', 502],
      ['WARNING', 'bubai-api', 200],
    ]);
    expect(page1.rows.every((r) => r.stream === 'server')).toBe(true);

    // Second page via beforeSeq cursor
    const page2Res = await worker.fetch(
      new Request(
        `https://telemetry.bubai.app/v1/query/events?stream=server&hours=24&limit=2&beforeSeq=${page1.nextBeforeSeq}`,
        { headers: authHeaders },
      ),
      env,
    );
    expect(page2Res.status).toBe(200);
    const page2 = (await page2Res.json()) as typeof page1;
    expect(page2.hasMore).toBe(false);
    expect(page2.nextBeforeSeq).toBeNull();
    expect(page2.rows).toHaveLength(1);
    expect(page2.rows[0]!.req_id).toBe('req-srv-1');

    // 5) minSeverity + service filtering
    const errOnlyRes = await worker.fetch(
      new Request(
        'https://telemetry.bubai.app/v1/query/events?stream=server&hours=24&minSeverity=ERROR',
        { headers: authHeaders },
      ),
      env,
    );
    const errOnly = (await errOnlyRes.json()) as typeof page1;
    expect(errOnly.rows.map((r) => r.req_id)).toEqual(['req-srv-3']);

    const apiOnlyRes = await worker.fetch(
      new Request(
        'https://telemetry.bubai.app/v1/query/events?stream=server&hours=24&minSeverity=WARN&service=bubai-api',
        { headers: authHeaders },
      ),
      env,
    );
    const apiOnly = (await apiOnlyRes.json()) as typeof page1;
    expect(apiOnly.rows.map((r) => r.req_id)).toEqual(['req-srv-2']);

    // 6) LIKE wildcard escaping in q: "100%" matches ONLY the literal "100%" message, NOT all rows
    const pctRes = await worker.fetch(
      new Request(
        `https://telemetry.bubai.app/v1/query/events?stream=server&hours=24&q=${encodeURIComponent('100%')}`,
        { headers: authHeaders },
      ),
      env,
    );
    const pctJson = (await pctRes.json()) as typeof page1;
    expect(pctJson.rows.map((r) => r.req_id)).toEqual(['req-srv-1']);

    // 7) Query frontend posthog_event stream filtered by event=web_vital
    const vitalsRes = await worker.fetch(
      new Request(
        'https://telemetry.bubai.app/v1/query/events?stream=posthog_event&hours=24&event=web_vital',
        { headers: authHeaders },
      ),
      env,
    );
    expect(vitalsRes.status).toBe(200);
    const vitalsJson = (await vitalsRes.json()) as {
      rows: Array<{ stream: string; event: string | null; extra_json: string | null }>;
    };
    expect(vitalsJson.rows).toHaveLength(1);
    expect(vitalsJson.rows[0]!.stream).toBe('posthog_event');
    expect(vitalsJson.rows[0]!.event).toBe('web_vital');
    expect(vitalsJson.rows[0]!.extra_json).toContain('LCP');

    db.close();
  });
});
