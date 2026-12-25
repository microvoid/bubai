import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, type ChatPrismaClient } from '@bubai/db';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../../common/constants/patterns.js';
import type { ChannelRow, MessageRow } from '../../../common/events/domain-events.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import { BroadcastService } from '../../../realtime/broadcast.service.js';
import { ChannelMapper } from '../../channels/mappers/channel.mapper.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import { MessageMapper } from '../../messages/mappers/message.mapper.js';
import { AgentDispatcherService } from '../adapters/agent-dispatcher.service.js';
import { BotmuxAgentAdapter } from '../adapters/botmux-agent.adapter.js';
import { AgentMentionPolicy } from '../policies/agent-mention.policy.js';
import { TurnContextBuilderService } from './turn-context-builder.service.js';
import { TurnDispatchService } from './turn-dispatch.service.js';

const RETRYABLE_TURN_STATUSES = [
  'failed',
  'interrupted',
  'timeout',
  'dispatch_failed',
] as const;

const MESSAGE_RETURNING_COLS = Prisma.sql`
  id, channel_id AS "channelId", thread_id AS "threadId", reply_to_id AS "replyToId",
  agent_request_id AS "agentRequestId", sender_user_id AS "senderUserId",
  sender_agent_id AS "senderAgentId", content, card, attachments,
  botmux_session_id AS "botmuxSessionId", adapter_meta AS "adapterMeta",
  created_at AS "createdAt", updated_at AS "updatedAt", deleted_at AS "deletedAt"
`;

type RetryableTurnStatus = (typeof RETRYABLE_TURN_STATUSES)[number];

function isRetryableTurnStatus(status: unknown): status is RetryableTurnStatus {
  return (
    typeof status === 'string' &&
    (RETRYABLE_TURN_STATUSES as readonly string[]).includes(status)
  );
}

