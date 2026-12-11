import { createHash } from 'node:crypto';
import openapiDoc from '../openapi.json' with { type: 'json' };
import { constantTimeEqual } from './common/constant-time-equal.js';
import {
  ProbeQueryError,
  type ProbeQueryExecutionOptions,
  type ProbeSqlExecutor,
  aggregateNodeHistory,
  aggregateProbeSamples,
  computeAvailableWindowFromSamples,
  mapSqlRowToProbeSample,
  parseNodeHistoryQuery,
  parseProbesQuery,
  queryNodeHistoryFromSql,
  queryProbesFromSql,
} from './common/probe-analytics.js';
import { callTencentTc3Api } from './providers/tencent-tc3.core.js';
import { renderDashboardHtml } from './ui/dashboard-html.js';

export { constantTimeEqual };

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run(): Promise<{ success: boolean }>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  exec(query: string): Promise<unknown>;
}

export interface DashboardWorkerEnv {
  CDN_DB?: D1DatabaseLike;
  DASHBOARD_TOKEN?: string;
  CDN_PUBLIC_DOMAIN?: string;
  CDN_ORIGIN_DOMAIN?: string;
  CDN_SIGN_KEY?: string;
  CDN_SIGN_TTL_SEC?: string;
  CDN_PROBE_PATH?: string;
  PROBE_COOLDOWN_SEC?: string;
  PROBE_TOKEN?: string;
  CF_ACCOUNT_ID?: string;
  CF_API_TOKEN?: string;
  CF_ANALYTICS_DATASET?: string;
  TENCENT_SECRET_ID?: string;
  TENCENT_SECRET_KEY?: string;
  TENCENT_CDN_DOMAIN?: string;
  TENCENT_CDN_DOMAINS?: string;
  TENCENT_CAT_TASK_IDS?: string;
  MONTHLY_CN_FLUX_LIMIT_GB?: string;
  CN_UNIT_PRICE_CNY_PER_GB?: string;
  ALERT_WEBHOOK_URL?: string;
}

