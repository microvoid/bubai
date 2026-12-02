import { Inject, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  and,
  channels,
  eq,
  isNotNull,
  isNull,
  lt,
  messages,
  sql,
  type AgentProgressSnapshot,
  type ChatDb,
  type MessageCardData,
} from '@buzz-botmux/db';
import type { BotmuxSession } from '@bubx/bot-adapters/runtimes/botmux/client';
import { finalizeProgressSnapshot } from '@bubx/bot-adapters/progress';
import { DRIZZLE_DB } from '../../../common/constants/injection-tokens.js';
import {
  BOTMUX_RESULT_GRACE_MS,
  BOTMUX_TRIGGER_SUMMARY_PREFIX,
} from '../../../common/constants/patterns.js';
import {
  MessageCreatedEvent,
  SessionsChangedEvent,
  type MessageRow,
} from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import { BroadcastService } from '../../../realtime/broadcast.service.js';
import { MessageMapper } from '../../messages/mappers/message.mapper.js';
import { BotmuxAgentAdapter } from '../adapters/botmux-agent.adapter.js';
import { AntigravityResultService } from './antigravity-result.service.js';
import { TurnReactionsService } from './turn-reactions.service.js';
import { TurnSettlementService } from './turn-settlement.service.js';
import { TurnStateService } from './turn-state.service.js';

