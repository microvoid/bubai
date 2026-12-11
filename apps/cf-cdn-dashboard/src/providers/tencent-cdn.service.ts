import { Inject, Injectable, Logger } from '@nestjs/common';
import { AppConfigService } from '../config/app-config.service.js';
import { PrismaService } from '../database/prisma.service.js';
import { TencentTc3Service } from './tencent-tc3.service.js';

interface DescribeCdnDataResponse {
  Data?: Array<{
    Resource?: string;
    CdnData?: Array<{
      Metric?: string;
      DetailData?: Array<{ Time?: string; Value?: number }>;
    }>;
  }>;
}

@Injectable()
export class TencentCdnService {
  private readonly logger = new Logger(TencentCdnService.name);

  constructor(
    @Inject(AppConfigService) private readonly config: AppConfigService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(TencentTc3Service) private readonly tc3: TencentTc3Service,
  ) {}

  isConfigured(): boolean {
    return Boolean(this.config.tencentConfig);
  }

  async syncRecentHours(
    hours = 24,
  ): Promise<{ synced: number; configured: boolean; hours: number; errors: string[] }> {
    const safeHours = Math.max(1, Math.min(720, Math.floor(hours)));
    const tc = this.config.tencentConfig;
    if (!tc) return { synced: 0, configured: false, hours: safeHours, errors: [] };

    const domains = tc.cdnDomains;
    const domainLabel = domains.join(',');
    const end = new Date();
    const start = new Date(end.getTime() - safeHours * 3600 * 1000);
    const fmt = (d: Date) => {
      const bj = new Date(d.getTime() + 8 * 3600 * 1000);
      return `${bj.getUTCFullYear()}-${String(bj.getUTCMonth() + 1).padStart(2, '0')}-${String(bj.getUTCDate()).padStart(2, '0')} ${String(bj.getUTCHours()).padStart(2, '0')}:00:00`;
    };

    const metrics = ['flux', 'request', 'hitFlux', 'bandwidth'] as const;
    const byHour = new Map<
      number,
      { fluxBytes: number; requests: number; hitFluxBytes: number; bandwidthBps: number }
    >();
    const errors: string[] = [];
    const succeededMetrics = new Set<(typeof metrics)[number]>();

    for (const metric of metrics) {
      try {
        const res = await this.tc3.call<DescribeCdnDataResponse>({
          service: 'cdn',
          host: 'cdn.tencentcloudapi.com',
          action: 'DescribeCdnData',
          version: '2018-06-06',
          secretId: tc.secretId,
          secretKey: tc.secretKey,
          payload: {
            StartTime: fmt(start),
            EndTime: fmt(end),
            Metric: metric,
            Domains: domains,
            Interval: 'hour',
            Area: 'mainland',
          },
        });
        succeededMetrics.add(metric);
        for (const domainEntry of res.Data ?? []) {
          const points = domainEntry.CdnData?.[0]?.DetailData ?? [];
          for (const pt of points) {
            if (!pt.Time) continue;
            const ts = Math.floor(new Date(pt.Time.replace(' ', 'T') + '+08:00').getTime() / 1000);
            if (!Number.isFinite(ts)) continue;
            const row = byHour.get(ts) ?? {
              fluxBytes: 0,
              requests: 0,
              hitFluxBytes: 0,
              bandwidthBps: 0,
            };
            const val = Math.max(0, Math.round(Number(pt.Value ?? 0)));
            if (metric === 'flux') row.fluxBytes += val;
            else if (metric === 'request') row.requests += val;
            else if (metric === 'hitFlux') row.hitFluxBytes += val;
            else if (metric === 'bandwidth') row.bandwidthBps += val;
            byHour.set(ts, row);
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.error(`Tencent CDN DescribeCdnData(${metric}) failed: ${msg}`);
        console.error(`[cf-cdn-dashboard] Tencent CDN DescribeCdnData(${metric}) failed:`, msg);
        errors.push(`${metric}: ${msg}`);
      }
    }

    const nowSec = Math.floor(Date.now() / 1000);
    let synced = 0;
    for (const [hourTs, row] of byHour.entries()) {
      await this.prisma.client.tencentCdnHourly.upsert({
        where: { hourTs },
        update: {
          domain: domainLabel,
          ...(succeededMetrics.has('flux') ? { fluxBytes: row.fluxBytes } : {}),
          ...(succeededMetrics.has('request') ? { requests: row.requests } : {}),
          ...(succeededMetrics.has('hitFlux') ? { hitFluxBytes: row.hitFluxBytes } : {}),
          ...(succeededMetrics.has('bandwidth') ? { bandwidthBps: row.bandwidthBps } : {}),
          updatedAt: nowSec,
        },
        create: {
          hourTs,
          domain: domainLabel,
          fluxBytes: row.fluxBytes,
          requests: row.requests,
          hitFluxBytes: row.hitFluxBytes,
          bandwidthBps: row.bandwidthBps,
          updatedAt: nowSec,
        },
      });
      synced++;
    }
    return { synced, configured: true, hours: safeHours, errors };
  }
}
