import { Inject, Injectable } from '@nestjs/common';
import type { ChatPrismaClient } from '@bubai/db';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import type { ResolvedAgent } from '../adapters/agent-adapter.interface.js';

@Injectable()
export class AgentRuntimePolicy {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly config: AppConfigService,
  ) {}

  async canManageAgent(
    agent: Pick<ResolvedAgent, 'ownerUserId' | 'organizationId'>,
    actorUserId: string | null | undefined,
    viewerUserId?: string,
    organizationId?: string | null,
    opts?: { verifiedOrgId?: string | null; verifiedOrgRole?: string | null },
  ): Promise<boolean> {
    if (agent.organizationId && organizationId && agent.organizationId !== organizationId) {
      return false;
    }
    if (!actorUserId) {
      if (this.config.authRequired) return false;
      return !agent.ownerUserId || (Boolean(viewerUserId) && agent.ownerUserId === viewerUserId);
    }
    if (agent.ownerUserId && agent.ownerUserId === actorUserId) {
      return true;
    }
    const effectiveOrgId = agent.organizationId || organizationId;
    const hasVerifiedOrgRole =
      opts?.verifiedOrgRole !== undefined &&
      Boolean(effectiveOrgId) &&
      opts.verifiedOrgId === effectiveOrgId;
    if (
      hasVerifiedOrgRole &&
      (opts.verifiedOrgRole === 'owner' || opts.verifiedOrgRole === 'admin')
    ) {
      return true;
    }
    const caller = await this.prisma.user.findUnique({
      where: { id: actorUserId },
      select: { role: true },
    });
    if (caller?.role === 'admin') {
      return true;
    }
    if (hasVerifiedOrgRole) {
      return false;
    }
    if (effectiveOrgId) {
      const membership = await this.prisma.member.findFirst({
        where: {
          organizationId: effectiveOrgId,
          userId: actorUserId,
          role: { in: ['owner', 'admin'] },
        },
        select: { id: true },
      });
      if (membership) return true;
    }
    return false;
  }

  async canManageRuntime(
    agent: Pick<ResolvedAgent, 'ownerUserId' | 'organizationId'>,
    actorUserId: string | null | undefined,
    viewerUserId?: string,
    organizationId?: string | null,
  ): Promise<boolean> {
    return this.canManageAgent(agent, actorUserId, viewerUserId, organizationId);
  }
}
