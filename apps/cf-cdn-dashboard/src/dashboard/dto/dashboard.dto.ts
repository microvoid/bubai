import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const ProbeRangeSchema = z.enum(['6h', '24h', '7d', '30d', 'custom']);
export const ProbeScopeSchema = z.enum(['all', 'cn', 'overseas']);
export const ProbeBucketSchema = z.enum(['auto', '15m', '30m', '1h', '3h', '6h', '1d']);
export const ProbeGradeSchema = z.enum(['good', 'fair', 'poor', 'down']);

export const RangeQuerySchema = z.object({
  range: z.enum(['24h', '7d', '30d']).default('24h'),
});

export const ProbesQuerySchema = z.object({
  range: ProbeRangeSchema.default('24h'),
  scope: ProbeScopeSchema.default('all'),
  from: z.string().optional(),
  to: z.string().optional(),
  bucket: ProbeBucketSchema.default('auto'),
});

export const ProbeNodeHistoryQuerySchema = z.object({
  region: z.string().min(1),
  city: z.string().min(1),
  isp: z.string().optional(),
  provider: z.string().optional(),
  range: ProbeRangeSchema.optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(240),
});

export const HealthResponseSchema = z.object({
  ok: z.boolean(),
  backend: z.enum(['d1', 'sqlite']),
  domain: z.string(),
  integrations: z.object({
    cfAnalytics: z.boolean(),
    tencentCdn: z.boolean(),
    tencentCat: z.boolean(),
    cdnSigning: z.boolean(),
  }),
});

export const VerifyCheckItemSchema = z.object({
  id: z.string(),
  label: z.string(),
  ok: z.boolean(),
  statusCode: z.number().int().nullable(),
  detail: z.string(),
});

export const VerifyResponseSchema = z.object({
  ok: z.boolean(),
  targetDomain: z.string(),
  checkedAt: z.number(),
  checks: z.array(VerifyCheckItemSchema),
});

export const OverviewResponseSchema = z.object({
  range: z.enum(['24h', '7d', '30d']),
  domain: z.string(),
  domains: z.array(z.string()).optional(),
  originDomain: z.string().nullable(),
  integrations: z.object({
    cfAnalytics: z.boolean(),
    tencentCdn: z.boolean(),
    tencentCat: z.boolean(),
    cdnSigning: z.boolean(),
  }),
  kpis: z.object({
    totalFluxBytes: z.number(),
    cnFluxBytes: z.number(),
    overseasFluxBytes: z.number(),
    overallHitRate: z.number(),
    cnHitRate: z.number(),
    overseasHitRate: z.number(),
    deniedTotal: z.number(),
    deniedRate: z.number(),
    estimatedMonthlyCostCny: z.number(),
    monthlyCnFluxLimitGb: z.number(),
    originPullRate: z.number(),
    avgOriginLatencyMs: z.number(),
  }),
  deniedByReason: z.record(z.number()),
  hourly: z.array(
    z.object({
      hourTs: z.number(),
      cnBytes: z.number(),
      cfBytes: z.number(),
      originPullBytes: z.number(),
    }),
  ),
  topPaths: z.array(
    z.object({
      pathBucket: z.string(),
      requests: z.number(),
      bytes: z.number(),
    }),
  ),
  topDeniedPaths: z
    .array(
      z.object({
        reason: z.string(),
        pathBucket: z.string(),
        requests: z.number(),
      }),
    )
    .optional(),
  lastVerify: VerifyResponseSchema.nullable(),
  lastProbeAt: z.number().nullable(),
});

export const ProbeNodeSummarySchema = z.object({
  id: z.string(),
  targetHost: z.string(),
  region: z.string(),
  city: z.string(),
  isp: z.string(),
  provider: z.string(),
  isChina: z.boolean(),
  statusCode: z.number(),
  ttfbMs: z.number(),
  totalMs: z.number(),
  dnsMs: z.number().nullable(),
  tcpMs: z.number().nullable(),
  tlsMs: z.number().nullable(),
  cacheStatus: z.string().nullable(),
  resolvedIp: z.string().nullable(),
  routingLabel: z.string(),
  grade: ProbeGradeSchema,
  checkedAt: z.number(),
  sampleCount: z.number().int(),
  okCount: z.number().int(),
  availabilityPct: z.number().nullable(),
  avgTtfbMs: z.number().nullable(),
  p95TtfbMs: z.number().nullable(),
  minTtfbMs: z.number().nullable(),
  maxTtfbMs: z.number().nullable(),
  avgTotalMs: z.number().nullable(),
  avgGrade: ProbeGradeSchema,
});

