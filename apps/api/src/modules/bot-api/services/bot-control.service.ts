import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { BotAuthResult } from '../../../auth/auth.service.js';
import { WorkspaceAccessPolicy } from '../../../auth/workspace-access.policy.js';
import { UUID_REGEX } from '../../../common/constants/patterns.js';
import { PresenceChangedEvent } from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import type { AgentRegistrationInput } from '../../agents/adapters/agent-adapter.interface.js';
import { AgentDispatcherService } from '../../agents/adapters/agent-dispatcher.service.js';
import { BotGatewayAdapter } from '../../agents/adapters/bot-gateway.adapter.js';
import { ToolPermissionTurnsService } from '../../agents/services/tool-permission-turns.service.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import type {
  BotCreateAskDto,
  BotHeartbeatDto,
  BotPermissionAskDto,
} from '../dto/bot-api.dto.js';

@Injectable()
export class BotControlService {
  constructor(
    private readonly workspaceAccess: WorkspaceAccessPolicy,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly dispatcher: AgentDispatcherService,
    private readonly gatewayAdapter: BotGatewayAdapter,
    private readonly toolPermissions: ToolPermissionTurnsService,
    private readonly events: EventEmitter2,
  ) {}

  async registerAgents(botAuth: BotAuthResult, body: Record<string, unknown>) {
    const typed = body as {
      agents?: AgentRegistrationInput[];
      agent?: AgentRegistrationInput;
    } & Partial<AgentRegistrationInput>;
    const list: AgentRegistrationInput[] = Array.isArray(typed.agents)
      ? typed.agents
      : typed.agent
        ? [typed.agent]
        : typed.agentId
          ? [typed as AgentRegistrationInput]
          : [];
    if (list.length === 0) {
      throw new BadRequestException('agents[] or agentId is required');
    }

    const isServerKey = botAuth.method !== 'bot-key';
    const filtered =
      !isServerKey && botAuth.botUserId
        ? list.filter((a) => a.agentId === botAuth.botUserId)
        : list;

    await this.dispatcher.upsertAgents(
      filtered.map((a) => ({
        ...a,
        adapterType: a.adapterType ?? (a.webhookUrl ? 'webhook' : 'gateway'),
      })),
    );
    this.events.emit(EventNames.PresenceChanged, new PresenceChangedEvent());
    return { ok: true, registered: filtered.map((a) => a.agentId) };
  }

  async recordHeartbeat(botAuth: BotAuthResult, body: BotHeartbeatDto) {
    const agentId = body?.agentId?.trim() || botAuth.botUserId;
    if (!agentId) {
      throw new BadRequestException('agentId is required');
    }
    if (botAuth.method === 'bot-key' && botAuth.botUserId && agentId !== botAuth.botUserId) {
      throw new ForbiddenException('Forbidden');
    }

    await this.dispatcher.recordHeartbeat(agentId, {
      status: body?.status,
      capabilities: body?.capabilities,
      ttlMs: body?.ttlMs,
    });
    this.events.emit(EventNames.PresenceChanged, new PresenceChangedEvent());
    return { ok: true, agentId, status: body?.status ?? 'online' };
  }

  async createPermissionAsk(
    botAuth: BotAuthResult,
    messageId: string,
    body: BotPermissionAskDto,
  ) {
    if (botAuth.method === 'local-dev') {
      throw new UnauthorizedException('Unauthorized');
    }
    if (
      !UUID_REGEX.test(messageId) ||
      !body?.askId ||
      !UUID_REGEX.test(body.askId) ||
      typeof body.question !== 'string' ||
      !body.question.trim() ||
      body.question.length > 32_768 ||
      typeof body.expiresAt !== 'number' ||
      !Number.isSafeInteger(body.expiresAt) ||
      body.expiresAt <= Date.now()
    ) {
      throw new BadRequestException('Invalid permission request');
    }

    const [turn] = await this.toolPermissions.findRunningPermissionTurns([messageId]);
    if (!turn) throw new NotFoundException('Active turn not found');
    if (
      botAuth.method === 'bot-key' &&
      (botAuth.botUserId !== turn.agentId ||
        !(await this.channelAccess.isBotChannelMember(turn.channelId, turn.agentId)))
    ) {
      throw new ForbiddenException('Forbidden');
    }
    if (
      !turn.ownerId ||
      !turn.organizationId ||
      !(await this.workspaceAccess.isOrgMember(turn.ownerId, turn.organizationId)) ||
      !(await this.toolPermissions.findRunningPermissionTurns([messageId], turn.ownerId, turn.organizationId))
        .length
    ) {
      throw new ForbiddenException('The local agent owner must have access to this conversation');
    }
    if (!this.gatewayAdapter.isAgentOnline(turn.agentId)) {
      throw new ConflictException('Agent disconnected');
    }
    if (this.gatewayAdapter.hasNativeAsk(body.askId)) {
      throw new ConflictException('Ask already exists');
    }
    const ask = await this.gatewayAdapter.createNativeAsk(
      {
        askId: body.askId,
        sessionId: messageId,
        larkAppId: turn.agentId,
        botName: turn.title?.title,
        permissionOwnerId: turn.ownerId,
        channelId: turn.channelId,
        threadId: turn.threadId ?? undefined,
        questions: [
          {
            question: body.question,
            options: [
              { key: 'reject', label: '拒绝' },
              { key: 'allow_once', label: '仅允许这一次' },
            ],
          },
        ],
      },
      body.expiresAt,
    );
    return { ask };
  }

  async createAsk(botAuth: BotAuthResult, body: BotCreateAskDto) {
    const agentId = body?.agentId?.trim() || botAuth.botUserId;
    if (!agentId) {
      throw new BadRequestException('agentId is required');
    }
    if (botAuth.method === 'bot-key' && agentId !== botAuth.botUserId) {
      throw new ForbiddenException('Forbidden');
    }
    if (
      body?.expiresAt !== undefined &&
      (!Number.isSafeInteger(body.expiresAt) || body.expiresAt <= Date.now())
    ) {
      throw new BadRequestException('Invalid ask expiry');
    }
    if (body?.askId && this.gatewayAdapter.hasPermissionAsk(body.askId)) {
      throw new ConflictException('Ask already exists');
    }

    const ask = await this.gatewayAdapter.createNativeAsk(
      {
        askId: body?.askId,
        larkAppId: agentId,
        botName: body?.botName,
        sessionId: body?.sessionId,
        title: body?.title,
        prompt: body?.prompt,
        questions: body?.questions,
      },
      body?.expiresAt,
    );
    return { ok: true, ask };
  }
}
