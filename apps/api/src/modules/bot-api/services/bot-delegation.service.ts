import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type { ChatPrismaClient, MessageAttachment } from '@bubai/db';
import {
  REMOTE_DELEGATE_CAPABILITY,
  type DelegateVisibility,
} from '@bubx/bot-adapters/runtimes/cli/schema';
import type { BotAuthResult } from '../../../auth/auth.service.js';
import { PRISMA_CLIENT, UPLOAD_STORAGE } from '../../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../../common/constants/patterns.js';
import type { ChannelRow } from '../../../common/events/domain-events.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import type { UploadStorage } from '../../../storage/upload-storage.interface.js';
import { AgentDispatcherService } from '../../agents/adapters/agent-dispatcher.service.js';
import type { ResolvedAgent } from '../../agents/adapters/agent-adapter.interface.js';
import type { BotDelegationRecord } from '../../agents/adapters/bot-gateway-delegation.adapter.js';
import { BotGatewayAdapter } from '../../agents/adapters/bot-gateway.adapter.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import { UploadsService, type UploadedFileInput } from '../../uploads/services/uploads.service.js';

export const MAX_DELEGATE_DEPTH = 3;

export interface BotDelegatableAgentDto {
  agentId: string;
  externalId?: string | null;
  name: string;
  cliId?: string | null;
  adapterType: string;
  online: boolean;
  capabilities: string[];
  supportsRemoteDelegate: boolean;
  workingDir?: string | null;
  description?: string | null;
}

export interface BotDelegationCreateDto {
  botId?: string;
  targetAgentRef: string;
  channelId?: string;
  threadId?: string;
  parentTurnId?: string;
  prompt: string;
  title?: string;
  sessionKey?: string;
  depth?: number;
  visibility?: DelegateVisibility;
  model?: string;
  reasoningEffort?: string;
  timeoutMs?: number;
}

interface CallerBotContext {
  botId: string;
  botName: string;
  organizationId: string | null;
  ownerUserId: string | null;
  channelRow: ChannelRow | null;
}

