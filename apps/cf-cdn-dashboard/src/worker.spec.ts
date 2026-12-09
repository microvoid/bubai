import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { DAY_MS, HOUR_MS, type ProbesResponse, type ProbeNodeHistoryResponse } from './common/probe-analytics.js';
import { ProbeNodeHistoryResponseSchema, ProbesResponseSchema } from './dashboard/dto/dashboard.dto.js';
import worker, {
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  type DashboardWorkerEnv,
  constantTimeEqual,
  handleProbeNodeHistoryRequest,
  handleProbesRequest,
  isAuthorized,
} from './worker.js';

function createSqliteD1(): { db: DatabaseSync; d1: D1DatabaseLike } {
  const db = new DatabaseSync(':memory:');

  const wrapStmt = (query: string, params: unknown[] = []): D1PreparedStatementLike => ({
    bind(...values: unknown[]) {
      return wrapStmt(query, values);
    },
    async all<T = Record<string, unknown>>() {
      const stmt = db.prepare(query);
      const rows = stmt.all(...(params as SQLInputValue[])) as T[];
      return { results: rows };
    },
    async first<T = Record<string, unknown>>() {
      const stmt = db.prepare(query);
      const row = stmt.get(...(params as SQLInputValue[])) as T | undefined;
      return row ?? null;
    },
    async run() {
      const stmt = db.prepare(query);
      stmt.run(...(params as SQLInputValue[]));
      return { success: true };
    },
  });

  const d1: D1DatabaseLike = {
    prepare(query: string) {
      return wrapStmt(query);
    },
    async exec(query: string) {
      db.exec(query);
    },
  };

  return { db, d1 };
}

interface SeedRow {
  id: string;
  provider: string;
  target_host: string;
  region: string;
  city: string;
  isp: string;
  status_code: number;
  dns_ms: number | null;
  tcp_ms: number | null;
  tls_ms: number | null;
  ttfb_ms: number;
  total_ms: number;
  cache_status: string | null;
  resolved_ip: string | null;
  checked_at: number;
}

