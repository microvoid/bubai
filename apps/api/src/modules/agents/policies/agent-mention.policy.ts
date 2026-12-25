import { Injectable } from '@nestjs/common';
import { DEFAULT_MAX_AGENT_MENTION_HOPS } from '../../../common/constants/patterns.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import type { ResolvedAgent } from '../adapters/agent-adapter.interface.js';

export { DEFAULT_MAX_AGENT_MENTION_HOPS };

export type MentionHopPauseReason = 'hop_limit' | 'loop_detected';

export interface MentionHopPauseTarget {
  id: string;
  name: string;
}

export interface MentionHopPauseMeta {
  status: 'paused' | 'resumed';
  reason: MentionHopPauseReason;
  limit: number;
  hop: number;
  blockedTargets: MentionHopPauseTarget[];
  pausedAt: number;
  resumedAt?: number;
  resumedByUserId?: string;
}

export interface StructuredMention {
  id: string;
  role?: 'agent' | 'human';
  name?: string;
}

export interface SelectAgentReplyTargetsInput {
  content: string;
  mentions?: readonly StructuredMention[];
  knownAgents: ResolvedAgent[];
  channelAgentIds: ReadonlySet<string>;
  autoReplyBotIds: ReadonlySet<string>;
  enforceChannelMembership: boolean;
  senderAgentId?: string | null;
  currentHop?: number;
  maxAgentMentionHops?: number;
  findMentionedAgents: (content: string, agents: ResolvedAgent[]) => ResolvedAgent[];
}

export interface SelectAgentReplyTargetsResult {
  targets: ResolvedAgent[];
  blockedTargets: ResolvedAgent[];
  nextHop: number;
  hopLimitReached: boolean;
}

export interface RecentRelayMessageSample {
  senderAgentId: string | null;
  content: string;
  createdAtMs: number;
  adapterMeta?: Record<string, unknown> | null;
}

const LOOP_WINDOW_MS = 10 * 60_000;
const LOOP_MAX_CHAIN_MESSAGES = 12;

function normalizeLoopText(content: string): string {
  return content.trim().toLowerCase().replace(/\s+/g, ' ');
}

@Injectable()
export class AgentMentionPolicy {
  readonly maxAgentMentionHops: number;

  constructor(config: AppConfigService) {
    this.maxAgentMentionHops =
      typeof config.maxAgentMentionHops === 'number' &&
      Number.isFinite(config.maxAgentMentionHops) &&
      config.maxAgentMentionHops >= 0
        ? Math.floor(config.maxAgentMentionHops)
        : this.parseMaxAgentMentionHops(config.maxAgentMentionHopsRaw);
  }

  parseMaxAgentMentionHops(rawValue: string | undefined): number {
    if (rawValue === undefined || rawValue.trim() === '') {
      return DEFAULT_MAX_AGENT_MENTION_HOPS;
    }
    const parsed = Number(rawValue);
    if (!Number.isFinite(parsed) || parsed < 0) {
      return DEFAULT_MAX_AGENT_MENTION_HOPS;
    }
    return Math.floor(parsed);
  }

  resolveEffectiveMaxAgentMentionHops(channelMaxHops?: number | null): number {
    if (
      typeof channelMaxHops === 'number' &&
      Number.isFinite(channelMaxHops) &&
      channelMaxHops >= 0
    ) {
      return Math.floor(channelMaxHops);
    }
    return this.maxAgentMentionHops;
  }