export const ProbeRegionAverageSchema = z.object({
  group: z.string(),
  avgTtfbMs: z.number().nullable(),
  p50TtfbMs: z.number().nullable(),
  p95TtfbMs: z.number().nullable(),
  minTtfbMs: z.number().nullable(),
  maxTtfbMs: z.number().nullable(),
  avgTotalMs: z.number().nullable(),
  sampleCount: z.number().int(),
  okCount: z.number().int(),
  availabilityPct: z.number().nullable(),
});

export const ProbeTimeseriesGroupStatsSchema = z.object({
  avgTtfbMs: z.number().nullable(),
  p95TtfbMs: z.number().nullable(),
  avgTotalMs: z.number().nullable(),
  sampleCount: z.number().int(),
  okCount: z.number().int(),
});

export const ProbeTimeseriesPointSchema = z.object({
  bucketTs: z.number(),
  sampleCount: z.number().int(),
  okCount: z.number().int(),
  availabilityPct: z.number().nullable(),
  avgTtfbMs: z.number().nullable(),
  p95TtfbMs: z.number().nullable(),
  avgTotalMs: z.number().nullable(),
  byGroup: z.record(ProbeTimeseriesGroupStatsSchema),
});

export const ProbesResponseSchema = z.object({
  range: ProbeRangeSchema,
  scope: ProbeScopeSchema,
  window: z.object({
    fromMs: z.number(),
    toMs: z.number(),
    bucketMs: z.number(),
    totalSamples: z.number().int(),
    okSamples: z.number().int(),
  }),
  availableWindow: z.object({
    minCheckedAt: z.number().nullable(),
    maxCheckedAt: z.number().nullable(),
    totalSamples: z.number().int(),
  }),
  summary: z.object({
    avgTtfbMs: z.number().nullable(),
    p50TtfbMs: z.number().nullable(),
    p95TtfbMs: z.number().nullable(),
    avgTotalMs: z.number().nullable(),
    availabilityPct: z.number().nullable(),
    nodeCount: z.number().int(),
    sampleCount: z.number().int(),
  }),
  latestByNode: z.array(ProbeNodeSummarySchema),
  regionAverages: z.array(ProbeRegionAverageSchema),
  timeseries: z.array(ProbeTimeseriesPointSchema),
});

export const ProbeNodeHistoryPointSchema = z.object({
  checkedAt: z.number(),
  statusCode: z.number(),
  dnsMs: z.number().nullable(),
  tcpMs: z.number().nullable(),
  tlsMs: z.number().nullable(),
  ttfbMs: z.number(),
  totalMs: z.number(),
  cacheStatus: z.string().nullable(),
  resolvedIp: z.string().nullable(),
  grade: ProbeGradeSchema,
});

export const ProbeNodeHistoryResponseSchema = z.object({
  window: z.object({
    fromMs: z.number(),
    toMs: z.number(),
  }),
  node: z.object({
    region: z.string(),
    city: z.string(),
    isp: z.string().nullable(),
    provider: z.string().nullable(),
  }),
  stats: z.object({
    sampleCount: z.number().int(),
    okCount: z.number().int(),
    availabilityPct: z.number().nullable(),
    avgTtfbMs: z.number().nullable(),
    p50TtfbMs: z.number().nullable(),
    p95TtfbMs: z.number().nullable(),
    minTtfbMs: z.number().nullable(),
    maxTtfbMs: z.number().nullable(),
    avgTotalMs: z.number().nullable(),
  }),
  points: z.array(ProbeNodeHistoryPointSchema),
});

export const TriggerActionResponseSchema = z.object({
  ok: z.boolean(),
  inserted: z.number(),
  detail: z.string(),
  hours: z.number().optional(),
  errors: z.array(z.string()).optional(),
});

export class RangeQueryDto extends createZodDto(RangeQuerySchema) {}
export class ProbesQueryDto extends createZodDto(ProbesQuerySchema) {}
export class ProbeNodeHistoryQueryDto extends createZodDto(ProbeNodeHistoryQuerySchema) {}
export class HealthResponseDto extends createZodDto(HealthResponseSchema) {}
export class VerifyResponseDto extends createZodDto(VerifyResponseSchema) {}
export class OverviewResponseDto extends createZodDto(OverviewResponseSchema) {}
export class ProbesResponseDto extends createZodDto(ProbesResponseSchema) {}
export class ProbeNodeHistoryResponseDto extends createZodDto(ProbeNodeHistoryResponseSchema) {}
export class TriggerActionResponseDto extends createZodDto(TriggerActionResponseSchema) {}
