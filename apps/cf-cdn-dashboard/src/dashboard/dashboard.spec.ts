import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../app.module.js';
import { PrismaService } from '../database/prisma.service.js';
import { SwaggerBootstrap } from '../openapi/swagger.bootstrap.js';
import { TencentTc3Service } from '../providers/tencent-tc3.service.js';

describe('@bubai/cf-cdn-dashboard (NestJS + Prisma/D1 + OpenAPI)', () => {
  let app: INestApplication;
  let prisma: PrismaService;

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
    expect(cnProbes.body.latestByNode).toHaveLength(1);
    expect(cnProbes.body.latestByNode[0].city).toBe('上海');
    expect(cnProbes.body.latestByNode[0].routingLabel).toBe('腾讯云边缘');

    const overseasProbes = await request(app.getHttpServer())
      .get('/api/probes?range=24h&scope=overseas')
      .set('Authorization', 'Bearer secret-dash-token')
      .expect(200);
    expect(overseasProbes.body.latestByNode).toHaveLength(1);
    expect(overseasProbes.body.latestByNode[0].region).toBe('SG');
  });

  it('builds enriched OpenAPI document, serves Dashboard HTML, and signs Tencent TC3 headers deterministically', async () => {
    const doc = SwaggerBootstrap.buildDocument(app);
    expect(doc.paths['/api/overview']).toBeDefined();
    expect(doc.paths['/api/probes']).toBeDefined();
    expect(doc.paths['/api/verify']).toBeDefined();
    expect(doc.components?.schemas?.OverviewResponseDto).toBeDefined();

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
});
