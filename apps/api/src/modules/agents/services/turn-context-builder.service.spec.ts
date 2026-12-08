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

  it('skips main-channel ancestors for isolatedThread bridge threads and merges contextAttachmentMessageIds', async () => {
    const t0 = new Date('2026-01-01T00:00:00Z');
    const t1 = new Date('2026-01-01T00:00:01Z');
    const t2 = new Date('2026-01-01T00:00:02Z');
    const histAtt = {
      id: 'att-hist-1',
      name: 'error-screenshot.png',
      mimeType: 'image/png',
      size: 2048,
      url: '/api/uploads/organization/org-1/uploads/channel/ch-1/2026/12/att-hist-1-error-screenshot.png',
    };
    const triggerAtt = {
      id: 'att-trig-1',
      name: 'latest.png',
      mimeType: 'image/png',
      size: 1024,
      url: '/api/uploads/organization/org-1/uploads/channel/ch-1/2026/12/att-trig-1-latest.png',
    };

    const threadAnchor = {
      id: 'anchor-1',
      channelId: 'ch-1',
      threadId: null,
      senderUserId: null,
      senderAgentId: null,
      content: '[feishu] 研发讨论群',
      createdAt: t0,
      attachments: [],
      adapterMeta: { bridge: { isolatedThread: true, isThreadAnchor: true } },
    };
    const histMsg = {
      id: 'msg-hist-1',
      channelId: 'ch-1',
      threadId: 'anchor-1',
      senderUserId: 'u-1',
      senderAgentId: null,
      content: '[张三] 看下这个报错图',
      createdAt: t1,
      attachments: [histAtt],
      adapterMeta: { bridge: { externalMessageId: 'om_hist_1', backfilled: true } },
    };
    const triggerMsg = {
      id: 'msg-trig-1',
      channelId: 'ch-1',
      threadId: 'anchor-1',
      senderUserId: 'u-1',
      senderAgentId: null,
      content: '[李四] 帮我看下原因',
      createdAt: t2,
      attachments: [triggerAtt],
      adapterMeta: {
        bridge: {
          externalMessageId: 'om_trig_1',
          contextAttachmentMessageIds: ['msg-hist-1'],
        },
      },
    };

    const findManyMock = vi.fn().mockImplementation(async (args: { where?: Record<string, unknown> }) => {
      if (args.where?.id) {
        return [{ id: 'msg-hist-1', attachments: [histAtt] }];
      }
      if (args.where?.threadId === 'anchor-1') {
        return [triggerMsg, histMsg];
      }
      throw new Error('Should not query main-channel ancestors for isolatedThread');
    });

    const prisma = {
      message: {
        findMany: findManyMock,
        findFirst: vi.fn().mockResolvedValue(threadAnchor),
      },
      user: {
        findMany: vi.fn().mockResolvedValue([{ id: 'u-1', name: '用户A', email: null }]),
        findUnique: vi.fn().mockResolvedValue({ id: 'u-1', name: '用户A', email: null }),
      },
    } as any;

    const service = new TurnContextBuilderService(prisma, baseConfig, baseAuth);
    const knownAgents = [{ id: 'bot-a', name: 'agenta', defaultName: 'agenta' }] as any;

    const ctx = await service.buildContext({
      channelId: 'ch-1',
      threadId: 'anchor-1',
      saved: triggerMsg as any,
      trimmed: '[李四] 帮我看下原因',
      attachments: [triggerAtt as any],
      knownAgents,
      targets: knownAgents,
    });

    // Main-channel ancestors query (threadId: null with createdAt lt) must never run
    const ancestorCalls = findManyMock.mock.calls.filter(
      ([arg]) => arg?.where?.threadId === null,
    );
    expect(ancestorCalls).toHaveLength(0);

    // Merged attachments: trigger attachment + context attachment
    expect(ctx.triggerAttachments.map((a) => a.id)).toEqual(['att-trig-1', 'att-hist-1']);
    expect(ctx.attachmentNote).toContain('error-screenshot.png');

    // History message includes [附件] annotation
    const histEntry = ctx.historyMessages.find((m) => m.id === 'msg-hist-1');
    expect(histEntry?.content).toContain('[附件]');
    expect(histEntry?.content).toContain('error-screenshot.png');
  });
});
