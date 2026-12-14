import { z } from 'zod';

export const EnvSchema = z.object({
  NODE_ENV: z.string().optional().default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  BUBAI_BIND_HOST: z.string().optional(),
  BUBAI_INSTANCE_NAME: z.string().optional(),
  BUBAI_AUTH_REQUIRED: z.string().optional(),
  BUBAI_EMAIL_PASSWORD_ENABLED: z.string().optional(),
  BUBAI_HOME_ENABLED: z.string().optional(),
  BUBAI_WAITLIST_ENABLED: z.string().optional(),
  BUBAI_WAITLIST_RATE_LIMIT_MAX: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.coerce.number().int().positive().optional(),
  ),
  BETTER_AUTH_URL: z.string().optional(),
  PUBLIC_URL: z.string().optional(),
  BETTER_AUTH_SECRET: z.string().optional(),
  BETTER_AUTH_TRUSTED_ORIGINS: z.string().optional(),
  CLOUDFLARE_ACCOUNT_ID: z.string().optional(),
  CLOUDFLARE_API_TOKEN: z.string().optional(),
  CLOUDFLARE_EMAIL_API_TOKEN: z.string().optional(),
  EMAIL_FROM: z.string().optional(),
  DATABASE_URL: z.string().optional(),
  DATA_DIR: z.string().optional(),
  BUBAI_DB_METRICS: z.string().optional(),
  BOTMUX_DISABLED: z.string().optional(),
  BOTMUX_ENDPOINT: z.string().optional().default('http://127.0.0.1:7891'),
  BOTMUX_TOKEN: z.string().optional(),
  BUBAI_BOT_TOKEN: z.string().optional(),
  BUBAI_CONTEXT_LIMIT: z.coerce.number().int().optional(),
  BUBAI_THREAD_ANCESTOR_LIMIT: z.coerce.number().int().optional(),
  BUBAI_REPLY_MODE: z.string().optional(),
  BUBAI_BOT_TURN_TIMEOUT_MS: z.coerce.number().int().optional(),
  BUBAI_BOT_TURN_MAX_DURATION_MS: z.coerce.number().int().optional(),
  BUBAI_MAX_AGENT_MENTION_HOPS: z.string().optional(),
  BUBAI_SMART_GATE_COOLDOWN_MS: z.string().optional(),
  BUBAI_SMART_MAX_RESPONDERS: z.string().optional(),
  BUBAI_SMART_GATE_URL: z.string().optional(),
  BUBAI_SMART_GATE_API_KEY: z.string().optional(),
  BUBAI_SMART_GATE_MODEL: z.string().optional(),
  BUBAI_SMART_GATE_MIN_CONFIDENCE: z.string().optional(),
  BUBAI_SMART_GATE_ELEVATED_MIN_CONFIDENCE: z.string().optional(),
  BUBAI_SMART_GATE_TIMEOUT_MS: z.string().optional(),
  BUBAI_TITLE_LLM_URL: z.string().optional(),
  BUBAI_TITLE_LLM_API_KEY: z.string().optional(),
  BUBAI_TITLE_LLM_MODEL: z.string().optional(),
  BUBAI_TITLE_LLM_TIMEOUT_MS: z.string().optional(),
  BUBAI_TURN_REACTIONS: z.string().optional(),
  BUBAI_TURN_REACTION_WORKING_EMOJI: z.string().optional(),
  BUBAI_TURN_REACTION_DONE_EMOJI: z.string().optional(),
  BUBAI_TURN_REACTION_FAILED_EMOJI: z.string().optional(),
  BUBAI_ALLOW_LOCAL_WEBHOOKS: z.string().optional(),
  BUBAI_ALLOW_PRIVATE_WEBHOOKS: z.string().optional(),
  BUBAI_DISABLE_FEISHU_WS: z.string().optional(),
  BUBAI_FEISHU_FORWARD_FOLLOWUP_WAIT_MS: z.string().optional(),
  BUBAI_VAULT_MASTER_KEY: z.string().optional(),
  BUBAI_VAULT_KEY_VERSION: z.string().optional(),
  STATIC_DIR: z.string().optional(),
  WEB_CDN_BASE: z.string().optional(),
  VITE_CDN_BASE: z.string().optional(),
  UPLOAD_DIR: z.string().optional(),
  S3_BUCKET: z.string().optional(),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  S3_ENDPOINT: z.string().optional(),
  S3_REGION: z.string().optional(),
  S3_PUBLIC_URL: z.string().optional(),
  S3_CDN_SIGN_KEY: z.string().optional(),
  S3_CDN_SIGN_TTL_SEC: z.coerce.number().int().positive().optional(),
  S3_PREFIX: z.string().optional(),
  BUBAI_OPENAPI_ENABLED: z.string().optional(),
  BUBAI_TRUSTED_ATTACHMENT_ORIGINS: z.string().optional(),
  BUBAI_AUTH_RATE_LIMIT_MAX: z.coerce.number().int().positive().optional(),
  BUBAI_API_RATE_LIMIT_MAX: z.coerce.number().int().positive().optional(),
  BUBAI_ASYNC_PUSH: z.string().optional(),
  BUBAI_SCHEDULE_MIN_INTERVAL_SEC: z.string().optional(),
  BUBAI_SCHEDULE_TIMEZONE: z.string().optional(),
  BUBAI_QUOTA_MODE: z.preprocess(
    (v) => (typeof v === 'string' ? v.trim().toLowerCase() || undefined : v),
    z.enum(['off', 'shadow', 'enforce']).optional().default('off'),
  ),
  BOTMUX_PROXY_TERMINAL: z.string().optional(),
  EXPO_PUSH_ENDPOINT: z.string().optional(),
  EXPO_ACCESS_TOKEN: z.string().optional(),
  LOG_LEVEL: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().optional().default('info'),
  ),
  SLOW_QUERY_MS: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.coerce.number().int().positive().default(200),
  ),
  GCP_PROJECT_ID: z.string().optional(),
  BUBAI_APP_VERSION: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().optional().default('0.1.0'),
  ),
  API_GCP_LOG_SINK: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.enum(['stdout', 'gcp-api']).optional().default('stdout'),
  ),
  GCP_LOG_NAME: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().optional().default('bubai-telemetry'),
  ),
  GCP_AUTH_MODE: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.enum(['adc', 'gcloud']).optional().default('adc'),
  ),
  TELEMETRY_ENDPOINT: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().optional(),
  ),
  TELEMETRY_SERVER_TOKEN: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().optional(),
  ),
  TELEMETRY_SERVER_LOGS_ENABLED: z.preprocess(
    (v) => (typeof v === 'string' ? v.trim().toLowerCase() || undefined : v),
    z.enum(['true', '1', 'false', '0']).optional(),
  ),
  TELEMETRY_SERVER_LOG_EVENTS: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().optional(),
  ),
});

export const DEFAULT_TELEMETRY_SERVER_LOG_EVENTS = [
  'db_slow_query',
  'agent_turn_started',
  'agent_turn_finished',
  'api_started',
] as const;

export interface TelemetryServerLogsConfig {
  endpoint?: string;
  token?: string;
  enabled: boolean;
  allowedInfoEvents: string[];
}

export type AppEnvConfig = z.infer<typeof EnvSchema>;