@Injectable()
export class TurnRetryService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly config: AppConfigService,
    private readonly broadcast: BroadcastService,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly channelMapper: ChannelMapper,
    private readonly messageMapper: MessageMapper,
    private readonly dispatcher: AgentDispatcherService,
    private readonly botmuxAdapter: BotmuxAgentAdapter,
    private readonly mentionPolicy: AgentMentionPolicy,
    private readonly contextBuilder: TurnContextBuilderService,
    private readonly turnDispatch: TurnDispatchService,
  ) {}

  async retryBotTurn(params: {
    messageId: string;
    userId: string;
    orgId: string | null;
  }) {
    const { messageId, userId, orgId } = params;
    if (!UUID_REGEX.test(messageId)) {
      throw new NotFoundException('Message not found');
    }

    const found = await this.prisma.message.findFirst({
      where: { id: messageId, deletedAt: null },
      include: { channel: true },
    });
    if (!found) {
      throw new NotFoundException('Message not found');
    }

    const channelRow = found.channel as unknown as ChannelRow;
    const canAct = this.channelAccess.canActInChannel
      ? await this.channelAccess.canActInChannel(channelRow, userId)
      : await this.channelAccess.canReadChannel(channelRow, userId);
    if (!canAct || !this.channelAccess.channelBelongsToOrg(channelRow, orgId)) {
      throw new ForbiddenException('Forbidden');
    }
    if (channelRow.archived) {
      throw new BadRequestException('Channel is archived');
    }

    const target = found as unknown as MessageRow;
    if (!target.senderAgentId) {
      throw new BadRequestException('Only agent messages can be retried');
    }

    const status = target.card?.status;
    if (status === 'running') {
      throw new ConflictException('Agent turn is already running');
    }
    if (!isRetryableTurnStatus(status)) {
      throw new BadRequestException('Only failed or interrupted agent messages can be retried');
    }

    const triggerMessageId = target.card?.triggerMessageId;
    if (!triggerMessageId || !UUID_REGEX.test(triggerMessageId)) {
      throw new BadRequestException('Original trigger message is unavailable for retry');
    }

    const triggerRowRaw = await this.prisma.message.findFirst({
      where: { id: triggerMessageId, channelId: channelRow.id, deletedAt: null },
    });
    if (!triggerRowRaw) {
      throw new BadRequestException('Original trigger message was deleted or cannot be retried');
    }
    const triggerRow = triggerRowRaw as unknown as MessageRow;

    const targetOrgId = channelRow.organizationId ?? orgId;
    let knownAgents = await this.dispatcher.listAgents(targetOrgId);
    if (knownAgents.length === 0 && this.botmuxAdapter.isEnabled()) {
      await this.dispatcher.syncBotmuxAgents();
      knownAgents = await this.dispatcher.listAgents(targetOrgId);
    }
    const agent = knownAgents.find((a) => a.id === target.senderAgentId && !a.archived);
    if (!agent) {
      throw new BadRequestException('Agent is no longer available');
    }

    const enforceMembership = this.channelAccess.requiresAgentMembership(channelRow);
    if (enforceMembership && !(await this.channelAccess.isBotChannelMember(channelRow.id, agent.id))) {
      throw new ForbiddenException('Agent is not a member of this channel');
    }

    const turnStartedAt = Date.now();
    const initialAdapterMeta =
      target.adapterMeta && typeof target.adapterMeta === 'object'
        ? (() => {
            const hop = this.mentionPolicy.getAgentMentionHop(target.adapterMeta);
            return hop > 0 ? { agentMentionHop: hop } : null;
          })()
        : null;

    const resetRows = await this.prisma.message.updateManyAndReturn({
      where: {
        id: target.id,
        deletedAt: null,
        senderAgentId: agent.id,
        OR: RETRYABLE_TURN_STATUSES.map((retryable) => ({
          card: { path: ['status'], equals: retryable },
        })),
      },
      data: {
        content: '',
        attachments: Prisma.DbNull,
        botmuxSessionId: null,
        adapterMeta:
          initialAdapterMeta === null
            ? Prisma.DbNull
            : (initialAdapterMeta as unknown as Prisma.InputJsonValue),
        updatedAt: new Date(turnStartedAt),
        card: {
          title: agent.name,
          status: 'running',
          phase: 'connecting',
          triggerMessageId: triggerRow.id,
          ...(target.card?.attachmentSourceId
            ? { attachmentSourceId: target.card.attachmentSourceId }
            : {}),
          startedAt: turnStartedAt,
        } as unknown as Prisma.InputJsonValue,
      },
    });
    const resetPlaceholder = resetRows[0] as unknown as MessageRow | undefined;
    if (!resetPlaceholder) {
      throw new ConflictException('Message is already being retried or no longer retryable');
    }

    const reactions =
      (await this.messageMapper.getReactionsForMessages([resetPlaceholder.id])).get(
        resetPlaceholder.id,
      ) || [];
    await this.broadcast.broadcastChannel(
      {
        type: 'message.updated',
        payload: this.messageMapper.formatMessageRow(resetPlaceholder, 0, reactions),
      },
      channelRow,
    );

    const trimmed = triggerRow.content.trim();
    const attachments = Array.isArray(triggerRow.attachments) ? triggerRow.attachments : [];
    const threadId = triggerRow.threadId ?? undefined;
    const replyThreadId = target.threadId ?? null;
    const channelReplyMode = this.channelMapper.parseReplyMode(channelRow.replyMode);
    const nextHop = this.mentionPolicy.getAgentMentionHop(initialAdapterMeta);
    const baseOutboundUrl = (this.config.publicUrl || `http://127.0.0.1:${this.config.port}`).replace(/\/+$/, '');

    const ctx = await this.contextBuilder.buildContext({
      channelId: channelRow.id,
      threadId,
      saved: triggerRow,
      trimmed,
      attachments,
      knownAgents,
      targets: [agent],
    });

    const result = await this.turnDispatch.dispatchExistingPlaceholderTurn(resetPlaceholder, {
      agent,
      channelRow,
      channelReplyMode,
      threadId,
      replyThreadId,
      saved: triggerRow,
      trimmed,
      ctx,
      initialAdapterMeta,
      nextHop,
      turnStartedAt,
      baseOutboundUrl,
    });

    return {
      ok: result.dispatched,
      message: result.message,
      ...(result.error ? { error: result.error } : {}),
    };
  }

  async continueMentionRelay(params: {
    messageId: string;
    userId: string;
    orgId: string | null;
  }) {
    const { messageId, userId, orgId } = params;
    if (!UUID_REGEX.test(messageId)) {
      throw new NotFoundException('Message not found');
    }

    const found = await this.prisma.message.findFirst({
      where: { id: messageId, deletedAt: null },
      include: { channel: true },
    });
    if (!found) {
      throw new NotFoundException('Message not found');
    }

    const channelRow = found.channel as unknown as ChannelRow;
    const canAct = this.channelAccess.canActInChannel
      ? await this.channelAccess.canActInChannel(channelRow, userId)
      : await this.channelAccess.canReadChannel(channelRow, userId);
    if (!canAct || !this.channelAccess.channelBelongsToOrg(channelRow, orgId)) {
      throw new ForbiddenException('Forbidden');
    }
    if (channelRow.archived) {
      throw new BadRequestException('Channel is archived');
    }

    const target = found as unknown as MessageRow;
    const pause = this.mentionPolicy.getMentionHopPause(
      target.adapterMeta as Record<string, unknown> | null,
    );
    if (!pause) {
      throw new BadRequestException('Message has no paused agent relay to continue');
    }
    if (pause.status === 'resumed') {
      const reactions =
        (await this.messageMapper.getReactionsForMessages([target.id])).get(target.id) || [];
      return {
        ok: true,
        alreadyResumed: true,
        message: this.messageMapper.formatMessageRow(target, 0, reactions),
        dispatchedAgentIds: [] as string[],
      };
    }

    const targetOrgId = channelRow.organizationId ?? orgId;
    let knownAgents = await this.dispatcher.listAgents(targetOrgId);
    if (knownAgents.length === 0 && this.botmuxAdapter.isEnabled()) {
      await this.dispatcher.syncBotmuxAgents();
      knownAgents = await this.dispatcher.listAgents(targetOrgId);
    }

    const enforceMembership = this.channelAccess.requiresAgentMembership(channelRow);
    const channelAgentIds = enforceMembership
      ? new Set(
          (
            await this.prisma.channelMember.findMany({
              where: { channelId: channelRow.id, agentId: { not: null } },
              select: { agentId: true },
            })
          )
            .map((row) => row.agentId)
            .filter((id): id is string => Boolean(id)),
        )
      : new Set<string>();

    const knownById = new Map(knownAgents.map((agent) => [agent.id, agent]));
    const dispatchTargets = pause.blockedTargets
      .map((entry) => knownById.get(entry.id))
      .filter((agent): agent is NonNullable<typeof agent> => {
        if (!agent || agent.archived) return false;
        if (target.senderAgentId && agent.id === target.senderAgentId) return false;
        if (enforceMembership && !channelAgentIds.has(agent.id)) return false;
        return true;
      });
    if (dispatchTargets.length === 0) {
      throw new BadRequestException('No eligible agents available to continue');
    }

    // Build dispatch context BEFORE atomically claiming paused -> resumed, so context errors
    // never leave the pause state stuck as resumed with zero dispatched turns.
    const trimmed = target.content.trim();
    const attachments = Array.isArray(target.attachments) ? target.attachments : [];
    const threadId = target.threadId ?? undefined;
    const ctx = await this.contextBuilder.buildContext({
      channelId: channelRow.id,
      threadId,
      saved: target,
      trimmed,
      attachments,
      knownAgents,
      targets: dispatchTargets,
    });

    const resumedAt = Date.now();
    const resumedPause = {
      ...pause,
      status: 'resumed' as const,
      resumedAt,
      resumedByUserId: userId,
    };

    const updated = await this.writeMentionHopPause(target.id, resumedPause, pause.pausedAt);
    if (!updated) {
      const latest = (await this.prisma.message.findFirst({
        where: { id: target.id, deletedAt: null },
      })) as unknown as MessageRow | null;
      if (!latest) throw new NotFoundException('Message not found');
      const latestPause = this.mentionPolicy.getMentionHopPause(
        latest.adapterMeta as Record<string, unknown> | null,
      );
      if (latestPause?.status === 'resumed') {
        const reactions = (await this.messageMapper.getReactionsForMessages([latest.id])).get(latest.id) || [];
        return {
          ok: true,
          alreadyResumed: true,
          message: this.messageMapper.formatMessageRow(latest, 0, reactions),
          dispatchedAgentIds: [] as string[],
        };
      }
      throw new ConflictException('Agent relay state changed concurrently; please retry');
    }

    const handledSet = new Set<string>();
    const dispatchedAgentIds: string[] = [];
    const failedAgentIds: string[] = [];
    try {
      await this.turnDispatch.dispatchTargetList({
        channelRow, saved: updated, trimmed, threadId, ctx, targets: dispatchTargets, effectiveNextHop: 0,
        onTargetDispatched: (agentId, dispatchedOk) => {
          handledSet.add(agentId);
          if (dispatchedOk) dispatchedAgentIds.push(agentId);
          else failedAgentIds.push(agentId);
        },
      });
    } catch (error) {
      const remainingTargets = pause.blockedTargets.filter((entry) => !handledSet.has(entry.id));
      if (remainingTargets.length > 0) {
        const restoredPause = {
          status: 'paused' as const, reason: pause.reason, limit: pause.limit, hop: pause.hop,
          blockedTargets: remainingTargets, pausedAt: Math.max(Date.now(), resumedAt + 1),
        };
        const rolledBack = await this.writeMentionHopPause(target.id, restoredPause);
        if (rolledBack) {
          const reactions = (await this.messageMapper.getReactionsForMessages([rolledBack.id])).get(rolledBack.id) || [];
          await this.broadcast.broadcastChannel(
            { type: 'message.updated', payload: this.messageMapper.formatMessageRow(rolledBack, 0, reactions) },
            channelRow,
          );
        }
      }
      throw error;
    }

    const reactions = (await this.messageMapper.getReactionsForMessages([updated.id])).get(updated.id) || [];
    const formatted = this.messageMapper.formatMessageRow(updated, 0, reactions);
    await this.broadcast.broadcastChannel({ type: 'message.updated', payload: formatted }, channelRow);
    return {
      ok: dispatchedAgentIds.length > 0,
      alreadyResumed: false,
      message: formatted,
      dispatchedAgentIds,
      ...(failedAgentIds.length > 0 ? { failedAgentIds } : {}),
    };
  }

  private async writeMentionHopPause(
    messageId: string,
    pause: Record<string, unknown> & { pausedAt?: number; resumedAt?: number },
    expectedPausedAt?: number,
  ): Promise<MessageRow | undefined> {
    const updatedAt = new Date(pause.resumedAt ?? pause.pausedAt ?? Date.now());
    const rows = await this.prisma.$queryRaw<MessageRow[]>(Prisma.sql`
      UPDATE messages
      SET
        adapter_meta = jsonb_set(COALESCE(adapter_meta, '{}'::jsonb), '{mentionHopPause}', ${JSON.stringify(pause)}::jsonb, true),
        updated_at = ${updatedAt}
      WHERE id = ${messageId}::uuid
        AND deleted_at IS NULL
        ${
          expectedPausedAt !== undefined
            ? Prisma.sql`AND adapter_meta->'mentionHopPause'->>'status' = 'paused' AND (adapter_meta->'mentionHopPause'->>'pausedAt')::bigint = ${expectedPausedAt}::bigint`
            : Prisma.empty
        }
      RETURNING ${MESSAGE_RETURNING_COLS}
    `);
    return rows[0];
  }
}
