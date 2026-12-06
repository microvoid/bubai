import { Inject, Injectable } from '@nestjs/common';
import { AppConfigService } from '../../config/app-config.service.js';
import { PrismaService } from '../../database/prisma.service.js';
import { CloudflareAnalyticsService } from '../../providers/cloudflare-analytics.service.js';
import { TencentCatService } from '../../providers/tencent-cat.service.js';
import { TencentCdnService } from '../../providers/tencent-cdn.service.js';
import type { VerifyResult } from './verify.service.js';

@Injectable()
export class DashboardService {
  constructor(
    @Inject(AppConfigService) private readonly config: AppConfigService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(CloudflareAnalyticsService) private readonly cfAnalytics: CloudflareAnalyticsService,
    @Inject(TencentCdnService) private readonly tencentCdn: TencentCdnService,
    @Inject(TencentCatService) private readonly tencentCat: TencentCatService,
  ) {}

  getHealth() {
    return {
      ok: true,
      backend: this.prisma.backend,
      domain: this.config.cdnPublicDomain,
      integrations: {
        cfAnalytics: this.cfAnalytics.isConfigured(),
        tencentCdn: this.tencentCdn.isConfigured(),
        tencentCat: this.tencentCat.isConfigured(),
        cdnSigning: Boolean(this.config.cdnSignKey),
      },
    };
  }

  async getOverview(range: '24h' | '7d' | '30d') {
    const hours = range === '30d' ? 720 : range === '7d' ? 168 : 24;
    const sinceSec = Math.floor(Date.now() / 1000) - hours * 3600;
    const monthStartSec = Math.floor(
      Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1) / 1000,
    );

