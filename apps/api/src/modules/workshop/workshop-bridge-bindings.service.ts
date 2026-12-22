import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type { ChatPrismaClient, MessageRecord } from '@bubai/db';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../common/constants/patterns.js';
import type { ChannelRow } from '../../common/events/domain-events.js';
import { AppConfigService } from '../../config/app-config.service.js';
import { BroadcastService } from '../../realtime/broadcast.service.js';
import { AgentDispatcherService } from '../agents/adapters/agent-dispatcher.service.js';
import { TurnStateService } from '../agents/services/turn-state.service.js';
import { ChannelAccessPolicy } from '../channels/policies/channel-access.policy.js';
import { MessageMapper, type MessageDisplayRow } from '../messages/mappers/message.mapper.js';
import { BridgeBindingScopePolicy, type MessagePageCursor } from './bridge-binding-scope.policy.js';
import { BridgeBotAvailabilityPolicy } from './bridge-bot-availability.policy.js';
import { BridgeChatPolicy } from './bridge-chat-policy.policy.js';
import { ImBridgeDispatcherService } from './im-bridge-dispatcher.service.js';
import { WorkshopBridgeService } from './workshop-bridge.service.js';
import { isUniqueConstraintError } from './workshop-prisma.policy.js';
import type { UpdateBridgeBindingDto } from './workshop.dto.js';

type InstallationRow = NonNullable<
  Awaited<ReturnType<ChatPrismaClient['workshopInstallation']['findUnique']>>
>;
type BindingRow = NonNullable<
  Awaited<ReturnType<ChatPrismaClient['externalChannelBinding']['findUnique']>>
>;

