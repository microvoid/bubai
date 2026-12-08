import { Inject, Injectable, Optional } from '@nestjs/common';
import type { TelemetryProjectId } from '@bubai/telemetry';
import {
  type GcpAuthMode,
  type TelemetryEnvConfig,
  TelemetryEnvSchema,
  type TelemetrySinkMode,
  type TelemetryStorageMode,
} from './env.schema.js';

export const TELEMETRY_ENV_OVERRIDES = Symbol('TELEMETRY_ENV_OVERRIDES');

export interface R2StorageConfig {
  mode: TelemetryStorageMode;
  endpoint?: string;
  region: string;
  bucket?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  prefix: string;
}

function parseCsvList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

@Injectable()
export class TelemetryConfigService {
  readonly env: TelemetryEnvConfig;
  readonly corsOrigins: string[];
  readonly posthogApiKeys: ReadonlySet<string>;
  readonly sentryKeysByProject: Readonly<Partial<Record<TelemetryProjectId, string>>>;
  readonly r2: R2StorageConfig;

  constructor(
    @Optional()
    @Inject(TELEMETRY_ENV_OVERRIDES)
    envSource?: Record<string, string | undefined>,
  ) {
    const raw = envSource ?? (process.env as Record<string, string | undefined>);
    this.env = TelemetryEnvSchema.parse(raw);

    this.corsOrigins = parseCsvList(this.env.TELEMETRY_CORS_ORIGINS);
    this.posthogApiKeys = new Set(parseCsvList(this.env.TELEMETRY_POSTHOG_API_KEYS));
    this.sentryKeysByProject = {
      ...(this.env.TELEMETRY_SENTRY_KEY_WEB ? { 1: this.env.TELEMETRY_SENTRY_KEY_WEB.trim() } : {}),
      ...(this.env.TELEMETRY_SENTRY_KEY_MOBILE
        ? { 2: this.env.TELEMETRY_SENTRY_KEY_MOBILE.trim() }
        : {}),
      ...(this.env.TELEMETRY_SENTRY_KEY_DESKTOP
        ? { 3: this.env.TELEMETRY_SENTRY_KEY_DESKTOP.trim() }
        : {}),
      ...(this.env.TELEMETRY_SENTRY_KEY_CLI ? { 4: this.env.TELEMETRY_SENTRY_KEY_CLI.trim() } : {}),
    };

    const rawPrefix = this.env.TELEMETRY_S3_PREFIX ?? this.env.S3_PREFIX ?? 'bubai';
    this.r2 = {
      mode: this.env.TELEMETRY_STORAGE_MODE,
      endpoint: this.env.TELEMETRY_S3_ENDPOINT ?? this.env.S3_ENDPOINT,
      region: this.env.TELEMETRY_S3_REGION ?? this.env.S3_REGION ?? 'auto',
      bucket: this.env.TELEMETRY_S3_BUCKET ?? this.env.S3_BUCKET,
      accessKeyId: this.env.TELEMETRY_S3_ACCESS_KEY_ID ?? this.env.S3_ACCESS_KEY_ID,
      secretAccessKey: this.env.TELEMETRY_S3_SECRET_ACCESS_KEY ?? this.env.S3_SECRET_ACCESS_KEY,
      prefix: rawPrefix.trim().replace(/^\/+|\/+$/g, ''),
    };
  }

  get port(): number {
    return this.env.PORT;
  }

  get bindHost(): string {
    return this.env.TELEMETRY_BIND_HOST;
  }

  get telemetryEnv(): string {
    return this.env.TELEMETRY_ENV;
  }

  get isProduction(): boolean {
    return this.env.TELEMETRY_ENV === 'production' || this.env.NODE_ENV === 'production';
  }

  get sinkMode(): TelemetrySinkMode {
    return this.env.TELEMETRY_SINK;
  }

  get gcpProjectId(): string | undefined {
    return this.env.GCP_PROJECT_ID?.trim() || undefined;
  }

  get gcpLogName(): string {
    return this.env.GCP_LOG_NAME;
  }

  get gcpServiceAccountJson(): string | undefined {
    return this.env.GCP_SERVICE_ACCOUNT_JSON?.trim() || undefined;
  }

  get gcpAuthMode(): GcpAuthMode {
    return this.env.GCP_AUTH_MODE;
  }

  get ciToken(): string | undefined {
    return this.env.TELEMETRY_CI_TOKEN?.trim() || undefined;
  }

  get diagnosticsToken(): string | undefined {
    return this.env.TELEMETRY_DIAGNOSTICS_TOKEN?.trim() || undefined;
  }

  get rateLimitPerMin(): number {
    return this.env.TELEMETRY_RATE_LIMIT_PER_MIN;
  }

  get dailyByteBudget(): number {
    return this.env.TELEMETRY_DAILY_BYTE_BUDGET;
  }

  get previewDemoDir(): string | undefined {
    return this.env.TELEMETRY_PREVIEW_DEMO_DIR?.trim() || undefined;
  }

  getSentryKey(projectId: TelemetryProjectId): string | undefined {
    return this.sentryKeysByProject[projectId];
  }

  isOriginAllowed(origin: string | undefined): boolean {
    if (!origin) return true;
    if (this.corsOrigins.includes('*')) return true;
    if (this.corsOrigins.length > 0) {
      return this.corsOrigins.some((allowed) => {
        if (allowed === origin) return true;
        if (allowed.endsWith('*')) {
          return origin.startsWith(allowed.slice(0, -1));
        }
        return false;
      });
    }
    // Default safe origins when TELEMETRY_CORS_ORIGINS is omitted
    if (
      /^https:\/\/([a-z0-9-]+\.)?bubai\.app$/i.test(origin) ||
      /^tauri:\/\/localhost$/i.test(origin) ||
      /^https?:\/\/tauri\.localhost$/i.test(origin)
    ) {
      return true;
    }
    if (!this.isProduction) {
      return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
    }
    return false;
  }
}
