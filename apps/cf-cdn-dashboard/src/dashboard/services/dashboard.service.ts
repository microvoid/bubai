import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import {
  type ParseNodeHistoryQueryInput,
  type ParseProbesQueryInput,
  type ProbeNodeHistoryResponse,
  ProbeQueryError,
  type ProbeQueryExecutionOptions,
  type ProbesResponse,
  type ProbeSqlExecutor,
  parseNodeHistoryQuery,
  parseProbesQuery,
  queryNodeHistoryFromSql,
  queryProbesFromSql,
} from '../../common/probe-analytics.js';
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
      cf.directCacheableRequests > 0
        ? Number(((cf.directHitRequests / cf.directCacheableRequests) * 100).toFixed(1))
        : 0;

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
    const totalReqs = Math.max(cf.totalRequests, cf.deniedTotal);
    const deniedRate =
      totalReqs > 0 ? Number(((cf.deniedTotal / totalReqs) * 100).toFixed(2)) : 0;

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
      domains: this.config.tencentConfig?.cdnDomains ?? [this.config.cdnPublicDomain],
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
      topDeniedPaths: cf.topDeniedPaths,
      lastVerify,
      lastProbeAt: latestProbeRow?.checkedAt ?? null,
    };
  }

  private createProbeSqlExecutor(): ProbeSqlExecutor {
    return {
      queryAll: async <T = Record<string, unknown>>(
        sql: string,
        params: unknown[] = [],
      ): Promise<T[]> => {
        return this.prisma.client.$queryRawUnsafe<T[]>(sql, ...params);
      },
      queryFirst: async <T = Record<string, unknown>>(
        sql: string,
        params: unknown[] = [],
      ): Promise<T | null> => {
        const rows = await this.prisma.client.$queryRawUnsafe<T[]>(sql, ...params);
        return rows[0] ?? null;
      },
    };
  }

  async getProbes(
    input: ParseProbesQueryInput = {},
    options: ProbeQueryExecutionOptions = {},
  ): Promise<ProbesResponse> {
    let parsed;
    try {
      parsed = parseProbesQuery({
        ...input,
        nowMs: options.nowMs ?? input.nowMs,
      });
    } catch (err) {
      if (err instanceof ProbeQueryError) {
        throw new BadRequestException(err.message);
      }
      throw err;
    }
    return queryProbesFromSql(this.createProbeSqlExecutor(), parsed, options);
  }

  async getProbeNodeHistory(
    input: ParseNodeHistoryQueryInput,
    options: ProbeQueryExecutionOptions = {},
  ): Promise<ProbeNodeHistoryResponse> {
    let parsed;
    try {
      parsed = parseNodeHistoryQuery({
        ...input,
        nowMs: options.nowMs ?? input.nowMs,
      });
    } catch (err) {
      if (err instanceof ProbeQueryError) {
        throw new BadRequestException(err.message);
      }
      throw err;
    }
    return queryNodeHistoryFromSql(this.createProbeSqlExecutor(), parsed, options);
  }
}
