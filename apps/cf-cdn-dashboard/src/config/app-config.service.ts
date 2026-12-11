import { Injectable } from '@nestjs/common';
import { EnvSchema, type EnvConfig } from './env.schema.js';

@Injectable()
export class AppConfigService {
  readonly env: EnvConfig;

  constructor() {
    this.env = EnvSchema.parse(process.env);
  }

  get port(): number {
    return this.env.PORT;
  }

  get dashboardToken(): string | undefined {
    return this.env.DASHBOARD_TOKEN?.trim() || undefined;
  }

  get cdnPublicDomain(): string {
    return this.env.CDN_PUBLIC_DOMAIN.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  }

  get cdnOriginDomain(): string | undefined {
    const raw = this.env.CDN_ORIGIN_DOMAIN?.trim();
    return raw ? raw.replace(/^https?:\/\//i, '').replace(/\/+$/, '') : undefined;
  }

  get cdnSignKey(): string | undefined {
    return this.env.CDN_SIGN_KEY?.trim() || undefined;
  }

  get cdnSignTtlSec(): number {
    return this.env.CDN_SIGN_TTL_SEC;
  }

  get cdnProbePath(): string {
    const raw = this.env.CDN_PROBE_PATH.trim();
    return raw.startsWith('/') ? raw : `/${raw}`;
  }

  get probeToken(): string | undefined {
    return this.env.PROBE_TOKEN?.trim() || undefined;
  }

  get sqlitePath(): string {
    return this.env.SQLITE_PATH.trim() || './data/cdn-dashboard.sqlite';
  }

  get d1Config(): { accountId: string; apiToken: string; databaseId: string } | null {
    const accountId = this.env.CF_ACCOUNT_ID?.trim();
    const apiToken = this.env.CF_API_TOKEN?.trim();
    const databaseId = this.env.CF_D1_DATABASE_ID?.trim();
    if (!accountId || !apiToken || !databaseId) return null;
    return { accountId, apiToken, databaseId };
  }

  get cfAnalyticsConfig(): { accountId: string; apiToken: string; dataset: string } | null {
    const accountId = this.env.CF_ACCOUNT_ID?.trim();
    const apiToken = this.env.CF_API_TOKEN?.trim();
    const dataset = this.env.CF_ANALYTICS_DATASET.trim();
    if (!accountId || !apiToken || !dataset) return null;
    return { accountId, apiToken, dataset };
  }

  get tencentConfig(): {
    secretId: string;
    secretKey: string;
    cdnDomain: string;
    cdnDomains: string[];
    catTaskIds: string[];
  } | null {
    const secretId = this.env.TENCENT_SECRET_ID?.trim();
    const secretKey = this.env.TENCENT_SECRET_KEY?.trim();
    if (!secretId || !secretKey) return null;
    const rawDomains =
      this.env.TENCENT_CDN_DOMAINS?.trim() ||
      this.env.TENCENT_CDN_DOMAIN?.trim() ||
      this.cdnPublicDomain;
    const parsedDomains = rawDomains
      .split(',')
      .map((d) =>
        d
          .trim()
          .replace(/^https?:\/\//i, '')
          .replace(/\/+$/, ''),
      )
      .filter(Boolean);
    const cdnDomains = parsedDomains.length > 0 ? parsedDomains : [this.cdnPublicDomain];
    const cdnDomain = cdnDomains[0]!;
    const catTaskIds = (this.env.TENCENT_CAT_TASK_IDS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    return { secretId, secretKey, cdnDomain, cdnDomains, catTaskIds };
  }

  get monthlyCnFluxLimitGb(): number {
    return this.env.MONTHLY_CN_FLUX_LIMIT_GB;
  }

  get cnUnitPriceCnyPerGb(): number {
    return this.env.CN_UNIT_PRICE_CNY_PER_GB;
  }

  get alertWebhookUrl(): string | undefined {
    return this.env.ALERT_WEBHOOK_URL?.trim() || undefined;
  }

  get schedulerEnabled(): boolean {
    return this.env.SCHEDULER_ENABLED !== 'false';
  }
}
