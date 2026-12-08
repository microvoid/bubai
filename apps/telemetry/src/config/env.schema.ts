import { z } from 'zod';

const emptyToUndefined = (value: unknown): unknown => {
  if (typeof value === 'string' && value.trim() === '') {
    return undefined;
  }
  return value;
};

export const TelemetrySinkModeSchema = z.enum(['gcp-stdout', 'gcp-api', 'console']);
export type TelemetrySinkMode = z.infer<typeof TelemetrySinkModeSchema>;

export const GcpAuthModeSchema = z.enum(['auto', 'gcloud', 'adc']);
export type GcpAuthMode = z.infer<typeof GcpAuthModeSchema>;

export const TelemetryStorageModeSchema = z.enum(['r2', 'memory']);
export type TelemetryStorageMode = z.infer<typeof TelemetryStorageModeSchema>;

export const TelemetryEnvSchema = z.object({
  NODE_ENV: z.string().optional().default('development'),
  PORT: z.preprocess(emptyToUndefined, z.coerce.number().int().positive().default(4100)),
  TELEMETRY_BIND_HOST: z.preprocess(emptyToUndefined, z.string().default('0.0.0.0')),
  TELEMETRY_ENV: z.preprocess(emptyToUndefined, z.string().default('development')),
  TELEMETRY_CORS_ORIGINS: z.preprocess(emptyToUndefined, z.string().optional()),

  // Sink & GCP Cloud Logging
  TELEMETRY_SINK: z.preprocess(emptyToUndefined, TelemetrySinkModeSchema.default('gcp-stdout')),
  GCP_PROJECT_ID: z.preprocess(emptyToUndefined, z.string().optional()),
  GCP_LOG_NAME: z.preprocess(emptyToUndefined, z.string().default('bubai-telemetry')),
  GCP_SERVICE_ACCOUNT_JSON: z.preprocess(emptyToUndefined, z.string().optional()),
  GCP_AUTH_MODE: z.preprocess(emptyToUndefined, GcpAuthModeSchema.default('auto')),

  // Public client keys & privileged tokens
  TELEMETRY_SENTRY_KEY_WEB: z.preprocess(emptyToUndefined, z.string().optional()),
  TELEMETRY_SENTRY_KEY_MOBILE: z.preprocess(emptyToUndefined, z.string().optional()),
  TELEMETRY_SENTRY_KEY_DESKTOP: z.preprocess(emptyToUndefined, z.string().optional()),
  TELEMETRY_SENTRY_KEY_CLI: z.preprocess(emptyToUndefined, z.string().optional()),
  TELEMETRY_POSTHOG_API_KEYS: z.preprocess(emptyToUndefined, z.string().optional()),
  TELEMETRY_CI_TOKEN: z.preprocess(emptyToUndefined, z.string().optional()),
  TELEMETRY_DIAGNOSTICS_TOKEN: z.preprocess(emptyToUndefined, z.string().optional()),

  // R2 / S3 configuration (TELEMETRY_S3_* overrides S3_*)
  TELEMETRY_STORAGE_MODE: z.preprocess(emptyToUndefined, TelemetryStorageModeSchema.default('r2')),
  TELEMETRY_S3_ENDPOINT: z.preprocess(emptyToUndefined, z.string().optional()),
  TELEMETRY_S3_REGION: z.preprocess(emptyToUndefined, z.string().optional()),
  TELEMETRY_S3_BUCKET: z.preprocess(emptyToUndefined, z.string().optional()),
  TELEMETRY_S3_ACCESS_KEY_ID: z.preprocess(emptyToUndefined, z.string().optional()),
  TELEMETRY_S3_SECRET_ACCESS_KEY: z.preprocess(emptyToUndefined, z.string().optional()),
  TELEMETRY_S3_PREFIX: z.preprocess(emptyToUndefined, z.string().optional()),
  S3_ENDPOINT: z.preprocess(emptyToUndefined, z.string().optional()),
  S3_REGION: z.preprocess(emptyToUndefined, z.string().optional()),
  S3_BUCKET: z.preprocess(emptyToUndefined, z.string().optional()),
  S3_ACCESS_KEY_ID: z.preprocess(emptyToUndefined, z.string().optional()),
  S3_SECRET_ACCESS_KEY: z.preprocess(emptyToUndefined, z.string().optional()),
  S3_PREFIX: z.preprocess(emptyToUndefined, z.string().optional()),

  // Rate limit & daily byte budget guardrails (default 1.2 GiB = 1288490188 bytes)
  TELEMETRY_RATE_LIMIT_PER_MIN: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().positive().default(60),
  ),
  TELEMETRY_DAILY_BYTE_BUDGET: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().positive().default(1_288_490_188),
  ),

  // Optional static demo directory for Preview Chrome E2E verification (never exposes .map files)
  TELEMETRY_PREVIEW_DEMO_DIR: z.preprocess(emptyToUndefined, z.string().optional()),
});

export type TelemetryEnvConfig = z.infer<typeof TelemetryEnvSchema>;
