import { Inject, Injectable, Logger } from '@nestjs/common';
import { AppConfigService } from '../config/app-config.service.js';

export interface CfTrafficSummary {
  configured: boolean;
  totalBytes: number;
  directBytes: number;
  originPullBytes: number;
  totalRequests: number;
  hitRequests: number;
  directCacheableRequests: number;
  directHitRequests: number;
  originPullRequests: number;
  avgOriginLatencyMs: number;
  deniedTotal: number;
  deniedByReason: Record<string, number>;
  hourly: Array<{
    hourTs: number;
    cfBytes: number;
    originPullBytes: number;
    requests: number;
    denied: number;
  }>;
  topPaths: Array<{ pathBucket: string; requests: number; bytes: number }>;
  topDeniedPaths: Array<{ reason: string; pathBucket: string; requests: number }>;
}

@Injectable()
export class CloudflareAnalyticsService {
  private readonly logger = new Logger(CloudflareAnalyticsService.name);

  constructor(@Inject(AppConfigService) private readonly config: AppConfigService) {}

  isConfigured(): boolean {
    return Boolean(this.config.cfAnalyticsConfig);
  }

  async querySummary(hours: number): Promise<CfTrafficSummary> {
    const empty: CfTrafficSummary = {
      configured: this.isConfigured(),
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
      deniedByReason: {},
      hourly: [],
      topPaths: [],
      topDeniedPaths: [],
    };
    const cfg = this.config.cfAnalyticsConfig;
    if (!cfg) return empty;

    const safeHours = Math.max(1, Math.min(720, Math.floor(hours)));
    const dataset = cfg.dataset.replace(/[^a-zA-Z0-9_]/g, '');

    try {
      const [hourlyRows, denyRows, pathRows, directHitRows, deniedPathRows] = await Promise.all([
        this.runSql<{
          hour_ts: number;
          source: string;
          cache_status: string;
          bytes: number;
          reqs: number;
          avg_lat: number;
        }>(
          cfg,
          `SELECT
            intDiv(toUInt32(timestamp), 3600) * 3600 AS hour_ts,
            blob2 AS source,
            blob3 AS cache_status,
            sum(double2) AS bytes,
            sum(double4) AS reqs,
            avg(double3) AS avg_lat
          FROM ${dataset}
          WHERE timestamp >= NOW() - INTERVAL '${safeHours}' HOUR
          GROUP BY hour_ts, source, cache_status
          ORDER BY hour_ts ASC`,
        ),
        this.runSql<{ reason: string; reqs: number }>(
          cfg,
          `SELECT
            blob6 AS reason,
            sum(double4) AS reqs
          FROM ${dataset}
          WHERE timestamp >= NOW() - INTERVAL '${safeHours}' HOUR
            AND double1 = 403
          GROUP BY reason`,
        ),
        this.runSql<{ bucket: string; reqs: number; bytes: number }>(
          cfg,
          `SELECT
            blob7 AS bucket,
            sum(double4) AS reqs,
            sum(double2) AS bytes
          FROM ${dataset}
          WHERE timestamp >= NOW() - INTERVAL '${safeHours}' HOUR
            AND double1 >= 200 AND double1 < 300
          GROUP BY bucket
          ORDER BY bytes DESC
          LIMIT 8`,
        ),
        this.runSql<{ cache_status: string; reqs: number }>(
          cfg,
          `SELECT
            blob3 AS cache_status,
            sum(double4) AS reqs
          FROM ${dataset}
          WHERE timestamp >= NOW() - INTERVAL '${safeHours}' HOUR
            AND blob2 = 'cf-direct'
            AND blob1 != 'probe'
            AND double1 < 400
          GROUP BY cache_status`,
        ),
        this.runSql<{ reason: string; bucket: string; reqs: number }>(
          cfg,
          `SELECT
            blob6 AS reason,
            blob7 AS bucket,
            sum(double4) AS reqs
          FROM ${dataset}
          WHERE timestamp >= NOW() - INTERVAL '${safeHours}' HOUR
            AND double1 = 403
          GROUP BY reason, bucket
          ORDER BY reqs DESC
          LIMIT 10`,
        ),
      ]);

      const hourlyMap = new Map<
        number,
        { hourTs: number; cfBytes: number; originPullBytes: number; requests: number; denied: number }
      >();
      let originLatWeighted = 0;

      for (const r of hourlyRows) {
        const hourTs = Number(r.hour_ts);
        const bytes = Number(r.bytes || 0);
        const reqs = Number(r.reqs || 0);
        const avgLat = Number(r.avg_lat || 0);
        const bucket = hourlyMap.get(hourTs) ?? {
          hourTs,
          cfBytes: 0,
          originPullBytes: 0,
          requests: 0,
          denied: 0,
        };

        empty.totalBytes += bytes;
        empty.totalRequests += reqs;
        bucket.requests += reqs;

        if (r.source === 'tc-origin') {
          empty.originPullBytes += bytes;
          empty.originPullRequests += reqs;
          originLatWeighted += avgLat * reqs;
          bucket.originPullBytes += bytes;
        } else {
          empty.directBytes += bytes;
          bucket.cfBytes += bytes;
        }

        if (r.cache_status === 'HIT') {
          empty.hitRequests += reqs;
        }
        hourlyMap.set(hourTs, bucket);
      }

      for (const d of directHitRows) {
        const reqs = Number(d.reqs || 0);
        empty.directCacheableRequests += reqs;
        if (d.cache_status === 'HIT') {
          empty.directHitRequests += reqs;
        }
      }

      if (empty.originPullRequests > 0) {
        empty.avgOriginLatencyMs = Math.round(originLatWeighted / empty.originPullRequests);
      }

      for (const d of denyRows) {
        const reason = d.reason || 'unknown';
        const count = Number(d.reqs || 0);
        empty.deniedByReason[reason] = (empty.deniedByReason[reason] ?? 0) + count;
        empty.deniedTotal += count;
      }

      empty.hourly = [...hourlyMap.values()].sort((a, b) => a.hourTs - b.hourTs);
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
      return empty;
    } catch (err) {
      this.logger.warn(
        `Cloudflare Analytics Engine query failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return empty;
    }
  }

  private async runSql<T>(
    cfg: { accountId: string; apiToken: string },
    sql: string,
  ): Promise<T[]> {
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfg.accountId)}/analytics_engine/sql`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.apiToken}`,
          'Content-Type': 'text/plain',
        },
        body: sql,
      },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}: ${text.slice(0, 160)}`);
    }
    const json = (await res.json()) as { data?: T[] };
    return json.data ?? [];
  }
}