  getAgentMentionHop(adapterMeta?: Record<string, unknown> | null): number {
    const raw = adapterMeta?.agentMentionHop;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
      return Math.floor(raw);
    }
    return 0;
  }

  getMentionHopPause(adapterMeta?: Record<string, unknown> | null): MentionHopPauseMeta | null {
    const raw = adapterMeta?.mentionHopPause;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const rec = raw as Record<string, unknown>;
    const status = rec.status === 'paused' || rec.status === 'resumed' ? rec.status : null;
    const reason: MentionHopPauseReason =
      rec.reason === 'loop_detected' ? 'loop_detected' : 'hop_limit';
    const limit =
      typeof rec.limit === 'number' && Number.isFinite(rec.limit) && rec.limit >= 0
        ? Math.floor(rec.limit)
        : null;
    const hop =
      typeof rec.hop === 'number' && Number.isFinite(rec.hop) && rec.hop >= 0
        ? Math.floor(rec.hop)
        : null;
    const pausedAt =
      typeof rec.pausedAt === 'number' && Number.isFinite(rec.pausedAt) && rec.pausedAt > 0
        ? rec.pausedAt
        : null;
    if (!status || limit === null || hop === null || pausedAt === null) return null;

    const rawTargets = Array.isArray(rec.blockedTargets) ? rec.blockedTargets : [];
    const blockedTargets: MentionHopPauseTarget[] = [];
    const seen = new Set<string>();
    for (const item of rawTargets) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const target = item as Record<string, unknown>;
      const id = typeof target.id === 'string' ? target.id.trim() : '';
      const name = typeof target.name === 'string' ? target.name.trim() : '';
      if (!id || !name || seen.has(id)) continue;
      seen.add(id);
      blockedTargets.push({ id, name });
    }
    if (blockedTargets.length === 0) return null;

    const resumedAt =
      typeof rec.resumedAt === 'number' && Number.isFinite(rec.resumedAt) && rec.resumedAt > 0
        ? rec.resumedAt
        : undefined;
    const resumedByUserId =
      typeof rec.resumedByUserId === 'string' && rec.resumedByUserId.trim()
        ? rec.resumedByUserId.trim()
        : undefined;

    return {
      status,
      reason,
      limit,
      hop,
      blockedTargets,
      pausedAt,
      ...(resumedAt !== undefined ? { resumedAt } : {}),
      ...(resumedByUserId ? { resumedByUserId } : {}),
    };
  }

  getActiveMentionHopPause(
    adapterMeta?: Record<string, unknown> | null,
  ): MentionHopPauseMeta | null {
    const parsed = this.getMentionHopPause(adapterMeta);
    return parsed && parsed.status === 'paused' ? parsed : null;
  }

  withMentionHopPause(
    existingMeta: Record<string, unknown> | null | undefined,
    pause: MentionHopPauseMeta,
  ): Record<string, unknown> {
    const base =
      existingMeta && typeof existingMeta === 'object' && !Array.isArray(existingMeta)
        ? { ...existingMeta }
        : {};
    return { ...base, mentionHopPause: pause };
  }

  markMentionHopPauseResumed(
    existingMeta: Record<string, unknown> | null | undefined,
    userId: string,
    resumedAt = Date.now(),
  ): Record<string, unknown> | null {
    const active = this.getActiveMentionHopPause(existingMeta);
    if (!active) return null;
    return this.withMentionHopPause(existingMeta, {
      ...active,
      status: 'resumed',
      resumedAt,
      resumedByUserId: userId,
    });
  }

  mergeAgentMentionHop(
    nextMeta: Record<string, unknown> | null | undefined,
    existingMeta: Record<string, unknown> | null | undefined,
    explicitHop?: number,
  ): Record<string, unknown> | null {
    const existingHop = this.getAgentMentionHop(existingMeta);
    const effectiveHop =
      typeof explicitHop === 'number' && Number.isFinite(explicitHop) && explicitHop > 0
        ? Math.floor(explicitHop)
        : existingHop;

    if (nextMeta && typeof nextMeta === 'object' && !Array.isArray(nextMeta)) {
      if (effectiveHop > 0) return { ...nextMeta, agentMentionHop: effectiveHop };
      return nextMeta;
    }
    if (existingMeta && typeof existingMeta === 'object' && !Array.isArray(existingMeta)) {
      if (effectiveHop > 0) return { ...existingMeta, agentMentionHop: effectiveHop };
      return existingMeta;
    }
    return effectiveHop > 0 ? { agentMentionHop: effectiveHop } : null;
  }

  detectRepetitiveMentionLoop(input: {
    senderAgentId: string;
    content: string;
    currentHop: number;
    recentMessagesNewestFirst: readonly RecentRelayMessageSample[];
    nowMs?: number;
  }): boolean {
    if (input.currentHop < 2) return false;
    const normalizedCurrent = normalizeLoopText(input.content);
    if (!normalizedCurrent) return false;

    const nowMs = input.nowMs ?? Date.now();
    const chain: Array<{ senderAgentId: string; normalized: string }> = [];
    for (const msg of input.recentMessagesNewestFirst) {
      if (chain.length >= LOOP_MAX_CHAIN_MESSAGES) break;
      if (!msg.senderAgentId) break;
      if (this.getMentionHopPause(msg.adapterMeta)?.status === 'resumed') break;
      if (nowMs - msg.createdAtMs > LOOP_WINDOW_MS) break;
      const normalized = normalizeLoopText(msg.content);
      if (!normalized) continue;
      chain.push({ senderAgentId: msg.senderAgentId, normalized });
    }

    const sequence: Array<{ senderAgentId: string; normalized: string }> = [
      { senderAgentId: input.senderAgentId, normalized: normalizedCurrent },
      ...chain,
    ];
    const sameEntry = (
      a: { senderAgentId: string; normalized: string },
      b: { senderAgentId: string; normalized: string },
    ) => a.senderAgentId === b.senderAgentId && a.normalized === b.normalized;

    // 1-step self spam: A(x) -> A(x) -> A(x) with no new output in between
    if (sequence.length >= 3 && sameEntry(sequence[0], sequence[1]) && sameEntry(sequence[0], sequence[2])) {
      return true;
    }

    // 2-step strict echo ping-pong: A(x) -> B(y) -> A(x) -> B(y)
    if (
      sequence.length >= 4 &&
      sequence[0].senderAgentId !== sequence[1].senderAgentId &&
      sameEntry(sequence[0], sequence[2]) &&
      sameEntry(sequence[1], sequence[3])
    ) {
      return true;
    }

    // 3-step strict echo ring: A(x) -> B(y) -> C(z) -> A(x) -> B(y) -> C(z)
    if (
      sequence.length >= 6 &&
      sequence[0].senderAgentId !== sequence[1].senderAgentId &&
      sequence[1].senderAgentId !== sequence[2].senderAgentId &&
      sequence[0].senderAgentId !== sequence[2].senderAgentId &&
      sameEntry(sequence[0], sequence[3]) &&
      sameEntry(sequence[1], sequence[4]) &&
      sameEntry(sequence[2], sequence[5])
    ) {
      return true;
    }

    return false;
  }

  selectAgentReplyTargets(input: SelectAgentReplyTargetsInput): SelectAgentReplyTargetsResult {
    const {
      content,
      mentions,
      knownAgents,
      channelAgentIds,
      autoReplyBotIds,
      enforceChannelMembership,
      senderAgentId,
      currentHop = 0,
      maxAgentMentionHops = this.maxAgentMentionHops,
      findMentionedAgents,
    } = input;

    const membershipScoped = enforceChannelMembership
      ? knownAgents.filter((agent) => channelAgentIds.has(agent.id))
      : knownAgents;

    if (senderAgentId) {
      const eligibleAgents = membershipScoped.filter((agent) => agent.id !== senderAgentId);
      const mentioned = this.resolveMentionedAgents(
        content,
        eligibleAgents,
        mentions,
        findMentionedAgents,
      );
      if (currentHop >= maxAgentMentionHops) {
        return {
          targets: [],
          blockedTargets: mentioned,
          nextHop: currentHop + 1,
          hopLimitReached: mentioned.length > 0,
        };
      }
      return {
        targets: mentioned,
        blockedTargets: [],
        nextHop: currentHop + 1,
        hopLimitReached: false,
      };
    }

    const mentioned = this.resolveMentionedAgents(
      content,
      membershipScoped,
      mentions,
      findMentionedAgents,
    );
    const targetMap = new Map<string, ResolvedAgent>();
    for (const agent of mentioned) targetMap.set(agent.id, agent);
    for (const agent of knownAgents) {
      if (!agent.archived && autoReplyBotIds.has(agent.id)) {
        targetMap.set(agent.id, agent);
      }
    }
    return {
      targets: [...targetMap.values()],
      blockedTargets: [],
      nextHop: 0,
      hopLimitReached: false,
    };
  }

  private resolveMentionedAgents(
    content: string,
    candidates: ResolvedAgent[],
    mentions: readonly StructuredMention[] | undefined,
    findMentionedAgents: (content: string, agents: ResolvedAgent[]) => ResolvedAgent[],
  ): ResolvedAgent[] {
    if (!mentions?.length) {
      return findMentionedAgents(content, candidates);
    }
    const explicitIds = new Set(
      mentions
        .filter(
          (m) => (!m.role || m.role === 'agent') && typeof m.id === 'string' && m.id.trim().length > 0,
        )
        .map((m) => m.id.trim()),
    );
    const coveredNames = new Set(
      mentions.map((m) => m.name?.trim().toLowerCase()).filter((n): n is string => Boolean(n)),
    );
    const byId = new Map<string, ResolvedAgent>();
    for (const agent of candidates) {
      if (!agent.archived && explicitIds.has(agent.id)) {
        byId.set(agent.id, agent);
        coveredNames.add(agent.name.trim().toLowerCase());
      }
    }
    for (const agent of findMentionedAgents(content, candidates)) {
      if (byId.has(agent.id)) continue;
      const names = [agent.name, agent.defaultName, agent.id];
      if (!names.some((name) => Boolean(name && coveredNames.has(name.trim().toLowerCase())))) {
        byId.set(agent.id, agent);
      }
    }
    return [...byId.values()];
  }
}
