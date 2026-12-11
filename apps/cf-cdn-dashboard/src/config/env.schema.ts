import { z } from 'zod';

export const EnvSchema = z.object({
  PORT: z.coerce.number().int().positive().default(4100),
  DASHBOARD_TOKEN: z.string().optional(),

  CDN_PUBLIC_DOMAIN: z.string().default('cdn.marktion.cn'),
  CDN_ORIGIN_DOMAIN: z.string().optional(),
  CDN_SIGN_KEY: z.string().optional(),
  CDN_SIGN_TTL_SEC: z.coerce.number().int().min(60).default(1800),
  CDN_PROBE_PATH: z.string().default('/__probe.js'),
  PROBE_TOKEN: z.string().optional(),

  SQLITE_PATH: z.string().default('./data/cdn-dashboard.sqlite'),
  CF_ACCOUNT_ID: z.string().optional(),
  CF_API_TOKEN: z.string().optional(),
  CF_D1_DATABASE_ID: z.string().optional(),
  CF_ANALYTICS_DATASET: z.string().default('bubai_cdn_metrics'),

  TENCENT_SECRET_ID: z.string().optional(),
  TENCENT_SECRET_KEY: z.string().optional(),
  TENCENT_CDN_DOMAIN: z.string().optional(),
  TENCENT_CDN_DOMAINS: z.string().optional(),
  TENCENT_CAT_TASK_IDS: z.string().optional(),

  MONTHLY_CN_FLUX_LIMIT_GB: z.coerce.number().positive().default(100),
  CN_UNIT_PRICE_CNY_PER_GB: z.coerce.number().nonnegative().default(0.21),
  ALERT_WEBHOOK_URL: z.string().optional(),
  SCHEDULER_ENABLED: z.string().optional(),
});

export type EnvConfig = z.infer<typeof EnvSchema>;
