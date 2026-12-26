import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type { ChatPrismaClient } from '@bubai/db';
import { WorkspaceAccessPolicy } from '../../../auth/workspace-access.policy.js';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../../common/constants/patterns.js';
import type { ChannelRow, MessageRow } from '../../../common/events/domain-events.js';
import { ServerLoggerService } from '../../../logging/server-logger.service.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import { BotGatewayAdapter } from '../adapters/bot-gateway.adapter.js';
import { TurnSettlementService } from './turn-settlement.service.js';
import { TurnStateService } from './turn-state.service.js';

export interface CancelBotTurnInput {
  messageId: string;
  userId: string;
  orgId: string | null;
  reason?: string;
}

@Injectable()
export class TurnCancelService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly workspaceAccess: WorkspaceAccessPolicy,
    private readonly turnState: TurnStateService,
    private readonly turnSettlement: TurnSettlementService,
    private readonly gatewayAdapter: BotGatewayAdapter,
    @Optional() private readonly serverLogger?: ServerLoggerService,
  ) {}

  private async isChannelOrWorkspaceAdmin(
    channel: ChannelRow,
    userId: string,
    orgId: string | null,
  ): Promise<boolean> {
    if (channel.createdByUserId && channel.createdByUserId === userId) return true;
    const effectiveOrgId = channel.organizationId ?? orgId;
    if (!effectiveOrgId) return !this.channelAccess.isAuthRequired;
    const access = await this.workspaceAccess.getWorkspaceAccess(userId, effectiveOrgId);
    return access.role === 'owner' || access.role === 'admin';
  }

  private async assertCanCancelTurn(params: {
    channel: ChannelRow;
    userId: string;
    orgId: string | null;
    triggerMessageId?: string | null;
  }): Promise<void> {
    const { channel, userId, orgId, triggerMessageId } = params;
    const canAct = await this.channelAccess.canActInChannel(channel, userId);
    if (!canAct || !this.channelAccess.channelBelongsToOrg(channel, orgId)) {
      throw new ForbiddenException('Forbidden');
    }
    if (channel.archived) {
      throw new BadRequestException('Channel is archived');
    }
    if (channel.kind === 'dm') return;
    if (await this.isChannelOrWorkspaceAdmin(channel, userId, orgId)) return;

    if (triggerMessageId && UUID_REGEX.test(triggerMessageId)) {
      const trigger = await this.prisma.message.findFirst({
        where: { id: triggerMessageId, channelId: channel.id },
        select: { senderUserId: true },
      });
      if (trigger?.senderUserId && trigger.senderUserId === userId) {
        return;
      }
    }

    throw new ForbiddenException(
      'Only the message author or a channel/workspace admin can cancel an active agent turn',
    );
  }

  async cancelBotTurn({ messageId, userId, orgId, reason }: CancelBotTurnInput) {
    if (!UUID_REGEX.test(messageId)) {
      throw new NotFoundException('Active agent turn not found');
    }
    const cleanReason =
      typeof reason === 'string' && reason.trim()
        ? reason.trim().slice(0, 240)
        : 'Turn cancelled by user';

    // 1. Check modern async working turns (`async_agent_turns`) first.
    const activeAsync = await this.turnState.findAsyncTurn(messageId);
    if (activeAsync) {
      const channelRow = (await this.prisma.channel.findUnique({
        where: { id: activeAsync.channelId },
      })) as unknown as ChannelRow | null;
      if (!channelRow) {
        throw new NotFoundException('Channel not found');
      }
      await this.assertCanCancelTurn({
        channel: channelRow,
        userId,
        orgId,
        triggerMessageId: activeAsync.triggerMessageId,
      });

      const delivered = this.gatewayAdapter.sendTurnCancel(activeAsync.botId, {
        messageId,
        reason: cleanReason,
        requestedBy: userId,
      });
      this.serverLogger?.info('Agent turn cancel requested', {
        event: 'turn_cancel_requested',
        turn_id: messageId,
        bot_id: activeAsync.botId,
        channel_id: activeAsync.channelId,
        requested_by: userId,
        delivered,
      });

      if (!delivered) {
        await this.turnSettlement.completeActiveWorkingTurn(activeAsync, {
          status: 'interrupted',
          content: cleanReason,
          adapterMeta: { cancelled: true, cancelledBy: userId, cancelledOffline: true },
        });
        return {
          ok: true,
          messageId,
          agentId: activeAsync.botId,
          status: 'interrupted' as const,
          delivered: false,
        };
      }

      return {
        ok: true,
        messageId,
        agentId: activeAsync.botId,
        status: 'cancelling' as const,
        delivered: true,
      };
    }

    // 2. Fall back to persisted agent messages (legacy running placeholder OR already-settled turn).
    const found = await this.prisma.message.findFirst({
      where: { id: messageId, deletedAt: null },
      include: { channel: true },
    });
    if (!found) {
      throw new NotFoundException('Active agent turn not found');
    }
    const channelRow = found.channel as unknown as ChannelRow;
    const target = found as unknown as MessageRow;
    await this.assertCanCancelTurn({
      channel: channelRow,
      userId,
      orgId,
      triggerMessageId: target.card?.triggerMessageId,
    });
    if (!target.senderAgentId) {
      throw new BadRequestException('Only agent turns can be cancelled');
    }
    if (target.card?.status !== 'running') {
      throw new ConflictException('Agent turn is not running');
    }

    const delivered = this.gatewayAdapter.sendTurnCancel(target.senderAgentId, {
      messageId,
      reason: cleanReason,
      requestedBy: userId,
    });
    this.serverLogger?.info('Agent turn cancel requested', {
      event: 'turn_cancel_requested',
      turn_id: messageId,
      bot_id: target.senderAgentId,
      channel_id: target.channelId,
      requested_by: userId,
      delivered,
    });

    if (!delivered) {
      await this.turnSettlement.settleBotTurn(target, {
        status: 'interrupted',
        content: cleanReason,
        adapterMeta: { cancelled: true, cancelledBy: userId, cancelledOffline: true },
      });
      return {
        ok: true,
        messageId,
        agentId: target.senderAgentId,
        status: 'interrupted' as const,
        delivered: false,
      };
    }

    return {
      ok: true,
      messageId,
      agentId: target.senderAgentId,
      status: 'cancelling' as const,
      delivered: true,
    };
  }
}
