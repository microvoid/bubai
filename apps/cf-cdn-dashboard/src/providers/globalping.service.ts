import { createHash, randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { AppConfigService } from '../config/app-config.service.js';
import { PrismaService } from '../database/prisma.service.js';

interface GlobalpingResultItem {
  probe?: {
    country?: string;
    city?: string;
    network?: string;
  };
  result?: {
    status?: string;
    statusCode?: number;
    resolvedAddress?: string;
    headers?: Record<string, string>;
    timings?: {
      dns?: number;
      tcp?: number;
      tls?: number;
      firstByte?: number;
      total?: number;
    };
  };
}

const DEFAULT_LOCATIONS = [
  { country: 'HK', region: 'HK', limit: 1 },
  { country: 'SG', region: 'SG', limit: 1 },
  { country: 'JP', region: 'JP', limit: 1 },
  { country: 'US', state: 'CA', region: 'US-West', limit: 1 },
  { country: 'DE', region: 'EU-Central', limit: 1 },
  { country: 'CN', region: 'CN-East', limit: 1 },
];

@Injectable()
export class GlobalpingService {
  private readonly logger = new Logger(GlobalpingService.name);

  constructor(
    @Inject(AppConfigService) private readonly config: AppConfigService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
  ) {}

  buildSignedProbePath(): string {
    const pathname = this.config.cdnProbePath;
    const signKey = this.config.cdnSignKey;
    if (signKey) {
      const nowSec = Math.floor(Date.now() / 1000);
      const t = nowSec.toString(16);
      const sign = createHash('md5').update(`${signKey}${pathname}${t}`).digest('hex');
      return `${pathname}?sign=${sign}&t=${t}`;
    }
    return pathname;
  }

  async runProbeNow(): Promise<{ inserted: number; measurementId?: string; error?: string }> {
    const targetHost = this.config.cdnPublicDomain;
    const probePath = this.buildSignedProbePath();
    const headers: Record<string, string> = {};
    if (this.config.probeToken) {
      headers['X-Probe-Token'] = this.config.probeToken;
    }

    try {
      const createRes = await fetch('https://api.globalping.io/v1/measurements', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'bubai-cf-cdn-dashboard/0.1.0',
        },
        body: JSON.stringify({
          type: 'http',
          target: targetHost,
          locations: DEFAULT_LOCATIONS.map(({ country, state, limit }) => ({
            country,
            ...(state ? { state } : {}),
            limit,
          })),
          measurementOptions: {
            protocol: 'HTTPS',
            port: 443,
            request: {
              method: 'GET',
              path: probePath.split('?')[0],
              query: probePath.includes('?') ? probePath.split('?')[1] : undefined,
              headers,
            },
          },
        }),
      });

      if (!createRes.ok) {
        const text = await createRes.text().catch(() => '');
        throw new Error(`Globalping create failed (${createRes.status}): ${text.slice(0, 160)}`);
      }

      const { id } = (await createRes.json()) as { id: string };
      let results: GlobalpingResultItem[] = [];
      for (let attempt = 0; attempt < 10; attempt++) {
        await new Promise((r) => setTimeout(r, 1200));
        const pollRes = await fetch(`https://api.globalping.io/v1/measurements/${encodeURIComponent(id)}`, {
          headers: { 'User-Agent': 'bubai-cf-cdn-dashboard/0.1.0' },
        });
        if (!pollRes.ok) continue;
        const pollData = (await pollRes.json()) as {
          status?: string;
          results?: GlobalpingResultItem[];
        };
        if (pollData.status === 'finished') {
          results = pollData.results ?? [];
          break;
        }
      }

      const checkedAt = Date.now();
      let inserted = 0;
      for (const item of results) {
        const res = item.result;
        if (!res || res.status !== 'finished') continue;
        const country = item.probe?.country || 'XX';
        const city = item.probe?.city || country;
        const isp = item.probe?.network || 'Globalping';
        const region = this.countryToRegion(country);
        const hdrs = res.headers ?? {};
        const cacheStatus =
          hdrs['x-cache-lookup'] ||
          hdrs['cf-cache-status'] ||
          hdrs['x-worker-cache'] ||
          null;

        await this.prisma.client.probeSample.create({
          data: {
            id: `gp-${id}-${randomUUID().slice(0, 8)}`,
            provider: 'globalping',
            targetHost,
            region,
            city,
            isp,
            statusCode: res.statusCode ?? 0,
            dnsMs: res.timings?.dns !== undefined ? Math.round(res.timings.dns) : null,
            tcpMs: res.timings?.tcp !== undefined ? Math.round(res.timings.tcp) : null,
            tlsMs: res.timings?.tls !== undefined ? Math.round(res.timings.tls) : null,
            ttfbMs: Math.max(0, Math.round(res.timings?.firstByte ?? res.timings?.total ?? 0)),
            totalMs: Math.max(0, Math.round(res.timings?.total ?? 0)),
            cacheStatus: cacheStatus ? String(cacheStatus).slice(0, 32) : null,
            resolvedIp: res.resolvedAddress ?? null,
            checkedAt,
          },
        });
        inserted++;
      }

      // Prune samples older than 30 days
      const cutoff = Date.now() - 30 * 24 * 3600 * 1000;
      await this.prisma.client.probeSample.deleteMany({
        where: { checkedAt: { lt: cutoff } },
      });

      return { inserted, measurementId: id };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Globalping probe failed: ${msg}`);
      return { inserted: 0, error: msg };
    }
  }

  private countryToRegion(country: string): string {
    switch (country.toUpperCase()) {
      case 'CN':
        return 'CN-East';
      case 'HK':
        return 'HK';
      case 'SG':
        return 'SG';
      case 'JP':
        return 'JP';
      case 'US':
      case 'CA':
        return 'US-West';
      case 'DE':
      case 'GB':
      case 'FR':
      case 'NL':
        return 'EU-Central';
      default:
        return country.toUpperCase();
    }
  }
}