interface ProbeRow {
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

interface TcHourlyRow {
  hour_ts: number;
  domain: string;
  flux_bytes: number;
  requests: number;
  hit_flux_bytes: number;
  bandwidth_bps: number;
  updated_at: number;
}

// Fallback in-memory ring buffer when D1 is not yet bound.
const memProbes: ProbeRow[] = [];
const memTcHourly = new Map<number, TcHourlyRow>();
let memLastVerify: Record<string, unknown> | null = null;
const bootstrappedDbs = new WeakSet<D1DatabaseLike>();

const D1_DDL = [
  `CREATE TABLE IF NOT EXISTS probe_samples (id TEXT PRIMARY KEY, provider TEXT NOT NULL, target_host TEXT NOT NULL, region TEXT NOT NULL, city TEXT NOT NULL, isp TEXT NOT NULL, status_code INTEGER NOT NULL, dns_ms INTEGER, tcp_ms INTEGER, tls_ms INTEGER, ttfb_ms INTEGER NOT NULL, total_ms INTEGER NOT NULL, cache_status TEXT, resolved_ip TEXT, checked_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_probe_checked_at ON probe_samples (checked_at)`,
  `CREATE INDEX IF NOT EXISTS idx_probe_region ON probe_samples (region, checked_at)`,
  `CREATE TABLE IF NOT EXISTS tencent_cdn_hourly (hour_ts INTEGER PRIMARY KEY, domain TEXT NOT NULL, flux_bytes INTEGER NOT NULL, requests INTEGER NOT NULL, hit_flux_bytes INTEGER NOT NULL, bandwidth_bps INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_tencent_cdn_domain_hour ON tencent_cdn_hourly (domain, hour_ts)`,
  `CREATE TABLE IF NOT EXISTS health_events (id TEXT PRIMARY KEY, kind TEXT NOT NULL, severity TEXT NOT NULL, summary TEXT NOT NULL, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_health_kind_created ON health_events (kind, created_at)`,
];

async function ensureSchema(db?: D1DatabaseLike): Promise<void> {
  if (!db || bootstrappedDbs.has(db)) return;
  for (const sql of D1_DDL) {
    await db.prepare(sql).run();
  }
  bootstrappedDbs.add(db);
}

export function createD1SqlExecutor(db: D1DatabaseLike): ProbeSqlExecutor {
  return {
    queryAll: async <T = Record<string, unknown>>(
      sql: string,
      params: unknown[] = [],
    ): Promise<T[]> => {
      const stmt = params.length > 0 ? db.prepare(sql).bind(...params) : db.prepare(sql);
      return (await stmt.all<T>()).results;
    },
    queryFirst: async <T = Record<string, unknown>>(
      sql: string,
      params: unknown[] = [],
    ): Promise<T | null> => {
      const stmt = params.length > 0 ? db.prepare(sql).bind(...params) : db.prepare(sql);
      return stmt.first<T>();
    },
  };
}

export async function handleProbesRequest(
  url: URL,
  env: DashboardWorkerEnv,
  options: ProbeQueryExecutionOptions = {},
): Promise<Response> {
  let parsed;
  try {
    parsed = parseProbesQuery({
      range: url.searchParams.get('range'),
      scope: url.searchParams.get('scope'),
      from: url.searchParams.get('from'),
      to: url.searchParams.get('to'),
      bucket: url.searchParams.get('bucket'),
      nowMs: options.nowMs,
    });
  } catch (err) {
    if (err instanceof ProbeQueryError) {
      return jsonResponse({ message: err.message }, err.statusCode);
    }
    throw err;
  }

  if (env.CDN_DB) {
    await ensureSchema(env.CDN_DB);
    const data = await queryProbesFromSql(createD1SqlExecutor(env.CDN_DB), parsed, options);
    return jsonResponse(data);
  }

  const allSamples = memProbes.map(mapSqlRowToProbeSample);
  const availableWindow = computeAvailableWindowFromSamples(allSamples);
  return jsonResponse(
    aggregateProbeSamples({
      samples: allSamples,
      range: parsed.range,
      scope: parsed.scope,
      fromMs: parsed.fromMs,
      toMs: parsed.toMs,
      bucketMs: parsed.bucketMs,
      availableWindow,
    }),
  );
}

export async function handleProbeNodeHistoryRequest(
  url: URL,
  env: DashboardWorkerEnv,
  options: ProbeQueryExecutionOptions = {},
): Promise<Response> {
  let parsed;
  try {
    parsed = parseNodeHistoryQuery({
      region: url.searchParams.get('region'),
      city: url.searchParams.get('city'),
      isp: url.searchParams.get('isp'),
      provider: url.searchParams.get('provider'),
      range: url.searchParams.get('range'),
      from: url.searchParams.get('from'),
      to: url.searchParams.get('to'),
      limit: url.searchParams.get('limit'),
      nowMs: options.nowMs,
    });
  } catch (err) {
    if (err instanceof ProbeQueryError) {
      return jsonResponse({ message: err.message }, err.statusCode);
    }
    throw err;
  }

  if (env.CDN_DB) {
    await ensureSchema(env.CDN_DB);
    const data = await queryNodeHistoryFromSql(createD1SqlExecutor(env.CDN_DB), parsed, options);
    return jsonResponse(data);
  }

  const allSamples = memProbes.map(mapSqlRowToProbeSample);
  return jsonResponse(aggregateNodeHistory({ samples: allSamples, query: parsed }));
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

export function isAuthorized(request: Request, env: DashboardWorkerEnv): boolean {
  const expected = env.DASHBOARD_TOKEN?.trim();
  if (!expected) return false;
  const auth = request.headers.get('Authorization') || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const cookie = request.headers.get('Cookie') || '';
  const cookieMatch = cookie.match(/(?:^|;\s*)cdn_dash_token=([^;]+)/);
  let cookieToken = '';
  if (cookieMatch?.[1]) {
    try {
      cookieToken = decodeURIComponent(cookieMatch[1]);
    } catch {
      cookieToken = '';
    }
  }
  return constantTimeEqual(bearer, expected) || constantTimeEqual(cookieToken, expected);
}

function getDomain(env: DashboardWorkerEnv): string {
  return (env.CDN_PUBLIC_DOMAIN?.trim() || 'cdn.marktion.cn')
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
}

function getProbePath(env: DashboardWorkerEnv): string {
  const raw = env.CDN_PROBE_PATH?.trim() || '/__probe.js';
  return raw.startsWith('/') ? raw : `/${raw}`;
}

function signTypeD(pathname: string, signKey: string, issuedSec: number): { sign: string; t: string } {
  const t = issuedSec.toString(16);
  const sign = createHash('md5').update(`${signKey}${pathname}${t}`).digest('hex');
  return { sign, t };
}

async function queryCfAnalytics(env: DashboardWorkerEnv, hours: number) {
  const empty = {
    configured: Boolean(env.CF_ACCOUNT_ID && env.CF_API_TOKEN && env.CF_ANALYTICS_DATASET),
    totalBytes: 0,
    directBytes: 0,
    originPullBytes: 0,
    totalRequests: 0,
    hitRequests: 0,
    directCacheableRequests: 0,
    directHitRequests: 0,
    originPullRequests: 0,
    avgOriginLatencyMs: 0,
    deniedTotal: 0,
    deniedByReason: {} as Record<string, number>,
    hourly: [] as Array<{ hourTs: number; cfBytes: number; originPullBytes: number }>,
    topPaths: [] as Array<{ pathBucket: string; requests: number; bytes: number }>,
    topDeniedPaths: [] as Array<{ reason: string; pathBucket: string; requests: number }>,
  };
  if (!env.CF_ACCOUNT_ID || !env.CF_API_TOKEN) return empty;
  const dataset = (env.CF_ANALYTICS_DATASET || 'bubai_cdn_metrics').replace(/[^a-zA-Z0-9_]/g, '');
  const safeHours = Math.max(1, Math.min(720, Math.floor(hours)));

  const runSql = async <T>(sql: string): Promise<T[]> => {
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.CF_ACCOUNT_ID!)}/analytics_engine/sql`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.CF_API_TOKEN}`, 'Content-Type': 'text/plain' },
        body: sql,
      },
    );
    if (!res.ok) return [];
    const data = (await res.json()) as { data?: T[] };
    return data.data ?? [];
  };

  try {
    const [rows, denies, pathRows, directHitRows, deniedPathRows] = await Promise.all([
      runSql<{ hour_ts: number; source: string; cache_status: string; bytes: number; reqs: number; avg_lat: number }>(
        `SELECT intDiv(toUInt32(timestamp), 3600) * 3600 AS hour_ts, blob2 AS source, blob3 AS cache_status, sum(double2) AS bytes, sum(double4) AS reqs, avg(double3) AS avg_lat FROM ${dataset} WHERE timestamp >= NOW() - INTERVAL '${safeHours}' HOUR GROUP BY hour_ts, source, cache_status ORDER BY hour_ts ASC`,
      ),
      runSql<{ reason: string; reqs: number }>(
        `SELECT blob6 AS reason, sum(double4) AS reqs FROM ${dataset} WHERE timestamp >= NOW() - INTERVAL '${safeHours}' HOUR AND double1 = 403 GROUP BY reason`,
      ),
      runSql<{ bucket: string; reqs: number; bytes: number }>(
        `SELECT blob7 AS bucket, sum(double4) AS reqs, sum(double2) AS bytes FROM ${dataset} WHERE timestamp >= NOW() - INTERVAL '${safeHours}' HOUR AND double1 >= 200 AND double1 < 300 GROUP BY bucket ORDER BY bytes DESC LIMIT 8`,
      ),
      runSql<{ cache_status: string; reqs: number }>(
        `SELECT blob3 AS cache_status, sum(double4) AS reqs FROM ${dataset} WHERE timestamp >= NOW() - INTERVAL '${safeHours}' HOUR AND blob2 = 'cf-direct' AND blob1 != 'probe' AND double1 < 400 GROUP BY cache_status`,
      ),
      runSql<{ reason: string; bucket: string; reqs: number }>(
        `SELECT blob6 AS reason, blob7 AS bucket, sum(double4) AS reqs FROM ${dataset} WHERE timestamp >= NOW() - INTERVAL '${safeHours}' HOUR AND double1 = 403 GROUP BY reason, bucket ORDER BY reqs DESC LIMIT 10`,
      ),
    ]);

    const hMap = new Map<number, { hourTs: number; cfBytes: number; originPullBytes: number }>();
    let latWeighted = 0;
    for (const r of rows) {
      const hourTs = Number(r.hour_ts);
      const bytes = Number(r.bytes || 0);
      const reqs = Number(r.reqs || 0);
      const cur = hMap.get(hourTs) ?? { hourTs, cfBytes: 0, originPullBytes: 0 };
      empty.totalBytes += bytes;
      empty.totalRequests += reqs;
      if (r.source === 'tc-origin') {
        empty.originPullBytes += bytes;
        empty.originPullRequests += reqs;
        latWeighted += Number(r.avg_lat || 0) * reqs;
        cur.originPullBytes += bytes;
      } else {
        empty.directBytes += bytes;
        cur.cfBytes += bytes;
      }
      if (r.cache_status === 'HIT') empty.hitRequests += reqs;
      hMap.set(hourTs, cur);
    }
    for (const d of directHitRows) {
      const reqs = Number(d.reqs || 0);
      empty.directCacheableRequests += reqs;
      if (d.cache_status === 'HIT') empty.directHitRequests += reqs;
    }
    if (empty.originPullRequests > 0) {
      empty.avgOriginLatencyMs = Math.round(latWeighted / empty.originPullRequests);
    }
    for (const d of denies) {
      const k = d.reason || 'unknown';
      const c = Number(d.reqs || 0);
      empty.deniedByReason[k] = (empty.deniedByReason[k] ?? 0) + c;
      empty.deniedTotal += c;
    }
    empty.hourly = [...hMap.values()].sort((a, b) => a.hourTs - b.hourTs);
    empty.topPaths = pathRows.map((p) => ({
      pathBucket: p.bucket || 'unknown',
      requests: Number(p.reqs || 0),
      bytes: Number(p.bytes || 0),
    }));
    empty.topDeniedPaths = deniedPathRows.map((p) => ({
      reason: p.reason || 'unknown',
      pathBucket: p.bucket || '/',
      requests: Number(p.reqs || 0),
    }));
  } catch {
    // Non-fatal
  }
  return empty;
}

