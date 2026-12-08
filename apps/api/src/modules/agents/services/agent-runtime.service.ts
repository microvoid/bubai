import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  applyAgentRuntimePatch,
  type AgentRuntimeConfig,
} from '@bubx/bot-adapters/runtimes/cli/schema';
import { Prisma, type ChatPrismaClient } from '@bubai/db';
import { WorkspaceAccessPolicy } from '../../../auth/workspace-access.policy.js';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import { PresenceChangedEvent } from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import { AgentDispatcherService } from '../adapters/agent-dispatcher.service.js';
import type { UpdateAgentRuntimeDto } from '../dto/agent.dto.js';
import { AgentRuntimePolicy } from '../policies/agent-runtime.policy.js';
import { AgentsService } from './agents.service.js';

@Injectable()
export class AgentRuntimeService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly workspaceAccess: WorkspaceAccessPolicy,
    private readonly dispatcher: AgentDispatcherService,
    private readonly runtimePolicy: AgentRuntimePolicy,
    private readonly agentsService: AgentsService,
    private readonly events: EventEmitter2,
  ) {}

  async updateAgentRuntime(
    agentId: string,
    actor: string | null,
    viewerUserId: string,
    organizationId: string | null,
    body: UpdateAgentRuntimeDto,
  ) {
    if (!(await this.workspaceAccess.hasWorkspaceAccess(viewerUserId, organizationId))) {
      throw new ForbiddenException('Forbidden');
    }
    if (organizationId && !(await this.workspaceAccess.isOrgMember(agentId, organizationId))) {
      throw new NotFoundException('Agent not found');
    }
    const resolvedAgent = await this.dispatcher.getAgent(agentId);
    if (!resolvedAgent) {
      throw new NotFoundException('Agent not found');
    }

    const allowed =
      typeof this.runtimePolicy.canManageAgent === 'function'
        ? await this.runtimePolicy.canManageAgent(
            resolvedAgent,
            actor,
            viewerUserId,
            organizationId,
          )
        : await this.runtimePolicy.canManageRuntime(
            resolvedAgent,
            actor,
            viewerUserId,
            organizationId,
          );
    if (!allowed) {
      throw new ForbiddenException({
        code: 'AGENT_MANAGE_FORBIDDEN',
        message: 'Only the agent owner or workspace admin can update runtime settings',
      });
    }

    if (Object.keys(body).length === 0) {
      throw new BadRequestException('At least one runtime field must be provided');
    }

    try {
      applyAgentRuntimePatch(resolvedAgent.cliId, resolvedAgent.runtime, body);
    } catch (err) {
      throw new BadRequestException(
        err instanceof Error ? err.message : 'Invalid runtime configuration',
      );
    }

    const nextRuntime = await this.dispatcher.gateway.requestRuntimeUpdate({
      agentId,
      externalId: resolvedAgent.externalId,
      runtime: body,
    });
    await this.saveRuntimeConfig(agentId, nextRuntime);
    this.events.emit(EventNames.PresenceChanged, new PresenceChangedEvent(organizationId));

    const detail = await this.agentsService.buildAgentDetail(
      agentId,
      viewerUserId,
      organizationId,
      actor,
    );
    if (!detail) {
      throw new NotFoundException('Agent not found');
    }
    return { agent: detail };
  }

  private async saveRuntimeConfig(agentId: string, runtimeConfig: AgentRuntimeConfig): Promise<void> {
    const now = new Date();
    const json = JSON.stringify(runtimeConfig);
    await this.prisma.$executeRaw(Prisma.sql`
      UPDATE agent_profiles
      SET runtime_config = ${json}::jsonb, updated_at = ${now}
      WHERE agent_id = ${agentId}
    `);
  }
}
