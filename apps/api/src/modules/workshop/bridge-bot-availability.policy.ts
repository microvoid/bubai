import { createHash } from 'node:crypto';
import type { ChatPrismaClient, Prisma } from '@bubai/db';
import { Injectable, type Logger } from '@nestjs/common';
import type { ResolvedAgent } from '../agents/adapters/agent-adapter.interface.js';
import type { AgentDispatcherService } from '../agents/adapters/agent-dispatcher.service.js';
import type { ResolvedBridgeChatPolicy } from './bridge-chat-policy.policy.js';
import type {
  ImBridgeAdapter,
  ImBridgeInstallationContext,
  NormalizedInboundMessage,
} from './im-bridge-adapter.interface.js';

export type BridgeBotAvailabilityStatus = 'online' | 'offline' | 'archived' | 'missing';
export type BridgeUnavailableBotStatus = 'offline' | 'archived' | 'missing';

export interface BridgeBotAvailability {
  botId: string | null;
  name: string | null;
  status: BridgeBotAvailabilityStatus | null;
}

export interface BridgeInboundBotUnavailable {
  botId: string | null;
  botName: string | null;
  status: BridgeUnavailableBotStatus;
  reason: string;
  resolvedPolicy: ResolvedBridgeChatPolicy;
}

type AgentLookupEntry = Pick<ResolvedAgent, 'id' | 'name' | 'archived' | 'online'>;
type DeliveryLogClient = Partial<Pick<ChatPrismaClient, 'workshopDeliveryLog'>> &
  Partial<Pick<Prisma.TransactionClient, 'workshopDeliveryLog'>>;

@Injectable()
export class BridgeBotAvailabilityPolicy {
  static async loadAgentMap(
    agentDispatcher: Pick<AgentDispatcherService, 'listAgents'> | undefined,
    organizationId: string | null,
  ): Promise<Map<string, AgentLookupEntry> | null> {
    if (!agentDispatcher || typeof agentDispatcher.listAgents !== 'function') return null;
    const agents = await agentDispatcher.listAgents(organizationId ?? null, { light: true });
    return new Map(agents.map((agent) => [agent.id, agent]));
  }

  static resolveBotAvailability(
    effectiveBotId: string | null | undefined,
    agentMap: ReadonlyMap<string, AgentLookupEntry> | null,
  ): BridgeBotAvailability {
    const normalizedId = effectiveBotId?.trim() || null;
    if (!normalizedId) return { botId: null, name: null, status: null };
    if (!agentMap) return { botId: normalizedId, name: null, status: null };
    const agent = agentMap.get(normalizedId);
    if (!agent) return { botId: normalizedId, name: null, status: 'missing' };
    const name = agent.name?.trim() || normalizedId;
    if (agent.archived) return { botId: normalizedId, name, status: 'archived' };
    return { botId: normalizedId, name, status: agent.online ? 'online' : 'offline' };
  }

  static formatDiagnosticError(
    status: BridgeUnavailableBotStatus,
    botName: string | null,
    botId: string | null,
  ): string {
    const label = botName?.trim() || botId || null;
    if (status === 'archived') {
      return `Target agent "${label}" (${botId ?? 'unknown'}) is archived and cannot reply to inbound bridge messages`;
    }
    if (status === 'offline') {
      return `Target agent "${label}" (${botId ?? 'unknown'}) is offline`;
    }
    if (botId) {
      return `Target agent (${botId}) is missing or unavailable in this workspace`;
    }
    return 'No target agent is assigned to this bridge chat or installation';
  }

  static formatInboundUnavailableReply(unavailable: BridgeInboundBotUnavailable): string {
    const label = unavailable.botName?.trim() || unavailable.botId?.trim() || '';
    if (unavailable.status === 'archived') {
      return `当前会话绑定的 Agent「${label}」已归档，无法回复。请在工坊中更换为在线 Agent（或恢复继承默认 Agent）。`;
    }
    if (label) {
      return `当前会话绑定的 Agent（${label}）不存在或已移除，无法回复。请在工坊中重新指定在线 Agent（或恢复继承默认 Agent）。`;
    }
    return '当前会话未绑定可用的 Agent，无法回复。请在工坊中指定在线 Agent（或配置实例默认 Agent）后重试。';
  }

  static buildNoticeUuid(installationId: string, externalMessageId: string): string {
    const digest = createHash('sha256')
      .update(`bot-unavailable:${installationId}:${externalMessageId}`)
      .digest('hex')
      .slice(0, 32);
    return `bub-unavail-${digest}`;
  }

