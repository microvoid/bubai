import { Inject, Injectable } from '@nestjs/common';
import {
  buildBucketId,
  DEFAULT_STALE_RESERVATION_TTL_MS,
  isReservationStale,
  resolveWindowBounds,
} from '@bubai/auth';
import { Prisma, type ChatPrismaClient } from '@bubai/db';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import { QuotaPlansPolicy } from './quota-plans.policy.js';

export interface WorkspaceLlmWindowUsage {
  usedTokens: number;
  reservedTokens: number;
  limitTokens: number;
  resetAt: string;
  requestCount: number;
}

@Injectable()
export class WorkspaceQuotaRepository {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly policy: QuotaPlansPolicy,
  ) {}

  async countFreeWorkspacesOwnedBy(userId: string): Promise<number> {
    const ownedMemberships = await this.prisma.member.findMany({
      where: { userId },
      select: { organizationId: true, role: true },
    });
    const ownedOrgIds = [
      ...new Set(
        ownedMemberships
          .filter((m) =>
            m.role
              .split(',')
              .map((r) => r.trim().toLowerCase())
              .includes('owner'),
          )
          .map((m) => m.organizationId),
      ),
    ];
    if (ownedOrgIds.length === 0) return 0;

    const planRows = await this.prisma.workspacePlan.findMany({
      where: { organizationId: { in: ownedOrgIds } },
    });
    const planByOrg = new Map(planRows.map((row) => [row.organizationId, row]));
    const now = new Date();
    let freeCount = 0;
    for (const orgId of ownedOrgIds) {
      const effective = this.policy.resolveEffectivePlan(planByOrg.get(orgId), now);
      if (effective.plan === 'free') freeCount += 1;
    }
    return freeCount;
  }

  countHumanMembers(organizationId: string): Promise<number> {
    return this.prisma.member.count({
      where: { organizationId, user: { kind: 'HUMAN' } },
    });
  }

  countPendingInvitations(organizationId: string, now: Date): Promise<number> {
    return this.prisma.invitation.count({
      where: { organizationId, status: 'pending', expiresAt: { gt: now } },
    });
  }

  countActiveAgents(organizationId: string): Promise<number> {
    return this.prisma.agentProfile.count({
      where: { organizationId, archived: false },
    });
  }

  async countMembers(organizationId: string): Promise<number> {
    const [humanMembers, activeAgents] = await Promise.all([
      this.countHumanMembers(organizationId),
      this.countActiveAgents(organizationId),
    ]);
    return humanMembers + activeAgents;
  }

  countEnabledSchedules(organizationId: string): Promise<number> {
    return this.prisma.agentSchedule.count({
      where: { organizationId, enabled: true },
    });
  }

  async sumStorageBytes(organizationId: string): Promise<number> {
    const rows = await this.prisma.$queryRaw<Array<{ total: string | number | bigint | null }>>(
      Prisma.sql`SELECT COALESCE(SUM(COALESCE(size, 0)), 0)::text AS total FROM uploads WHERE organization_id = ${organizationId}`,
    );
    const total = Number(rows[0]?.total ?? 0);
    return Number.isFinite(total) && total > 0 ? total : 0;
  }

  static emptyLlmUsage(
    limits: { maxLlmTokensPerHour: number; maxLlmTokensPerMonth: number },
    now = new Date(),
  ): { llmHourly: WorkspaceLlmWindowUsage; llmMonthly: WorkspaceLlmWindowUsage } {
    const hourBounds = resolveWindowBounds('utc_hour', now);
    const monthBounds = resolveWindowBounds('utc_month', now);
    return {
      llmHourly: {
        usedTokens: 0,
        reservedTokens: 0,
        limitTokens: limits.maxLlmTokensPerHour,
        resetAt: hourBounds.resetAt.toISOString(),
        requestCount: 0,
      },
      llmMonthly: {
        usedTokens: 0,
        reservedTokens: 0,
        limitTokens: limits.maxLlmTokensPerMonth,
        resetAt: monthBounds.resetAt.toISOString(),
        requestCount: 0,
      },
    };
  }

  async getLlmWindowUsage(
    organizationId: string,
    limits: { maxLlmTokensPerHour: number; maxLlmTokensPerMonth: number },
    now = new Date(),
  ): Promise<{ llmHourly: WorkspaceLlmWindowUsage; llmMonthly: WorkspaceLlmWindowUsage }> {
    const hourBounds = resolveWindowBounds('utc_hour', now);
    const monthBounds = resolveWindowBounds('utc_month', now);
    const hourId = buildBucketId(organizationId, 'hour', hourBounds.windowStart);
    const monthId = buildBucketId(organizationId, 'month', monthBounds.windowStart);

    const rows = await this.prisma.llmUsageBucket.findMany({
      where: { id: { in: [hourId, monthId] } },
      select: {
        id: true,
        totalTokens: true,
        reservedTokens: true,
        requestCount: true,
        reservedAt: true,
      },
    });
    const byId = new Map(rows.map((row) => [row.id, row]));

    const buildWindow = (
      id: string,
      limitTokens: number,
      resetAt: Date,
    ): WorkspaceLlmWindowUsage => {
      const row = byId.get(id);
      const rawReserved = row ? Number(row.reservedTokens) : 0;
      const effectiveReserved =
        row && isReservationStale(row.reservedAt, now, DEFAULT_STALE_RESERVATION_TTL_MS)
          ? 0
          : rawReserved;
      return {
        usedTokens: row ? Number(row.totalTokens) : 0,
        reservedTokens: effectiveReserved,
        limitTokens,
        resetAt: resetAt.toISOString(),
        requestCount: row ? Number(row.requestCount) : 0,
      };
    };

    return {
      llmHourly: buildWindow(hourId, limits.maxLlmTokensPerHour, hourBounds.resetAt),
      llmMonthly: buildWindow(monthId, limits.maxLlmTokensPerMonth, monthBounds.resetAt),
    };
  }
}
