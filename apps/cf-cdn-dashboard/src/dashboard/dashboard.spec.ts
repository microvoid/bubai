import 'reflect-metadata';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../app.module.js';
import {
  DAY_MS,
  HOUR_MS,
  type ProbeNodeHistoryResponse,
  type ProbesResponse,
} from '../common/probe-analytics.js';
import { PrismaService } from '../database/prisma.service.js';
import { SwaggerBootstrap } from '../openapi/swagger.bootstrap.js';
import { TencentTc3Service } from '../providers/tencent-tc3.service.js';
import {
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  handleProbeNodeHistoryRequest,
  handleProbesRequest,
} from '../worker.js';
import { ProbeNodeHistoryResponseSchema, ProbesResponseSchema } from './dto/dashboard.dto.js';
import { DashboardService } from './services/dashboard.service.js';
import { renderDashboardHtml } from '../ui/dashboard-html.js';

function createSqliteD1FromDb(db: DatabaseSync): D1DatabaseLike {
  const wrapStmt = (query: string, params: unknown[] = []): D1PreparedStatementLike => ({
    bind(...values: unknown[]) {
      return wrapStmt(query, values);
    },
    async all<T = Record<string, unknown>>() {
      const stmt = db.prepare(query);
      return { results: stmt.all(...(params as SQLInputValue[])) as T[] };
    },
    async first<T = Record<string, unknown>>() {
      const stmt = db.prepare(query);
      return (stmt.get(...(params as SQLInputValue[])) as T | undefined) ?? null;
    },
    async run() {
      db.prepare(query).run(...(params as SQLInputValue[]));
      return { success: true };
    },
  });

  return {
    prepare(query: string) {
      return wrapStmt(query);
    },
    async exec(query: string) {
      db.exec(query);
    },
  };
}