async function runVerify(env: DashboardWorkerEnv) {
  const domain = getDomain(env);
  const baseUrl = `https://${domain}`;
  const probePath = getProbePath(env);
  const signKey = env.CDN_SIGN_KEY?.trim();
  const ttlSec = Math.max(60, Number.parseInt(env.CDN_SIGN_TTL_SEC || '1800', 10) || 1800);
  const nowSec = Math.floor(Date.now() / 1000);

  const runCheck = async (
    id: string,
    label: string,
    fn: () => Promise<{ ok: boolean; statusCode: number | null; detail: string }>,
  ) => {
    try {
      return { id, label, ...(await fn()) };
    } catch (err) {
      return { id, label, ok: false, statusCode: null, detail: err instanceof Error ? err.message : String(err) };
    }
  };

  const checks = [];
  checks.push(
    await runCheck('unsigned_403', '未签名直访拦截 (403)', async () => {
      const res = await fetch(`${baseUrl}${probePath}`, { redirect: 'manual' });
      return {
        ok: res.status === 403,
        statusCode: res.status,
        detail: res.status === 403 ? '已拦截未签名请求' : `预期 403，实际返回 ${res.status}`,
      };
    }),
  );

  if (!signKey) {
    for (const [id, label] of [
      ['tampered_403', '签名篡改拦截 (403)'],
      ['expired_403', '过期签名拦截 (403)'],
      ['signed_200', '合法签名命中 (200)'],
      ['range_206', 'Range 拖动 (206)'],
      ['cors_headers', 'CORS 跨域头完整'],
    ] as const) {
      checks.push({ id, label, ok: false, statusCode: null, detail: '未配置 CDN_SIGN_KEY' });
    }
  } else {
    const valid = signTypeD(probePath, signKey, nowSec);
    const tampered = `${valid.sign.slice(0, 31)}${valid.sign.endsWith('a') ? 'b' : 'a'}`;
    const expired = signTypeD(probePath, signKey, nowSec - ttlSec - 600);

    checks.push(
      await runCheck('tampered_403', '签名篡改拦截 (403)', async () => {
        const res = await fetch(`${baseUrl}${probePath}?sign=${tampered}&t=${valid.t}`, { redirect: 'manual' });
        return {
          ok: res.status === 403,
          statusCode: res.status,
          detail: res.status === 403 ? '已拒绝篡改签名' : `预期 403，实际返回 ${res.status}`,
        };
      }),
    );

    checks.push(
      await runCheck('expired_403', '过期签名拦截 (403)', async () => {
        const res = await fetch(`${baseUrl}${probePath}?sign=${expired.sign}&t=${expired.t}`, { redirect: 'manual' });
        return {
          ok: res.status === 403,
          statusCode: res.status,
          detail: res.status === 403 ? '已拒绝过期签名' : `预期 403，实际返回 ${res.status}`,
        };
      }),
    );

    let corsOrigin = '';
    let corsExpose = '';
    checks.push(
      await runCheck('signed_200', '合法签名命中 (200)', async () => {
        const res = await fetch(`${baseUrl}${probePath}?sign=${valid.sign}&t=${valid.t}`, { redirect: 'manual' });
        corsOrigin = res.headers.get('access-control-allow-origin') || '';
        corsExpose = res.headers.get('access-control-expose-headers') || '';
        const cache = res.headers.get('x-cache-lookup') || res.headers.get('cf-cache-status') || 'OK';
        return {
          ok: res.status === 200,
          statusCode: res.status,
          detail: res.status === 200 ? `200 OK (${cache})` : `预期 200，实际返回 ${res.status}`,
        };
      }),
    );

    checks.push(
      await runCheck('range_206', 'Range 拖动 (206)', async () => {
        const res = await fetch(`${baseUrl}${probePath}?sign=${valid.sign}&t=${valid.t}`, {
          headers: { Range: 'bytes=0-255' },
          redirect: 'manual',
        });
        const cr = res.headers.get('content-range') || '';
        return {
          ok: res.status === 206 && cr.startsWith('bytes 0-255/'),
          statusCode: res.status,
          detail: res.status === 206 ? `206 (${cr})` : `预期 206，实际返回 ${res.status}`,
        };
      }),
    );

    const corsOk = Boolean(corsOrigin) && /content-range/i.test(corsExpose);
    checks.push({
      id: 'cors_headers',
      label: 'CORS 跨域头完整',
      ok: corsOk,
      statusCode: corsOk ? 200 : null,
      detail: corsOk ? `ACA-Origin: ${corsOrigin}` : '缺少必要 CORS 响应头',
    });
  }

  const result = {
    ok: checks.every((c) => c.ok),
    targetDomain: domain,
    checkedAt: Date.now(),
    checks,
  };

  memLastVerify = result;
  if (env.CDN_DB) {
    await ensureSchema(env.CDN_DB);
    await env.CDN_DB.prepare(
      `INSERT INTO health_events (id, kind, severity, summary, payload_json, created_at) VALUES (?, 'verify', ?, ?, ?, ?)`,
    )
      .bind(
        `verify-${crypto.randomUUID()}`,
        result.ok ? 'ok' : 'warn',
        `${checks.filter((c) => c.ok).length}/${checks.length} 项通过`,
        JSON.stringify(result),
        result.checkedAt,
      )
      .run();
  }
  return result;
}

