import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { ChatPrismaClient } from '@bubai/db';
import { WorkspaceAccessPolicy } from '../../../auth/workspace-access.policy.js';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../../common/constants/patterns.js';
import type { WorkspaceAccessVerification } from '../../../common/decorators/current-user.decorator.js';
import type { ChannelRow, MessageRow } from '../../../common/events/domain-events.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import { AgentDispatcherService } from '../adapters/agent-dispatcher.service.js';
import { BotGatewayAdapter } from '../adapters/bot-gateway.adapter.js';
import type { ThreadExportResult } from '../adapters/bot-gateway-thread-export.adapter.js';
import { AgentRuntimePolicy } from '../policies/agent-runtime.policy.js';

export interface ExportMessageRawThreadParams {
  messageId: string;
  actor: string | null;
  viewerUserId: string;
  orgId: string | null;
  verifiedWorkspace?: WorkspaceAccessVerification;
}

@Injectable()
export class MessageThreadExportService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly workspaceAccess: WorkspaceAccessPolicy,
    private readonly dispatcher: AgentDispatcherService,
    private readonly runtimePolicy: AgentRuntimePolicy,
    private readonly botGatewayAdapter: BotGatewayAdapter,
  ) {}

  async exportRawThread(params: ExportMessageRawThreadParams): Promise<ThreadExportResult> {
    const { messageId, actor, viewerUserId, orgId, verifiedWorkspace } = params;
    if (!UUID_REGEX.test(messageId)) {
      throw new NotFoundException({
        code: 'MESSAGE_NOT_FOUND',
        message: 'Message not found',
      });
    }

    const found = await this.prisma.message.findFirst({
      where: { id: messageId, deletedAt: null },
      include: { channel: true },
    });
    if (!found) {
      throw new NotFoundException({
        code: 'MESSAGE_NOT_FOUND',
        message: 'Message not found',
      });
    }

    const channelRow = found.channel as unknown as ChannelRow;
    if (!this.channelAccess.channelBelongsToOrg(channelRow, orgId)) {
      throw new NotFoundException({
        code: 'MESSAGE_NOT_FOUND',
        message: 'Message not found',
      });
    }

    const verifiedOrgId =
      verifiedWorkspace && verifiedWorkspace.userId === viewerUserId
        ? verifiedWorkspace.orgId
        : undefined;
    const canRead = await this.channelAccess.canReadChannel(
      channelRow,
      viewerUserId,
      verifiedOrgId ? { verifiedOrgId } : undefined,
    );
    if (!canRead) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'Forbidden',
      });
    }

    const msg = found as unknown as MessageRow;
    if (!msg.senderAgentId) {
      throw new BadRequestException({
        code: 'NOT_AGENT_MESSAGE',
        message: 'Only agent messages support raw thread export',
      });
    }

    const effectiveOrgId = orgId ?? channelRow.organizationId ?? null;
    if (effectiveOrgId && !(await this.workspaceAccess.isOrgMember(msg.senderAgentId, effectiveOrgId))) {
      throw new NotFoundException({
        code: 'AGENT_NOT_FOUND',
        message: 'Agent not found',
      });
    }

    const agent = await this.dispatcher.getAgent(msg.senderAgentId);
    if (!agent) {
      throw new NotFoundException({
        code: 'AGENT_NOT_FOUND',
        message: 'Agent not found',
      });
    }
    if (effectiveOrgId && agent.organizationId && agent.organizationId !== effectiveOrgId) {
      throw new NotFoundException({
        code: 'AGENT_NOT_FOUND',
        message: 'Agent not found',
      });
    }

    const canManage = verifiedWorkspace
      ? await this.runtimePolicy.canManageAgent(agent, actor, viewerUserId, orgId, {
          verifiedOrgId: verifiedWorkspace.orgId,
          verifiedOrgRole: verifiedWorkspace.role,
        })
      : await this.runtimePolicy.canManageAgent(agent, actor, viewerUserId, orgId);
    if (!canManage) {
      throw new ForbiddenException({
        code: 'THREAD_EXPORT_FORBIDDEN',
        message: 'Only the agent owner or workspace admin can export raw agent threads',
      });
    }

    const adapterMeta =
      msg.adapterMeta && typeof msg.adapterMeta === 'object' && !Array.isArray(msg.adapterMeta)
        ? (msg.adapterMeta as Record<string, unknown>)
        : null;
    const metaCliId =
      typeof adapterMeta?.cliId === 'string' && adapterMeta.cliId.trim()
        ? adapterMeta.cliId.trim()
        : undefined;
    const metaSessionId =
      typeof adapterMeta?.sessionId === 'string' && adapterMeta.sessionId.trim()
        ? adapterMeta.sessionId.trim()
        : undefined;
    const cliId = metaCliId || agent.cliId || undefined;

    return await this.botGatewayAdapter.requestThreadExport({
      agentId: agent.id,
      externalId: agent.externalId,
      cliId,
      sessionId: metaSessionId,
      channelId: channelRow.id,
      threadId: msg.threadId ?? undefined,
      messageId: msg.id,
    });
  }
}
