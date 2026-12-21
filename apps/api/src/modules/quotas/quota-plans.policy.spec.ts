import type { ArgumentsHost } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { CronExpressionEngine } from '../../common/cron/cron-expression.util.js';
import { GlobalHttpExceptionFilter } from '../../common/filters/http-exception.filter.js';
import { QuotaPlansPolicy, WORKSPACE_PLAN_LIMITS } from './quota-plans.policy.js';
import { WorkspaceQuotaException } from './workspace-quota.exception.js';

function createHttpHost(headers: Record<string, string> = {}) {
  let statusCode: number | null = null;
  let jsonBody: unknown = null;
  const res = {
    headersSent: false,
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(body: unknown) {
      jsonBody = body;
      return this;
    },
  };
  const host = {
    switchToHttp: () => ({
      getRequest: () => ({ headers }),
      getResponse: () => res,
    }),
  } as unknown as ArgumentsHost;
  return { host, getResult: () => ({ statusCode, body: jsonBody }) };
}

describe('QuotaPlansPolicy', () => {
  it('defines exact three-tier quota limits for free, pro, and ultra', () => {
    const MIB = 1024 * 1024;
    const GIB = 1024 * MIB;

    expect(WORKSPACE_PLAN_LIMITS.free).toEqual({
      maxMembers: 10,
      maxSchedules: 2,
      minScheduleIntervalSec: 1800,
      maxStorageBytes: 500 * MIB,
      maxUploadBytes: 10 * MIB,
      maxFreeWorkspacesPerOwner: 2,
      maxLlmTokensPerHour: 100_000,
      maxLlmTokensPerMonth: 2_000_000,
      maxLlmOutputTokens: 4_096,
      maxLlmConcurrentStreams: 2,
    });
    expect(WORKSPACE_PLAN_LIMITS.pro).toEqual({
      maxMembers: 50,
      maxSchedules: 20,
      minScheduleIntervalSec: 300,
      maxStorageBytes: 10 * GIB,
      maxUploadBytes: 50 * MIB,
      maxFreeWorkspacesPerOwner: 2,
      maxLlmTokensPerHour: 500_000,
      maxLlmTokensPerMonth: 15_000_000,
      maxLlmOutputTokens: 8_192,
      maxLlmConcurrentStreams: 5,
    });
    expect(WORKSPACE_PLAN_LIMITS.ultra).toEqual({
      maxMembers: 200,
      maxSchedules: 100,
      minScheduleIntervalSec: 60,
      maxStorageBytes: 100 * GIB,
      maxUploadBytes: 100 * MIB,
      maxFreeWorkspacesPerOwner: 2,
      maxLlmTokensPerHour: 2_000_000,
      maxLlmTokensPerMonth: 60_000_000,
      maxLlmOutputTokens: 8_192,
      maxLlmConcurrentStreams: 10,
    });
  });

  it('defaults missing or invalid plan rows to free and merges only valid positive integer overrides', () => {
    expect(QuotaPlansPolicy.resolveEffectivePlan(null)).toMatchObject({
      plan: 'free',
      configuredPlan: 'free',
      status: 'active',
      overrides: null,
      limits: WORKSPACE_PLAN_LIMITS.free,
    });

    const withOverrides = QuotaPlansPolicy.resolveEffectivePlan({
      organizationId: 'org-1',
      plan: 'pro',
      status: 'active',
      overrides: {
        maxMembers: 75,
        maxLlmTokensPerHour: 750_000,
        maxLlmConcurrentStreams: 8,
        maxHumanMembers: 99,
        maxAgents: 99,
        maxChannels: 99,
        maxSchedules: -5,
        minScheduleIntervalSec: 120.5,
        unknownKey: 999,
      },
      expiresAt: null,
    });
    expect(withOverrides.plan).toBe('pro');
    expect(withOverrides.overrides).toEqual({
      maxMembers: 75,
      maxLlmTokensPerHour: 750_000,
      maxLlmConcurrentStreams: 8,
    });
    expect(withOverrides.limits.maxMembers).toBe(75);
    expect(withOverrides.limits.maxLlmTokensPerHour).toBe(750_000);
    expect(withOverrides.limits.maxLlmConcurrentStreams).toBe(8);
    expect(withOverrides.limits.maxLlmTokensPerMonth).toBe(15_000_000);
    expect(withOverrides.limits.maxSchedules).toBe(20);
    expect(withOverrides.limits.minScheduleIntervalSec).toBe(300);
  });

  it('downgrades expired or non-active plans losslessly to free without applying paid overrides', () => {
    const now = new Date('2026-12-13T00:00:00.000Z');
    const expired = QuotaPlansPolicy.resolveEffectivePlan(
      {
        organizationId: 'org-1',
        plan: 'ultra',
        status: 'active',
        overrides: { maxMembers: 200 },
        expiresAt: new Date('2026-12-13T00:00:00.000Z'), // expires_at <= now()
      },
      now,
    );
    expect(expired).toMatchObject({
      plan: 'free',
      configuredPlan: 'ultra',
      status: 'expired',
      overrides: null,
      limits: WORKSPACE_PLAN_LIMITS.free,
    });

    const activeFuture = QuotaPlansPolicy.resolveEffectivePlan(
      {
        organizationId: 'org-1',
        plan: 'ultra',
        status: 'active',
        overrides: { maxMembers: 80 },
        expiresAt: new Date('2026-12-14T00:00:00.000Z'),
      },
      now,
    );
    expect(activeFuture.plan).toBe('ultra');
    expect(activeFuture.status).toBe('active');
    expect(activeFuture.limits.maxMembers).toBe(80);

    const canceled = QuotaPlansPolicy.resolveEffectivePlan(
      {
        organizationId: 'org-1',
        plan: 'pro',
        status: 'canceled',
        overrides: { maxSchedules: 99 },
        expiresAt: null,
      },
      now,
    );
    expect(canceled).toMatchObject({
      plan: 'free',
      configuredPlan: 'pro',
      status: 'canceled',
      overrides: null,
      limits: WORKSPACE_PLAN_LIMITS.free,
    });
  });

  it('computes exact minimum firing intervals for 5-field cron expressions including wrap-around boundaries', () => {
    expect(QuotaPlansPolicy.computeMinCronIntervalSec('* * * * *')).toBe(60);
    expect(QuotaPlansPolicy.computeMinCronIntervalSec('*/5 * * * *')).toBe(300);
    expect(QuotaPlansPolicy.computeMinCronIntervalSec('*/10 * * * *')).toBe(600);
    expect(QuotaPlansPolicy.computeMinCronIntervalSec('*/30 * * * *')).toBe(1800);
    expect(QuotaPlansPolicy.computeMinCronIntervalSec('0 * * * *')).toBe(3600);
    // Wraps across hour boundary: :45 -> next hour :00 = 15m = 900s
    expect(QuotaPlansPolicy.computeMinCronIntervalSec('0,45 * * * *')).toBe(900);
    // Wraps across midnight: 23:55 -> 00:05 = 10m = 600s
    expect(QuotaPlansPolicy.computeMinCronIntervalSec('5,55 0,23 * * *')).toBe(600);
    expect(QuotaPlansPolicy.computeMinCronIntervalSec('0 9 * * *')).toBe(86_400);
    expect(QuotaPlansPolicy.computeMinCronIntervalSec('0 9 * * 1-5')).toBe(86_400);
    expect(QuotaPlansPolicy.computeMinCronIntervalSec('0 9 * * 1')).toBe(7 * 86_400);
    expect(QuotaPlansPolicy.computeMinCronIntervalSec('0 0 29 2 *')).toBe(1461 * 86_400);
    expect(() => QuotaPlansPolicy.computeMinCronIntervalSec('* * *')).toThrow();
    expect(() => QuotaPlansPolicy.computeMinCronIntervalSec('0 0 31 2 *')).toThrow();
  });

  it('accounts for IANA DST spring-forward and fall-back transitions using the shared CronExpressionEngine', () => {
    // Non-DST timezones cache zero transitions and retain exact wall-clock spacing
    expect(CronExpressionEngine.getDstTransitions('UTC')).toEqual([]);
    expect(CronExpressionEngine.getDstTransitions('Asia/Shanghai')).toEqual([]);
    expect(QuotaPlansPolicy.computeMinCronIntervalSec('0,45 1,3 * * *', 'UTC')).toBe(2700);
    expect(QuotaPlansPolicy.computeMinCronIntervalSec('0,45 1,3 * * *', 'Asia/Shanghai')).toBe(2700);
    expect(QuotaPlansPolicy.computeMinCronIntervalSec('0,50 1 * * *', 'Asia/Shanghai')).toBe(3000);

    // America/New_York has 2 transitions/year across 2024..2032 = 18 transitions
    expect(CronExpressionEngine.getDstTransitions('America/New_York').length).toBe(18);

    // Spring-forward: 01:45 EST -> 03:00 EDT is only 15 minutes (900s < Free 1800s)
    expect(QuotaPlansPolicy.computeMinCronIntervalSec('0,45 1,3 * * *', 'America/New_York')).toBe(900);

    // Fall-back: 01:50 EDT -> 01:00 EST is only 10 minutes (600s < Free 1800s)
    expect(QuotaPlansPolicy.computeMinCronIntervalSec('0,50 1 * * *', 'America/New_York')).toBe(600);
    // Fall-back: 01:55 EDT -> 01:20 EST is 25 minutes (1500s < Free 1800s), despite 35m wall-clock gap
    expect(QuotaPlansPolicy.computeMinCronIntervalSec('20,55 1 * * *', 'America/New_York')).toBe(1500);

    // Legitimate non-bypass schedules in America/New_York remain >= 1800s
    expect(QuotaPlansPolicy.computeMinCronIntervalSec('0 1 * * *', 'America/New_York')).toBe(3600);
    expect(QuotaPlansPolicy.computeMinCronIntervalSec('0 * * * *', 'America/New_York')).toBe(3600);
    // Daily 09:00 across spring-forward day is 23h (82800s), well above 1800s
    expect(QuotaPlansPolicy.computeMinCronIntervalSec('0 9 * * *', 'America/New_York')).toBe(82_800);
  });

  it('localizes WorkspaceQuotaException HTTP 402 responses via GlobalHttpExceptionFilter for en and zh-CN', () => {
    const filter = new GlobalHttpExceptionFilter();
    const exc = new WorkspaceQuotaException({
      resource: 'members',
      plan: 'free',
      used: 3,
      limit: 3,
      required: 4,
    });

    const enHost = createHttpHost({ 'x-bubai-locale': 'en' });
    filter.catch(exc, enHost.host);
    expect(enHost.getResult()).toMatchObject({
      statusCode: 402,
      body: {
        statusCode: 402,
        code: 'WORKSPACE_QUOTA_EXCEEDED',
        resource: 'members',
        plan: 'free',
        used: 3,
        limit: 3,
        required: 4,
      },
    });
    expect((enHost.getResult().body as { message: string }).message).toContain('3/3');

    const zhHost = createHttpHost({ 'x-bubai-locale': 'zh-CN' });
    filter.catch(exc, zhHost.host);
    expect(zhHost.getResult()).toMatchObject({
      statusCode: 402,
      body: {
        statusCode: 402,
        code: 'WORKSPACE_QUOTA_EXCEEDED',
        resource: 'members',
        plan: 'free',
        used: 3,
        limit: 3,
        required: 4,
      },
    });
    expect((zhHost.getResult().body as { message: string }).message).toContain('成员席位');
  });
});
