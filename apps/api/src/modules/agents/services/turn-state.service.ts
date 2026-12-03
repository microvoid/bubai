import { Inject, Injectable } from '@nestjs/common';
import { Prisma, type AsyncAgentTurnContext, type ChatPrismaClient } from '@buzz-botmux/db';
import {
  normalizeProgressSnapshot,
  progressSnapshotEquals,
} from '@bubx/bot-adapters/progress';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import type { MessageRow } from '../../../common/events/domain-events.js';
import { BroadcastService } from '../../../realtime/broadcast.service.js';
import { MessageMapper } from '../../messages/mappers/message.mapper.js';
import { TurnReactionsService } from './turn-reactions.service.js';

export interface ActiveWorkingTurnRecord extends AsyncAgentTurnContext {
  turnId: string;
  channelId: string;
  lastActivityAt?: number;
}

@Injectable()
export class TurnStateService {
  private readonly activeWorkingTurns = new Map<string, ActiveWorkingTurnRecord>();

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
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
    return this.loadPersistedAsyncTurn(turnId, includeSettled);
  }

  async loadPersistedAsyncTurn(
    turnId: string,
    includeSettled = false,
  ): Promise<ActiveWorkingTurnRecord | undefined> {
    const saved = await this.prisma.asyncAgentTurn.findFirst({
      where: {
        id: turnId,
        ...(includeSettled ? {} : { settledSilently: false }),
      },
    });
    if (saved) {
      return {
        ...(saved.context as unknown as AsyncAgentTurnContext),
        turnId: saved.id,
        channelId: saved.channelId,
      };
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

  async touchActiveTurn(turn: ActiveWorkingTurnRecord): Promise<void> {
    turn.lastActivityAt = Date.now();
    // Progress and heartbeat requests can land on another worker. Persist only
    // the activity timestamp, without overwriting newer context/progress fields.
    await this.prisma.$executeRaw(Prisma.sql`
      UPDATE async_agent_turns
      SET context = jsonb_set(context, '{lastActivityAt}', to_jsonb(GREATEST(
        COALESCE((context->>'lastActivityAt')::bigint, 0), ${turn.lastActivityAt}::bigint
      )))
      WHERE id = ${turn.turnId}::uuid AND settled_silently = false
    `);
  }

  async touchRunningTurn(messageId: string): Promise<boolean> {
    const res = await this.prisma.message.updateMany({
      where: {
        id: messageId,
        deletedAt: null,
        card: { path: ['status'], equals: 'running' },
      },
      data: {
        updatedAt: new Date(),
      },
    });
    return res.count > 0;
  }

  async applyActiveTurnProgress(turn: ActiveWorkingTurnRecord, rawProgress: unknown) {
    const normalized = normalizeProgressSnapshot(rawProgress);
    if (!normalized) return null;
    await this.touchActiveTurn(turn);
    if (progressSnapshotEquals(turn.progress, normalized)) return null;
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
    if (progressSnapshotEquals(row.card.progress, normalized)) {
      await this.touchRunningTurn(row.id);
      return null;
    }

    const updatedRows = await this.prisma.message.updateManyAndReturn({
      where: {
        id: row.id,
        deletedAt: null,
        card: { path: ['status'], equals: 'running' },
      },
      data: {
        card: {
          ...row.card,
          progress: normalized,
        } as unknown as Prisma.InputJsonValue,
        updatedAt: new Date(),
      },
    });
    const updated = updatedRows[0] as unknown as MessageRow | undefined;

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
    const row = await this.prisma.message.findFirst({
      where: { id: messageId, deletedAt: null },
    });
    return (row as unknown as MessageRow | null) ?? undefined;
  }
}
