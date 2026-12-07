import { Inject, Injectable } from '@nestjs/common';
import type { ChatPrismaClient } from '@buzz-botmux/db';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import type { ResolvedAgent } from '../adapters/agent-adapter.interface.js';

@Injectable()
export class AgentRuntimePolicy {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly config: AppConfigService,
  ) {}

  async canManageRuntime(
    agent: Pick<ResolvedAgent, 'ownerUserId' | 'organizationId'>,
    actorUserId: string | null | undefined,
    viewerUserId?: string,
    organizationId?: string | null,
  ): Promise<boolean> {
    if (!actorUserId) {
      if (this.config.authRequired) return false;
      return !agent.ownerUserId || (Boolean(viewerUserId) && agent.ownerUserId === viewerUserId);
    }
    if (agent.ownerUserId && agent.ownerUserId === actorUserId) {
      return true;
    }
    const caller = await this.prisma.user.findUnique({
      where: { id: actorUserId },
      select: { role: true },
    });
    if (caller?.role === 'admin') {
      return true;
    }
    const effectiveOrgId = organizationId || agent.organizationId;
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
}
