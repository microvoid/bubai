import { describe, expect, it, vi } from 'vitest';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import type { ChatPrismaClient } from '@bubai/db';
import type { BroadcastService } from '../../../realtime/broadcast.service.js';
import type { AgentDispatcherService } from '../../agents/adapters/agent-dispatcher.service.js';
import type { AgentMentionPolicy } from '../../agents/policies/agent-mention.policy.js';
import type { AgentScheduleSettlementService } from '../../agents/services/agent-schedule-settlement.service.js';
import type { TurnContextBuilderService } from '../../agents/services/turn-context-builder.service.js';
import type { TurnReactionsService } from '../../agents/services/turn-reactions.service.js';
import type { TurnSettlementService } from '../../agents/services/turn-settlement.service.js';
import type { TurnStateService } from '../../agents/services/turn-state.service.js';
import type { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import type { MessageMapper } from '../../messages/mappers/message.mapper.js';
import { BotTurnUpdatesService } from './bot-turn-updates.service.js';

describe('BotTurnUpdatesService pushProgress merge', () => {
  const botAuth = { ok: true as const, method: 'bot-key' as const, botUserId: 'bot-1' };

  function makeService(overrides: {
    activeTurn?: Record<string, unknown>;
    messageRow?: Record<string, unknown> | null;
  }) {
    const applyActiveTurnProgress = vi.fn(async (_turn, snap) => ({ progress: snap }));
    const applyMessageProgress = vi.fn(async (row, snap) => ({
      ...row,
      card: { ...row.card, progress: snap },
    }));
    const prisma = {
      message: {
        findFirst: vi.fn(async () => overrides.messageRow ?? null),
      },
    } as unknown as ChatPrismaClient;
    const turnState = {
      findAsyncTurn: vi.fn(async () => overrides.activeTurn),
      applyActiveTurnProgress,
      applyMessageProgress,
      touchActiveTurn: vi.fn(async () => {}),
      touchRunningTurn: vi.fn(async () => true),
    } as unknown as TurnStateService;
    const channelAccess = {
      isBotChannelMember: vi.fn(async () => true),
    } as unknown as ChannelAccessPolicy;
    const messageMapper = {
      getReactionsForMessages: vi.fn(async () => new Map()),
      formatMessageRow: vi.fn((row) => row),
    } as unknown as MessageMapper;

    const service = new BotTurnUpdatesService(
      prisma,
      {} as EventEmitter2,
      {} as BroadcastService,
      channelAccess,
      messageMapper,
      {} as AgentMentionPolicy,
      {} as TurnReactionsService,
      turnState,
      {} as TurnSettlementService,
      {} as AgentScheduleSettlementService,
      {} as TurnContextBuilderService,
      {} as AgentDispatcherService,
    );
    return { service, applyActiveTurnProgress, applyMessageProgress };
  }

  it('merges explicit phase progress into an active async turn without wiping running tool steps', async () => {
    const { service, applyActiveTurnProgress } = makeService({
      activeTurn: {
        turnId: 'turn-1',
        channelId: 'ch-1',
        botId: 'bot-1',
        progress: {
          activeLabel: '执行单测',
          toolCount: 1,
          steps: [{ id: 'tool-1', kind: 'shell', label: 'pnpm test', status: 'running' }],
          narrative: [{ id: 'n-1', kind: 'thought', text: '正在排查', status: 'running' }],
        },
      },
    });

    await service.pushProgress(botAuth, 'turn-1', {
      merge: true,
      progress: {
        activeLabel: '定位到根因',
        toolCount: 1,
        steps: [{ id: 'explicit:1', kind: 'phase', label: '定位到根因', status: 'running' }],
        narrative: [{ id: 'explicit:1', kind: 'phase', text: '定位到根因', status: 'running' }],
      },
    });

    expect(applyActiveTurnProgress).toHaveBeenCalledTimes(1);
    const merged = applyActiveTurnProgress.mock.calls[0]?.[1];
    expect(merged.activeLabel).toBe('定位到根因');
    expect(merged.steps.map((s: { id: string; status: string }) => [s.id, s.status])).toEqual([
      ['tool-1', 'running'],
      ['explicit:1', 'running'],
    ]);
    expect(merged.narrative.map((n: { id: string; kind: string }) => [n.id, n.kind])).toEqual([
      ['n-1', 'thought'],
      ['explicit:1', 'phase'],
    ]);
  });

  it('merges explicit phase progress into a running placeholder card without wiping existing steps', async () => {
    const { service, applyMessageProgress } = makeService({
      messageRow: {
        id: 'turn-card-1',
        channelId: 'ch-1',
        senderAgentId: 'bot-1',
        card: {
          title: 'Dev Bot',
          status: 'running',
          progress: {
            activeLabel: '编辑文件',
            toolCount: 2,
            steps: [
              { id: 's-1', kind: 'read', label: '读取配置', status: 'done' },
              { id: 's-2', kind: 'edit', label: '修改 daemon.ts', status: 'running' },
            ],
          },
        },
      },
    });

    await service.pushProgress(botAuth, 'turn-card-1', {
      merge: true,
      progress: {
        activeLabel: '准备运行验证',
        toolCount: 1,
        steps: [{ id: 'explicit:2', kind: 'phase', label: '准备运行验证', status: 'running' }],
        narrative: [{ id: 'explicit:2', kind: 'phase', text: '准备运行验证', status: 'running' }],
      },
    });

    expect(applyMessageProgress).toHaveBeenCalledTimes(1);
    const merged = applyMessageProgress.mock.calls[0]?.[1];
    expect(merged.activeLabel).toBe('准备运行验证');
    expect(merged.toolCount).toBe(3);
    expect(merged.steps.map((s: { id: string; status: string }) => [s.id, s.status])).toEqual([
      ['s-1', 'done'],
      ['s-2', 'running'],
      ['explicit:2', 'running'],
    ]);
  });

  it('reuses formatted placeholder message from applyMessageProgress without duplicate getReactionsForMessages query', async () => {
    const getReactionsForMessages = vi.fn(async (_ids: string[]) => new Map<string, unknown[]>());
    const formatMessageRow = vi.fn((row: { id: string }, _replyCount?: number, _reactions?: unknown[]) => ({
      id: row.id,
      formatted: true,
    }));
    const applyMessageProgress = vi.fn(async (row, snap, opts?: { onFormatted?: (dto: unknown) => void }) => {
      const updated = { ...row, card: { ...row.card, progress: snap } };
      const reactions = (await getReactionsForMessages([updated.id])).get(updated.id) || [];
      opts?.onFormatted?.(formatMessageRow(updated, 0, reactions));
      return updated;
    });
    const service = new BotTurnUpdatesService(
      {
        message: {
          findFirst: vi.fn(async () => ({
            id: 'turn-card-2',
            channelId: 'ch-1',
            senderAgentId: 'bot-1',
            card: { title: 'Dev Bot', status: 'running' },
          })),
        },
      } as unknown as ChatPrismaClient,
      {} as EventEmitter2,
      {} as BroadcastService,
      { isBotChannelMember: vi.fn(async () => true) } as unknown as ChannelAccessPolicy,
      { getReactionsForMessages, formatMessageRow } as unknown as MessageMapper,
      {} as AgentMentionPolicy,
      {} as TurnReactionsService,
      {
        findAsyncTurn: vi.fn(async () => undefined),
        applyMessageProgress,
      } as unknown as TurnStateService,
      {} as TurnSettlementService,
      {} as AgentScheduleSettlementService,
      {} as TurnContextBuilderService,
      {} as AgentDispatcherService,
    );

    const res = await service.pushProgress(botAuth, 'turn-card-2', {
      progress: {
        activeLabel: 'Running',
        toolCount: 1,
        steps: [{ id: 's-1', kind: 'tool', label: 'Run', status: 'running' }],
      },
    });

    expect(res.ok).toBe(true);
    expect(res.updated).toBe(true);
    expect(getReactionsForMessages).toHaveBeenCalledTimes(1);
    expect(formatMessageRow).toHaveBeenCalledTimes(1);
  });
});