describe('@bubai/cf-cdn-dashboard (NestJS + Prisma/D1 + OpenAPI)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let dashboardService: DashboardService;

  beforeAll(async () => {
    process.env.SQLITE_PATH = ':memory:';
    process.env.SCHEDULER_ENABLED = 'false';
    process.env.CDN_PUBLIC_DOMAIN = 'cdn.marktion.cn';
    process.env.DASHBOARD_TOKEN = 'secret-dash-token';
    process.env.CF_ACCOUNT_ID = '';
    process.env.CF_API_TOKEN = '';
    process.env.CF_D1_DATABASE_ID = '';
    process.env.TENCENT_SECRET_ID = '';
    process.env.TENCENT_SECRET_KEY = '';

    app = await NestFactory.create(AppModule, { logger: ['error'] });
    await app.init();
    prisma = app.get(PrismaService);
    dashboardService = app.get(DashboardService);
  });

  afterAll(async () => {
    await app.close();
  });

  it('serves healthz without auth and enforces DASHBOARD_TOKEN on protected APIs', async () => {
    const health = await request(app.getHttpServer()).get('/api/healthz').expect(200);
    expect(health.body).toMatchObject({
      ok: true,
      backend: 'sqlite',
      domain: 'cdn.marktion.cn',
    });

    await request(app.getHttpServer()).get('/api/overview').expect(401);
    await request(app.getHttpServer()).get('/api/overview?token=secret-dash-token').expect(401);
    await request(app.getHttpServer())
      .get('/api/probes/node-history?region=CN-East&city=Shanghai')
      .expect(401);

    const authed = await request(app.getHttpServer())
      .get('/api/overview?range=24h')
      .set('Authorization', 'Bearer secret-dash-token')
      .expect(200);
    expect(authed.body.domain).toBe('cdn.marktion.cn');
    expect(authed.body.kpis.totalFluxBytes).toBe(0);
  });

  it('aggregates Tencent CDN hourly traffic and probe samples across CN and overseas scopes', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const hourTs = Math.floor(nowSec / 3600) * 3600;
    const nowMs = Date.now();

    await prisma.client.tencentCdnHourly.create({
      data: {
        hourTs,
        domain: 'cdn.marktion.cn',
        fluxBytes: 2 * 1024 * 1024 * 1024, // 2 GB
        requests: 1200,
        hitFluxBytes: 1_900_000_000,
        bandwidthBps: 50_000_000,
        updatedAt: nowSec,
      },
    });

    await prisma.client.probeSample.createMany({
      data: [
        {
          id: 'p-cn-1',
          provider: 'tencent-cat',
          targetHost: 'cdn.marktion.cn',
          region: 'CN-East',
          city: '上海',
          isp: '电信',
          statusCode: 200,
          dnsMs: 8,
          tcpMs: 9,
          tlsMs: 11,
          ttfbMs: 24,
          totalMs: 38,
          cacheStatus: 'TC-EDGE',
          resolvedIp: '1.2.3.4',
          checkedAt: nowMs,
        },
        {
          id: 'p-sg-1',
          provider: 'globalping',
          targetHost: 'cdn.marktion.cn',
          region: 'SG',
          city: 'Singapore',
          isp: 'Cloudflare',
          statusCode: 200,
          dnsMs: 12,
          tcpMs: 14,
          tlsMs: 16,
          ttfbMs: 42,
          totalMs: 65,
          cacheStatus: 'HIT',
          resolvedIp: '104.21.1.1',
          checkedAt: nowMs,
        },
      ],
    });

    const ov = await request(app.getHttpServer())
      .get('/api/overview?range=24h')
      .set('Authorization', 'Bearer secret-dash-token')
      .expect(200);
    expect(ov.body.kpis.cnFluxBytes).toBe(2 * 1024 * 1024 * 1024);
    expect(ov.body.kpis.cnHitRate).toBeGreaterThan(80);
    expect(ov.body.kpis.estimatedMonthlyCostCny).toBeCloseTo(0.42, 2);

    const cnProbes = await request(app.getHttpServer())
      .get('/api/probes?range=24h&scope=cn')
      .set('Authorization', 'Bearer secret-dash-token')
      .expect(200);
    const parsedCn = ProbesResponseSchema.parse(cnProbes.body) as ProbesResponse;
    expect(parsedCn.latestByNode).toHaveLength(1);
    expect(parsedCn.latestByNode[0]!.city).toBe('上海');
    expect(parsedCn.latestByNode[0]!.routingLabel).toBe('腾讯云边缘');
    expect(parsedCn.latestByNode[0]!.sampleCount).toBe(1);
    expect(parsedCn.latestByNode[0]!.availabilityPct).toBe(100);
    expect(parsedCn.availableWindow.totalSamples).toBe(2);

    const overseasProbes = await request(app.getHttpServer())
      .get('/api/probes?range=24h&scope=overseas')
      .set('Authorization', 'Bearer secret-dash-token')
      .expect(200);
    expect(overseasProbes.body.latestByNode).toHaveLength(1);
    expect(overseasProbes.body.latestByNode[0].region).toBe('SG');
  });

  it('supports arbitrary custom time windows without 400-row truncation, validates 400 errors, serves node-history, and matches Worker 100%', async () => {
    await prisma.client.probeSample.deleteMany({});

    const baseMs = Date.UTC(2026, 9, 10, 0, 0, 0);
    const seedNodes = [
      { provider: 'tencent-cat', region: 'CN-East', city: '上海', isp: '电信', cache: 'TC-EDGE', ip: '1.2.3.4', baseTtfb: 28 },
      { provider: 'globalping', region: 'HK', city: 'Hong Kong', isp: 'PCCW', cache: 'HIT', ip: '104.21.1.1', baseTtfb: 48 },
      { provider: 'globalping', region: 'US-West', city: 'San Jose', isp: 'Cloudflare', cache: 'HIT', ip: '104.21.1.2', baseTtfb: 115 },
      { provider: 'globalping', region: 'AE', city: 'Dubai', isp: 'Etisalat', cache: 'MISS', ip: '104.21.1.3', baseTtfb: 235 },
    ] as const;

    const batch: Array<{
      id: string;
      provider: string;
      targetHost: string;
      region: string;
      city: string;
      isp: string;
      statusCode: number;
      dnsMs: number | null;
      tcpMs: number | null;
      tlsMs: number | null;
      ttfbMs: number;
      totalMs: number;
      cacheStatus: string | null;
      resolvedIp: string | null;
      checkedAt: number;
    }> = [];

    // Out-of-window sample (before)
    batch.push({
      id: 'nest-early-0',
      provider: 'globalping',
      targetHost: 'cdn.marktion.cn',
      region: 'GB',
      city: 'London',
      isp: 'BT',
      statusCode: 200,
      dnsMs: 10,
      tcpMs: 12,
      tlsMs: 14,
      ttfbMs: 88,
      totalMs: 120,
      cacheStatus: 'HIT',
      resolvedIp: '104.21.9.1',
      checkedAt: baseMs - 48 * HOUR_MS,
    });

    // 460 in-window samples (> 400!) across 10 hours
    for (let i = 0; i < 460; i++) {
      const node = seedNodes[i % 4]!;
      const step = Math.floor(i / 4); // 0..114
      const isDown = i === 16 || i === 100;
      const isSpike = i === 144; // CN-East spike (144 % 4 === 0)
      const ttfb = isDown ? 0 : isSpike ? 640 : node.baseTtfb + (step % 15) * 3;
      batch.push({
        id: `nest-in-${String(i).padStart(4, '0')}`,
        provider: node.provider,
        targetHost: 'cdn.marktion.cn',
        region: node.region,
        city: node.city,
        isp: node.isp,
        statusCode: isDown ? 502 : 200,
        dnsMs: 7,
        tcpMs: 10,
        tlsMs: isDown ? null : 13,
        ttfbMs: ttfb,
        totalMs: isDown ? 400 : ttfb + 20,
        cacheStatus: isDown ? null : node.cache,
        resolvedIp: node.ip,
        checkedAt: baseMs + step * 5 * 60 * 1000,
      });
    }

    // Out-of-window sample (after)
    batch.push({
      id: 'nest-late-0',
      provider: 'globalping',
      targetHost: 'cdn.marktion.cn',
      region: 'AU',
      city: 'Sydney',
      isp: 'Telstra',
      statusCode: 200,
      dnsMs: 9,
      tcpMs: 11,
      tlsMs: 14,
      ttfbMs: 60,
      totalMs: 90,
      cacheStatus: 'HIT',
      resolvedIp: '104.21.9.2',
      checkedAt: baseMs + 30 * HOUR_MS,
    });

    for (let i = 0; i < batch.length; i += 50) {
      await prisma.client.probeSample.createMany({ data: batch.slice(i, i + 50) });
    }

    const fromMs = baseMs;
    const toMs = baseMs + 10 * HOUR_MS;

    // 1. Custom window with ms & ISO timestamps -> no 400-row truncation
    const resMs = await request(app.getHttpServer())
      .get(`/api/probes?from=${fromMs}&to=${toMs}&bucket=1h`)
      .set('Authorization', 'Bearer secret-dash-token')
      .expect(200);
    const bodyMs = ProbesResponseSchema.parse(resMs.body) as ProbesResponse;

    const resIso = await request(app.getHttpServer())
      .get(
        `/api/probes?from=${encodeURIComponent(new Date(fromMs).toISOString())}&to=${encodeURIComponent(new Date(toMs).toISOString())}&bucket=1h`,
      )
      .set('Authorization', 'Bearer secret-dash-token')
      .expect(200);
    expect(resIso.body).toEqual(bodyMs);

    expect(bodyMs.range).toBe('custom');
    expect(bodyMs.window).toEqual({
      fromMs,
      toMs,
      bucketMs: HOUR_MS,
      totalSamples: 460,
      okSamples: 458,
    });
    expect(bodyMs.availableWindow).toEqual({
      minCheckedAt: baseMs - 48 * HOUR_MS,
      maxCheckedAt: baseMs + 30 * HOUR_MS,
      totalSamples: 462,
    });
    expect(bodyMs.regionAverages.map((r) => r.group)).toEqual(['中国内地', '亚太', '欧美', '其他']);
    expect(bodyMs.timeseries).toHaveLength(10);
    expect(bodyMs.latestByNode).toHaveLength(4);

    // 2. Verify SQL fallback path matches exact path 100% inside NestJS
    const sqlFallback = await dashboardService.getProbes(
      { from: String(fromMs), to: String(toMs), bucket: '1h', scope: 'all' },
      { exactThreshold: 5 },
    );
    expect(sqlFallback).toEqual(bodyMs);

    // 3. Verify GET /api/probes/node-history with downsampling preserving first, last, and peak (640ms)
    const nhRes = await request(app.getHttpServer())
      .get(
        `/api/probes/node-history?region=CN-East&city=${encodeURIComponent('上海')}&isp=${encodeURIComponent('电信')}&from=${fromMs}&to=${toMs}&limit=25`,
      )
      .set('Authorization', 'Bearer secret-dash-token')
      .expect(200);
    const nhBody = ProbeNodeHistoryResponseSchema.parse(nhRes.body) as ProbeNodeHistoryResponse;
    expect(nhBody.stats.sampleCount).toBe(115);
    expect(nhBody.stats.okCount).toBe(113);
    expect(nhBody.stats.maxTtfbMs).toBe(640);
    expect(nhBody.points).toHaveLength(25);
    expect(nhBody.points[0]!.checkedAt).toBe(baseMs);
    expect(nhBody.points[24]!.checkedAt).toBe(baseMs + 114 * 5 * 60 * 1000);
    expect(nhBody.points.some((p) => p.ttfbMs === 640 && p.grade === 'poor')).toBe(true);
    for (let i = 1; i < nhBody.points.length; i++) {
      expect(nhBody.points[i]!.checkedAt).toBeGreaterThan(nhBody.points[i - 1]!.checkedAt);
    }

    // Also verify node-history SQL fallback matches exact path 100%
    const nhSqlFallback = await dashboardService.getProbeNodeHistory(
      { region: 'CN-East', city: '上海', isp: '电信', from: String(fromMs), to: String(toMs), limit: '25' },
      { exactThreshold: 5 },
    );
    expect(nhSqlFallback).toEqual(nhBody);

    // 4. Verify invalid params return HTTP 400 with { message }
    const badQueries = [
      `/api/probes?from=${fromMs}&to=${fromMs}`,
      `/api/probes?from=${toMs}&to=${fromMs}`,
      `/api/probes?from=invalid-date&to=${toMs}`,
      `/api/probes?from=${fromMs}&to=${fromMs + 91 * DAY_MS}`,
      `/api/probes?range=custom`,
      `/api/probes/node-history?city=Shanghai`,
      `/api/probes/node-history?region=CN-East`,
      `/api/probes/node-history?region=CN-East&city=${encodeURIComponent('上海')}&from=${fromMs}&to=${fromMs + 95 * DAY_MS}`,
    ];
    for (const path of badQueries) {
      const bad = await request(app.getHttpServer())
        .get(path)
        .set('Authorization', 'Bearer secret-dash-token')
        .expect(400);
      expect(typeof bad.body.message).toBe('string');
      expect(bad.body.message.length).toBeGreaterThan(0);
    }

    // 5. Verify 100% runtime parity between NestJS and Cloudflare Worker on identical DB data
    const workerDb = new DatabaseSync(':memory:');
    workerDb.exec(`
      CREATE TABLE probe_samples (
        id TEXT PRIMARY KEY, provider TEXT NOT NULL, target_host TEXT NOT NULL,
        region TEXT NOT NULL, city TEXT NOT NULL, isp TEXT NOT NULL,
        status_code INTEGER NOT NULL, dns_ms INTEGER, tcp_ms INTEGER, tls_ms INTEGER,
        ttfb_ms INTEGER NOT NULL, total_ms INTEGER NOT NULL,
        cache_status TEXT, resolved_ip TEXT, checked_at INTEGER NOT NULL
      )
    `);
    const ins = workerDb.prepare(
      `INSERT INTO probe_samples (id, provider, target_host, region, city, isp, status_code, dns_ms, tcp_ms, tls_ms, ttfb_ms, total_ms, cache_status, resolved_ip, checked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const r of batch) {
      ins.run(
        r.id, r.provider, r.targetHost, r.region, r.city, r.isp, r.statusCode,
        r.dnsMs, r.tcpMs, r.tlsMs, r.ttfbMs, r.totalMs, r.cacheStatus, r.resolvedIp, r.checkedAt,
      );
    }
    const workerEnv = { DASHBOARD_TOKEN: 'secret-dash-token', CDN_DB: createSqliteD1FromDb(workerDb) };
    const workerProbesBody = await (
      await handleProbesRequest(
        new URL(`https://dash.example.com/api/probes?from=${fromMs}&to=${toMs}&bucket=1h`),
        workerEnv,
      )
    ).json();
    expect(workerProbesBody).toEqual(bodyMs);

    const workerNhBody = await (
      await handleProbeNodeHistoryRequest(
        new URL(
          `https://dash.example.com/api/probes/node-history?region=CN-East&city=${encodeURIComponent('上海')}&isp=${encodeURIComponent('电信')}&from=${fromMs}&to=${toMs}&limit=25`,
        ),
        workerEnv,
      )
    ).json();
    expect(workerNhBody).toEqual(nhBody);
    workerDb.close();
  });

  it('builds enriched OpenAPI document, serves Dashboard HTML, and signs Tencent TC3 headers deterministically', async () => {
    const doc = SwaggerBootstrap.buildDocument(app);
    expect(doc.paths['/api/overview']).toBeDefined();
    expect(doc.paths['/api/probes']).toBeDefined();
    expect(doc.paths['/api/probes/node-history']).toBeDefined();
    expect(doc.paths['/api/verify']).toBeDefined();
    expect(doc.components?.schemas?.OverviewResponseDto).toBeDefined();
    expect(doc.components?.schemas?.ProbesResponseDto).toBeDefined();
    expect(doc.components?.schemas?.ProbeNodeHistoryResponseDto).toBeDefined();

    const htmlRes = await request(app.getHttpServer()).get('/').expect(200);
    expect(htmlRes.headers['content-type']).toContain('text/html');
    expect(htmlRes.text).toContain('BubAI Edge CDN');
    expect(htmlRes.text).toContain('cdn.marktion.cn');

    const tc3 = new TencentTc3Service();
    const hdrs = tc3.signHeaders({
      service: 'cdn',
      host: 'cdn.tencentcloudapi.com',
      action: 'DescribeCdnData',
      version: '2018-06-06',
      payload: { Metric: 'flux' },
      secretId: 'AKID_TEST',
      secretKey: 'SECRET_TEST',
      now: new Date('2026-12-06T00:00:00Z'),
    });
    expect(hdrs.Authorization).toMatch(
      /^TC3-HMAC-SHA256 Credential=AKID_TEST\/2026-12-06\/cdn\/tc3_request, SignedHeaders=content-type;host;x-tc-action, Signature=[0-9a-f]{64}$/,
    );
  });

  it('renders valid inline JS and exposes all required arbitrary time-range speed UI testids', () => {
    const html = renderDashboardHtml({ domain: 'cdn.marktion.cn', requiresToken: true });
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    expect(scriptMatch).not.toBeNull();
    const scriptBody = scriptMatch![1]!;

    // Verify inline script parses cleanly with zero syntax or template-escaping errors
    expect(() => new Function(scriptBody)).not.toThrow();

    // Verify all static Section 2 data-testids exist in the rendered HTML
    const requiredStaticTestIds = [
      'speed-time-toolbar',
      'speed-preset-6h',
      'speed-preset-24h',
      'speed-preset-7d',
      'speed-preset-30d',
      'speed-preset-custom',
      'speed-custom-popover',
      'speed-from-input',
      'speed-to-input',
      'speed-quick-presets',
      'speed-quick-peak',
      'speed-range-apply',
      'speed-range-reset',
      'speed-range-error',
      'speed-available-window',
      'speed-metric-mode',
      'speed-metric-avg',
      'speed-metric-p95',
      'speed-metric-latest',
      'speed-trend-chart',
      'speed-trend-tooltip',
    ];
    for (const id of requiredStaticTestIds) {
      expect(html).toContain(`data-testid="${id}"`);
    }

    // Verify inline SVG favicon avoids /favicon.ico 404
    expect(html).toContain('<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,');
    // Verify drawer flex-shrink guard and dark-mode axis WCAG AA contrast
    expect(html).toContain('.drawer-body > * {\n      flex-shrink: 0;');
    expect(html).toContain('[data-theme="dark"] .trend-axis-label {\n      fill: var(--fg-2);');

    // Verify dynamic UI testids and API/URL integration contracts in script
    expect(scriptBody).toContain('speed-empty-jump');
    expect(scriptBody).toContain('data-testid="speed-drawer-summary"');
    expect(scriptBody).toContain('data-testid="node-history-sparkline"');
    expect(scriptBody).toContain('/api/probes/node-history?');
    expect(scriptBody).toContain("url.searchParams.set('speedRange'");
    expect(scriptBody).toContain("url.searchParams.set('speedFrom'");
    expect(scriptBody).toContain("url.searchParams.set('speedTo'");
    expect(scriptBody).toContain("url.searchParams.set('speedMetric'");
    expect(scriptBody).toContain("window.addEventListener('resize'");
    expect(scriptBody).toContain('hideAllTooltips()');
    expect(scriptBody).not.toContain("const probeRange = state.range === '24h' ? '24h' : '7d'");
    // Verify #mHit aligns with overallHitRate and security drawer displays topDeniedPaths
    expect(scriptBody).toContain("$('mHit').textContent = k.overallHitRate + '%'");
    expect(scriptBody).toContain('ov?.topDeniedPaths');
    expect(scriptBody).toContain('403 拦截热点路径');

    // Verify pure date/time parsing & formatting helpers execute accurately
    const helperStart = scriptBody.indexOf('function pad2(v)');
    const helperEnd = scriptBody.indexOf('function fmtAxisTick(');
    expect(helperStart).toBeGreaterThan(-1);
    expect(helperEnd).toBeGreaterThan(helperStart);
    const helpers = new Function(
      `${scriptBody.slice(helperStart, helperEnd)}\nreturn { parseLocalDateTimeInput, parseUrlTimestampMs, fmtMs, fmtBucketSpan, localizeProbeError };`,
    )() as {
      parseLocalDateTimeInput: (raw: string) => number | null;
      parseUrlTimestampMs: (raw: string | null) => number | null;
      fmtMs: (val: number | null | undefined, spaced?: boolean) => string;
      fmtBucketSpan: (ms: number) => string;
      localizeProbeError: (msg: string) => string;
    };

    expect(helpers.parseLocalDateTimeInput('2026-12-08T10:75')).toBeNull();
    expect(helpers.parseLocalDateTimeInput('2026-02-30T10:00')).toBeNull();
    expect(helpers.parseLocalDateTimeInput('2026-12-08T10:30')).not.toBeNull();

    expect(helpers.parseUrlTimestampMs('2026-02-30T00:00:00Z')).toBeNull();
    expect(helpers.parseUrlTimestampMs('not-a-date')).toBeNull();
    expect(helpers.parseUrlTimestampMs('2026-12-01')).toBe(Date.UTC(2026, 11, 1, 0, 0, 0));
    expect(helpers.parseUrlTimestampMs('2026-12-01T08:00')).toBe(Date.UTC(2026, 11, 1, 8, 0, 0));
    expect(helpers.parseUrlTimestampMs('2026-12-01T08:00:00+08:00')).toBe(Date.UTC(2026, 11, 1, 0, 0, 0));

    expect(helpers.fmtMs(null)).toBe('—');
    expect(helpers.fmtMs(null, true)).toBe('—');
    expect(helpers.fmtMs(42)).toBe('42ms');
    expect(helpers.fmtMs(42, true)).toBe('42 ms');
    expect(helpers.fmtBucketSpan(0)).toBe('自动');
    expect(helpers.localizeProbeError('Invalid time window: "from" must be earlier than "to"')).toBe(
      '开始时间必须早于结束时间',
    );
  });

  it('supports TENCENT_CDN_DOMAINS multi-domain config and syncs hitFlux via NestJS TencentCdnService', async () => {
    const { AppConfigService } = await import('../config/app-config.service.js');
    const { TencentCdnService } = await import('../providers/tencent-cdn.service.js');
    const prevEnv = {
      TENCENT_SECRET_ID: process.env.TENCENT_SECRET_ID,
      TENCENT_SECRET_KEY: process.env.TENCENT_SECRET_KEY,
      TENCENT_CDN_DOMAINS: process.env.TENCENT_CDN_DOMAINS,
    };
    process.env.TENCENT_SECRET_ID = 'AKID_MULTI';
    process.env.TENCENT_SECRET_KEY = 'SECRET_MULTI';
    process.env.TENCENT_CDN_DOMAINS = 'files.marktion.cn, cdn.marktion.cn';

    try {
      const cfg = new AppConfigService();
      expect(cfg.tencentConfig?.cdnDomains).toEqual(['files.marktion.cn', 'cdn.marktion.cn']);
      expect(cfg.tencentConfig?.cdnDomain).toBe('files.marktion.cn');

      const seenCalls: Array<{ metric: string; domains: string[] }> = [];
      const nowHour = Math.floor(Date.now() / 3600_000) * 3600;
      const bj = new Date((nowHour + 8 * 3600) * 1000);
      const bjTimeStr = `${bj.getUTCFullYear()}-${String(bj.getUTCMonth() + 1).padStart(2, '0')}-${String(bj.getUTCDate()).padStart(2, '0')} ${String(bj.getUTCHours()).padStart(2, '0')}:00:00`;

      const fakeTc3 = {
        async call(params: { payload: { Metric: string; Domains: string[] } }) {
          seenCalls.push({ metric: params.payload.Metric, domains: params.payload.Domains });
          const val = params.payload.Metric === 'hitFlux' ? 400_000 : 500_000;
          return {
            Data: [
              { CdnData: [{ DetailData: [{ Time: bjTimeStr, Value: val }] }] },
              { CdnData: [{ DetailData: [{ Time: bjTimeStr, Value: val }] }] },
            ],
          };
        },
      } as unknown as TencentTc3Service;

      const service = new TencentCdnService(cfg, prisma, fakeTc3);
      const res = await service.syncRecentHours(48);
      expect(res).toEqual({ synced: 1, configured: true, hours: 48, errors: [] });
      expect(seenCalls.map((c) => c.metric)).toEqual(['flux', 'request', 'hitFlux', 'bandwidth']);
      expect(seenCalls[0]?.domains).toEqual(['files.marktion.cn', 'cdn.marktion.cn']);

      const saved = await prisma.client.tencentCdnHourly.findUnique({ where: { hourTs: nowHour } });
      expect(saved?.domain).toBe('files.marktion.cn,cdn.marktion.cn');
      expect(saved?.fluxBytes).toBe(1_000_000);
      expect(saved?.hitFluxBytes).toBe(800_000);
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
