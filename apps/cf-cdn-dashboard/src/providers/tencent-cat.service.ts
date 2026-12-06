import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { AppConfigService } from '../config/app-config.service.js';
import { PrismaService } from '../database/prisma.service.js';
import { TencentTc3Service } from './tencent-tc3.service.js';

interface CatDetailedRow {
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
}

interface DescribeDetailedSingleTaskDataResponse {
  DataSet?: CatDetailedRow[];
}

@Injectable()
export class TencentCatService {
  private readonly logger = new Logger(TencentCatService.name);

  constructor(
    @Inject(AppConfigService) private readonly config: AppConfigService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(TencentTc3Service) private readonly tc3: TencentTc3Service,
  ) {}

  isConfigured(): boolean {
    const tc = this.config.tencentConfig;
    return Boolean(tc && tc.catTaskIds.length > 0);
  }

  async syncProbes(): Promise<{ inserted: number; configured: boolean }> {
    const tc = this.config.tencentConfig;
    if (!tc || tc.catTaskIds.length === 0) {
      return { inserted: 0, configured: false };
    }

    const endMs = Date.now();
    const startMs = endMs - 30 * 60 * 1000;
    let inserted = 0;

    for (const taskId of tc.catTaskIds) {
      try {
        const res = await this.tc3.call<DescribeDetailedSingleTaskDataResponse>({
          service: 'cat',
          host: 'cat.tencentcloudapi.com',
          action: 'DescribeDetailedSingleTaskData',
          version: '2021-08-26',
          region: 'ap-guangzhou',
          secretId: tc.secretId,
          secretKey: tc.secretKey,
          payload: {
            BeginTime: startMs,
            EndTime: endMs,
            TaskID: taskId,
            Limit: 30,
            Offset: 0,
          },
        });
        const rows = res.DataSet ?? [];
        for (const r of rows) {
          const checkedAt = r.ProbeTime ? r.ProbeTime * 1000 : Date.now();
          const city = r.City || r.District || '中国节点';
          const isp = r.Operator || '未知运营商';
          const region = this.mapProvinceToRegion(r.District || city);
          await this.prisma.client.probeSample.create({
            data: {
              id: `cat-${taskId}-${checkedAt}-${randomUUID().slice(0, 8)}`,
              provider: 'tencent-cat',
              targetHost: tc.cdnDomain,
              region,
              city,
              isp,
              statusCode: r.HttpCode ?? (r.ErrorCode === 0 ? 200 : 0),
              dnsMs: r.DnsTime !== undefined ? Math.round(r.DnsTime) : null,
              tcpMs: r.TcpTime !== undefined ? Math.round(r.TcpTime) : null,
              tlsMs: r.SslTime !== undefined ? Math.round(r.SslTime) : null,
              ttfbMs: Math.max(0, Math.round(r.FirstByteTime ?? r.TotalTime ?? 0)),
              totalMs: Math.max(0, Math.round(r.TotalTime ?? 0)),
              cacheStatus: 'TC-EDGE',
              resolvedIp: r.TargetIp ?? null,
              checkedAt,
            },
          });
          inserted++;
        }
      } catch (err) {
        this.logger.warn(
          `Tencent CAT sync failed for task ${taskId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return { inserted, configured: true };
  }

  private mapProvinceToRegion(area: string): string {
    if (/北京|天津|河北|山西|内蒙古|辽宁|吉林|黑龙江/.test(area)) return 'CN-North';
    if (/上海|江苏|浙江|安徽|福建|江西|山东/.test(area)) return 'CN-East';
    if (/广东|广西|海南|香港|澳门/.test(area)) return 'CN-South';
    if (/四川|重庆|云南|贵州|西藏|陕西|甘肃|青海|宁夏|新疆/.test(area)) return 'CN-West';
    return 'CN-Central';
  }
}
