import { Inject, Injectable } from '@nestjs/common';
import type { ChatPrismaClient } from '@bubai/db';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../../common/constants/patterns.js';
import type { ChannelRow } from '../../../common/events/domain-events.js';
import { TurnReactionsService, type TurnReactionTerminalStatus } from './turn-reactions.service.js';

interface TrackedSteerEntry {
  channelId: string;
  threadId: string | null;
  botId: string;
  useAsyncPush: boolean;
  updatedAt: number;
  triggerMessageIds: Set<string>;
}

export interface HostSteeredSettlement {
  consumedTriggerIds: string[];
  unconsumedTriggerIds: string[];
  repositionedCreatedAt: Date | null;
}

const MAX_TRACKED_HOSTS = 2_000;
const TRACKED_HOST_TTL_MS = 6 * 60 * 60 * 1_000;
const MAX_STEERED_IDS_PER_TURN = 20;

function extractUuidList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!UUID_REGEX.test(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_STEERED_IDS_PER_TURN) break;
  }
  return out;
}

@Injectable()
export class SteeredTurnTrackerService {
  private readonly byHostTurnId = new Map<string, TrackedSteerEntry>();

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly turnReactions: TurnReactionsService,
  ) {}

  private pruneStale(now = Date.now()): void {
    for (const [hostId, entry] of this.byHostTurnId) {
      if (now - entry.updatedAt > TRACKED_HOST_TTL_MS) {
        this.byHostTurnId.delete(hostId);
      }
    }
    while (this.byHostTurnId.size > MAX_TRACKED_HOSTS) {
      const oldest = this.byHostTurnId.keys().next().value;
      if (!oldest) break;
      this.byHostTurnId.delete(oldest);
    }
  }

  /**
   * Handle reaction lifecycle for a silently absorbed turn:
   * - `steer` bound to a live same-bot, same-channel host keeps `👀` until the host settles.
   * - `coalesce` or unbound/foreign `steer` clears `👀` via `disconnected` (never premature `✅`).
   */
  async handleAbsorbedTurnReaction(params: {
    absorbMode: 'steer' | 'coalesce';
    hostTurnId: string;
    triggerMessageId?: string | null;
    channelId: string;
    threadId?: string | null;
    botId: string;
    useAsyncPush: boolean;
    hostActiveInMemory?: boolean;
  }): Promise<boolean> {
    if (params.absorbMode === 'steer') {
      const bound = await this.registerSteeredTrigger(params);
      if (bound) return true;
    }
    await this.turnReactions.settleTurnReaction({
      messageId: params.triggerMessageId,
      channel: params.channelId,
      botId: params.botId,
      status: 'disconnected',
      useAsyncPush: params.useAsyncPush,
    });
    return false;
  }

  async registerSteeredTrigger(params: {
    hostTurnId: string;
    triggerMessageId?: string | null;
    channelId: string;
    threadId?: string | null;
    botId: string;
    useAsyncPush: boolean;
    hostActiveInMemory?: boolean;
  }): Promise<boolean> {
    const { hostTurnId, triggerMessageId, channelId, botId, useAsyncPush } = params;
    if (!UUID_REGEX.test(hostTurnId)) return false;
    const trimmedTrigger = typeof triggerMessageId === 'string' ? triggerMessageId.trim() : '';
    if (!UUID_REGEX.test(trimmedTrigger)) return false;

    const existing = this.byHostTurnId.get(hostTurnId);
    if (existing && (existing.channelId !== channelId || existing.botId !== botId)) {
      return false;
    }

    let hostOwnedAndRunning = Boolean(params.hostActiveInMemory);
    if (!hostOwnedAndRunning) {
      const [runningMsg, runningAsync] = await Promise.all([
        this.prisma.message?.findFirst?.({
          where: {
            id: hostTurnId,
            channelId,
            senderAgentId: botId,
            deletedAt: null,
            card: { path: ['status'], equals: 'running' },
          },
          select: { id: true },
        }),
        this.prisma.asyncAgentTurn?.findFirst?.({
          where: { id: hostTurnId, channelId, settledSilently: false },
          select: { id: true, context: true },
        }),
      ]);
      const asyncBotId = (runningAsync?.context as { botId?: unknown } | null)?.botId;
      hostOwnedAndRunning = Boolean(runningMsg || (runningAsync && asyncBotId === botId));
    }
    if (!hostOwnedAndRunning) return false;

    const now = Date.now();
    this.pruneStale(now);
    const entry: TrackedSteerEntry = existing ?? {
      channelId,
      threadId: params.threadId ?? null,
      botId,
      useAsyncPush,
      updatedAt: now,
      triggerMessageIds: new Set<string>(),
    };
    entry.updatedAt = now;
    if (entry.triggerMessageIds.size < MAX_STEERED_IDS_PER_TURN) {
      entry.triggerMessageIds.add(trimmedTrigger);
    }
    this.byHostTurnId.set(hostTurnId, entry);
    return true;
  }

  private peekTrackedTriggerIds(params: {
    hostTurnId: string;
    channelId: string;
    botId: string;
  }): string[] {
    const entry = this.byHostTurnId.get(params.hostTurnId);
    if (!entry || entry.channelId !== params.channelId || entry.botId !== params.botId) return [];
    return [...entry.triggerMessageIds];
  }

  private clearTrackedHost(params: { hostTurnId: string; channelId: string; botId: string }): void {
    const entry = this.byHostTurnId.get(params.hostTurnId);
    if (!entry || entry.channelId !== params.channelId || entry.botId !== params.botId) return;
    this.byHostTurnId.delete(params.hostTurnId);
  }

  async clearDisconnectedHostTriggers(params: {
    hostTurnId: string;
    channelId: string;
    botId: string;
  }): Promise<void> {
    const entry = this.byHostTurnId.get(params.hostTurnId);
    if (!entry || entry.channelId !== params.channelId || entry.botId !== params.botId) return;
    this.byHostTurnId.delete(params.hostTurnId);
    for (const messageId of entry.triggerMessageIds) {
      await this.turnReactions.settleTurnReaction({
        messageId,
        channel: entry.channelId,
        botId: entry.botId,
        status: 'disconnected',
        useAsyncPush: entry.useAsyncPush,
      });
    }
  }

  /**
   * Non-destructively resolve validated steered triggers and repositioned `createdAt`
   * BEFORE the settlement DB transaction. Call `finalizeHostSteeredSettlement` only
   * after the DB transaction commits so duplicate/raced calls never drop tracked IDs.
   */
  async resolveHostSteeredSettlement(params: {
    hostTurnId: string;
    channelId: string;
    threadId?: string | null;
    botId: string;
    hostTriggerMessageId?: string | null;
    adapterMeta?: Record<string, unknown> | null;
    finishedAt: number;
    allowReposition: boolean;
  }): Promise<HostSteeredSettlement> {
    const trackedIds = this.peekTrackedTriggerIds({
      hostTurnId: params.hostTurnId,
      channelId: params.channelId,
      botId: params.botId,
    });
    const metaConsumed = extractUuidList(params.adapterMeta?.steeredTriggerMessageIds);
    const metaUnconsumed = extractUuidList(params.adapterMeta?.unconsumedSteerTriggerMessageIds);
    const unconsumedSet = new Set(metaUnconsumed);

    const candidateConsumed: string[] = [];
    const seenConsumed = new Set<string>();
    for (const id of [...trackedIds, ...metaConsumed]) {
      if (id === params.hostTriggerMessageId || unconsumedSet.has(id) || seenConsumed.has(id)) continue;
      seenConsumed.add(id);
      candidateConsumed.push(id);
      if (candidateConsumed.length >= MAX_STEERED_IDS_PER_TURN) break;
    }
    const candidateUnconsumed = metaUnconsumed.filter((id) => id !== params.hostTriggerMessageId);
    const allCandidates = [...new Set([...candidateConsumed, ...candidateUnconsumed])];
    if (allCandidates.length === 0) {
      return { consumedTriggerIds: [], unconsumedTriggerIds: [], repositionedCreatedAt: null };
    }

    const threadId = params.threadId ?? null;
    const rows =
      (await this.prisma.message?.findMany?.({
        where: {
          id: { in: allCandidates },
          channelId: params.channelId,
          deletedAt: null,
          ...(threadId ? { OR: [{ threadId }, { id: threadId }] } : { threadId: null }),
        },
        select: { id: true, createdAt: true },
      })) ?? [];
    const createdAtById = new Map<string, number>();
    for (const row of rows) {
      createdAtById.set(
        row.id,
        row.createdAt instanceof Date ? row.createdAt.getTime() : Number(row.createdAt),
      );
    }

    const consumedTriggerIds = candidateConsumed.filter((id) => createdAtById.has(id));
    const unconsumedTriggerIds = candidateUnconsumed.filter((id) => createdAtById.has(id));
    let latestConsumedMs = 0;
    for (const id of consumedTriggerIds) {
      const ts = createdAtById.get(id) ?? 0;
      if (ts > latestConsumedMs) latestConsumedMs = ts;
    }
    const repositionedCreatedAt =
      params.allowReposition && consumedTriggerIds.length > 0
        ? new Date(Math.max(params.finishedAt, latestConsumedMs + 1))
        : null;

    return { consumedTriggerIds, unconsumedTriggerIds, repositionedCreatedAt };
  }

  async finalizeHostSteeredSettlement(params: {
    hostTurnId: string;
    channel: ChannelRow | string;
    channelId: string;
    botId: string;
    status: TurnReactionTerminalStatus;
    useAsyncPush: boolean;
    settlement: HostSteeredSettlement;
  }): Promise<void> {
    this.clearTrackedHost({
      hostTurnId: params.hostTurnId,
      channelId: params.channelId,
      botId: params.botId,
    });
    for (const messageId of params.settlement.consumedTriggerIds) {
      await this.turnReactions.settleTurnReaction({
        messageId,
        channel: params.channel,
        botId: params.botId,
        status: params.status,
        useAsyncPush: params.useAsyncPush,
      });
    }
    for (const messageId of params.settlement.unconsumedTriggerIds) {
      await this.turnReactions.settleTurnReaction({
        messageId,
        channel: params.channel,
        botId: params.botId,
        status: 'disconnected',
        useAsyncPush: params.useAsyncPush,
      });
    }
  }
}