function seedProbeTable(db: DatabaseSync, rows: SeedRow[]): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS probe_samples (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      target_host TEXT NOT NULL,
      region TEXT NOT NULL,
      city TEXT NOT NULL,
      isp TEXT NOT NULL,
      status_code INTEGER NOT NULL,
      dns_ms INTEGER,
      tcp_ms INTEGER,
      tls_ms INTEGER,
      ttfb_ms INTEGER NOT NULL,
      total_ms INTEGER NOT NULL,
      cache_status TEXT,
      resolved_ip TEXT,
      checked_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_probe_checked_at ON probe_samples (checked_at);
    CREATE INDEX IF NOT EXISTS idx_probe_region ON probe_samples (region, checked_at);
  `);
  const insert = db.prepare(
    `INSERT INTO probe_samples (id, provider, target_host, region, city, isp, status_code, dns_ms, tcp_ms, tls_ms, ttfb_ms, total_ms, cache_status, resolved_ip, checked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  db.exec('BEGIN');
  try {
    for (const r of rows) {
      insert.run(
        r.id,
        r.provider,
        r.target_host,
        r.region,
        r.city,
        r.isp,
        r.status_code,
        r.dns_ms,
        r.tcp_ms,
        r.tls_ms,
        r.ttfb_ms,
        r.total_ms,
        r.cache_status,
        r.resolved_ip,
        r.checked_at,
      );
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

describe('@bubai/cf-cdn-dashboard worker auth hardening', () => {
  it('fails closed with 503 when DASHBOARD_TOKEN is not configured and isAuthorized returns false', async () => {
    const req = new Request('https://dash.example.com/api/overview');
    expect(isAuthorized(req, {})).toBe(false);
    expect(isAuthorized(req, { DASHBOARD_TOKEN: '   ' })).toBe(false);

    const res = await worker.fetch(req, {});
    expect(res.status).toBe(503);

    // Healthz remains reachable
    const health = await worker.fetch(new Request('https://dash.example.com/api/healthz'), {});
    expect(health.status).toBe(200);
  });

  it('rejects URL query ?token= authentication and accepts only Authorization Bearer or Cookie', async () => {
    const env = { DASHBOARD_TOKEN: 'super-secret-dashboard-token' };

    const queryReq = new Request(
      'https://dash.example.com/api/overview?token=super-secret-dashboard-token',
    );
    expect(isAuthorized(queryReq, env)).toBe(false);
    const queryRes = await worker.fetch(queryReq, env);
    expect(queryRes.status).toBe(401);

    const wrongBearerReq = new Request('https://dash.example.com/api/overview', {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    expect(isAuthorized(wrongBearerReq, env)).toBe(false);
    expect((await worker.fetch(wrongBearerReq, env)).status).toBe(401);

    const bearerReq = new Request('https://dash.example.com/api/overview', {
      headers: { Authorization: 'Bearer super-secret-dashboard-token' },
    });
    expect(isAuthorized(bearerReq, env)).toBe(true);
    expect((await worker.fetch(bearerReq, env)).status).toBe(200);

    const cookieReq = new Request('https://dash.example.com/api/overview', {
      headers: { Cookie: 'foo=bar; cdn_dash_token=super-secret-dashboard-token' },
    });
    expect(isAuthorized(cookieReq, env)).toBe(true);
    expect((await worker.fetch(cookieReq, env)).status).toBe(200);
  });

  it('constantTimeEqual compares strings accurately', () => {
    expect(constantTimeEqual('abc123', 'abc123')).toBe(true);
    expect(constantTimeEqual('abc123', 'abc124')).toBe(false);
    expect(constantTimeEqual('abc', 'abcdef')).toBe(false);
    expect(constantTimeEqual('', '')).toBe(false);
  });
});

describe('@bubai/cf-cdn-dashboard worker arbitrary time-range probes & node-history', () => {
  const token = 'worker-probe-secret';
  const authHeaders = { Authorization: `Bearer ${token}` };

  it('supports arbitrary from/to (ms & ISO), removes LIMIT 400 truncation, and computes full analytics', async () => {
    const { db, d1 } = createSqliteD1();
    const baseMs = Date.UTC(2026, 11, 1, 0, 0, 0);
    const rows: SeedRow[] = [];

    // 10 out-of-window earlier samples
    for (let i = 0; i < 10; i++) {
      rows.push({
        id: `early-${i}`,
        provider: 'globalping',
        target_host: 'cdn.marktion.cn',
        region: 'US-East',
        city: 'New York',
        isp: 'Cloudflare',
        status_code: 200,
        dns_ms: 10,
        tcp_ms: 12,
        tls_ms: 15,
        ttfb_ms: 90,
        total_ms: 140,
        cache_status: 'HIT',
        resolved_ip: '104.21.1.9',
        checked_at: baseMs - (10 - i) * HOUR_MS,
      });
    }

    // 480 in-window samples (> 400!) across 4 region groups and 12 hours
    const nodes = [
      { provider: 'tencent-cat', region: 'CN-East', city: '上海', isp: '电信', cache: 'TC-EDGE', ip: '1.2.3.4', baseTtfb: 30 },
      { provider: 'globalping', region: 'SG', city: 'Singapore', isp: 'Singtel', cache: 'HIT', ip: '104.21.0.1', baseTtfb: 55 },
      { provider: 'globalping', region: 'DE', city: 'Frankfurt', isp: 'Hetzner', cache: 'HIT', ip: '104.21.0.2', baseTtfb: 120 },
      { provider: 'globalping', region: 'BR', city: 'Sao Paulo', isp: 'Vivo', cache: 'MISS', ip: '104.21.0.3', baseTtfb: 250 },
    ] as const;

    for (let i = 0; i < 480; i++) {
      const node = nodes[i % 4]!;
      const step = Math.floor(i / 4); // 0..119 across 12 hours (every 6 minutes)
      const isDown = i % 40 === 0; // 12 failures total (3 per node, wait: i%4===0 so CN node gets all 12 down)
      const ttfb = isDown ? 0 : node.baseTtfb + (step % 20) * 2;
      rows.push({
        id: `in-${String(i).padStart(4, '0')}`,
        provider: node.provider,
        target_host: 'cdn.marktion.cn',
        region: node.region,
        city: node.city,
        isp: node.isp,
        status_code: isDown ? 503 : 200,
        dns_ms: 8,
        tcp_ms: 11,
        tls_ms: isDown ? null : 14,
        ttfb_ms: ttfb,
        total_ms: isDown ? 500 : ttfb + 25,
        cache_status: isDown ? null : node.cache,
        resolved_ip: node.ip,
        checked_at: baseMs + step * 6 * 60 * 1000,
      });
    }

    // 5 out-of-window later samples
    for (let i = 0; i < 5; i++) {
      rows.push({
        id: `late-${i}`,
        provider: 'globalping',
        target_host: 'cdn.marktion.cn',
        region: 'JP',
        city: 'Tokyo',
        isp: 'NTT',
        status_code: 200,
        dns_ms: 6,
        tcp_ms: 9,
        tls_ms: 11,
        ttfb_ms: 40,
        total_ms: 60,
        cache_status: 'HIT',
        resolved_ip: '104.21.0.9',
        checked_at: baseMs + 24 * HOUR_MS + i * HOUR_MS,
      });
    }

    seedProbeTable(db, rows);
    const env: DashboardWorkerEnv = { DASHBOARD_TOKEN: token, CDN_DB: d1 };

    const fromMs = baseMs;
    const toMs = baseMs + 12 * HOUR_MS;

    // Query with Unix ms timestamps
    const resMs = await worker.fetch(
      new Request(`https://dash.example.com/api/probes?from=${fromMs}&to=${toMs}&bucket=1h`, {
        headers: authHeaders,
      }),
      env,
    );
    expect(resMs.status).toBe(200);
    const bodyMs = ProbesResponseSchema.parse(await resMs.json()) as ProbesResponse;

    // Query with ISO-8601 timestamps -> must be 100% identical
    const resIso = await worker.fetch(
      new Request(
        `https://dash.example.com/api/probes?from=${encodeURIComponent(new Date(fromMs).toISOString())}&to=${encodeURIComponent(new Date(toMs).toISOString())}&bucket=1h`,
        { headers: authHeaders },
      ),
      env,
    );
    expect(resIso.status).toBe(200);
    const bodyIso = (await resIso.json()) as ProbesResponse;
    expect(bodyIso).toEqual(bodyMs);

    // Confirm all 480 samples participated (no 400-row truncation!) and out-of-window rows excluded
    expect(bodyMs.range).toBe('custom');
    expect(bodyMs.scope).toBe('all');
    expect(bodyMs.window).toEqual({
      fromMs,
      toMs,
      bucketMs: HOUR_MS,
      totalSamples: 480,
      okSamples: 468,
    });
    expect(bodyMs.availableWindow).toEqual({
      minCheckedAt: baseMs - 10 * HOUR_MS,
      maxCheckedAt: baseMs + 28 * HOUR_MS,
      totalSamples: 495,
    });
    expect(bodyMs.summary.sampleCount).toBe(480);
    expect(bodyMs.summary.nodeCount).toBe(4);
    expect(bodyMs.summary.availabilityPct).toBe(97.5);
    expect(bodyMs.summary.p50TtfbMs).not.toBeNull();
    expect(bodyMs.summary.p95TtfbMs).toBeGreaterThanOrEqual(bodyMs.summary.p50TtfbMs!);

    // Verify 4 region groups with full stats
    expect(bodyMs.regionAverages.map((r) => r.group)).toEqual(['中国内地', '亚太', '欧美', '其他']);
    const cnReg = bodyMs.regionAverages[0]!;
    expect(cnReg.sampleCount).toBe(120);
    expect(cnReg.okCount).toBe(108);
    expect(cnReg.availabilityPct).toBe(90);
    expect(cnReg.minTtfbMs).toBe(32);
    expect(cnReg.maxTtfbMs).toBe(68);
    expect(cnReg.p50TtfbMs).toBeLessThanOrEqual(cnReg.p95TtfbMs!);

    // Verify latestByNode preserves original fields + adds period stats
    expect(bodyMs.latestByNode).toHaveLength(4);
    const cnNode = bodyMs.latestByNode.find((n) => n.region === 'CN-East')!;
    expect(cnNode).toMatchObject({
      targetHost: 'cdn.marktion.cn',
      city: '上海',
      isp: '电信',
      provider: 'tencent-cat',
      isChina: true,
      routingLabel: '腾讯云边缘',
      sampleCount: 120,
      okCount: 108,
      availabilityPct: 90,
      avgGrade: 'good',
      tcpMs: 11,
    });
    expect(cnNode.p95TtfbMs).toBeGreaterThanOrEqual(cnNode.avgTtfbMs!);

    // Verify timeseries 12 hourly buckets ascending with byGroup
    expect(bodyMs.timeseries).toHaveLength(12);
    for (let i = 0; i < bodyMs.timeseries.length; i++) {
      const pt = bodyMs.timeseries[i]!;
      expect(pt.bucketTs).toBe(fromMs + i * HOUR_MS);
      expect(pt.sampleCount).toBe(40);
      expect(Object.keys(pt.byGroup)).toEqual(['中国内地', '亚太', '欧美', '其他']);
    }

    db.close();
  });

  it('returns HTTP 400 with { message } for invalid query parameters on /api/probes and /api/probes/node-history', async () => {
    const { db, d1 } = createSqliteD1();
    seedProbeTable(db, []);
    const env: DashboardWorkerEnv = { DASHBOARD_TOKEN: token, CDN_DB: d1 };

    const from = Date.UTC(2026, 11, 1, 0, 0, 0);
    const invalidUrls = [
      `https://dash.example.com/api/probes?from=${from}&to=${from}`,
      `https://dash.example.com/api/probes?from=${from + 1000}&to=${from}`,
      `https://dash.example.com/api/probes?from=not-a-date&to=${from}`,
      `https://dash.example.com/api/probes?from=2026-02-30T00:00:00Z&to=${from}`,
      `https://dash.example.com/api/probes?from=${from}&to=${from + 91 * DAY_MS}`,
      `https://dash.example.com/api/probes?range=custom`,
      `https://dash.example.com/api/probes?bucket=invalid`,
      `https://dash.example.com/api/probes/node-history?city=上海`,
      `https://dash.example.com/api/probes/node-history?region=CN-East`,
      `https://dash.example.com/api/probes/node-history?region=CN-East&city=上海&limit=0`,
      `https://dash.example.com/api/probes/node-history?region=CN-East&city=上海&from=${from}&to=${from + 91 * DAY_MS}`,
    ];

    for (const u of invalidUrls) {
      const res = await worker.fetch(new Request(u, { headers: authHeaders }), env);
      expect(res.status).toBe(400);
      const body = (await res.json()) as { message?: string };
      expect(typeof body.message).toBe('string');
      expect(body.message!.length).toBeGreaterThan(0);
    }

    // Node history requires auth
    const unauth = await worker.fetch(
      new Request('https://dash.example.com/api/probes/node-history?region=CN-East&city=%E4%B8%8A%E6%B5%B7'),
      env,
    );
    expect(unauth.status).toBe(401);

    db.close();
  });

  it('serves GET /api/probes/node-history in ascending order with peak-preserving downsampling', async () => {
    const { db, d1 } = createSqliteD1();
    const baseMs = Date.UTC(2026, 11, 5, 0, 0, 0);
    const rows: SeedRow[] = [];

    for (let i = 0; i < 300; i++) {
      const isPeak = i === 123;
      const isDown = i === 200;
      rows.push({
        id: `sh-${String(i).padStart(4, '0')}`,
        provider: 'tencent-cat',
        target_host: 'cdn.marktion.cn',
        region: 'CN-East',
        city: '上海',
        isp: '电信',
        status_code: isDown ? 504 : 200,
        dns_ms: 5,
        tcp_ms: 8,
        tls_ms: isDown ? null : 10,
        ttfb_ms: isDown ? 0 : isPeak ? 888 : 25 + (i % 15),
        total_ms: isDown ? 900 : isPeak ? 950 : 45 + (i % 15),
        cache_status: isDown ? null : 'TC-EDGE',
        resolved_ip: '1.2.3.4',
        checked_at: baseMs + i * 60_000,
      });
    }
    // Different ISP in same city (should be filtered out when isp=电信)
    rows.push({
      id: 'sh-unicom-1',
      provider: 'tencent-cat',
      target_host: 'cdn.marktion.cn',
      region: 'CN-East',
      city: '上海',
      isp: '联通',
      status_code: 200,
      dns_ms: 5,
      tcp_ms: 8,
      tls_ms: 10,
      ttfb_ms: 777,
      total_ms: 800,
      cache_status: 'TC-EDGE',
      resolved_ip: '1.2.3.5',
      checked_at: baseMs + 10 * 60_000,
    });

    seedProbeTable(db, rows);
    const env: DashboardWorkerEnv = { DASHBOARD_TOKEN: token, CDN_DB: d1 };

    const fromMs = baseMs;
    const toMs = baseMs + 299 * 60_000;
    const url = `https://dash.example.com/api/probes/node-history?region=CN-East&city=${encodeURIComponent('上海')}&isp=${encodeURIComponent('电信')}&from=${fromMs}&to=${toMs}&limit=60`;
    const res = await worker.fetch(new Request(url, { headers: authHeaders }), env);
    expect(res.status).toBe(200);
    const body = ProbeNodeHistoryResponseSchema.parse(await res.json()) as ProbeNodeHistoryResponse;

    expect(body.window).toEqual({ fromMs, toMs });
    expect(body.node).toEqual({
      region: 'CN-East',
      city: '上海',
      isp: '电信',
      provider: 'tencent-cat',
    });
    expect(body.stats.sampleCount).toBe(300);
    expect(body.stats.okCount).toBe(299);
    expect(body.stats.maxTtfbMs).toBe(888);
    expect(body.stats.availabilityPct).toBe(99.67);

    // Downsampled to 60 points, ascending, keeping first, last, and peak (888ms)
    expect(body.points).toHaveLength(60);
    expect(body.points[0]!.checkedAt).toBe(fromMs);
    expect(body.points[59]!.checkedAt).toBe(toMs);
    expect(body.points.some((p) => p.ttfbMs === 888 && p.grade === 'poor')).toBe(true);
    for (let i = 1; i < body.points.length; i++) {
      expect(body.points[i]!.checkedAt).toBeGreaterThan(body.points[i - 1]!.checkedAt);
    }

    db.close();
  });

  it('produces identical results between exact aggregation and SQL fallback path for both /api/probes and /api/probes/node-history', async () => {
    const { db, d1 } = createSqliteD1();
    const baseMs = Date.UTC(2026, 10, 1, 0, 0, 0);
    const rows: SeedRow[] = [];

    const specs = [
      { provider: 'tencent-cat', region: 'CN-North', city: '北京', isp: '联通', cache: 'TC-EDGE', ttfbs: [20, 35, 50, 95, 140, 260, 0] },
      { provider: 'globalping', region: 'JP', city: 'Tokyo', isp: 'NTT', cache: 'HIT', ttfbs: [30, 40, 45, 70, 110, 190, 220] },
      { provider: 'globalping', region: 'US-West', city: 'Los Angeles', isp: 'Cloudflare', cache: 'HIT', ttfbs: [65, 85, 105, 130, 210, 310, 0] },
      { provider: 'globalping', region: 'ZA', city: 'Johannesburg', isp: 'MTN', cache: null, ttfbs: [150, 180, 240, 290, 350, 410, 0] },
    ];

    let idx = 0;
    for (let day = 0; day < 5; day++) {
      for (const sp of specs) {
        for (let k = 0; k < sp.ttfbs.length; k++) {
          const ttfb = sp.ttfbs[k]!;
          const isDown = ttfb === 0;
          rows.push({
            id: `fb-${String(idx++).padStart(4, '0')}`,
            provider: sp.provider,
            target_host: 'cdn.marktion.cn',
            region: sp.region,
            city: sp.city,
            isp: sp.isp,
            status_code: isDown ? 500 : 200,
            dns_ms: 7,
            tcp_ms: 9,
            tls_ms: isDown ? null : 12,
            ttfb_ms: ttfb,
            total_ms: isDown ? 500 : ttfb + 30,
            cache_status: isDown ? null : sp.cache,
            resolved_ip: '104.21.2.2',
            checked_at: baseMs + day * DAY_MS + k * 2 * HOUR_MS,
          });
        }
      }
    }

    seedProbeTable(db, rows);
    const env: DashboardWorkerEnv = { DASHBOARD_TOKEN: token, CDN_DB: d1 };

    const fromMs = baseMs;
    const toMs = baseMs + 5 * DAY_MS;

    // Compare /api/probes across all scopes (exactThreshold=12000 vs exactThreshold=5 forcing SQL fallback)
    for (const scope of ['all', 'cn', 'overseas'] as const) {
      const url = new URL(
        `https://dash.example.com/api/probes?from=${fromMs}&to=${toMs}&scope=${scope}&bucket=6h`,
      );
      const exactRes = await handleProbesRequest(url, env, { exactThreshold: 12_000 });
      const sqlRes = await handleProbesRequest(url, env, { exactThreshold: 5 });

      expect(exactRes.status).toBe(200);
      expect(sqlRes.status).toBe(200);
      const exactBody = (await exactRes.json()) as ProbesResponse;
      const sqlBody = (await sqlRes.json()) as ProbesResponse;
      expect(sqlBody).toEqual(exactBody);
    }

    // Compare /api/probes/node-history (exact vs SQL fallback with downsampling)
    const nhUrl = new URL(
      `https://dash.example.com/api/probes/node-history?region=CN-North&city=${encodeURIComponent('北京')}&from=${fromMs}&to=${toMs}&limit=10`,
    );
    const exactNh = await (await handleProbeNodeHistoryRequest(nhUrl, env, { exactThreshold: 12_000 })).json();
    const sqlNh = await (await handleProbeNodeHistoryRequest(nhUrl, env, { exactThreshold: 5 })).json();
    expect(sqlNh).toEqual(exactNh);

    db.close();
  });

  it('handles empty windows and all-down windows identically across exact and SQL fallback paths', async () => {
    const { db, d1 } = createSqliteD1();
    const baseMs = Date.UTC(2026, 11, 2, 0, 0, 0);
    const rows: SeedRow[] = Array.from({ length: 12 }, (_, i) => ({
      id: `down-${i}`,
      provider: 'globalping',
      target_host: 'cdn.marktion.cn',
      region: i % 2 === 0 ? 'CN-East' : 'US-East',
      city: i % 2 === 0 ? '上海' : 'New York',
      isp: i % 2 === 0 ? '电信' : 'Cloudflare',
      status_code: 503,
      dns_ms: 8,
      tcp_ms: 10,
      tls_ms: null,
      ttfb_ms: 0,
      total_ms: 500,
      cache_status: null,
      resolved_ip: null,
      checked_at: baseMs + i * 30 * 60 * 1000,
    }));
    seedProbeTable(db, rows);
    const env: DashboardWorkerEnv = { DASHBOARD_TOKEN: token, CDN_DB: d1 };

    // All-down window
    const downUrl = new URL(
      `https://dash.example.com/api/probes?from=${baseMs}&to=${baseMs + 6 * HOUR_MS}&bucket=1h`,
    );
    const exactDown = ProbesResponseSchema.parse(
      await (await handleProbesRequest(downUrl, env, { exactThreshold: 12_000 })).json(),
    ) as ProbesResponse;
    const sqlDown = ProbesResponseSchema.parse(
      await (await handleProbesRequest(downUrl, env, { exactThreshold: 2 })).json(),
    ) as ProbesResponse;

    expect(sqlDown).toEqual(exactDown);
    expect(exactDown.summary).toMatchObject({
      avgTtfbMs: null,
      p50TtfbMs: null,
      p95TtfbMs: null,
      avgTotalMs: null,
      availabilityPct: 0,
      nodeCount: 2,
      sampleCount: 12,
    });
    expect(exactDown.latestByNode.every((n) => n.grade === 'down' && n.avgGrade === 'down')).toBe(true);

    // Empty window (before all samples)
    const emptyUrl = new URL(
      `https://dash.example.com/api/probes?from=${baseMs - 10 * HOUR_MS}&to=${baseMs - 5 * HOUR_MS}`,
    );
    const emptyBody = ProbesResponseSchema.parse(
      await (await handleProbesRequest(emptyUrl, env)).json(),
    ) as ProbesResponse;
    expect(emptyBody.window.totalSamples).toBe(0);
    expect(emptyBody.summary.availabilityPct).toBeNull();
    expect(emptyBody.availableWindow.totalSamples).toBe(12);
    expect(emptyBody.latestByNode).toEqual([]);
    expect(emptyBody.regionAverages).toEqual([]);
    expect(emptyBody.timeseries).toEqual([]);

    db.close();
  });
});