@Injectable()
export class BotmuxReconciliationService {
  private readonly logger = new Logger(BotmuxReconciliationService.name);

  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
    private readonly config: AppConfigService,
    private readonly events: EventEmitter2,
    private readonly broadcast: BroadcastService,
    private readonly messageMapper: MessageMapper,
    private readonly turnReactions: TurnReactionsService,
    private readonly turnState: TurnStateService,
    private readonly turnSettlement: TurnSettlementService,
    private readonly botmuxAdapter: BotmuxAgentAdapter,
    private readonly antigravityResult: AntigravityResultService,
  ) {}

  async pollBotmuxTurns(): Promise<void> {
    if (!this.botmuxAdapter.isEnabled()) return;
    const pending = await this.db
      .select()
      .from(messages)
      .where(
        and(
          isNotNull(messages.senderAgentId),
          isNull(messages.deletedAt),
          sql`${messages.card}->>'status' = 'running'`,
          sql`${messages.card}->>'summary' LIKE ${`${BOTMUX_TRIGGER_SUMMARY_PREFIX}%`}`,
        ),
      );
    let sessions: Promise<BotmuxSession[]> | undefined;
    const results = await Promise.allSettled(
      pending.map((row) =>
        this.reconcileBotmuxTurn(row, () => (sessions ??= this.botmuxAdapter.getSessions())),
      ),
    );
    for (const result of results) {
      if (result.status === 'rejected') {
        this.logger.error(`Botmux reply writeback failed: ${String(result.reason)}`);
      }
    }
    if (results.some((result) => result.status === 'fulfilled' && result.value)) {
      const latest = await (sessions ?? this.botmuxAdapter.getSessions());
      this.events.emit(EventNames.SessionsChanged, new SessionsChangedEvent(latest));
    }
  }

  async expireUntrackedBotTurns(): Promise<void> {
    const timeoutMs = this.config.botTurnTimeoutMs;
    if (timeoutMs === undefined) return;
    const expired = await this.db
      .select()
      .from(messages)
      .where(
        and(
          isNotNull(messages.senderAgentId),
          isNull(messages.deletedAt),
          lt(messages.createdAt, new Date(Date.now() - timeoutMs)),
          sql`${messages.card}->>'status' = 'running'`,
          this.botmuxAdapter.isEnabled()
            ? sql`(
                ${messages.botmuxSessionId} IS NULL OR
                coalesce(${messages.card}->>'summary', '') NOT LIKE ${`${BOTMUX_TRIGGER_SUMMARY_PREFIX}%`}
              )`
            : undefined,
        ),
      );
    const results = await Promise.allSettled(
      expired.map((row) =>
        this.turnSettlement.settleBotTurn(row, { content: '等待回复超时', status: 'timeout' }),
      ),
    );
    for (const result of results) {
      if (result.status === 'rejected') {
        this.logger.error(`Bot turn timeout writeback failed: ${String(result.reason)}`);
      }
    }
  }

  private async reconcileBotmuxTurn(
    row: MessageRow,
    getSessions: () => Promise<BotmuxSession[]>,
  ): Promise<boolean> {
    const { botmuxSessionId: sessionId, senderAgentId: botId, channelId, card } = row;
    const triggerId = card?.summary?.slice(BOTMUX_TRIGGER_SUMMARY_PREFIX.length);
    if (!sessionId || !botId || !card || !triggerId) return false;

    const age = Date.now() - (row.updatedAt ?? row.createdAt).getTime();
    const result = await this.botmuxAdapter.pollTriggerResult(sessionId, triggerId).catch(() => undefined);
    const bot = this.botmuxAdapter.getCachedBots().find((item) => item.larkAppId === botId);
    const latestProgress: AgentProgressSnapshot | undefined = card.progress;

    let content: string | undefined;
    let status: MessageCardData['status'] = 'failed';
    let settled = false;

    if (result?.state === 'completed') {
      const trimmedOutput = result.output?.content?.trim() || '';
      const hasTools = Boolean(latestProgress && (latestProgress.toolCount > 0 || latestProgress.steps.length > 0));
      content = trimmedOutput || (hasTools ? '' : '（任务已完成，无文本输出）');
      status = 'completed';
      settled = true;
    } else if (result?.state === 'interrupted') {
      content = result.output?.content?.trim() || '';
      status = 'interrupted';
      settled = true;
    } else if (result?.state === 'failed') {
      content = await this.antigravityResult.describeBotmuxTurnFailure(result);
      status = 'failed';
      settled = true;
    } else if (result?.state === 'not_found' && age >= BOTMUX_RESULT_GRACE_MS) {
      content = result.error || '未能获取本轮回复';
      status = 'failed';
      settled = true;
    } else if (
      result?.state === 'running' &&
      age >= BOTMUX_RESULT_GRACE_MS &&
      this.config.isLocalBotmux &&
      (!bot || bot.cliId === 'antigravity')
    ) {
      const session = (await getSessions()).find((item) => item.sessionId === sessionId);
      if (this.antigravityResult.isLocalAntigravitySession(session, botId)) {
        const sessionIdle = this.antigravityResult.isIdleLocalAntigravitySession(session, botId);
        const outcome = await this.antigravityResult.readAntigravityTurnOutcome({
          triggerId,
          botId,
          channelId,
          placeholderMessageId: row.id,
          createdAt: row.createdAt,
          requireSealedTurn: !sessionIdle,
        });
        if (outcome?.status === 'completed') {
          content = outcome.content;
          status = 'completed';
          settled = true;
        } else if (
          sessionIdle &&
          outcome?.status === 'no_reply' &&
          !session?.backgroundTaskCount &&
          !session?.busySinceAt
        ) {
          content = '会话已返回空闲，本轮未生成回复';
          status = 'failed';
          settled = true;
        }
      }
    }

    if (
      !settled &&
      this.config.botTurnTimeoutMs !== undefined &&
      Date.now() - row.createdAt.getTime() >= this.config.botTurnTimeoutMs
    ) {
      content = '等待回复超时';
      status = 'timeout';
      settled = true;
    }
    if (!settled) {
      if (latestProgress) {
        await this.turnState.applyMessageProgress(row, latestProgress);
      }
      return false;
    }

    const settledProgress = finalizeProgressSnapshot(
      latestProgress,
      status === 'completed' ? 'completed' : 'failed',
    );
    const finishedAt = Date.now();
    const startedAt = card.startedAt ?? row.createdAt.getTime();
    const [updated] = await this.db
      .update(messages)
      .set({
        content: content ?? '',
        card: {
          title: card.title,
          status,
          ...(card.parallel ? { parallel: true } : {}),
          ...(card.triggerMessageId ? { triggerMessageId: card.triggerMessageId } : {}),
          startedAt,
          finishedAt,
          summary: status === 'completed' ? `Botmux turn completed (${triggerId})` : content || status,
          ...(settledProgress ? { progress: settledProgress } : {}),
        },
      })
      .where(
        and(
          eq(messages.id, row.id),
          eq(messages.botmuxSessionId, sessionId),
          isNull(messages.deletedAt),
          sql`${messages.card}->>'status' = 'running'`,
          sql`${messages.card}->>'summary' = ${card.summary}`,
        ),
      )
      .returning();
    if (!updated) return false;

    const reactions = (await this.messageMapper.getReactionsForMessages([updated.id])).get(updated.id) || [];
    await this.broadcast.broadcastChannel(
      {
        type: 'message.updated',
        payload: this.messageMapper.formatMessageRow(updated, 0, reactions),
      },
      updated.channelId,
    );
    await this.turnReactions.settleTurnReaction({
      messageId: card.triggerMessageId,
      channel: updated.channelId,
      botId,
      status,
      useAsyncPush: false,
    });
    if (status === 'completed' && updated.senderAgentId && updated.content.trim()) {
      const [channelRow] = await this.db
        .select()
        .from(channels)
        .where(eq(channels.id, updated.channelId))
        .limit(1);
      if (channelRow && !channelRow.archived) {
        this.events.emit(
          EventNames.MessageCreated,
          new MessageCreatedEvent(channelRow, updated, this.messageMapper.formatMessageRow(updated), {
            dispatchAgents: true,
            notifyMobile: false,
          }),
        );
      }
    }
    return true;
  }
}
