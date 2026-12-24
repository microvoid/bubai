import { Inject, Injectable } from '@nestjs/common';
import { Prisma, type ChatPrismaClient, type MessageCardData } from '@bubai/db';
import {
  computeCacheHitRate,
  DEFAULT_TURN_USAGE_CONFIG,
  normalizeTurnUsageConfig,
  sanitizeTurnUsage,
  type WorkshopTurnUsageBotStat,
  type WorkshopTurnUsageOverview,
} from '@bubx/bot-adapters/workshop';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';

const OVERVIEW_SCAN_LIMIT = 1_500;

@Injectable()
export class WorkshopTurnUsageOverviewService {
  constructor(@Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient) {}

  async getOverview(
    organizationId: string | null,
    configJson?: string | null,
    windowDays = 7,
  ): Promise<WorkshopTurnUsageOverview> {
    const safeDays = Math.min(Math.max(Math.floor(windowDays || 7), 1), 30);
    const since = new Date(Date.now() - safeDays * 24 * 60 * 60 * 1000);
    const cfg = normalizeTurnUsageConfig(
      (() => {
        try {
          return configJson ? JSON.parse(configJson) : DEFAULT_TURN_USAGE_CONFIG;
        } catch {
          return DEFAULT_TURN_USAGE_CONFIG;
        }
      })(),
    );

    const rows = await this.prisma.$queryRaw<
      Array<{ senderAgentId: string; card: MessageCardData | null; createdAt: Date }>
    >(Prisma.sql`
      SELECT m.sender_agent_id AS "senderAgentId", m.card AS "card", m.created_at AS "createdAt"
      FROM messages m
      INNER JOIN channels c ON c.id = m.channel_id
      WHERE m.deleted_at IS NULL
        AND m.sender_agent_id IS NOT NULL
        AND m.created_at >= ${since}
        AND m.card IS NOT NULL
        AND m.card ? 'usage'
        ${organizationId ? Prisma.sql`AND c.organization_id = ${organizationId}` : Prisma.sql`AND c.organization_id IS NULL`}
      ORDER BY m.created_at DESC
      LIMIT ${OVERVIEW_SCAN_LIMIT}
    `);

    const botIds = Array.from(new Set(rows.map((r) => r.senderAgentId).filter(Boolean)));
    const profiles = botIds.length
      ? await this.prisma.agentProfile.findMany({
          where: { agentId: { in: botIds } },
          select: { agentId: true, displayName: true, defaultName: true, cliId: true },
        })
      : [];
    const profileMap = new Map(profiles.map((p) => [p.agentId, p]));

    let totalTurns = 0;
    let totalTokens = 0;
    let totalUncachedInputTokens = 0;
    let totalCacheReadTokens = 0;
    let totalCacheWriteTokens = 0;
    let totalOutputTokens = 0;
    let totalCostUsd = 0;
    let hasAnyCost = false;
    let hasAnyCache = false;
    const byBotMap = new Map<string, WorkshopTurnUsageBotStat & { _hasCache: boolean; _hasCost: boolean }>();

    for (const row of rows) {
      if (cfg.scope === 'selected_bots' && !cfg.botIds.includes(row.senderAgentId)) continue;
      const usage = sanitizeTurnUsage(row.card?.usage);
      if (!usage) continue;

      totalTurns += 1;
      totalTokens += usage.totalTokens;
      const uncached = usage.uncachedInputTokens ?? 0;
      const cacheRead = usage.cacheReadTokens ?? 0;
      const cacheWrite = usage.cacheWriteTokens ?? 0;
      const output = usage.outputTokens ?? 0;
      totalUncachedInputTokens += uncached;
      totalCacheReadTokens += cacheRead;
      totalCacheWriteTokens += cacheWrite;
      totalOutputTokens += output;
      if (usage.cacheReadTokens !== undefined || usage.cacheWriteTokens !== undefined) hasAnyCache = true;
      if (usage.costUsd !== undefined && usage.costUsd > 0) {
        totalCostUsd += usage.costUsd;
        hasAnyCost = true;
      }

      const profile = profileMap.get(row.senderAgentId);
      const existing = byBotMap.get(row.senderAgentId) ?? {
        botId: row.senderAgentId,
        botName: profile?.displayName || profile?.defaultName || row.senderAgentId,
        cliId: profile?.cliId ?? null,
        turns: 0,
        totalTokens: 0,
        uncachedInputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        lastSeenAt: row.createdAt.getTime(),
        _hasCache: false,
        _hasCost: false,
      };
      existing.turns += 1;
      existing.totalTokens += usage.totalTokens;
      existing.uncachedInputTokens += uncached;
      existing.cacheReadTokens += cacheRead;
      existing.cacheWriteTokens += cacheWrite;
      existing.outputTokens += output;
      if (usage.cacheReadTokens !== undefined || usage.cacheWriteTokens !== undefined) existing._hasCache = true;
      if (usage.costUsd !== undefined && usage.costUsd > 0) {
        existing.totalCostUsd = (existing.totalCostUsd ?? 0) + usage.costUsd;
        existing._hasCost = true;
      }
      existing.lastSeenAt = Math.max(existing.lastSeenAt ?? 0, row.createdAt.getTime());
      byBotMap.set(row.senderAgentId, existing);
    }

    const byBot: WorkshopTurnUsageBotStat[] = [...byBotMap.values()]
      .sort((a, b) => b.totalTokens - a.totalTokens)
      .map(({ _hasCache, _hasCost, ...stat }) => ({
        ...stat,
        ...(_hasCache
          ? { avgCacheHitRate: computeCacheHitRate(stat.uncachedInputTokens, stat.cacheReadTokens, stat.cacheWriteTokens) }
          : {}),
        ...(!_hasCost ? { totalCostUsd: undefined } : {}),
      }));

    return {
      windowDays: safeDays,
      totalTurns,
      totalTokens,
      totalUncachedInputTokens,
      totalCacheReadTokens,
      totalCacheWriteTokens,
      totalOutputTokens,
      ...(hasAnyCache
        ? { avgCacheHitRate: computeCacheHitRate(totalUncachedInputTokens, totalCacheReadTokens, totalCacheWriteTokens) }
        : {}),
      ...(hasAnyCost ? { totalCostUsd } : {}),
      byBot,
    };
  }
}
