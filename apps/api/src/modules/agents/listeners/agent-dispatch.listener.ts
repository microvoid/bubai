import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import type { ChatPrismaClient } from '@bubai/db';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../../common/constants/patterns.js';
import {
  AgentsDisconnectedEvent,
  BotGatewayAgentsConnectedEvent,
  MessageCreatedEvent,
  type MessageRow,
} from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import { HealthService } from '../../health/health.service.js';
import { AgentDispatcherService } from '../adapters/agent-dispatcher.service.js';
import { BotGatewayAdapter } from '../adapters/bot-gateway.adapter.js';
import { BotmuxAgentAdapter } from '../adapters/botmux-agent.adapter.js';
import { TurnDispatchService } from '../services/turn-dispatch.service.js';
import { TurnSettlementService } from '../services/turn-settlement.service.js';
import { TurnStateService } from '../services/turn-state.service.js';

@Injectable()
export class AgentDispatchListener implements OnModuleInit {
  private readonly logger = new Logger(AgentDispatchListener.name);

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly healthService: HealthService,
    private readonly dispatcher: AgentDispatcherService,
    private readonly gatewayAdapter: BotGatewayAdapter,
    private readonly botmuxAdapter: BotmuxAgentAdapter,
    private readonly turnState: TurnStateService,
    private readonly turnSettlement: TurnSettlementService,
    private readonly turnDispatch: TurnDispatchService,
  ) {}

  onModuleInit(): void {
    this.healthService.registerRuntimeProvider({
      checkBotmuxHealth: async () => ({
        enabled: this.botmuxAdapter.isEnabled(),
        ...(await this.botmuxAdapter.checkHealth()),
      }),
      getConnectedGatewayAgentCount: () => this.gatewayAdapter.getConnectedAgentIds().length,
    });

    this.gatewayAdapter.registerHooks({
      onAgentsRegistered: async (agents) => {
        await this.dispatcher.upsertAgents(agents);
      },
      onTurnProgress: async (botId, messageId, progress) => {
        const activeTurn = await this.turnState.findAsyncTurn(messageId);
        if (
          activeTurn &&
          activeTurn.botId === botId &&
          (!(await this.gatewayRequiresMembership(activeTurn.channelId)) ||
            (await this.channelAccess.isBotChannelMember(activeTurn.channelId, botId)))
        ) {
          await this.turnState.applyActiveTurnProgress(activeTurn, progress);
          return;
        }
        if (!UUID_REGEX.test(messageId)) return;
        const row = (await this.prisma.message.findFirst({
          where: { id: messageId, deletedAt: null },
        })) as unknown as MessageRow | null;
        if (
          row &&
          row.senderAgentId === botId &&
          (!(await this.gatewayRequiresMembership(row.channelId)) ||
            (await this.channelAccess.isBotChannelMember(row.channelId, botId)))
        ) {
          await this.turnState.applyMessageProgress(row, progress);
        }
      },
      onTurnComplete: async ({ botId, messageId, content, status, adapterMeta, attachments }) => {
        if (!UUID_REGEX.test(messageId)) return;
        const activeTurn = await this.turnState.findAsyncTurn(messageId, true);
        if (activeTurn && activeTurn.botId === botId) {
          await this.turnSettlement.completeActiveWorkingTurn(
            activeTurn,
            { content, status: status ?? 'completed', adapterMeta, attachments },
            { requireChannelMembership: await this.gatewayRequiresMembership(activeTurn.channelId) },
          );
          return;
        }
        const row = await this.turnState.findBotTurnMessage(messageId);
        if (!row || row.senderAgentId !== botId) return;
        await this.turnSettlement.settleBotTurn(
          row,
          { content, status: status ?? 'completed', adapterMeta, attachments },
          { requireChannelMembership: await this.gatewayRequiresMembership(row.channelId) },
        );
      },
    });
  }

  @OnEvent(EventNames.MessageCreated)
  handleMessageCreated(event: MessageCreatedEvent): void {
    if (event.options?.dispatchAgents === false) return;
    if (event.channel.archived) return;
    void this.turnDispatch
      .dispatchAgentTurnsForMessage({
        channelRow: event.channel,
        saved: event.message,
        mentions: event.options?.mentions,
      })
      .catch((err) => {
        this.logger.error(`Agent turn dispatch failed: ${String(err)}`);
      });
  }

  @OnEvent(EventNames.AgentsDisconnected)
  async handleAgentsDisconnected(event: AgentsDisconnectedEvent): Promise<void> {
    this.dispatcher.markAgentsDisconnected(event.agentIds);
    await this.turnState.clearWorkingTurnsForAgents(event.agentIds);
  }

  @OnEvent(EventNames.BotGatewayAgentsConnected)
  async handleBotGatewayAgentsConnected(event: BotGatewayAgentsConnectedEvent): Promise<void> {
    this.dispatcher.clearAgentsDisconnected(event.agentIds);
    if (event.activeTurnIdsByAgent) {
      await this.turnState.restoreWorkingTurnsForAgents(event.activeTurnIdsByAgent);
    }
  }

  private async gatewayRequiresMembership(channelId: string): Promise<boolean> {
    if (typeof this.channelAccess.channelRequiresAgentMembership === 'function') {
      return this.channelAccess.channelRequiresAgentMembership(channelId);
    }
    const channel = await this.prisma.channel.findUnique({
      where: { id: channelId },
      select: { kind: true, visibility: true },
    });
    return !channel || this.channelAccess.requiresAgentMembership(channel);
  }
}
