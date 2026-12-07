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

  async syncRecentHours(hours = 24): Promise<{ synced: number; configured: boolean }> {
    const tc = this.config.tencentConfig;
    if (!tc) return { synced: 0, configured: false };

    const end = new Date();
    const start = new Date(end.getTime() - hours * 3600 * 1000);
    const fmt = (d: Date) => {
      const bj = new Date(d.getTime() + 8 * 3600 * 1000);
      return `${bj.getUTCFullYear()}-${String(bj.getUTCMonth() + 1).padStart(2, '0')}-${String(bj.getUTCDate()).padStart(2, '0')} ${String(bj.getUTCHours()).padStart(2, '0')}:00:00`;
    };

    const metrics = ['flux', 'request', 'fluxCache', 'bandwidth'] as const;
    const byHour = new Map<
      number,
      { fluxBytes: number; requests: number; hitFluxBytes: number; bandwidthBps: number }
    >();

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
            Domains: [tc.cdnDomain],
            Interval: 'hour',
            Area: 'mainland',
          },
        });
        const points = res.Data?.[0]?.CdnData?.[0]?.DetailData ?? [];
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
          if (metric === 'flux') row.fluxBytes = val;
          else if (metric === 'request') row.requests = val;
          else if (metric === 'fluxCache') row.hitFluxBytes = val;
          else if (metric === 'bandwidth') row.bandwidthBps = val;
          byHour.set(ts, row);
        }
      } catch (err) {
        this.logger.warn(
          `Tencent CDN DescribeCdnData(${metric}) failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const nowSec = Math.floor(Date.now() / 1000);
    let synced = 0;
    for (const [hourTs, row] of byHour.entries()) {
      await this.prisma.client.tencentCdnHourly.upsert({
        where: { hourTs },
        update: {
          domain: tc.cdnDomain,
          fluxBytes: row.fluxBytes,
          requests: row.requests,
          hitFluxBytes: row.hitFluxBytes,
          bandwidthBps: row.bandwidthBps,
          updatedAt: nowSec,
        },
        create: {
          hourTs,
          domain: tc.cdnDomain,
          fluxBytes: row.fluxBytes,
          requests: row.requests,
          hitFluxBytes: row.hitFluxBytes,
          bandwidthBps: row.bandwidthBps,
          updatedAt: nowSec,
        },
      });
      synced++;
    }
    return { synced, configured: true };
  }
}