  static async resolveInboundUnavailable(params: {
    agentDispatcher?: Pick<AgentDispatcherService, 'listAgents'>;
    organizationId: string | null;
    targetBotId: string | null;
    resolvedPolicy: ResolvedBridgeChatPolicy;
  }): Promise<BridgeInboundBotUnavailable | null> {
    const agentMap = await BridgeBotAvailabilityPolicy.loadAgentMap(
      params.agentDispatcher,
      params.organizationId,
    );
    if (!agentMap) return null;
    const normalizedId = params.targetBotId?.trim() || null;
    if (!normalizedId) {
      return {
        botId: null,
        botName: null,
        status: 'missing',
        reason: BridgeBotAvailabilityPolicy.formatDiagnosticError('missing', null, null),
        resolvedPolicy: params.resolvedPolicy,
      };
    }
    const availability = BridgeBotAvailabilityPolicy.resolveBotAvailability(normalizedId, agentMap);
    if (!availability.status || availability.status === 'online') return null;
    return {
      botId: availability.botId,
      botName: availability.name,
      status: availability.status,
      reason: BridgeBotAvailabilityPolicy.formatDiagnosticError(
        availability.status,
        availability.name,
        availability.botId,
      ),
      resolvedPolicy: params.resolvedPolicy,
    };
  }

  static shouldBlockAgentDispatch(unavailable: BridgeInboundBotUnavailable | null | undefined): boolean {
    return unavailable?.status === 'archived' || unavailable?.status === 'missing';
  }

  static shouldSendInboundUnavailableNotice(result: {
    duplicate?: boolean;
    ignored?: string;
    botUnavailable?: BridgeInboundBotUnavailable;
  }): boolean {
    if (result.duplicate || result.ignored || !result.botUnavailable) return false;
    return (
      result.botUnavailable.status === 'archived' ||
      result.botUnavailable.status === 'missing'
    );
  }

  static async recordInboundUnavailableLog(
    client: DeliveryLogClient,
    params: {
      organizationId: string | null;
      installationId: string;
      provider: string;
      deliveryId: string;
      turnId: string;
      requestPreview?: string;
      unavailable: BridgeInboundBotUnavailable;
    },
  ): Promise<void> {
    if (typeof client.workshopDeliveryLog?.create !== 'function') return;
    await client.workshopDeliveryLog.create({
      data: {
        organizationId: params.organizationId,
        installationId: params.installationId,
        direction: 'inbound',
        eventType: `bridge.${params.provider}.bot_unavailable`,
        deliveryId: params.deliveryId,
        turnId: params.turnId,
        httpStatus: 503,
        latencyMs: 0,
        attempt: 1,
        ok: false,
        error: params.unavailable.reason.slice(0, 500),
        ...(params.requestPreview !== undefined
          ? { requestPreview: params.requestPreview.slice(0, 500) }
          : {}),
      },
    });
  }

  static async maybeSendInboundUnavailableNotice(params: {
    adapter: ImBridgeAdapter | undefined;
    installation: ImBridgeInstallationContext;
    inbound: Pick<NormalizedInboundMessage, 'externalChatId' | 'externalMessageId' | 'externalThreadId'>;
    result: { duplicate?: boolean; ignored?: string; botUnavailable?: BridgeInboundBotUnavailable };
    logger?: Pick<Logger, 'warn'>;
  }): Promise<boolean> {
    const { adapter, installation, inbound, result, logger } = params;
    if (!adapter || !BridgeBotAvailabilityPolicy.shouldSendInboundUnavailableNotice(result)) {
      return false;
    }
    const unavailable = result.botUnavailable!;
    const { resolvedPolicy } = unavailable;
    const replyInThread = Boolean(inbound.externalThreadId);
    const content = BridgeBotAvailabilityPolicy.formatInboundUnavailableReply(unavailable);
    try {
      await adapter.sendReply(installation, {
        chatId: inbound.externalChatId,
        replyToMessageId: inbound.externalMessageId,
        content,
        ...(replyInThread ? { replyInThread: true } : {}),
        ...(adapter.platform === 'feishu'
          ? { uuid: BridgeBotAvailabilityPolicy.buildNoticeUuid(installation.id, inbound.externalMessageId) }
          : {}),
        ...(resolvedPolicy.replyMode !== 'interactive_card' ? { replyMode: resolvedPolicy.replyMode } : {}),
        ...(resolvedPolicy.replyTarget !== 'thread' ? { replyTarget: resolvedPolicy.replyTarget } : {}),
      });
      return true;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      logger?.warn?.(
        `Failed to send ${adapter.platform} bot-unavailable notice for installation=${installation.id} chat=${inbound.externalChatId}: ${errMsg}`,
      );
      return false;
    }
  }
}