async function runGlobalpingProbe(env: DashboardWorkerEnv): Promise<{ inserted: number; error?: string }> {
  const domain = getDomain(env);
  const probePath = getProbePath(env);
  const signKey = env.CDN_SIGN_KEY?.trim();
  const query = signKey
    ? (() => {
        const s = signTypeD(probePath, signKey, Math.floor(Date.now() / 1000));
        return `sign=${s.sign}&t=${s.t}`;
      })()
    : undefined;
  const headers: Record<string, string> = {};
  if (env.PROBE_TOKEN?.trim()) headers['X-Probe-Token'] = env.PROBE_TOKEN.trim();

  try {
    const createRes = await fetch('https://api.globalping.io/v1/measurements', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'bubai-cf-cdn-dashboard/0.1.0' },
      body: JSON.stringify({
        type: 'http',
        target: domain,
        locations: [
          // China Mainland (5)
          { country: 'CN', city: 'Beijing', limit: 1 },
          { country: 'CN', city: 'Shanghai', limit: 1 },
          { country: 'CN', city: 'Guangzhou', limit: 1 },
          { country: 'CN', city: 'Chengdu', limit: 1 },
          { country: 'CN', limit: 1 },
          // Asia-Pacific & Oceania (14)
          { country: 'HK', limit: 1 },
          { country: 'TW', limit: 1 },
          { country: 'JP', limit: 1 },
          { country: 'KR', limit: 1 },
          { country: 'SG', limit: 1 },
          { country: 'MY', limit: 1 },
          { country: 'TH', limit: 1 },
          { country: 'VN', limit: 1 },
          { country: 'ID', limit: 1 },
          { country: 'PH', limit: 1 },
          { country: 'IN', limit: 1 },
          { country: 'BD', limit: 1 },
          { country: 'AU', limit: 1 },
          { country: 'NZ', limit: 1 },
          // North America (7)
          { country: 'US', state: 'CA', limit: 1 },
          { country: 'US', state: 'WA', limit: 1 },
          { country: 'US', state: 'TX', limit: 1 },
          { country: 'US', state: 'IL', limit: 1 },
          { country: 'US', state: 'NY', limit: 1 },
          { country: 'CA', limit: 1 },
          { country: 'MX', limit: 1 },
          // South America (5)
          { country: 'BR', limit: 1 },
          { country: 'CL', limit: 1 },
          { country: 'AR', limit: 1 },
          { country: 'CO', limit: 1 },
          { country: 'PE', limit: 1 },
          // Europe & Eurasia (13)
          { country: 'GB', limit: 1 },
          { country: 'IE', limit: 1 },
          { country: 'DE', limit: 1 },
          { country: 'FR', limit: 1 },
          { country: 'NL', limit: 1 },
          { country: 'ES', limit: 1 },
          { country: 'IT', limit: 1 },
          { country: 'CH', limit: 1 },
          { country: 'PL', limit: 1 },
          { country: 'SE', limit: 1 },
          { country: 'FI', limit: 1 },
          { country: 'TR', limit: 1 },
          { country: 'RU', limit: 1 },
          // Middle East & Africa (6)
          { country: 'AE', limit: 1 },
          { country: 'IL', limit: 1 },
          { country: 'SA', limit: 1 },
          { country: 'EG', limit: 1 },
          { country: 'KE', limit: 1 },
          { country: 'ZA', limit: 1 },
        ],
        measurementOptions: {
          protocol: 'HTTPS',
          port: 443,
          request: { method: 'GET', path: probePath, ...(query ? { query } : {}), headers },
        },
      }),
    });
    if (!createRes.ok) throw new Error(`Globalping HTTP ${createRes.status}`);
    const { id } = (await createRes.json()) as { id: string };

    let results: Array<{
      probe?: { country?: string; state?: string; city?: string; network?: string };
      result?: {
        status?: string;
        statusCode?: number;
        resolvedAddress?: string;
        headers?: Record<string, string | string[]>;
        timings?: { dns?: number; tcp?: number; tls?: number; firstByte?: number; total?: number };
      };
    }> = [];
    const normalizeHeader = (val: unknown): string | null => {
      if (val === undefined || val === null) return null;
      if (Array.isArray(val)) {
        const first = val.map((v) => String(v).trim()).find(Boolean);
        return first ? first.slice(0, 64) : null;
      }
      const s = String(val).trim();
      return s ? s.slice(0, 64) : null;
    };
    for (let i = 0; i < 12; i++) {
      await new Promise((r) => setTimeout(r, 1200));
      const poll = await fetch(`https://api.globalping.io/v1/measurements/${encodeURIComponent(id)}`);
      if (!poll.ok) continue;
      const body = (await poll.json()) as { status?: string; results?: typeof results };
      if (body.status === 'finished') {
        results = body.results ?? [];
        break;
      }
    }

    const checkedAt = Date.now();
    let inserted = 0;
    if (env.CDN_DB) await ensureSchema(env.CDN_DB);

    for (const item of results) {
      const r = item.result;
      if (!r || r.status !== 'finished') continue;
      const cc = (item.probe?.country || 'XX').toUpperCase();
      const cityLower = (item.probe?.city || '').toLowerCase();
      const st = (item.probe?.state || '').toUpperCase();
      let region = cc;
      if (cc === 'CN') {
        if (/beijing|tianjin|shenyang|dalian|harbin/.test(cityLower)) region = 'CN-North';
        else if (/guangzhou|shenzhen|foshan|dongguan|xiamen/.test(cityLower)) region = 'CN-South';
        else if (/chengdu|chongqing|xi.?an|kunming/.test(cityLower)) region = 'CN-West';
        else if (/wuhan|changsha|zhengzhou/.test(cityLower)) region = 'CN-Central';
        else region = 'CN-East';
      } else if (cc === 'US') {
        if (['CA', 'WA', 'OR', 'NV', 'AZ', 'UT'].includes(st)) region = 'US-West';
        else if (['TX', 'IL', 'CO', 'MN', 'MO', 'KS', 'OH'].includes(st)) region = 'US-Central';
        else region = 'US-East';
      }
      const row: ProbeRow = {
        id: `gp-${id}-${crypto.randomUUID().slice(0, 8)}`,
        provider: 'globalping',
        target_host: domain,
        region,
        city: item.probe?.city || cc,
        isp: item.probe?.network || 'Globalping',
        status_code: r.statusCode ?? 0,
        dns_ms: r.timings?.dns !== undefined ? Math.round(r.timings.dns) : null,
        tcp_ms: r.timings?.tcp !== undefined ? Math.round(r.timings.tcp) : null,
        tls_ms: r.timings?.tls !== undefined ? Math.round(r.timings.tls) : null,
        ttfb_ms: Math.max(0, Math.round(r.timings?.firstByte ?? r.timings?.total ?? 0)),
        total_ms: Math.max(0, Math.round(r.timings?.total ?? 0)),
        cache_status:
          normalizeHeader(r.headers?.['x-cache-lookup']) ||
          normalizeHeader(r.headers?.['cf-cache-status']) ||
          normalizeHeader(r.headers?.['x-worker-cache']),
        resolved_ip: typeof r.resolvedAddress === 'string' ? r.resolvedAddress : null,
        checked_at: checkedAt,
      };
      if (env.CDN_DB) {
        await env.CDN_DB.prepare(
          `INSERT INTO probe_samples (id, provider, target_host, region, city, isp, status_code, dns_ms, tcp_ms, tls_ms, ttfb_ms, total_ms, cache_status, resolved_ip, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
          .bind(
            row.id,
            row.provider,
            row.target_host,
            row.region,
            row.city,
            row.isp,
            row.status_code,
            row.dns_ms,
            row.tcp_ms,
            row.tls_ms,
            row.ttfb_ms,
            row.total_ms,
            row.cache_status,
            row.resolved_ip,
            row.checked_at,
          )
          .run();
      } else {
        memProbes.unshift(row);
        if (memProbes.length > 200) memProbes.length = 200;
      }
      inserted++;
    }
    return { inserted };
  } catch (err) {
    return { inserted: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

function getTencentDomains(env: DashboardWorkerEnv): string[] {
  const raw = env.TENCENT_CDN_DOMAINS?.trim() || env.TENCENT_CDN_DOMAIN?.trim() || getDomain(env);
  const domains = raw
    .split(',')
    .map((d) =>
      d
        .trim()
        .replace(/^https?:\/\//i, '')
        .replace(/\/+$/, ''),
    )
    .filter(Boolean);
  return domains.length > 0 ? domains : [getDomain(env)];
}

function formatBeijingHour(d: Date): string {
  const bj = new Date(d.getTime() + 8 * 3600 * 1000);
  return `${bj.getUTCFullYear()}-${String(bj.getUTCMonth() + 1).padStart(2, '0')}-${String(bj.getUTCDate()).padStart(2, '0')} ${String(bj.getUTCHours()).padStart(2, '0')}:00:00`;
}

function mapProvinceToRegion(area: string): string {
  if (/北京|天津|河北|山西|内蒙古|辽宁|吉林|黑龙江/.test(area)) return 'CN-North';
  if (/上海|江苏|浙江|安徽|福建|江西|山东/.test(area)) return 'CN-East';
  if (/广东|广西|海南|香港|澳门/.test(area)) return 'CN-South';
  if (/四川|重庆|云南|贵州|西藏|陕西|甘肃|青海|宁夏|新疆/.test(area)) return 'CN-West';
  return 'CN-Central';
}

async function syncTencentCat(env: DashboardWorkerEnv): Promise<{ inserted: number; configured: boolean; error?: string }> {
  const secretId = env.TENCENT_SECRET_ID?.trim();
  const secretKey = env.TENCENT_SECRET_KEY?.trim();
  const taskIds = (env.TENCENT_CAT_TASK_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!secretId || !secretKey || taskIds.length === 0) {
    return { inserted: 0, configured: false };
  }

  const endMs = Date.now();
  const startMs = endMs - 30 * 60 * 1000;
  const targetHost = getTencentDomains(env).join(',');
  let inserted = 0;
  let lastError: string | undefined;

  if (env.CDN_DB) await ensureSchema(env.CDN_DB);

  for (const taskId of taskIds) {
    try {
      const res = await callTencentTc3Api<{
        DataSet?: Array<{
          ProbeTime?: number;
          City?: string;
          District?: string;
          Operator?: string;
          ErrorCode?: number;
          HttpCode?: number;
          DnsTime?: number;
          TcpTime?: number;
          SslTime?: number;
          FirstByteTime?: number;
          TotalTime?: number;
          TargetIp?: string;
        }>;
      }>({
        service: 'cat',
        host: 'cat.tencentcloudapi.com',
        action: 'DescribeDetailedSingleTaskData',
        version: '2021-08-26',
        region: 'ap-guangzhou',
        secretId,
        secretKey,
        payload: {
          BeginTime: startMs,
          EndTime: endMs,
          TaskID: taskId,
          Limit: 30,
          Offset: 0,
        },
      });

      for (const r of res.DataSet ?? []) {
        const checkedAt = r.ProbeTime ? r.ProbeTime * 1000 : Date.now();
        const city = r.City || r.District || '中国节点';
        const isp = r.Operator || '未知运营商';
        const region = mapProvinceToRegion(r.District || city);
        const dedupeKey = createHash('md5')
          .update(`${taskId}:${checkedAt}:${city}:${isp}`)
          .digest('hex')
          .slice(0, 16);
        const row: ProbeRow = {
          id: `cat-${dedupeKey}`,
          provider: 'tencent-cat',
          target_host: targetHost,
          region,
          city,
          isp,
          status_code: r.HttpCode ?? (r.ErrorCode === 0 ? 200 : 0),
          dns_ms: r.DnsTime !== undefined ? Math.round(r.DnsTime) : null,
          tcp_ms: r.TcpTime !== undefined ? Math.round(r.TcpTime) : null,
          tls_ms: r.SslTime !== undefined ? Math.round(r.SslTime) : null,
          ttfb_ms: Math.max(0, Math.round(r.FirstByteTime ?? r.TotalTime ?? 0)),
          total_ms: Math.max(0, Math.round(r.TotalTime ?? 0)),
          cache_status: 'TC-EDGE',
          resolved_ip: r.TargetIp ?? null,
          checked_at: checkedAt,
        };
        if (env.CDN_DB) {
          await env.CDN_DB.prepare(
            `INSERT OR IGNORE INTO probe_samples (id, provider, target_host, region, city, isp, status_code, dns_ms, tcp_ms, tls_ms, ttfb_ms, total_ms, cache_status, resolved_ip, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
            .bind(
              row.id,
              row.provider,
              row.target_host,
              row.region,
              row.city,
              row.isp,
              row.status_code,
              row.dns_ms,
              row.tcp_ms,
              row.tls_ms,
              row.ttfb_ms,
              row.total_ms,
              row.cache_status,
              row.resolved_ip,
              row.checked_at,
            )
            .run();
        } else if (!memProbes.some((p) => p.id === row.id)) {
          memProbes.unshift(row);
          if (memProbes.length > 200) memProbes.length = 200;
        }
        inserted++;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  return { inserted, configured: true, ...(lastError ? { error: lastError } : {}) };
}

async function sendAlertWebhook(env: DashboardWorkerEnv, title: string, detail: string): Promise<void> {
  const url = env.ALERT_WEBHOOK_URL?.trim();
  if (!url) return;
  try {
    const text = `[BubAI CDN Alert] ${title}\n${detail}`;
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        msg_type: 'text',
        content: { text },
        text,
        title,
        detail,
        timestamp: Date.now(),
      }),
    });
  } catch {
    // Non-fatal alert failure
  }
}