@Injectable()
export class WorkshopBridgeBindingsService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly bridgeService: WorkshopBridgeService,
    private readonly imBridge: ImBridgeDispatcherService,
    private readonly messageMapper: MessageMapper,
    @Optional() private readonly config?: AppConfigService,
    @Optional() private readonly channelAccess?: ChannelAccessPolicy,
    @Optional() private readonly broadcast?: BroadcastService,
    @Optional() private readonly agentDispatcher?: AgentDispatcherService,
    @Optional() private readonly turnState?: TurnStateService,
  ) {}

  private matchesInstallationOrg(installationOrgId: string | null, callerOrgId: string | null): boolean {
    if (this.config?.authRequired) return Boolean(callerOrgId) && installationOrgId === callerOrgId;
    return (installationOrgId ?? null) === (callerOrgId ?? null);
  }

  private async requireInstallation(organizationId: string | null, installationId: string): Promise<InstallationRow> {
    if (this.config?.authRequired && !organizationId) {
      throw new ForbiddenException({ code: 'WORKSPACE_FORBIDDEN', message: 'Workspace context required' });
    }
    if (!UUID_REGEX.test(installationId)) throw new NotFoundException(`Installation "${installationId}" not found`);
    const inst = await this.prisma.workshopInstallation.findUnique({ where: { id: installationId } });
    if (!inst || !this.matchesInstallationOrg(inst.organizationId ?? null, organizationId)) {
      throw new NotFoundException(`Installation "${installationId}" not found`);
    }
    return inst;
  }

  private async requireBinding(installationId: string, bindingId: string): Promise<BindingRow> {
    if (!UUID_REGEX.test(bindingId)) throw new NotFoundException(`Binding "${bindingId}" not found`);
    const binding = await this.prisma.externalChannelBinding.findUnique({ where: { id: bindingId } });
    if (!binding || binding.installationId !== installationId) throw new NotFoundException(`Binding "${bindingId}" not found`);
    return binding;
  }

  private async assertBotBelongsToOrg(organizationId: string | null, botId: string): Promise<void> {
    if (!organizationId || !botId) return;
    const profile = await this.prisma.agentProfile.findUnique({
      where: { agentId: botId },
      select: { organizationId: true },
    });
    if (!profile) return;
    const mismatch = this.config?.authRequired
      ? profile.organizationId !== organizationId
      : Boolean(profile.organizationId && profile.organizationId !== organizationId);
    if (mismatch) throw new BadRequestException('Selected bot does not belong to this workspace');
  }

  private async ensureBotChannelMember(channelId: string, botId: string | null): Promise<void> {
    if (!botId) return;
    const existing = await this.prisma.channelMember.findFirst({
      where: { channelId, agentId: botId },
      select: { id: true },
    });
    if (existing) return;
    await this.prisma.channelMember.create({
      data: { channelId, agentId: botId, autoReply: false, triggerMode: null },
    });
    this.channelAccess?.invalidateBotChannelMember?.(channelId, botId);
    this.broadcast?.invalidateChannelMembers?.(channelId);
  }

  private async enrichBindings(inst: InstallationRow, bindings: BindingRow[]) {
    if (bindings.length === 0) return [];
    const channelIds = [...new Set(bindings.map((b) => b.bubChannelId))];
    const channels = await this.prisma.channel.findMany({
      where: { id: { in: channelIds } },
      select: { id: true, kind: true, name: true, archived: true },
    });
    const channelMap = new Map(channels.map((ch) => [ch.id, ch]));

    const isolatedChannelIds: string[] = [];
    const sharedBindings: BindingRow[] = [];
    for (const b of bindings) {
      const ch = channelMap.get(b.bubChannelId);
      const isIsolated = ch ? ch.kind === 'bridge' : b.syncMode === 'isolated_bridge';
      if (isIsolated) isolatedChannelIds.push(b.bubChannelId);
      else sharedBindings.push(b);
    }

    const [isolatedStats, sharedStats, agentMap] = await Promise.all([
      BridgeBindingScopePolicy.loadIsolatedChannelStats(this.prisma, isolatedChannelIds),
      BridgeBindingScopePolicy.loadSharedBindingStats(this.prisma, sharedBindings),
      BridgeBotAvailabilityPolicy.loadAgentMap(this.agentDispatcher, inst.organizationId ?? null),
    ]);

    const liveTurnsByChannel = new Map<string, number>();
    if (this.turnState) {
      for (const [, turn] of this.turnState.entries()) {
        liveTurnsByChannel.set(turn.channelId, (liveTurnsByChannel.get(turn.channelId) ?? 0) + 1);
      }
    }

    const enriched = bindings.map((b) => {
      const ch = channelMap.get(b.bubChannelId);
      const isIsolated = ch ? ch.kind === 'bridge' : b.syncMode === 'isolated_bridge';
      const stats = isIsolated ? isolatedStats.get(b.bubChannelId) : sharedStats.get(b.id);
      const effectiveBotId = b.botId ?? inst.botId ?? null;
      const botAvail = BridgeBotAvailabilityPolicy.resolveBotAvailability(effectiveBotId, agentMap);
      const sqlActiveTurns = stats?.activeTurnCount ?? 0;
      const liveActiveTurns = isIsolated ? (liveTurnsByChannel.get(b.bubChannelId) ?? 0) : 0;
      return {
        id: b.id, installationId: b.installationId, organizationId: b.organizationId, platform: b.platform,
        externalChatId: b.externalChatId, externalChatName: b.externalChatName ?? null, chatType: b.chatType,
        externalThreadId: b.externalThreadId ?? null, bubChannelId: b.bubChannelId, botId: b.botId ?? null,
        effectiveBotId, effectiveBotName: botAvail.name, effectiveBotStatus: botAvail.status,
        syncMode: b.syncMode, enabled: b.enabled,
        policy: BridgeChatPolicy.parseChatPolicyOverride(b.policyJson),
        resolvedPolicy: BridgeChatPolicy.resolveEffectivePolicy(inst.configJson, b.policyJson),
        lastActivityAt: BridgeBindingScopePolicy.mergeLastActivityAt(b.lastActivityAt, stats?.latestCreatedAt),
        messageCount: stats?.messageCount ?? 0,
        activeTurnCount: Math.max(sqlActiveTurns, liveActiveTurns),
        lastMessagePreview: stats?.lastMessagePreview ?? null,
        participantNames: stats?.participantNames ?? [],
        fallbackTopic: stats?.fallbackTopic ?? null,
        isIsolated, createdAt: b.createdAt, updatedAt: b.updatedAt,
      };
    });
    return BridgeBindingScopePolicy.sortEnrichedBindings(enriched);
  }

  async listBindings(organizationId: string | null, installationId: string) {
    const inst = await this.requireInstallation(organizationId, installationId);
    const bindings = await this.prisma.externalChannelBinding.findMany({
      where: { installationId: inst.id },
      orderBy: [{ lastActivityAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
    });
    return { bindings: await this.enrichBindings(inst, bindings) };
  }

  async updateBinding(
    organizationId: string | null,
    actorUserId: string | null,
    installationId: string,
    bindingId: string,
    dto: UpdateBridgeBindingDto,
  ) {
    const inst = await this.requireInstallation(organizationId, installationId);
    const existing = await this.requireBinding(inst.id, bindingId);
    const instConfig = BridgeChatPolicy.parseJsonObject(inst.configJson);

    const nextBotId =
      dto.botId !== undefined ? (dto.botId && dto.botId.trim() ? dto.botId.trim() : null) : existing.botId;
    if (nextBotId && nextBotId !== existing.botId) {
      await this.assertBotBelongsToOrg(inst.organizationId ?? null, nextBotId);
    }

    const prevEffectiveBotId = existing.botId ?? inst.botId ?? null;
    const nextEffectiveBotId = nextBotId ?? inst.botId ?? null;
    const currentChannel = await this.prisma.channel.findUnique({ where: { id: existing.bubChannelId } });

    let nextBubChannelId = existing.bubChannelId;
    let nextSyncMode = existing.syncMode;
    let nextIsIsolated = currentChannel?.kind === 'bridge';

    if (dto.syncMode === 'isolated_bridge') {
      if (!currentChannel || currentChannel.kind !== 'bridge') {
        const isolated = await this.bridgeService.createIsolatedBridgeChannel({
          provider: existing.platform,
          installationId: inst.id,
          externalChatId: existing.externalChatId,
          externalChatName: dto.externalChatName ?? existing.externalChatName,
          organizationId: inst.organizationId,
          createdByUserId: inst.createdBy ?? actorUserId,
        });
        nextBubChannelId = isolated.id;
        nextIsIsolated = true;
      }
      nextSyncMode = 'isolated_bridge';
    } else if (dto.syncMode === 'target_channel') {
      const targetId =
        dto.targetChannelId?.trim() ||
        (typeof instConfig.targetChannelId === 'string' ? instConfig.targetChannelId.trim() : '');
      if (!targetId || !UUID_REGEX.test(targetId)) {
        throw new BadRequestException('targetChannelId is required to switch to target_channel mode');
      }
      const target = await this.prisma.channel.findUnique({ where: { id: targetId } });
      if (!target || target.archived || target.kind === 'bridge') {
        throw new NotFoundException('Target channel not found');
      }
      if ((target.organizationId ?? null) !== (inst.organizationId ?? null)) {
        throw new ForbiddenException({ code: 'CHANNEL_FORBIDDEN', message: 'Target channel does not belong to this workspace' });
      }
      if (this.channelAccess && !(await this.channelAccess.canReadChannel(target as unknown as ChannelRow, actorUserId))) {
        throw new ForbiddenException({ code: 'CHANNEL_FORBIDDEN', message: 'Not authorized to access target channel' });
      }
      nextBubChannelId = target.id;
      nextSyncMode = 'target_channel';
      nextIsIsolated = false;
    }

    const nextPolicyJson = dto.policy
      ? JSON.stringify(BridgeChatPolicy.mergeChatPolicyOverride(existing.policyJson, dto.policy))
      : existing.policyJson;
    const nextChatName =
      dto.externalChatName !== undefined
        ? dto.externalChatName?.trim() || null
        : existing.externalChatName;

    const updated = await this.prisma.externalChannelBinding.update({
      where: { id: existing.id },
      data: {
        ...(dto.enabled !== undefined ? { enabled: dto.enabled } : {}),
        botId: nextBotId,
        externalChatName: nextChatName,
        bubChannelId: nextBubChannelId,
        syncMode: nextSyncMode,
        policyJson: nextPolicyJson,
        updatedAt: new Date(),
      },
    });

    await this.ensureBotChannelMember(nextBubChannelId, nextEffectiveBotId);
    if (
      nextIsIsolated &&
      prevEffectiveBotId &&
      prevEffectiveBotId !== nextEffectiveBotId &&
      nextBubChannelId === existing.bubChannelId
    ) {
      await this.prisma.channelMember.deleteMany({
        where: { channelId: nextBubChannelId, agentId: prevEffectiveBotId },
      });
      this.channelAccess?.invalidateBotChannelMember?.(nextBubChannelId, prevEffectiveBotId);
      this.broadcast?.invalidateChannelMembers?.(nextBubChannelId);
    }

    const [enriched] = await this.enrichBindings(inst, [updated]);
    return { binding: enriched };
  }

  async syncRemoteChats(
    organizationId: string | null,
    actorUserId: string | null,
    installationId: string,
  ) {
    const inst = await this.requireInstallation(organizationId, installationId);
    const adapter = this.imBridge.getAdapter(inst.pluginId);
    if (!adapter?.listRemoteChats) {
      const { bindings } = await this.listBindings(organizationId, installationId);
      return { ok: true, supported: false, syncedCount: 0, bindings };
    }

    const remoteChats = await adapter.listRemoteChats(inst);
    const configObj = BridgeChatPolicy.parseJsonObject(inst.configJson);

    for (const chat of remoteChats) {
      const normalizedChatName = chat.name?.trim() || null;
      const whereKey = {
        installationId_platform_externalChatId: {
          installationId: inst.id, platform: adapter.platform, externalChatId: chat.externalChatId,
        },
      };
      const updateData = {
        ...(normalizedChatName ? { externalChatName: normalizedChatName } : {}),
        chatType: chat.chatType, updatedAt: new Date(),
      };
      const existing = await this.prisma.externalChannelBinding.findUnique({ where: whereKey });
      if (existing) {
        await this.prisma.externalChannelBinding.update({ where: { id: existing.id }, data: updateData });
        continue;
      }

      const isolated = await this.bridgeService.createIsolatedBridgeChannel({
        provider: adapter.platform, installationId: inst.id, externalChatId: chat.externalChatId,
        externalChatName: normalizedChatName, organizationId: inst.organizationId,
        createdByUserId: inst.createdBy ?? actorUserId,
      });
      try {
        await this.prisma.externalChannelBinding.create({
          data: {
            organizationId: inst.organizationId, installationId: inst.id, platform: adapter.platform,
            externalChatId: chat.externalChatId, externalChatName: normalizedChatName, chatType: chat.chatType,
            bubChannelId: isolated.id, botId: null, syncMode: 'isolated_bridge',
            enabled: BridgeChatPolicy.resolveDefaultEnabled(chat.chatType, configObj), policyJson: '{}',
          },
        });
        await this.ensureBotChannelMember(isolated.id, inst.botId ?? null);
      } catch (err) {
        if (!isUniqueConstraintError(err)) throw err;
        await this.prisma.channel.deleteMany({ where: { id: isolated.id } });
        await this.prisma.externalChannelBinding.update({ where: whereKey, data: updateData });
      }
    }

    const { bindings } = await this.listBindings(organizationId, installationId);
    return { ok: true, supported: true, syncedCount: remoteChats.length, bindings };
  }

  async listBindingMessages(
    organizationId: string | null,
    installationId: string,
    bindingId: string,
    query?: { limit?: number | string; threadId?: string; before?: string },
  ) {
    const inst = await this.requireInstallation(organizationId, installationId);
    const binding = await this.requireBinding(inst.id, bindingId);
    const channel = await this.prisma.channel.findUnique({ where: { id: binding.bubChannelId } });
    if (!channel || (channel.organizationId ?? null) !== (inst.organizationId ?? null)) {
      throw new NotFoundException('Bound channel not found');
    }

    const isIsolated = channel.kind === 'bridge';
    const parsedLimit = Number(query?.limit ?? 50);
    const limit = Number.isFinite(parsedLimit) ? Math.min(Math.max(Math.floor(parsedLimit), 1), 100) : 50;
    const threadId = typeof query?.threadId === 'string' && query.threadId.trim() ? query.threadId.trim() : undefined;
    const beforeId = typeof query?.before === 'string' && query.before.trim() ? query.before.trim() : undefined;
    let cursor: MessagePageCursor | undefined;
    if (beforeId) {
      if (!UUID_REGEX.test(beforeId)) throw new BadRequestException('Invalid before cursor');
      const anchor = await this.prisma.message.findFirst({
        where: { id: beforeId, channelId: binding.bubChannelId, deletedAt: null },
        select: { id: true, createdAt: true },
      });
      if (anchor) cursor = { id: anchor.id, createdAt: anchor.createdAt };
    }
    const cursorWhere = cursor
      ? { OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }] }
      : {};

    if (threadId) {
      if (!UUID_REGEX.test(threadId)) throw new BadRequestException('Invalid threadId');
      if (!isIsolated) {
        const owned = await BridgeBindingScopePolicy.isSharedBindingThreadOwned(this.prisma, binding, threadId);
        if (!owned) throw new NotFoundException('Thread not found in this bound chat');
      }
      const rowsDesc = await this.prisma.message.findMany({
        where: { channelId: binding.bubChannelId, threadId, deletedAt: null, ...cursorWhere },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
      });
      const hasMore = rowsDesc.length > limit;
      const pageRows = (hasMore ? rowsDesc.slice(0, limit) : rowsDesc).reverse() as unknown as MessageDisplayRow[];
      const reactionMap = await this.messageMapper.getReactionsForMessages(pageRows.map((r) => r.id));
      const messages = pageRows.map((row) => ({
        ...this.messageMapper.formatMessageRow(row, 0, reactionMap.get(row.id) ?? []),
        threadReplyCount: 0,
      }));
      return { channelId: binding.bubChannelId, threadId, messages, hasMore };
    }

    let hasMore = false;
    let pageRows: MessageRecord[];
    if (isIsolated) {
      const rowsDesc = await this.prisma.message.findMany({
        where: { channelId: binding.bubChannelId, threadId: null, deletedAt: null, ...cursorWhere },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
      });
      hasMore = rowsDesc.length > limit;
      pageRows = (hasMore ? rowsDesc.slice(0, limit) : rowsDesc).reverse() as unknown as MessageRecord[];
    } else {
      const idRows = await BridgeBindingScopePolicy.listSharedBindingRootIds(this.prisma, binding, limit + 1, cursor);
      if (idRows.length === 0) {
        return { channelId: binding.bubChannelId, messages: [], hasMore: false };
      }
      hasMore = idRows.length > limit;
      const pageIds = hasMore ? idRows.slice(0, limit) : idRows;
      pageRows = (await this.prisma.message.findMany({
        where: { id: { in: pageIds }, channelId: binding.bubChannelId, deletedAt: null },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      })) as unknown as MessageRecord[];
    }
    const formatted = await this.messageMapper.formatMessagesWithReplyPreviews(binding.bubChannelId, pageRows);
    const messages = formatted.map((msg) => ({ ...msg, threadReplyCount: msg.replyCount ?? 0 }));
    return { channelId: binding.bubChannelId, messages, hasMore };
  }
}
