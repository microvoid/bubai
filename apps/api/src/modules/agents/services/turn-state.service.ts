import { Inject, Injectable, Optional } from '@nestjs/common';
import { Prisma, type AsyncAgentTurnContext, type ChatPrismaClient } from '@bubai/db';
import {
  normalizeProgressSnapshot,
  progressSnapshotEquals,
} from '@bubx/bot-adapters/progress';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../../common/constants/patterns.js';
import type { MessageRow } from '../../../common/events/domain-events.js';
import { BroadcastService } from '../../../realtime/broadcast.service.js';
import { MessageMapper } from '../../messages/mappers/message.mapper.js';
import { SteeredTurnTrackerService } from './steered-turn-tracker.service.js';
import { TurnReactionsService } from './turn-reactions.service.js';

export interface ActiveWorkingTurnRecord extends AsyncAgentTurnContext {
  turnId: string;
  channelId: string;
  lastActivityAt?: number;
}

@Injectable()
export class TurnStateService {
  static readonly PROGRESS_DB_WRITE_THROTTLE_MS = 1_500;
  static readonly ACTIVITY_DB_WRITE_THROTTLE_MS = 30_000;

  private readonly activeWorkingTurns = new Map<string, ActiveWorkingTurnRecord>();
  private readonly turnDbWriteState = new Map<
    string,
    { lastProgressWriteAt: number; lastActivityWriteAt: number }
  >();

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly broadcast: BroadcastService,
    private readonly messageMapper: MessageMapper,
    private readonly turnReactions: TurnReactionsService,
    @Optional() private readonly steeredTracker?: SteeredTurnTrackerService,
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
    this.turnDbWriteState.delete(turnId);
    return this.activeWorkingTurns.delete(turnId);
  }

  entries(): IterableIterator<[string, ActiveWorkingTurnRecord]> {
    return this.activeWorkingTurns.entries();
  }

  async hasRunningTopLevelTurn(channelId: string, botId: string): Promise<boolean> {
    for (const turn of this.activeWorkingTurns.values()) {
      if (turn.channelId === channelId && turn.botId === botId && !turn.threadId) {
        return true;
      }
    }
    if (!UUID_REGEX.test(channelId)) return false;
    const running = await this.prisma.message?.findFirst?.({
      where: {
        channelId,
        senderAgentId: botId,
        threadId: null,
        deletedAt: null,
        card: { path: ['status'], equals: 'running' },
      },
      select: { id: true },
    });
    return Boolean(running);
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
    if (!UUID_REGEX.test(turnId)) return undefined;
    const saved = await this.prisma.asyncAgentTurn?.findFirst?.({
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

  async listPersistedAsyncTurns(): Promise<ActiveWorkingTurnRecord[]> {
    const rows =
      (await this.prisma.asyncAgentTurn?.findMany?.({
        where: { settledSilently: false },
      })) ?? [];
    return rows.map((saved) => ({
      ...(saved.context as unknown as AsyncAgentTurnContext),
      turnId: saved.id,
      channelId: saved.channelId,
    }));
  }

  async pruneStaleSettledAsyncTurns(params: {
    now: number;
    idleTimeoutMs?: number;
    maxDurationMs?: number;
  }): Promise<number> {
    const rows =
      (await this.prisma.asyncAgentTurn?.findMany?.({
        where: { settledSilently: true },
        select: { id: true, context: true },
      })) ?? [];
    if (!rows.length) return 0;
    const hasIdleCap = typeof params.idleTimeoutMs === 'number' && params.idleTimeoutMs > 0;
    const hasMaxCap = typeof params.maxDurationMs === 'number' && params.maxDurationMs > 0;
    const staleIds = rows
      .filter((row) => {
        const ctx = (row.context ?? {}) as Partial<ActiveWorkingTurnRecord>;
        const startedAt = typeof ctx.startedAt === 'number' ? ctx.startedAt : 0;
        const lastActivity = typeof ctx.lastActivityAt === 'number' ? ctx.lastActivityAt : startedAt;
        return (
          (hasIdleCap && params.now - lastActivity >= params.idleTimeoutMs!) ||
          (hasMaxCap && params.now - startedAt >= params.maxDurationMs!)
        );
      })
      .map((row) => row.id);
    if (!staleIds.length) return 0;
    const res = await this.prisma.asyncAgentTurn.deleteMany({
      where: { id: { in: staleIds }, settledSilently: true },
    });
    return res.count;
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

  private isSilentTurn(turn: ActiveWorkingTurnRecord): boolean {
    return Boolean(
      turn.silent || (turn.initialAdapterMeta as Record<string, unknown> | null)?.silent,
    );
  }

  private extractScheduleId(meta: unknown): string | null {
    const raw = (meta as Record<string, unknown> | null)?.scheduleId;
    return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;
  }

  listPublicWorkingTurns(visibleChannelIds: Set<string>) {
    const out: ReturnType<TurnStateService['toPublicWorkingTurn']>[] = [];
    for (const turn of this.activeWorkingTurns.values()) {
      if (this.isSilentTurn(turn)) continue;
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
        this.turnDbWriteState.delete(turnId);
        removed.push(turn);
      }
    }
    for (const turn of removed) {
      if (!this.isSilentTurn(turn)) {
        await this.broadcast.broadcastChannel(
          { type: 'agent.idle', payload: { turnId: turn.turnId, channelId: turn.channelId, threadId: turn.threadId, botId: turn.botId } },
          turn.channelId,
        );
      }
      await this.turnReactions.settleTurnReaction({
        messageId: turn.triggerMessageId, channel: turn.channelId, botId: turn.botId, status: 'disconnected', useAsyncPush: true,
      });
      await this.steeredTracker?.clearDisconnectedHostTriggers({ hostTurnId: turn.turnId, channelId: turn.channelId, botId: turn.botId });
    }
  }

  async restoreWorkingTurnsForAgents(activeTurnIdsByAgent?: Record<string, string[]>): Promise<number> {
    if (!activeTurnIdsByAgent) return 0;
    const agentsByTurnId = new Map<string, Set<string>>();
    for (const [agentId, turnIds] of Object.entries(activeTurnIdsByAgent)) {
      if (!agentId || !Array.isArray(turnIds)) continue;
      for (const rawId of turnIds) {
        const turnId = typeof rawId === 'string' ? rawId.trim() : '';
        if (!UUID_REGEX.test(turnId)) continue;
        const owners = agentsByTurnId.get(turnId) ?? new Set<string>();
        owners.add(agentId);
        agentsByTurnId.set(turnId, owners);
      }
    }
    if (agentsByTurnId.size === 0) return 0;

    const missingIds: string[] = [];
    for (const [turnId, owners] of agentsByTurnId) {
      const existing = this.activeWorkingTurns.get(turnId);
      if (existing && owners.has(existing.botId)) void this.touchActiveTurn(existing).catch(() => {});
      else if (!existing) missingIds.push(turnId);
    }
    if (missingIds.length === 0) return 0;

    const rows = (await this.prisma.asyncAgentTurn?.findMany?.({ where: { id: { in: missingIds }, settledSilently: false } })) ?? [];
    let restored = 0;
    const now = Date.now();
    for (const saved of rows) {
      const ctx = saved.context as unknown as AsyncAgentTurnContext;
      if (!agentsByTurnId.get(saved.id)?.has(ctx.botId)) continue;
      const record: ActiveWorkingTurnRecord = { ...ctx, turnId: saved.id, channelId: saved.channelId, lastActivityAt: now };
      this.activeWorkingTurns.set(saved.id, record);
      await this.touchActiveTurn(record).catch(() => {});
      if (!this.isSilentTurn(record)) {
        await this.broadcast.broadcastChannel({ type: 'agent.working', payload: this.toPublicWorkingTurn(record) }, record.channelId);
        if (record.triggerMessageId) {
          await this.turnReactions?.markTurnWorking?.({
            messageId: record.triggerMessageId, channel: record.channelId, botId: record.botId, useAsyncPush: true,
          });
        }
      }
      restored += 1;
    }
    return restored;
  }

  async touchActiveTurn(turn: ActiveWorkingTurnRecord): Promise<void> {
    const now = Date.now();
    turn.lastActivityAt = now;
    if (!UUID_REGEX.test(turn.turnId)) return;
    const writeState = this.turnDbWriteState.get(turn.turnId);
    if (writeState && now - writeState.lastActivityWriteAt < TurnStateService.ACTIVITY_DB_WRITE_THROTTLE_MS) {
      return;
    }
    // Progress and heartbeat requests can land on another worker. Persist only
    // the activity timestamp, without overwriting newer context/progress fields.
    await this.prisma.$executeRaw(Prisma.sql`
      UPDATE async_agent_turns
      SET context = jsonb_set(context, '{lastActivityAt}', to_jsonb(GREATEST(
        COALESCE((context->>'lastActivityAt')::bigint, 0), ${now}::bigint
      )))
      WHERE id = ${turn.turnId}::uuid AND settled_silently = false
    `);
    this.turnDbWriteState.set(turn.turnId, {
      lastProgressWriteAt: writeState?.lastProgressWriteAt ?? 0,
      lastActivityWriteAt: now,
    });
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
    const now = Date.now();
    turn.lastActivityAt = now;
    if (progressSnapshotEquals(turn.progress, normalized)) {
      await this.touchActiveTurn(turn);
      return null;
    }
    const stamped = { ...normalized, updatedAt: Math.max(now, turn.progress?.updatedAt ?? 0) };
    const phaseChanged = turn.phase !== 'working';
    turn.progress = stamped;
    turn.phase = 'working';
    this.activeWorkingTurns.set(turn.turnId, turn);

    if (UUID_REGEX.test(turn.turnId)) {
      const writeState = this.turnDbWriteState.get(turn.turnId);
      const shouldPersist =
        phaseChanged ||
        !writeState ||
        now - writeState.lastProgressWriteAt >= TurnStateService.PROGRESS_DB_WRITE_THROTTLE_MS;
      if (shouldPersist) {
        await this.prisma.$executeRaw(Prisma.sql`
          UPDATE async_agent_turns
          SET context = jsonb_set(
            jsonb_set(
              jsonb_set(
                context,
                '{lastActivityAt}',
                to_jsonb(GREATEST(COALESCE((context->>'lastActivityAt')::bigint, 0), ${now}::bigint))
              ),
              '{phase}',
              '"working"'::jsonb
            ),
            '{progress}',
            ${JSON.stringify(stamped)}::jsonb
          )
          WHERE id = ${turn.turnId}::uuid AND settled_silently = false
        `);
        this.turnDbWriteState.set(turn.turnId, {
          lastProgressWriteAt: now,
          lastActivityWriteAt: now,
        });
      }
    }
    const payload = this.toPublicWorkingTurn(turn);
    if (!this.isSilentTurn(turn)) {
      await this.broadcast.broadcastChannel({ type: 'agent.working', payload }, turn.channelId);
    }
    const scheduleId = this.extractScheduleId(turn.initialAdapterMeta);
    if (scheduleId) {
      await this.broadcast.broadcastChannel(
        { type: 'schedule.progress', payload: { channelId: turn.channelId, scheduleId, turnId: turn.turnId, progress: stamped } },
        turn.channelId,
      );
    }
    return payload;
  }

  async applyMessageProgress(
    row: MessageRow,
    rawProgress: unknown,
    options?: {
      onFormatted?: (formatted: ReturnType<MessageMapper['formatMessageRow']>) => void;
    },
  ): Promise<MessageRow | null> {
    if (!row.card || row.card.status !== 'running') return null;
    const normalized = normalizeProgressSnapshot(rawProgress);
    if (!normalized) return null;
    if (progressSnapshotEquals(row.card.progress, normalized)) {
      await this.touchRunningTurn(row.id);
      return null;
    }
    const now = Date.now();
    const stamped = { ...normalized, updatedAt: Math.max(now, row.card.progress?.updatedAt ?? 0) };

    const updatedRows = await this.prisma.message.updateManyAndReturn({
      where: {
        id: row.id,
        deletedAt: null,
        card: { path: ['status'], equals: 'running' },
      },
      data: {
        card: {
          ...row.card,
          progress: stamped,
        } as unknown as Prisma.InputJsonValue,
        updatedAt: new Date(now),
      },
    });
    const updated = updatedRows[0] as unknown as MessageRow | undefined;

    if (updated) {
      const isSilentMessage = Boolean(
        (row.adapterMeta as Record<string, unknown> | null)?.silent ||
        (updated.adapterMeta as Record<string, unknown> | null)?.silent,
      );
      if (!isSilentMessage) {
        const reactions = (await this.messageMapper.getReactionsForMessages([updated.id])).get(updated.id) || [];
        const formatted = this.messageMapper.formatMessageRow(updated, 0, reactions);
        options?.onFormatted?.(formatted);
        await this.broadcast.broadcastChannel(
          { type: 'message.updated', payload: formatted },
          updated.channelId,
        );
      }
      const scheduleId =
        this.extractScheduleId(row.adapterMeta) ?? this.extractScheduleId(updated.adapterMeta);
      if (scheduleId) {
        await this.broadcast.broadcastChannel(
          { type: 'schedule.progress', payload: { channelId: updated.channelId, scheduleId, turnId: updated.id, progress: stamped } },
          updated.channelId,
        );
      }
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
