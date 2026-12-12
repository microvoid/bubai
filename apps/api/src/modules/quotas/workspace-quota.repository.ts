import { Inject, Injectable } from '@nestjs/common';
import { Prisma, type ChatPrismaClient } from '@bubai/db';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import { QuotaPlansPolicy } from './quota-plans.policy.js';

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
}