@Injectable()
export class BotDelegationService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly dispatcher: AgentDispatcherService,
    private readonly gatewayAdapter: BotGatewayAdapter,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly uploadsService: UploadsService,
    @Inject(UPLOAD_STORAGE) private readonly storage: UploadStorage,
    @Optional() private readonly config?: AppConfigService,
  ) {}

  private resolveBotId(botAuth: BotAuthResult, explicitBotId?: string): string {
    const requested = explicitBotId?.trim() || '';
    if (botAuth.method === 'bot-key') {
      const bound = botAuth.botUserId?.trim() || '';
      if (!bound) throw new ForbiddenException('Bot credential is missing agent identity');
      if (requested && requested !== bound) {
        throw new ForbiddenException('Bot credential is not authorized for this agent');
      }
      return bound;
    }
    const resolved = requested || botAuth.botUserId?.trim() || '';
    if (!resolved) throw new BadRequestException('botId is required');
    return resolved;
  }

  private async resolveCallerContext(
    botAuth: BotAuthResult,
    params: { botId?: string; channelId?: string },
  ): Promise<CallerBotContext> {
    const botId = this.resolveBotId(botAuth, params.botId);
    const profile = await this.prisma.agentProfile.findUnique({
      where: { agentId: botId },
      select: {
        agentId: true,
        organizationId: true,
        ownerUserId: true,
        displayName: true,
        defaultName: true,
        archived: true,
      },
    });
    if (!profile || profile.archived) {
      throw new ForbiddenException('Caller agent is unavailable');
    }
    const organizationId = profile.organizationId ?? null;
    if (this.config?.authRequired && !organizationId) {
      throw new ForbiddenException('Caller agent has no organization scope');
    }

    let channelRow: ChannelRow | null = null;
    const channelId = params.channelId?.trim() || '';
    if (channelId) {
      if (!UUID_REGEX.test(channelId)) {
        throw new BadRequestException('Invalid channelId');
      }
      channelRow = (await this.prisma.channel.findUnique({
        where: { id: channelId },
      })) as ChannelRow | null;
      if (!channelRow || channelRow.archived) {
        throw new NotFoundException('Channel not found');
      }
      if ((channelRow.organizationId ?? null) !== organizationId) {
        throw new ForbiddenException('Channel belongs to a different organization');
      }
      const needsMembership =
        this.channelAccess.requiresAgentMembership(channelRow) || botAuth.method === 'bot-key';
      if (needsMembership && !(await this.channelAccess.isBotChannelMember(channelId, botId))) {
        throw new ForbiddenException('Caller agent is not a member of this channel');
      }
    }

    return {
      botId,
      botName: profile.displayName?.trim() || profile.defaultName?.trim() || botId,
      organizationId,
      ownerUserId: profile.ownerUserId ?? null,
      channelRow,
    };
  }

  private async resolveEligibleTargets(caller: CallerBotContext): Promise<ResolvedAgent[]> {
    const workspaceAgents = await this.dispatcher.listAgents(caller.organizationId, {
      light: true,
    });
    let channelAgentIds = new Set<string>();
    if (caller.channelRow) {
      const members = await this.prisma.channelMember.findMany({
        where: { channelId: caller.channelRow.id, agentId: { not: null } },
        select: { agentId: true },
      });
      channelAgentIds = new Set(
        members.map((m) => m.agentId).filter((id): id is string => Boolean(id)),
      );
    }

    const allowUnscopedLocal = !this.config?.authRequired && !caller.organizationId;
    return workspaceAgents.filter((agent) => {
      if (agent.archived || agent.id === caller.botId) return false;
      if ((agent.organizationId ?? null) !== caller.organizationId) return false;
      if (allowUnscopedLocal) return true;
      const inSameChannel = Boolean(caller.channelRow && channelAgentIds.has(agent.id));
      const sameOwner = Boolean(caller.ownerUserId && agent.ownerUserId === caller.ownerUserId);
      return inSameChannel || sameOwner;
    });
  }

  private toDelegatableAgent(agent: ResolvedAgent): BotDelegatableAgentDto {
    const caps = Array.isArray(agent.capabilities) ? agent.capabilities : [];
    return {
      agentId: agent.id,
      ...(agent.externalId ? { externalId: agent.externalId } : {}),
      name: agent.name,
      ...(agent.cliId ? { cliId: agent.cliId } : {}),
      adapterType: agent.adapterType,
      online: Boolean(agent.online),
      capabilities: caps,
      supportsRemoteDelegate:
        agent.adapterType === 'gateway' &&
        Boolean(agent.online) &&
        caps.includes(REMOTE_DELEGATE_CAPABILITY),
      ...(agent.workingDir ? { workingDir: agent.workingDir } : {}),
      ...(agent.description ? { description: agent.description } : {}),
    };
  }

  async listDelegatableAgents(
    botAuth: BotAuthResult,
    params?: { botId?: string; channelId?: string },
  ): Promise<{ ok: true; agents: BotDelegatableAgentDto[] }> {
    const caller = await this.resolveCallerContext(botAuth, params ?? {});
    const eligible = await this.resolveEligibleTargets(caller);
    return {
      ok: true,
      agents: eligible.map((agent) => this.toDelegatableAgent(agent)),
    };
  }

  async createDelegation(
    botAuth: BotAuthResult,
    input: BotDelegationCreateDto,
  ): Promise<{ ok: true; delegation: BotDelegationRecord }> {
    const targetRef = typeof input.targetAgentRef === 'string' ? input.targetAgentRef.trim() : '';
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    if (!targetRef) throw new BadRequestException('targetAgentRef is required');
    if (!prompt) throw new BadRequestException('prompt is required');

    const depth =
      typeof input.depth === 'number' && Number.isFinite(input.depth)
        ? Math.max(0, Math.floor(input.depth))
        : 0;
    if (depth >= MAX_DELEGATE_DEPTH) {
      throw new BadRequestException(
        `Delegate recursion depth limit exceeded (max ${MAX_DELEGATE_DEPTH})`,
      );
    }

    const caller = await this.resolveCallerContext(botAuth, {
      botId: input.botId,
      channelId: input.channelId,
    });

    if (
      targetRef === caller.botId ||
      targetRef.toLowerCase() === caller.botName.toLowerCase()
    ) {
      throw new BadRequestException(`Cannot delegate to yourself ("${caller.botName}")`);
    }

    const eligible = await this.resolveEligibleTargets(caller);
    const refLower = targetRef.toLowerCase();
    const exactMatches = eligible.filter(
      (a) => a.id === targetRef || a.externalId === targetRef || a.name === targetRef,
    );
    const matches = exactMatches.length
      ? exactMatches
      : eligible.filter((a) => a.name.toLowerCase() === refLower);

    if (matches.length === 0) {
      throw new NotFoundException(
        `Remote agent "${targetRef}" not found or not authorized in this workspace/channel`,
      );
    }
    if (matches.length > 1) {
      throw new BadRequestException(
        `Ambiguous remote agent "${targetRef}". Specify its agentId or externalId.`,
      );
    }

    const target = matches[0]!;
    if (target.adapterType !== 'gateway') {
      throw new BadRequestException(
        `Target agent "${target.name}" (${target.adapterType}) does not yet support cross-device delegation`,
      );
    }

    const visibility: DelegateVisibility =
      input.visibility === 'thread' ? 'thread' : 'progress-only';
    const title =
      typeof input.title === 'string' && input.title.trim()
        ? input.title.trim().slice(0, 120)
        : undefined;
    const sessionKey =
      typeof input.sessionKey === 'string' && input.sessionKey.trim()
        ? input.sessionKey.trim().slice(0, 160)
        : undefined;
    const model =
      typeof input.model === 'string' && input.model.trim()
        ? input.model.trim().slice(0, 120)
        : undefined;
    const reasoningEffort =
      typeof input.reasoningEffort === 'string' && input.reasoningEffort.trim()
        ? input.reasoningEffort.trim().slice(0, 40)
        : undefined;
    const parentTurnId =
      typeof input.parentTurnId === 'string' && input.parentTurnId.trim()
        ? input.parentTurnId.trim()
        : undefined;
    const threadId =
      typeof input.threadId === 'string' && input.threadId.trim()
        ? input.threadId.trim()
        : null;
    const privateChannelId =
      caller.channelRow &&
      (caller.channelRow.kind === 'dm' || caller.channelRow.visibility === 'private')
        ? caller.channelRow.id
        : null;

    const targetState = this.gatewayAdapter.getDelegationSocket(target.id);
    const delegation = this.gatewayAdapter.delegationTracker.dispatchDelegation(
      targetState,
      {
        organizationId: caller.organizationId,
        parentBotId: caller.botId,
        parentBotName: caller.botName,
        parentTurnId,
        targetAgentId: target.id,
        targetExternalId: target.externalId,
        targetName: target.name,
        targetCliId: target.cliId,
        channelId: caller.channelRow?.id ?? null,
        threadId,
        privateChannelId,
        prompt,
        title,
        sessionKey,
        depth,
        visibility,
        model,
        reasoningEffort,
        timeoutMs: input.timeoutMs,
      },
      (id) => this.gatewayAdapter.getDelegationSocket(id),
    );
    return { ok: true, delegation };
  }

  getDelegation(
    botAuth: BotAuthResult,
    delegationId: string,
    params?: { botId?: string },
  ): { ok: true; delegation: BotDelegationRecord } {
    const callerBotId = this.resolveBotId(botAuth, params?.botId);
    const delegation = this.gatewayAdapter.delegationTracker.getDelegationForCaller(
      delegationId,
      callerBotId,
    );
    return { ok: true, delegation };
  }

  cancelDelegation(
    botAuth: BotAuthResult,
    delegationId: string,
    params?: { botId?: string; reason?: string },
  ): { ok: true; delegationId: string; status: string } {
    const callerBotId = this.resolveBotId(botAuth, params?.botId);
    const result = this.gatewayAdapter.delegationTracker.cancelDelegationForCaller(
      delegationId,
      callerBotId,
      params?.reason,
      (id) => this.gatewayAdapter.getDelegationSocket(id),
    );
    return { ok: true, ...result };
  }

  async uploadArtifact(
    botAuth: BotAuthResult,
    delegationId: string,
    file: UploadedFileInput | undefined,
    params?: { botId?: string },
  ): Promise<MessageAttachment> {
    if (!file) throw new BadRequestException('Missing file field');
    const targetBotId = this.resolveBotId(botAuth, params?.botId);
    const ctx = this.gatewayAdapter.delegationTracker.getActiveTargetUploadContext(
      delegationId,
      targetBotId,
    );
    const saved = await this.uploadsService.storeServerUpload({
      file,
      channelId: ctx.channelId,
      organizationId: ctx.organizationId,
      privateChannelId: ctx.privateChannelId,
      uploadedByUserId: null,
    });
    const uploadRow = await this.prisma.upload.findFirst({
      where: {
        organizationId: ctx.organizationId,
        storedName: { startsWith: `${saved.id}-` },
      },
      select: { storedName: true, objectKey: true },
    });
    if (!uploadRow) {
      throw new NotFoundException('Uploaded artifact record not found');
    }
    this.gatewayAdapter.delegationTracker.registerArtifact(delegationId, targetBotId, {
      attachment: saved,
      storedName: uploadRow.storedName,
      objectKey: uploadRow.objectKey,
    });
    return saved;
  }

  async downloadArtifact(
    botAuth: BotAuthResult,
    delegationId: string,
    attachmentId: string,
    params?: { botId?: string },
  ) {
    const callerBotId = this.resolveBotId(botAuth, params?.botId);
    const meta = this.gatewayAdapter.delegationTracker.getArtifactForCaller(
      delegationId,
      callerBotId,
      attachmentId,
    );
    const obj = await this.storage.get(meta.storedName, undefined, meta.objectKey ?? undefined);
    if (!obj) throw new NotFoundException('Delegation artifact payload not found');
    return {
      stream: obj.stream,
      mimeType: meta.attachment.mimeType || 'application/octet-stream',
      name: meta.attachment.name,
      size: meta.attachment.size,
    };
  }
}
