import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const RangeQuerySchema = z.object({
  range: z.enum(['24h', '7d', '30d']).default('24h'),
});

export const ProbesQuerySchema = z.object({
  range: z.enum(['24h', '7d']).default('24h'),
  scope: z.enum(['all', 'cn', 'overseas']).default('all'),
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
  lastVerify: VerifyResponseSchema.nullable(),
  lastProbeAt: z.number().nullable(),
});

export const ProbeNodeSummarySchema = z.object({
  region: z.string(),
  city: z.string(),
  isp: z.string(),
  provider: z.string(),
  isChina: z.boolean(),
  statusCode: z.number(),
  ttfbMs: z.number(),
  totalMs: z.number(),
  dnsMs: z.number().nullable(),
  tlsMs: z.number().nullable(),
  cacheStatus: z.string().nullable(),
  resolvedIp: z.string().nullable(),
  routingLabel: z.string(),
  grade: z.enum(['good', 'fair', 'poor', 'down']),
  checkedAt: z.number(),
});

export const ProbesResponseSchema = z.object({
  range: z.enum(['24h', '7d']),
  scope: z.enum(['all', 'cn', 'overseas']),
  latestByNode: z.array(ProbeNodeSummarySchema),
  regionAverages: z.array(
    z.object({
      group: z.string(),
      avgTtfbMs: z.number(),
      avgTotalMs: z.number(),
      sampleCount: z.number(),
    }),
  ),
});

export const TriggerActionResponseSchema = z.object({
  ok: z.boolean(),
  inserted: z.number(),
  detail: z.string(),
});

export class RangeQueryDto extends createZodDto(RangeQuerySchema) {}
export class ProbesQueryDto extends createZodDto(ProbesQuerySchema) {}
export class HealthResponseDto extends createZodDto(HealthResponseSchema) {}
export class VerifyResponseDto extends createZodDto(VerifyResponseSchema) {}
export class OverviewResponseDto extends createZodDto(OverviewResponseSchema) {}
export class ProbesResponseDto extends createZodDto(ProbesResponseSchema) {}
export class TriggerActionResponseDto extends createZodDto(TriggerActionResponseSchema) {}