export async function syncTencentCdn(
  env: DashboardWorkerEnv,
  hours = 24,
): Promise<{ synced: number; configured: boolean; hours: number; errors: string[] }> {
  const safeHours = Math.max(1, Math.min(720, Math.floor(hours)));
  const secretId = env.TENCENT_SECRET_ID?.trim();
  const secretKey = env.TENCENT_SECRET_KEY?.trim();
  if (!secretId || !secretKey) {
    return { synced: 0, configured: false, hours: safeHours, errors: [] };
  }
  const domains = getTencentDomains(env);
  const domainLabel = domains.join(',');
  const end = new Date();
  const start = new Date(end.getTime() - safeHours * 3600 * 1000);

  const byHour = new Map<number, TcHourlyRow>();
  const nowSec = Math.floor(Date.now() / 1000);
  const errors: string[] = [];
  const succeededMetrics = new Set<'flux' | 'request' | 'hitFlux' | 'bandwidth'>();

  for (const metric of ['flux', 'request', 'hitFlux', 'bandwidth'] as const) {
    try {
      const res = await callTencentTc3Api<{
        Data?: Array<{ CdnData?: Array<{ DetailData?: Array<{ Time?: string; Value?: number }> }> }>;
      }>({
        service: 'cdn',
        host: 'cdn.tencentcloudapi.com',
        action: 'DescribeCdnData',
        version: '2018-06-06',
        secretId,
        secretKey,
        payload: {
          StartTime: formatBeijingHour(start),
          EndTime: formatBeijingHour(end),
          Metric: metric,
          Domains: domains,
          Interval: 'hour',
          Area: 'mainland',
        },
      });
      succeededMetrics.add(metric);
      for (const domainEntry of res.Data ?? []) {
        for (const pt of domainEntry.CdnData?.[0]?.DetailData ?? []) {
          if (!pt.Time) continue;
          const ts = Math.floor(new Date(pt.Time.replace(' ', 'T') + '+08:00').getTime() / 1000);
          if (!Number.isFinite(ts)) continue;
          const row = byHour.get(ts) ?? {
            hour_ts: ts,
            domain: domainLabel,
            flux_bytes: 0,
            requests: 0,
            hit_flux_bytes: 0,
            bandwidth_bps: 0,
            updated_at: nowSec,
          };
          const val = Math.max(0, Math.round(Number(pt.Value ?? 0)));
          if (metric === 'flux') row.flux_bytes += val;
          else if (metric === 'request') row.requests += val;
          else if (metric === 'hitFlux') row.hit_flux_bytes += val;
          else row.bandwidth_bps += val;
          byHour.set(ts, row);
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[cf-cdn-dashboard] Tencent CDN DescribeCdnData(${metric}) failed:`, msg);
      errors.push(`${metric}: ${msg}`);
    }
  }

  const hasFlux = succeededMetrics.has('flux') ? 1 : 0;
  const hasRequest = succeededMetrics.has('request') ? 1 : 0;
  const hasHitFlux = succeededMetrics.has('hitFlux') ? 1 : 0;
  const hasBandwidth = succeededMetrics.has('bandwidth') ? 1 : 0;

  if (env.CDN_DB) await ensureSchema(env.CDN_DB);
  let synced = 0;
  for (const row of byHour.values()) {
    if (env.CDN_DB) {
      await env.CDN_DB.prepare(
        `INSERT INTO tencent_cdn_hourly (hour_ts, domain, flux_bytes, requests, hit_flux_bytes, bandwidth_bps, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(hour_ts) DO UPDATE SET domain=excluded.domain, flux_bytes=CASE WHEN ?=1 THEN excluded.flux_bytes ELSE tencent_cdn_hourly.flux_bytes END, requests=CASE WHEN ?=1 THEN excluded.requests ELSE tencent_cdn_hourly.requests END, hit_flux_bytes=CASE WHEN ?=1 THEN excluded.hit_flux_bytes ELSE tencent_cdn_hourly.hit_flux_bytes END, bandwidth_bps=CASE WHEN ?=1 THEN excluded.bandwidth_bps ELSE tencent_cdn_hourly.bandwidth_bps END, updated_at=excluded.updated_at`,
      )
        .bind(
          row.hour_ts,
          row.domain,
          row.flux_bytes,
          row.requests,
          row.hit_flux_bytes,
          row.bandwidth_bps,
          row.updated_at,
          hasFlux,
          hasRequest,
          hasHitFlux,
          hasBandwidth,
        )
        .run();
    } else {
      const prev = memTcHourly.get(row.hour_ts);
      memTcHourly.set(row.hour_ts, {
        hour_ts: row.hour_ts,
        domain: row.domain,
        flux_bytes: hasFlux ? row.flux_bytes : (prev?.flux_bytes ?? 0),
        requests: hasRequest ? row.requests : (prev?.requests ?? 0),
        hit_flux_bytes: hasHitFlux ? row.hit_flux_bytes : (prev?.hit_flux_bytes ?? 0),
        bandwidth_bps: hasBandwidth ? row.bandwidth_bps : (prev?.bandwidth_bps ?? 0),
        updated_at: row.updated_at,
      });
    }
    synced++;
  }
  return { synced, configured: true, hours: safeHours, errors };
}

function renderSwaggerUiHtml(): string {
  return `<!doctype html><html><head><meta charset="utf-8"/><title>BubAI CF CDN Dashboard OpenAPI</title><link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css"/></head><body style="margin:0"><div id="swagger-ui"></div><script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script><script>SwaggerUIBundle({url:'/api/openapi.json',dom_id:'#swagger-ui'});</script></body></html>`;
}

export default {
  async fetch(request: Request, env: DashboardWorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    const domain = getDomain(env);

    if (request.method === 'GET' && url.pathname === '/') {
      return new Response(
        renderDashboardHtml({ domain, requiresToken: Boolean(env.DASHBOARD_TOKEN?.trim()) }),
        { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } },
      );
    }

    if (request.method === 'GET' && url.pathname === '/api/openapi.json') {
      return jsonResponse(openapiDoc);
    }

    if (request.method === 'GET' && (url.pathname === '/api/docs' || url.pathname === '/api/docs/')) {
      return new Response(renderSwaggerUiHtml(), {
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    }

    if (request.method === 'GET' && url.pathname === '/api/healthz') {
      return jsonResponse({
        ok: true,
        backend: env.CDN_DB ? 'd1' : 'memory',
        domain,
        integrations: {
          cfAnalytics: Boolean(env.CF_ACCOUNT_ID && env.CF_API_TOKEN),
          tencentCdn: Boolean(env.TENCENT_SECRET_ID && env.TENCENT_SECRET_KEY),
          tencentCat: Boolean(env.TENCENT_SECRET_ID && env.TENCENT_SECRET_KEY && env.TENCENT_CAT_TASK_IDS),
          cdnSigning: Boolean(env.CDN_SIGN_KEY),
        },
      });
    }

    if (!env.DASHBOARD_TOKEN?.trim()) {
      return jsonResponse({ message: 'DASHBOARD_TOKEN is not configured' }, 503);
    }

    if (!isAuthorized(request, env)) {
      return jsonResponse({ message: 'Dashboard token required' }, 401);
    }

    if (request.method === 'GET' && url.pathname === '/api/overview') {
      const rawRange = url.searchParams.get('range');
      const range = rawRange === '7d' || rawRange === '30d' ? rawRange : '24h';
      const hours = range === '30d' ? 720 : range === '7d' ? 168 : 24;
      const sinceSec = Math.floor(Date.now() / 1000) - hours * 3600;
      const monthStartSec = Math.floor(
        Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1) / 1000,
      );

      if (env.CDN_DB) await ensureSchema(env.CDN_DB);
      const cf = await queryCfAnalytics(env, hours);

      const tcRows: TcHourlyRow[] = env.CDN_DB
        ? (await env.CDN_DB.prepare(`SELECT * FROM tencent_cdn_hourly WHERE hour_ts >= ? ORDER BY hour_ts ASC`).bind(sinceSec).all<TcHourlyRow>()).results
        : [...memTcHourly.values()].filter((r) => r.hour_ts >= sinceSec);

      const monthTcRows: TcHourlyRow[] = env.CDN_DB
        ? (await env.CDN_DB.prepare(`SELECT * FROM tencent_cdn_hourly WHERE hour_ts >= ?`).bind(monthStartSec).all<TcHourlyRow>()).results
        : [...memTcHourly.values()].filter((r) => r.hour_ts >= monthStartSec);

      let lastVerify = memLastVerify;
      let lastProbeAt: number | null = memProbes[0]?.checked_at ?? null;
      if (env.CDN_DB) {
        const vRow = await env.CDN_DB.prepare(`SELECT payload_json FROM health_events WHERE kind = 'verify' ORDER BY created_at DESC LIMIT 1`).first<{ payload_json: string }>();
        if (vRow?.payload_json) {
          try { lastVerify = JSON.parse(vRow.payload_json) as Record<string, unknown>; } catch { /* ignore */ }
        }
        const pRow = await env.CDN_DB.prepare(`SELECT checked_at FROM probe_samples ORDER BY checked_at DESC LIMIT 1`).first<{ checked_at: number }>();
        lastProbeAt = pRow?.checked_at ?? null;
      }

      let cnFluxBytes = 0;
      let cnHitFluxBytes = 0;
      const hMap = new Map<number, { hourTs: number; cnBytes: number; cfBytes: number; originPullBytes: number }>();
      for (const r of tcRows) {
        cnFluxBytes += Number(r.flux_bytes || 0);
        cnHitFluxBytes += Number(r.hit_flux_bytes || 0);
        hMap.set(r.hour_ts, { hourTs: r.hour_ts, cnBytes: Number(r.flux_bytes || 0), cfBytes: 0, originPullBytes: 0 });
      }
      for (const h of cf.hourly) {
        const cur = hMap.get(h.hourTs) ?? { hourTs: h.hourTs, cnBytes: 0, cfBytes: 0, originPullBytes: 0 };
        cur.cfBytes += h.cfBytes;
        cur.originPullBytes += h.originPullBytes;
        hMap.set(h.hourTs, cur);
      }

      const overseasFluxBytes = cf.directBytes;
      const totalFluxBytes = cnFluxBytes + overseasFluxBytes;
      const cnHitRate = cnFluxBytes > 0 ? Number(((cnHitFluxBytes / cnFluxBytes) * 100).toFixed(1)) : 0;
      const overseasHitRate =
        cf.directCacheableRequests > 0
          ? Number(((cf.directHitRequests / cf.directCacheableRequests) * 100).toFixed(1))
          : 0;
      const overallHitRate =
        totalFluxBytes > 0
          ? Number(((cnFluxBytes * cnHitRate + overseasFluxBytes * overseasHitRate) / totalFluxBytes).toFixed(1))
          : overseasHitRate;
      const unitPrice = Number(env.CN_UNIT_PRICE_CNY_PER_GB || '0.21') || 0.21;
      const limitGb = Number(env.MONTHLY_CN_FLUX_LIMIT_GB || '100') || 100;
      const monthCnBytes = monthTcRows.reduce((acc, r) => acc + Number(r.flux_bytes || 0), 0);
      const estimatedMonthlyCostCny = Number(((monthCnBytes / 1024 ** 3) * unitPrice).toFixed(2));
      const originPullRate = cnFluxBytes > 0 ? Number(((cf.originPullBytes / cnFluxBytes) * 100).toFixed(2)) : 0;
      const totalReqs = Math.max(cf.totalRequests, cf.deniedTotal);
      const deniedRate = totalReqs > 0 ? Number(((cf.deniedTotal / totalReqs) * 100).toFixed(2)) : 0;

      return jsonResponse({
        range,
        domain,
        domains: getTencentDomains(env),
        originDomain: env.CDN_ORIGIN_DOMAIN?.trim() || null,
        integrations: {
          cfAnalytics: cf.configured,
          tencentCdn: Boolean(env.TENCENT_SECRET_ID && env.TENCENT_SECRET_KEY),
          tencentCat: Boolean(env.TENCENT_SECRET_ID && env.TENCENT_SECRET_KEY && env.TENCENT_CAT_TASK_IDS),
          cdnSigning: Boolean(env.CDN_SIGN_KEY),
        },
        kpis: {
          totalFluxBytes,
          cnFluxBytes,
          overseasFluxBytes,
          overallHitRate,
          cnHitRate,
          overseasHitRate,
          deniedTotal: cf.deniedTotal,
          deniedRate,
          estimatedMonthlyCostCny,
          monthlyCnFluxLimitGb: limitGb,
          originPullRate,
          avgOriginLatencyMs: cf.avgOriginLatencyMs,
        },
        deniedByReason: cf.deniedByReason,
        hourly: [...hMap.values()].sort((a, b) => a.hourTs - b.hourTs),
        topPaths: cf.topPaths,
        topDeniedPaths: cf.topDeniedPaths,
        lastVerify,
        lastProbeAt,
      });
    }

    if (request.method === 'GET' && url.pathname === '/api/probes') {
      return handleProbesRequest(url, env);
    }

    if (request.method === 'GET' && url.pathname === '/api/probes/node-history') {
      return handleProbeNodeHistoryRequest(url, env);
    }

    if (request.method === 'POST' && url.pathname === '/api/verify') {
      return jsonResponse(await runVerify(env));
    }

    if (request.method === 'POST' && url.pathname === '/api/probe-now') {
      const cooldownSec = Math.max(
        30,
        Number.parseInt(env.PROBE_COOLDOWN_SEC || '300', 10) || 300,
      );
      let lastProbeAt = memProbes
        .filter((s) => s.provider === 'globalping')
        .reduce((max, s) => Math.max(max, s.checked_at), 0);
      if (env.CDN_DB) {
        await ensureSchema(env.CDN_DB);
        const row = await env.CDN_DB.prepare(
          `SELECT checked_at FROM probe_samples WHERE provider = 'globalping' ORDER BY checked_at DESC LIMIT 1`,
        ).first<{ checked_at: number }>();
        if (row?.checked_at && row.checked_at > lastProbeAt) {
          lastProbeAt = row.checked_at;
        }
      }
      const elapsedSec = Math.floor((Date.now() - lastProbeAt) / 1000);
      if (lastProbeAt > 0 && elapsedSec < cooldownSec) {
        const retryAfterSec = cooldownSec - elapsedSec;
        return jsonResponse(
          {
            ok: false,
            inserted: 0,
            retryAfterSec,
            detail: `拨测冷却中（每 ${Math.round(cooldownSec / 60)} 分钟最多一次），请 ${retryAfterSec} 秒后再试`,
          },
          429,
        );
      }

      const [gp, cat] = await Promise.all([runGlobalpingProbe(env), syncTencentCat(env)]);
      const inserted = gp.inserted + cat.inserted;
      const parts: string[] = [];
      parts.push(gp.error ? `Globalping: ${gp.error}` : `Globalping ${gp.inserted} 节点`);
      if (cat.configured) {
        parts.push(cat.error ? `腾讯云 CAT: ${cat.error}` : `腾讯云 CAT ${cat.inserted} 条`);
      }
      return jsonResponse({
        ok: inserted > 0 && !gp.error && !cat.error,
        inserted,
        detail: `已采集 ${parts.join(' + ')}`,
      });
    }

    if (request.method === 'POST' && url.pathname === '/api/sync-tencent') {
      const rawHours = url.searchParams.get('hours');
      const parsedHours = rawHours !== null && rawHours.trim() !== '' ? Number(rawHours) : 24;
      if (!Number.isFinite(parsedHours) || parsedHours < 1) {
        return jsonResponse({ message: 'Invalid hours parameter (expected integer 1..720)' }, 400);
      }
      const safeHours = Math.max(1, Math.min(720, Math.floor(parsedHours)));
      const res = await syncTencentCdn(env, safeHours);
      return jsonResponse({
        ok: res.configured && res.errors.length === 0,
        inserted: res.synced,
        hours: res.hours,
        errors: res.errors,
        detail: !res.configured
          ? '未配置 TENCENT_SECRET_ID / TENCENT_SECRET_KEY'
          : res.errors.length > 0
            ? `已同步腾讯云 CDN 最近 ${res.synced} 小时数据（${res.errors.length} 项指标失败：${res.errors.join('; ')}）`
            : `已同步腾讯云 CDN 最近 ${res.synced} 小时数据（窗口 ${res.hours}h）`,
      });
    }

    return jsonResponse({ message: 'Not Found' }, 404);
  },

  async scheduled(_event: unknown, env: DashboardWorkerEnv): Promise<void> {
    const [, , , verifyRes] = await Promise.all([
      runGlobalpingProbe(env),
      syncTencentCat(env),
      syncTencentCdn(env),
      runVerify(env),
    ]);

    if (env.ALERT_WEBHOOK_URL?.trim()) {
      if (!verifyRes.ok) {
        const failed = verifyRes.checks
          .filter((c) => !c.ok)
          .map((c) => `${c.label}: ${c.detail}`)
          .join('; ');
        await sendAlertWebhook(env, `协议/安全体检异常 (${verifyRes.targetDomain})`, failed);
      }

      const limitGb = Number(env.MONTHLY_CN_FLUX_LIMIT_GB || '100') || 100;
      const monthStartSec = Math.floor(
        Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1) / 1000,
      );
      const monthTcRows: TcHourlyRow[] = env.CDN_DB
        ? (await env.CDN_DB.prepare(`SELECT * FROM tencent_cdn_hourly WHERE hour_ts >= ?`).bind(monthStartSec).all<TcHourlyRow>()).results
        : [...memTcHourly.values()].filter((r) => r.hour_ts >= monthStartSec);
      const monthCnGb = monthTcRows.reduce((acc, r) => acc + Number(r.flux_bytes || 0), 0) / 1024 ** 3;
      if (monthCnGb >= limitGb) {
        await sendAlertWebhook(
          env,
          `国内 CDN 月度流量超阈值`,
          `当月已消耗 ${monthCnGb.toFixed(2)} GB，超过阈值 ${limitGb} GB`,
        );
      }
    }
  },
};
