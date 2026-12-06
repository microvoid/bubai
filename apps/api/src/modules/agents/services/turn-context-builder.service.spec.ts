import { describe, expect, it, vi } from 'vitest';
import { TurnContextBuilderService } from './turn-context-builder.service.js';
import type { TurnStateService } from './turn-state.service.js';

describe('TurnContextBuilderService', () => {
  const baseConfig = {
    contextHistoryLimit: 20,
    threadAncestorHistoryLimit: 6,
    port: 3000,
  } as any;

  const baseAuth = {
    resolveDisplayName: (name?: string | null, email?: string | null) => name || email || 'User',
  } as any;

  it('includes message IDs and in-flight placeholders for both placeholder-running and async_push active turns', async () => {
    const t0 = new Date('2026-01-01T00:00:00Z');
    const t1 = new Date('2026-01-01T00:00:01Z');
    const t2 = new Date('2026-01-01T00:00:02Z');
    const t3 = new Date('2026-01-01T00:00:03Z');

    const rowsDesc = [
      { id: 'msg-3', channelId: 'ch-1', threadId: null, senderUserId: 'u-1', senderAgentId: null, content: '@agentb 测试 3', createdAt: t3, attachments: [] },
      { id: 'msg-2', channelId: 'ch-1', threadId: null, senderUserId: 'u-1', senderAgentId: null, content: '@agenta 测试 2', createdAt: t2, attachments: [] },
      { id: 'card-1', channelId: 'ch-1', threadId: null, senderUserId: null, senderAgentId: 'bot-a', agentRequestId: 'msg-1', content: '', card: { status: 'running' }, createdAt: t1, attachments: [] },
      { id: 'msg-1', channelId: 'ch-1', threadId: null, senderUserId: 'u-1', senderAgentId: null, content: '@agenta 测试 1', createdAt: t0, attachments: [] },
    ];

    const prisma = {
      message: {
        findMany: vi.fn().mockResolvedValue(rowsDesc),
        findFirst: vi.fn().mockResolvedValue(null),
      },
      user: {
        findMany: vi.fn().mockResolvedValue([{ id: 'u-1', name: '用户A', email: null }]),
        findUnique: vi.fn().mockResolvedValue({ id: 'u-1', name: '用户A', email: null }),
      },
    } as any;

    const turnState = {
      entries: () =>
        new Map([
          [
            'async-turn-2',
            {
              turnId: 'async-turn-2',
              channelId: 'ch-1',
              threadId: null,
              triggerMessageId: 'msg-2',
              botId: 'bot-a',
              botName: 'agenta',
              startedAt: t2.getTime() + 10,
              phase: 'thinking',
            },
          ],
          [
            'async-turn-3-self',
            {
              turnId: 'async-turn-3-self',
              channelId: 'ch-1',
              threadId: null,
              triggerMessageId: 'msg-3',
              botId: 'bot-b',
              botName: 'agentb',
              startedAt: t3.getTime() + 10,
              phase: 'thinking',
            },
          ],
        ]).entries(),
    } as unknown as TurnStateService;

    const service = new TurnContextBuilderService(prisma, baseConfig, baseAuth, turnState);
    const knownAgents = [
      { id: 'bot-a', name: 'agenta', defaultName: 'agenta' },
      { id: 'bot-b', name: 'agentb', defaultName: 'agentb' },
    ] as any;

    const ctx = await service.buildContext({
      channelId: 'ch-1',
      saved: rowsDesc[0] as any,
      trimmed: '@agentb 测试 3',
      attachments: [],
      knownAgents,
      targets: [knownAgents[1]],
    });

    expect(ctx.historyMessages).toEqual([
      { id: 'msg-1', sender: '用户A', role: 'human', content: '@agenta 测试 1' },
      { sender: 'agenta', role: 'agent', content: '[正在处理「@agenta 测试 1」，尚未完成]' },
      { id: 'msg-2', sender: '用户A', role: 'human', content: '@agenta 测试 2' },
      { sender: 'agenta', role: 'agent', content: '[正在处理「@agenta 测试 2」，尚未完成]' },
    ]);
  });
});