    const [cf, tcRows, monthTcRows, latestVerifyRow, latestProbeRow] = await Promise.all([
      this.cfAnalytics.querySummary(hours),
      this.prisma.client.tencentCdnHourly.findMany({
        where: { hourTs: { gte: sinceSec } },
        orderBy: { hourTs: 'asc' },
      }),
      this.prisma.client.tencentCdnHourly.findMany({
        where: { hourTs: { gte: monthStartSec } },
      }),
      this.prisma.client.healthEvent.findFirst({
        where: { kind: 'verify' },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.client.probeSample.findFirst({
        orderBy: { checkedAt: 'desc' },
        select: { checkedAt: true },
      }),
    ]);

    let cnFluxBytes = 0;
    let cnHitFluxBytes = 0;
    const hourlyMap = new Map<
      number,
      { hourTs: number; cnBytes: number; cfBytes: number; originPullBytes: number }
    >();

    for (const r of tcRows) {
      cnFluxBytes += r.fluxBytes;
      cnHitFluxBytes += r.hitFluxBytes;
      hourlyMap.set(r.hourTs, {
        hourTs: r.hourTs,
        cnBytes: r.fluxBytes,
        cfBytes: 0,
        originPullBytes: 0,
      });
    }

    for (const h of cf.hourly) {
      const existing = hourlyMap.get(h.hourTs) ?? {
        hourTs: h.hourTs,
        cnBytes: 0,
        cfBytes: 0,
        originPullBytes: 0,
      };
      existing.cfBytes += h.cfBytes;
      existing.originPullBytes += h.originPullBytes;
      hourlyMap.set(h.hourTs, existing);
    }

    const overseasFluxBytes = cf.directBytes;
    const totalFluxBytes = cnFluxBytes + overseasFluxBytes;

    const cnHitRate = cnFluxBytes > 0 ? Number(((cnHitFluxBytes / cnFluxBytes) * 100).toFixed(1)) : 0;
    const overseasHitRate =
      cf.totalRequests > 0 ? Number(((cf.hitRequests / cf.totalRequests) * 100).toFixed(1)) : 0;

    const totalWeightedHit =
      totalFluxBytes > 0
        ? (cnFluxBytes * cnHitRate + overseasFluxBytes * overseasHitRate) / totalFluxBytes
        : overseasHitRate;
    const overallHitRate = Number(totalWeightedHit.toFixed(1));

    const monthCnBytes = monthTcRows.reduce((acc, row) => acc + row.fluxBytes, 0);
    const monthCnGb = monthCnBytes / (1024 ** 3);
    const estimatedMonthlyCostCny = Number((monthCnGb * this.config.cnUnitPriceCnyPerGb).toFixed(2));

    const originPullRate =
      cnFluxBytes > 0 ? Number(((cf.originPullBytes / cnFluxBytes) * 100).toFixed(2)) : 0;
    const totalReqsWithDenied = cf.totalRequests + cf.deniedTotal;
    const deniedRate =
      totalReqsWithDenied > 0
        ? Number(((cf.deniedTotal / totalReqsWithDenied) * 100).toFixed(2))
        : 0;

    let lastVerify: VerifyResult | null = null;
    if (latestVerifyRow) {
      try {
        lastVerify = JSON.parse(latestVerifyRow.payloadJson) as VerifyResult;
      } catch {
        lastVerify = null;
      }
    }

    return {
      range,
      domain: this.config.cdnPublicDomain,
      originDomain: this.config.cdnOriginDomain ?? null,
      integrations: {
        cfAnalytics: cf.configured,
        tencentCdn: this.tencentCdn.isConfigured(),
        tencentCat: this.tencentCat.isConfigured(),
        cdnSigning: Boolean(this.config.cdnSignKey),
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
        monthlyCnFluxLimitGb: this.config.monthlyCnFluxLimitGb,
        originPullRate,
        avgOriginLatencyMs: cf.avgOriginLatencyMs,
      },
      deniedByReason: cf.deniedByReason,
      hourly: [...hourlyMap.values()].sort((a, b) => a.hourTs - b.hourTs),
      topPaths: cf.topPaths,
      lastVerify,
      lastProbeAt: latestProbeRow?.checkedAt ?? null,
    };
  }

  async getProbes(range: '24h' | '7d', scope: 'all' | 'cn' | 'overseas') {
    const hours = range === '7d' ? 168 : 24;
    const sinceMs = Date.now() - hours * 3600 * 1000;

    const samples = await this.prisma.client.probeSample.findMany({
      where: { checkedAt: { gte: sinceMs } },
      orderBy: { checkedAt: 'desc' },
      take: 400,
    });

    const filtered = samples.filter((s) => {
      const isCn = s.region.startsWith('CN');
      if (scope === 'cn') return isCn;
      if (scope === 'overseas') return !isCn;
      return true;
    });

    const latestMap = new Map<string, (typeof filtered)[number]>();
    for (const s of filtered) {
      const key = `${s.provider}::${s.region}::${s.city}::${s.isp}`;
      if (!latestMap.has(key)) latestMap.set(key, s);
    }

    const latestByNode = [...latestMap.values()].map((s) => {
      const isChina = s.region.startsWith('CN');
      const ok = s.statusCode >= 200 && s.statusCode < 400;
      const grade: 'good' | 'fair' | 'poor' | 'down' = !ok
        ? 'down'
        : s.ttfbMs <= 80
          ? 'good'
          : s.ttfbMs <= 220
            ? 'fair'
            : 'poor';
      const routingLabel =
        s.provider === 'tencent-cat' || (isChina && s.cacheStatus?.toUpperCase().includes('TC'))
          ? '腾讯云边缘'
          : s.cacheStatus
            ? `CF Edge (${s.cacheStatus})`
            : isChina
              ? '境内节点'
              : 'CF Edge';
      return {
        region: s.region,
        city: s.city,
        isp: s.isp,
        provider: s.provider,
        isChina,
        statusCode: s.statusCode,
        ttfbMs: s.ttfbMs,
        totalMs: s.totalMs,
        dnsMs: s.dnsMs,
        tlsMs: s.tlsMs,
        cacheStatus: s.cacheStatus,
        resolvedIp: s.resolvedIp,
        routingLabel,
        grade,
        checkedAt: s.checkedAt,
      };
    });

    const groupStats = new Map<string, { ttfbSum: number; totalSum: number; count: number }>();
    for (const s of filtered) {
      if (s.statusCode < 200 || s.statusCode >= 400) continue;
      const group = s.region.startsWith('CN')
        ? '中国内地'
        : ['HK', 'SG', 'JP'].includes(s.region)
          ? '亚太'
          : '欧美';
      const cur = groupStats.get(group) ?? { ttfbSum: 0, totalSum: 0, count: 0 };
      cur.ttfbSum += s.ttfbMs;
      cur.totalSum += s.totalMs;
      cur.count += 1;
      groupStats.set(group, cur);
    }

    const regionAverages = [...groupStats.entries()].map(([group, st]) => ({
      group,
      avgTtfbMs: Math.round(st.ttfbSum / st.count),
      avgTotalMs: Math.round(st.totalSum / st.count),
      sampleCount: st.count,
    }));

    return {
      range,
      scope,
      latestByNode,
      regionAverages,
    };
  }
}
