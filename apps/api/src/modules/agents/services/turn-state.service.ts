import { Inject, Injectable } from '@nestjs/common';
import {
  and,
  asyncAgentTurns,
  eq,
  isNull,
  messages,
  sql,
  type AsyncAgentTurnContext,
  type ChatDb,
} from '@buzz-botmux/db';
import {
  normalizeProgressSnapshot,
  progressSnapshotEquals,
} from '@bubx/bot-adapters/progress';
import { DRIZZLE_DB } from '../../../common/constants/injection-tokens.js';
import type { MessageRow } from '../../../common/events/domain-events.js';
import { BroadcastService } from '../../../realtime/broadcast.service.js';
import { MessageMapper } from '../../messages/mappers/message.mapper.js';
import { TurnReactionsService } from './turn-reactions.service.js';

export interface ActiveWorkingTurnRecord extends AsyncAgentTurnContext {
  turnId: string;
  channelId: string;
}

@Injectable()
export class TurnStateService {
  private readonly activeWorkingTurns = new Map<string, ActiveWorkingTurnRecord>();

  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
    private readonly broadcast: BroadcastService,
    private readonly messageMapper: MessageMapper,
    private readonly turnReactions: TurnReactionsService,
  ) {}

  getActiveTurn(turnId: string): ActiveWorkingTurnRecord | undefined {
    return this.activeWorkingTurns.get(turnId);
  }

  hasActiveTurn(turnId: string): boolean {
    return this.activeWorkingTurns.has(turnId);
  }

  setActiveTurn(turnId: string, record: ActiveWorkingTurnRecord): void {
    this.activeWorkingTurns.set(turnId, record);
  }

  deleteActiveTurn(turnId: string): boolean {
    return this.activeWorkingTurns.delete(turnId);
  }

  entries(): IterableIterator<[string, ActiveWorkingTurnRecord]> {
    return this.activeWorkingTurns.entries();
  }

  async findAsyncTurn(
    turnId: string,
    includeSettled = false,
  ): Promise<ActiveWorkingTurnRecord | undefined> {
    const active = this.activeWorkingTurns.get(turnId);
    if (active) return active;
    const [saved] = await this.db
      .select()
      .from(asyncAgentTurns)
      .where(
        and(
          eq(asyncAgentTurns.id, turnId),
          includeSettled ? undefined : eq(asyncAgentTurns.settledSilently, false),
        ),
      );
    if (saved) {
      return { ...saved.context, turnId: saved.id, channelId: saved.channelId };
    }
    return undefined;
  }

  toPublicWorkingTurn(turn: ActiveWorkingTurnRecord) {
    return {
      turnId: turn.turnId,
      channelId: turn.channelId,
      threadId: turn.threadId,
      botId: turn.botId,
      botName: turn.botName,
      startedAt: turn.startedAt,
      phase: turn.phase,
      ...(turn.progress ? { progress: turn.progress } : {}),
    };
  }

  listPublicWorkingTurns(visibleChannelIds: Set<string>) {
    const out: ReturnType<TurnStateService['toPublicWorkingTurn']>[] = [];
    for (const turn of this.activeWorkingTurns.values()) {
      if (visibleChannelIds.has(turn.channelId)) {
        out.push(this.toPublicWorkingTurn(turn));
      }
    }
    return out;
  }

  async clearWorkingTurnsForAgents(agentIds: string[]): Promise<void> {
    if (!agentIds.length) return;
    const targets = new Set(agentIds);
    const removed: ActiveWorkingTurnRecord[] = [];
    for (const [turnId, turn] of this.activeWorkingTurns.entries()) {
      if (targets.has(turn.botId)) {
        this.activeWorkingTurns.delete(turnId);
        removed.push(turn);
      }
    }
    for (const turn of removed) {
      await this.broadcast.broadcastChannel(
        {
          type: 'agent.idle',
          payload: {
            turnId: turn.turnId,
            channelId: turn.channelId,
            threadId: turn.threadId,
            botId: turn.botId,
          },
        },
        turn.channelId,
      );
      await this.turnReactions.settleTurnReaction({
        messageId: turn.triggerMessageId,
        channel: turn.channelId,
        botId: turn.botId,
        status: 'disconnected',
        useAsyncPush: true,
      });
    }
  }

  async applyActiveTurnProgress(turn: ActiveWorkingTurnRecord, rawProgress: unknown) {
    const normalized = normalizeProgressSnapshot(rawProgress);
    if (!normalized) return null;
    turn.progress = normalized;
    turn.phase = 'working';
    const payload = this.toPublicWorkingTurn(turn);
    await this.broadcast.broadcastChannel({ type: 'agent.working', payload }, turn.channelId);
    return payload;
  }

  async applyMessageProgress(row: MessageRow, rawProgress: unknown): Promise<MessageRow | null> {
    if (!row.card || row.card.status !== 'running') return null;
    const normalized = normalizeProgressSnapshot(rawProgress);
    if (!normalized) return null;
    if (progressSnapshotEquals(row.card.progress, normalized)) return null;

    const [updated] = await this.db
      .update(messages)
      .set({
        card: {
          ...row.card,
          progress: normalized,
        },
      })
      .where(
        and(
          eq(messages.id, row.id),
          isNull(messages.deletedAt),
          sql`${messages.card}->>'status' = 'running'`,
        ),
      )
      .returning();

    if (updated) {
      const reactions = (await this.messageMapper.getReactionsForMessages([updated.id])).get(updated.id) || [];
      await this.broadcast.broadcastChannel(
        {
          type: 'message.updated',
          payload: this.messageMapper.formatMessageRow(updated, 0, reactions),
        },
        updated.channelId,
      );
      return updated;
    }
    return null;
  }

  async findBotTurnMessage(messageId: string): Promise<MessageRow | undefined> {
    const [row] = await this.db
      .select()
      .from(messages)
      .where(and(eq(messages.id, messageId), isNull(messages.deletedAt)))
      .limit(1);
    return row;
  }
}
