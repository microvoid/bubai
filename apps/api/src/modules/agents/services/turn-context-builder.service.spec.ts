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
      {
        id: 'msg-1',
        sender: '用户A',
        senderId: 'u-1',
        role: 'human',
        content: '@agenta 测试 1',
        createdAt: t0.getTime(),
        replyToId: null,
      },
      {
        sender: 'agenta',
        senderId: 'bot-a',
        role: 'agent',
        status: 'running',
        triggerMessageId: 'msg-1',
        createdAt: t1.getTime(),
        content: '[正在处理「@agenta 测试 1」，尚未完成]',
      },
      {
        id: 'msg-2',
        sender: '用户A',
        senderId: 'u-1',
        role: 'human',
        content: '@agenta 测试 2',
        createdAt: t2.getTime(),
        replyToId: null,
      },
      {
        sender: 'agenta',
        senderId: 'bot-a',
        role: 'agent',
        status: 'running',
        triggerMessageId: 'msg-2',
        createdAt: t2.getTime() + 10,
        content: '[正在处理「@agenta 测试 2」，尚未完成]',
      },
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

    // Merged attachments: trigger attachment + context attachment with accurate sourceMessageId
    expect(ctx.triggerAttachments.map((a) => ({ id: a.id, sourceMessageId: a.sourceMessageId }))).toEqual([
      { id: 'att-trig-1', sourceMessageId: 'msg-trig-1' },
      { id: 'att-hist-1', sourceMessageId: 'msg-hist-1' },
    ]);
    expect(ctx.attachmentNote).toContain('error-screenshot.png');

    // History message keeps content clean (no raw upload URL concatenation) and carries structured attachments
    const histEntry = ctx.historyMessages.find((m) => m.id === 'msg-hist-1');
    expect(histEntry?.content).toBe('[张三] 看下这个报错图');
    expect(histEntry?.content).not.toContain('/api/uploads/');
    expect(histEntry?.attachments).toEqual([histAtt]);
  });

  it('populates replyTo (with !replyToRow blocking bareMention), annotates original sourceIndex, and caps merged attachments at 8', async () => {
    const t0 = new Date('2026-01-01T00:00:00Z');
    const t1 = new Date('2026-01-01T00:00:01Z');
    const t2 = new Date('2026-01-01T00:00:02Z');
    const mkAtt = (id: string) => ({
      id,
      name: `${id}.png`,
      mimeType: 'image/png',
      size: 100,
      url: `/api/uploads/${id}.png`,
    });

    const quotedMsg = {
      id: 'msg-quoted',
      channelId: 'ch-1',
      threadId: null,
      senderUserId: null,
      senderAgentId: 'bot-a',
      content: '这是设计稿初版',
      createdAt: t0,
      attachments: [mkAtt('att-r1'), mkAtt('att-r2'), mkAtt('att-dup')],
    };
    const precedingMsg = {
      id: 'msg-prev',
      channelId: 'ch-1',
      threadId: null,
      senderUserId: 'u-1',
      senderAgentId: null,
      content: '前一条补充图',
      createdAt: t1,
      attachments: [mkAtt('att-b1'), mkAtt('att-b2'), mkAtt('att-dup')],
    };
    const triggerMsgWithReplyTo = {
      id: 'msg-trigger',
      channelId: 'ch-1',
      threadId: null,
      replyToId: 'msg-quoted',
      senderUserId: 'u-1',
      senderAgentId: null,
      content: '@agenta',
      createdAt: t2,
      attachments: [],
      adapterMeta: {
        bridge: { contextAttachmentMessageIds: ['msg-ctx-1'] },
      },
    };

    const userFindManyMock = vi.fn().mockResolvedValue([{ id: 'u-1', name: 'Alice', email: null }]);
    const prisma = {
      message: {
        findMany: vi.fn().mockImplementation(async (args: { where?: Record<string, unknown> }) => {
          if (args.where?.id) {
            return [
              {
                id: 'msg-ctx-1',
                attachments: [
                  mkAtt('att-dup'), // index 0 is deduped against replyTo!
                  mkAtt('att-c1'),
                  mkAtt('att-c2'),
                  mkAtt('att-c3'),
                  mkAtt('att-c4'),
                  mkAtt('att-c5'),
                  mkAtt('att-c6'),
                ],
              },
            ];
          }
          return [triggerMsgWithReplyTo, precedingMsg, quotedMsg];
        }),
        findFirst: vi.fn().mockImplementation(async (args: { where?: { id?: string } }) => {
          if (args.where?.id === 'msg-quoted') return quotedMsg;
          return null;
        }),
      },
      user: {
        findMany: userFindManyMock,
        findUnique: vi.fn().mockResolvedValue({ id: 'u-1', name: 'Alice', email: null }),
      },
    } as any;

    const service = new TurnContextBuilderService(prisma, baseConfig, baseAuth);
    const knownAgents = [{ id: 'bot-a', name: 'agenta', defaultName: 'agenta' }] as any;
    const ctx = await service.buildContext({
      channelId: 'ch-1',
      saved: triggerMsgWithReplyTo as any,
      trimmed: '@agenta',
      attachments: [],
      knownAgents,
      targets: knownAgents,
    });

    // Targeted user query (not full table scan)
    expect(userFindManyMock).toHaveBeenCalledWith({
      where: { id: { in: ['u-1'] } },
      select: { id: true, name: true, email: true },
    });

    expect(ctx.replyTo).toEqual({
      id: 'msg-quoted',
      sender: 'agenta',
      senderId: 'bot-a',
      role: 'agent',
      content: '这是设计稿初版',
      createdAt: t0.getTime(),
      attachments: quotedMsg.attachments.map((att, idx) => ({
        ...att,
        sourceMessageId: 'msg-quoted',
        sourceIndex: idx,
      })),
    });
    // Because replyToRow exists, bareMention MUST NOT inherit precedingMsg!
    expect(ctx.attachmentSourceId).toBeNull();
    // Order: replyTo (att-r1, att-r2, att-dup) -> contextIds (att-dup skipped at idx 0, so att-c1 keeps true sourceIndex: 1!) capped at 8
    expect(
      ctx.triggerAttachments.map((a) => ({
        id: a.id,
        sourceMessageId: a.sourceMessageId,
        sourceIndex: a.sourceIndex,
      })),
    ).toEqual([
      { id: 'att-r1', sourceMessageId: 'msg-quoted', sourceIndex: 0 },
      { id: 'att-r2', sourceMessageId: 'msg-quoted', sourceIndex: 1 },
      { id: 'att-dup', sourceMessageId: 'msg-quoted', sourceIndex: 2 },
      { id: 'att-c1', sourceMessageId: 'msg-ctx-1', sourceIndex: 1 },
      { id: 'att-c2', sourceMessageId: 'msg-ctx-1', sourceIndex: 2 },
      { id: 'att-c3', sourceMessageId: 'msg-ctx-1', sourceIndex: 3 },
      { id: 'att-c4', sourceMessageId: 'msg-ctx-1', sourceIndex: 4 },
      { id: 'att-c5', sourceMessageId: 'msg-ctx-1', sourceIndex: 5 },
    ]);
  });

  it('projects conversation-only history by filtering progress posts and default runtime fallback errors while keeping auxiliary and image-only messages', async () => {
    const mkDate = (s: number) => new Date(1_700_000_000_000 + s * 1000);
    const imgAtt = {
      id: 'att-img',
      name: 'ui.png',
      mimeType: 'image/png',
      size: 512,
      url: '/api/uploads/att-img-ui.png',
    };
    const rowsDesc = [
      { id: 'm-trig', channelId: 'ch-1', threadId: null, senderUserId: 'u-1', senderAgentId: null, content: '@agenta 汇总一下', createdAt: mkDate(9), attachments: [] },
      { id: 'm-aux', channelId: 'ch-1', threadId: null, senderUserId: null, senderAgentId: 'bot-a', content: '补充说明：已同步部署文档', adapterMeta: { messageKind: 'auxiliary' }, createdAt: mkDate(8), attachments: [] },
      { id: 'm-prog', channelId: 'ch-1', threadId: null, senderUserId: null, senderAgentId: 'bot-a', content: '正在拉取仓库...', adapterMeta: { messageKind: 'progress' }, createdAt: mkDate(7), attachments: [] },
      { id: 'm-timeout', channelId: 'ch-1', threadId: null, senderUserId: null, senderAgentId: 'bot-a', content: '等待回复超时', card: { title: 'agenta', status: 'timeout' }, createdAt: mkDate(6), attachments: [] },
      { id: 'm-interrupted', channelId: 'ch-1', threadId: null, senderUserId: null, senderAgentId: 'bot-a', content: '本地 CLI 进程因重启已中断', card: { title: 'agenta', status: 'interrupted' }, createdAt: mkDate(5), attachments: [] },
      { id: 'm-dispatch-fail', channelId: 'ch-1', threadId: null, senderUserId: null, senderAgentId: 'bot-a', content: 'Agent 派发失败', card: { title: 'agenta', status: 'dispatch_failed' }, createdAt: mkDate(4), attachments: [] },
      { id: 'm-img-only', channelId: 'ch-1', threadId: null, senderUserId: 'u-1', senderAgentId: null, content: '', createdAt: mkDate(3), attachments: [imgAtt] },
      { id: 'm-final', channelId: 'ch-1', threadId: null, senderUserId: null, senderAgentId: 'bot-a', content: '接口已修复并通过单测。', card: { title: 'agenta', status: 'completed' }, createdAt: mkDate(2), attachments: [] },
      { id: 'm-ask', channelId: 'ch-1', threadId: null, senderUserId: 'u-1', senderAgentId: null, content: '请修一下接口', createdAt: mkDate(1), attachments: [] },
    ];

    const prisma = {
      message: {
        findMany: vi.fn().mockResolvedValue(rowsDesc),
        findFirst: vi.fn().mockResolvedValue(null),
      },
      user: {
        findMany: vi.fn().mockResolvedValue([{ id: 'u-1', name: 'Alice', email: null }]),
        findUnique: vi.fn().mockResolvedValue({ id: 'u-1', name: 'Alice', email: null }),
      },
    } as any;

    const service = new TurnContextBuilderService(prisma, baseConfig, baseAuth);
    const knownAgents = [{ id: 'bot-a', name: 'agenta', defaultName: 'agenta' }] as any;
    const ctx = await service.buildContext({
      channelId: 'ch-1',
      saved: rowsDesc[0] as any,
      trimmed: '@agenta 汇总一下',
      attachments: [],
      knownAgents,
      targets: knownAgents,
    });

    expect(ctx.historyMessages.map((m) => m.id)).toEqual(['m-ask', 'm-final', 'm-img-only', 'm-aux']);
    expect(ctx.historyMessages.find((m) => m.id === 'm-final')?.messageKind).toBe('final');
    expect(ctx.historyMessages.find((m) => m.id === 'm-aux')?.messageKind).toBe('auxiliary');
    expect(ctx.historyMessages.find((m) => m.id === 'm-img-only')?.attachments).toEqual([imgAtt]);
  });

  it('computes Thread omittedAncestorCount & postForkMainCount without injecting post-fork main bodies, tags scopes, and prefetches threadRoot attachments', async () => {
    const t = (s: number) => new Date(1_700_000_000_000 + s * 1000);
    const rootAtt = {
      id: 'att-root-1',
      name: 'wireframe.png',
      mimeType: 'image/png',
      size: 1024,
      url: '/api/uploads/att-root-1-wireframe.png',
    };
    const threadRoot = {
      id: 'm-root',
      channelId: 'ch-1',
      threadId: null,
      senderUserId: 'u-1',
      senderAgentId: null,
      content: '发起话题：排查登录页',
      createdAt: t(10),
      attachments: [rootAtt],
    };
    const anc1 = { id: 'm-anc-1', channelId: 'ch-1', threadId: null, senderUserId: 'u-1', senderAgentId: null, content: '祖先 1', createdAt: t(1), attachments: [] };
    const anc2 = { id: 'm-anc-2', channelId: 'ch-1', threadId: null, senderUserId: 'u-1', senderAgentId: null, content: '祖先 2', createdAt: t(2), attachments: [] };
    const ancNoise = { id: 'm-anc-noise', channelId: 'ch-1', threadId: null, senderUserId: null, senderAgentId: 'bot-a', content: '进度条', adapterMeta: { messageKind: 'progress' }, createdAt: t(3), attachments: [] };
    const anc3 = { id: 'm-anc-3', channelId: 'ch-1', threadId: null, senderUserId: 'u-1', senderAgentId: null, content: '祖先 3', createdAt: t(4), attachments: [] };
    const anc4 = { id: 'm-anc-4', channelId: 'ch-1', threadId: null, senderUserId: 'u-1', senderAgentId: null, content: '祖先 4', createdAt: t(5), attachments: [] };
    const reply1 = { id: 'm-rep-1', channelId: 'ch-1', threadId: 'm-root', senderUserId: null, senderAgentId: 'bot-a', content: '已定位到问题', card: { status: 'completed' }, createdAt: t(11), attachments: [] };
    const triggerMsg = { id: 'm-rep-2', channelId: 'ch-1', threadId: 'm-root', senderUserId: 'u-1', senderAgentId: null, content: '@agenta 继续看根图', createdAt: t(12), attachments: [] };

    const countMock = vi.fn().mockResolvedValue(5);
    const prisma = {
      message: {
        findMany: vi.fn().mockImplementation(async (args: { where?: any; take?: number }) => {
          if (args.where?.threadId === 'm-root') {
            return [triggerMsg, reply1];
          }
          if (args.where?.threadId === null && args.where?.createdAt?.lt) {
            expect(args.take).toBe(2 * 2 + 1);
            return [anc4, anc3, ancNoise, anc2, anc1];
          }
          return [];
        }),
        findFirst: vi.fn().mockImplementation(async (args: { where?: { id?: string } }) => {
          if (args.where?.id === 'm-root') return threadRoot;
          return null;
        }),
        count: countMock,
      },
      user: {
        findMany: vi.fn().mockResolvedValue([{ id: 'u-1', name: 'Alice', email: null }]),
      },
    } as any;

    const service = new TurnContextBuilderService(
      prisma,
      { ...baseConfig, threadAncestorHistoryLimit: 2 },
      baseAuth,
    );
    const knownAgents = [{ id: 'bot-a', name: 'agenta', defaultName: 'agenta' }] as any;
    const ctx = await service.buildContext({
      channelId: 'ch-1',
      threadId: 'm-root',
      saved: triggerMsg as any,
      trimmed: '@agenta 继续看根图',
      attachments: [],
      knownAgents,
      targets: knownAgents,
    });

    // Post-fork main count queried with createdAt > root.createdAt (no main bodies fetched)
    expect(countMock).toHaveBeenCalledWith({
      where: {
        channelId: 'ch-1',
        threadId: null,
        deletedAt: null,
        createdAt: { gt: threadRoot.createdAt },
      },
    });
    // 4 clean ancestors (ancNoise filtered), limit 2 -> 2 kept, 2 omitted; postForkMainCount = 5
    expect(ctx.historyMeta).toEqual({ omittedAncestorCount: 2, postForkMainCount: 5 });
    expect(ctx.historyMessages.map((m) => ({ id: m.id, scope: m.scope }))).toEqual([
      { id: 'm-anc-3', scope: 'ancestor' },
      { id: 'm-anc-4', scope: 'ancestor' },
      { id: 'm-root', scope: 'thread_root' },
      { id: 'm-rep-1', scope: 'thread_reply' },
    ]);
    // Thread root attachment is prefetched with true sourceMessageId and sourceIndex
    expect(ctx.triggerAttachments).toEqual([
      { ...rootAtt, sourceMessageId: 'm-root', sourceIndex: 0 },
    ]);
  });

  it('attaches main-channel threadReplyCount via groupBy and uses formatInFlightHint when replyTo is running', async () => {
    const t = (s: number) => new Date(1_700_000_000_000 + s * 1000);
    const m1 = { id: 'm-1', channelId: 'ch-1', threadId: null, senderUserId: 'u-1', senderAgentId: null, content: '主频道讨论 A', createdAt: t(1), attachments: [] };
    const runningCard = {
      id: 'm-run',
      channelId: 'ch-1',
      threadId: null,
      senderUserId: null,
      senderAgentId: 'bot-a',
      agentRequestId: 'm-1',
      content: '',
      card: { title: 'agenta', status: 'running', triggerMessageId: 'm-1' },
      createdAt: t(2),
      attachments: [],
    };
    const m2 = { id: 'm-2', channelId: 'ch-1', threadId: null, senderUserId: 'u-1', senderAgentId: null, content: '主频道讨论 B', createdAt: t(3), attachments: [] };
    const trig = {
      id: 'm-trig',
      channelId: 'ch-1',
      threadId: null,
      replyToId: 'm-run',
      senderUserId: 'u-1',
      senderAgentId: null,
      content: '@agentb 看下这个进度',
      createdAt: t(4),
      attachments: [],
    };

    const groupByMock = vi.fn().mockResolvedValue([
      { threadId: 'm-1', _count: { _all: 4 } },
      { threadId: 'm-2', _count: { _all: 0 } },
    ]);

    const prisma = {
      message: {
        findMany: vi.fn().mockResolvedValue([trig, m2, runningCard, m1]),
        findFirst: vi.fn().mockImplementation(async (args: { where?: { id?: string } }) => {
          if (args.where?.id === 'm-run') return runningCard;
          return null;
        }),
        groupBy: groupByMock,
      },
      user: {
        findMany: vi.fn().mockResolvedValue([{ id: 'u-1', name: 'Alice', email: null }]),
      },
    } as any;

    const service = new TurnContextBuilderService(prisma, baseConfig, baseAuth);
    const knownAgents = [
      { id: 'bot-a', name: 'agenta', defaultName: 'agenta' },
      { id: 'bot-b', name: 'agentb', defaultName: 'agentb' },
    ] as any;
    const ctx = await service.buildContext({
      channelId: 'ch-1',
      saved: trig as any,
      trimmed: '@agentb 看下这个进度',
      attachments: [],
      knownAgents,
      targets: [knownAgents[1]],
    });

    expect(groupByMock).toHaveBeenCalledTimes(1);
    expect(ctx.historyMessages.find((m) => m.id === 'm-1')?.threadReplyCount).toBe(4);
    expect(ctx.historyMessages.find((m) => m.id === 'm-2')?.threadReplyCount).toBeUndefined();
    expect(ctx.replyTo?.content).toBe('[正在处理「主频道讨论 A」，尚未完成]');
  });

  it('catches up recently settled slow concurrent tasks beyond main window and sorts by effectiveSourceTime (Math.max(createdAt, completedAt))', async () => {
    const t = (s: number) => new Date(1_700_000_000_000 + s * 1000);
    // contextHistoryLimit = 3 -> mainTake = 7
    const slowCard = {
      id: 'card-slow',
      channelId: 'ch-1',
      threadId: null,
      senderUserId: null,
      senderAgentId: 'bot-slow',
      agentRequestId: 'm-old-req',
      content: '慢任务最终报告',
      card: {
        title: 'slowbot',
        status: 'completed',
        triggerMessageId: 'm-old-req',
        finishedAt: t(50).getTime(),
      },
      createdAt: t(1),
      updatedAt: t(50),
      attachments: [],
    };
    const fastCard = {
      id: 'card-fast',
      channelId: 'ch-1',
      threadId: null,
      senderUserId: null,
      senderAgentId: 'bot-fast',
      content: '快任务回复',
      card: { title: 'fastbot', status: 'completed', finishedAt: t(41).getTime() },
      createdAt: t(40),
      updatedAt: t(41),
      attachments: [],
    };
    const m42 = { id: 'm-42', channelId: 'ch-1', threadId: null, senderUserId: 'u-1', senderAgentId: null, content: '用户新追问', createdAt: t(42), attachments: [] };
    const m39 = { id: 'm-39', channelId: 'ch-1', threadId: null, senderUserId: 'u-1', senderAgentId: null, content: '早一点的消息', createdAt: t(39), attachments: [] };
    const m38 = { id: 'm-38', channelId: 'ch-1', threadId: null, senderUserId: 'u-1', senderAgentId: null, content: '更早消息 38', createdAt: t(38), attachments: [] };
    const m37 = { id: 'm-37', channelId: 'ch-1', threadId: null, senderUserId: 'u-1', senderAgentId: null, content: '更早消息 37', createdAt: t(37), attachments: [] };
    const trig = { id: 'm-trig', channelId: 'ch-1', threadId: null, senderUserId: 'u-1', senderAgentId: null, content: '@fastbot 汇总', createdAt: t(55), attachments: [] };

    const findManyMock = vi.fn().mockImplementation(async (args: { where?: any; take?: number }) => {
      // Catch-up query for slow concurrent agent replies
      if (args.where?.senderAgentId?.not === null && args.where?.updatedAt?.gte) {
        return [slowCard];
      }
      if (args.where?.threadId === null && args.take === 7) {
        return [trig, m42, fastCard, m39, m38, m37, { ...m37, id: 'm-36', createdAt: t(36) }];
      }
      return [];
    });

    const prisma = {
      message: {
        findMany: findManyMock,
        findFirst: vi.fn().mockResolvedValue(null),
      },
      user: {
        findMany: vi.fn().mockResolvedValue([{ id: 'u-1', name: 'Alice', email: null }]),
      },
    } as any;

    const service = new TurnContextBuilderService(
      prisma,
      { ...baseConfig, contextHistoryLimit: 3 },
      baseAuth,
    );
    const knownAgents = [
      { id: 'bot-slow', name: 'slowbot', defaultName: 'slowbot' },
      { id: 'bot-fast', name: 'fastbot', defaultName: 'fastbot' },
    ] as any;

    const ctx = await service.buildContext({
      channelId: 'ch-1',
      saved: trig as any,
      trimmed: '@fastbot 汇总',
      attachments: [],
      knownAgents,
      targets: [knownAgents[1]],
    });

    // Latest 3 by effectiveTime: fastCard (41s), m42 (42s), slowCard (eff=50s, caught up despite createdAt=1s!)
    expect(ctx.historyMessages.map((m) => m.id)).toEqual(['card-fast', 'm-42', 'card-slow']);
    const slowItem = ctx.historyMessages.find((m) => m.id === 'card-slow');
    expect(slowItem?.completedAt).toBe(t(50).getTime());
    expect(slowItem?.triggerMessageId).toBe('m-old-req');
    // Fast card settled within <= 1000ms does not add redundant completedAt
    expect(ctx.historyMessages.find((m) => m.id === 'card-fast')?.completedAt).toBeUndefined();
  });

  it('fixes bareMention boundaries: skips progress/noise rows, falls back to threadRootRow, and enforces 5-minute time window', async () => {
    const mkAtt = (id: string) => ({
      id,
      name: `${id}.png`,
      mimeType: 'image/png',
      size: 100,
      url: `/api/uploads/${id}.png`,
    });
    const knownAgents = [{ id: 'bot-a', name: 'agenta', defaultName: 'agenta' }] as any;

    // Case 1: Skips progress & timeout noise between user's image message and bare @agenta
    const t0 = new Date(1_700_000_000_000);
    const prevImg = { id: 'm-img', channelId: 'ch-1', threadId: null, senderUserId: 'u-1', senderAgentId: null, content: '', createdAt: t0, attachments: [mkAtt('att-1')] };
    const noiseProg = { id: 'm-prog', channelId: 'ch-1', threadId: null, senderUserId: null, senderAgentId: 'bot-a', content: '处理中...', adapterMeta: { messageKind: 'progress' }, createdAt: new Date(t0.getTime() + 1000), attachments: [] };
    const noiseTimeout = { id: 'm-to', channelId: 'ch-1', threadId: null, senderUserId: null, senderAgentId: 'bot-a', content: '等待回复超时', card: { status: 'timeout' }, createdAt: new Date(t0.getTime() + 2000), attachments: [] };
    const bareTrig1 = { id: 'm-bare-1', channelId: 'ch-1', threadId: null, senderUserId: 'u-1', senderAgentId: null, content: '@agenta', createdAt: new Date(t0.getTime() + 3000), attachments: [] };

    const service1 = new TurnContextBuilderService(
      {
        message: {
          findMany: vi.fn().mockResolvedValue([bareTrig1, noiseTimeout, noiseProg, prevImg]),
          findFirst: vi.fn().mockResolvedValue(null),
        },
        user: { findMany: vi.fn().mockResolvedValue([{ id: 'u-1', name: 'Alice', email: null }]) },
      } as any,
      baseConfig,
      baseAuth,
    );
    const ctx1 = await service1.buildContext({
      channelId: 'ch-1',
      saved: bareTrig1 as any,
      trimmed: '@agenta',
      attachments: [],
      knownAgents,
      targets: knownAgents,
    });
    expect(ctx1.request.id).toBe('m-img');
    expect(ctx1.attachmentSourceId).toBe('m-img');

    // Case 2: First reply in thread falls back to threadRootRow when within 5 minutes
    const rootMsg = { id: 'm-root', channelId: 'ch-1', threadId: null, senderUserId: 'u-1', senderAgentId: null, content: '根图消息', createdAt: t0, attachments: [mkAtt('att-root')] };
    const bareThreadTrig = { id: 'm-th-1', channelId: 'ch-1', threadId: 'm-root', senderUserId: 'u-1', senderAgentId: null, content: '@agenta', createdAt: new Date(t0.getTime() + 60_000), attachments: [] };
    const service2 = new TurnContextBuilderService(
      {
        message: {
          findMany: vi.fn().mockImplementation(async (args: { where?: any }) =>
            args.where?.threadId === 'm-root' ? [bareThreadTrig] : [],
          ),
          findFirst: vi.fn().mockImplementation(async (args: { where?: { id?: string } }) =>
            args.where?.id === 'm-root' ? rootMsg : null,
          ),
          count: vi.fn().mockResolvedValue(0),
        },
        user: { findMany: vi.fn().mockResolvedValue([{ id: 'u-1', name: 'Alice', email: null }]) },
      } as any,
      baseConfig,
      baseAuth,
    );
    const ctx2 = await service2.buildContext({
      channelId: 'ch-1',
      threadId: 'm-root',
      saved: bareThreadTrig as any,
      trimmed: '@agenta',
      attachments: [],
      knownAgents,
      targets: knownAgents,
    });
    expect(ctx2.request.id).toBe('m-root');
    expect(ctx2.attachmentSourceId).toBe('m-root');

    // Case 3: Stale message (> 5 minutes earlier) MUST NOT be inherited by bareMention
    const bareStaleTrig = { id: 'm-bare-stale', channelId: 'ch-1', threadId: null, senderUserId: 'u-1', senderAgentId: null, content: '@agenta', createdAt: new Date(t0.getTime() + 6 * 60_000), attachments: [] };
    const service3 = new TurnContextBuilderService(
      {
        message: {
          findMany: vi.fn().mockResolvedValue([bareStaleTrig, prevImg]),
          findFirst: vi.fn().mockResolvedValue(null),
        },
        user: { findMany: vi.fn().mockResolvedValue([{ id: 'u-1', name: 'Alice', email: null }]) },
      } as any,
      baseConfig,
      baseAuth,
    );
    const ctx3 = await service3.buildContext({
      channelId: 'ch-1',
      saved: bareStaleTrig as any,
      trimmed: '@agenta',
      attachments: [],
      knownAgents,
      targets: knownAgents,
    });
    expect(ctx3.request.id).toBe('m-bare-stale');
    expect(ctx3.attachmentSourceId).toBeNull();
    expect(ctx3.triggerAttachments).toEqual([]);
  });

  it('excludes non-downloadable static preview cards from triggerAttachments across threadRoot/replyTo/trigger while preserving original sourceIndex and history/replyTo metadata', async () => {
    const t = (s: number) => new Date(1_700_000_000_000 + s * 1000);
    const img0 = {
      id: 'att-img-0',
      name: 'cover.png',
      mimeType: 'image/png',
      size: 1024,
      url: '/api/uploads/organization/org-1/uploads/channel/ch-1/2026/12/att-img-0-cover.png',
    };
    const hostedSite = {
      id: '1676357f-0000-4000-8000-000000000001',
      name: '极限揉库王',
      mimeType: 'text/html',
      size: 98304,
      url: '/api/static/bundle/1676357f-0000-4000-8000-000000000001/index.html',
      previewUrl: '/api/static/bundle/1676357f-0000-4000-8000-000000000001/index.html',
      previewKind: 'static-site' as const,
      staticMeta: {
        bundleId: '1676357f-0000-4000-8000-000000000001',
        entryFile: 'index.html',
        mode: 'hosted_snapshot' as const,
      },
    };
    const img2 = {
      id: 'att-img-2',
      name: 'hud.png',
      mimeType: 'image/png',
      size: 2048,
      url: '/api/uploads/organization/org-1/uploads/channel/ch-1/2026/12/att-img-2-hud.png',
    };
    const liveTunnelDoc = {
      id: 'att-tunnel-3',
      name: 'README.md',
      mimeType: 'text/markdown',
      size: 512,
      url: '/api/static/open/inst-1/workspace/README.md',
      previewUrl: '/api/static/open/inst-1/workspace/README.md',
      previewKind: 'inline-doc' as const,
      staticMeta: {
        installationId: 'inst-1',
        mount: 'workspace',
        relPath: 'README.md',
        mode: 'gateway_tunnel' as const,
      },
    };
    const enrichedUpload = {
      id: 'att-html-4',
      name: 'report.html',
      mimeType: 'text/html',
      size: 4096,
      url: '/api/uploads/organization/org-1/uploads/channel/ch-1/2026/12/att-html-4-report.html',
      previewUrl: '/api/static/upload/att-html-4-report.html',
      previewKind: 'static-file' as const,
      staticMeta: {
        installationId: 'inst-1',
        botId: 'bot-a',
        mode: 'upload' as const,
      },
    };

    const threadRoot = {
      id: 'm-root',
      channelId: 'ch-1',
      threadId: null,
      senderUserId: null,
      senderAgentId: 'bot-a',
      content: '已完成极限入库小游戏预览',
      card: { status: 'completed' },
      createdAt: t(1),
      attachments: [img0, hostedSite, img2, liveTunnelDoc, enrichedUpload],
    };
    const triggerMsg = {
      id: 'm-reply',
      channelId: 'ch-1',
      threadId: 'm-root',
      replyToId: 'm-root',
      senderUserId: 'u-1',
      senderAgentId: null,
      content: '@bot-b 打开白屏啊',
      createdAt: t(2),
      attachments: [],
    };

    const prisma = {
      message: {
        findMany: vi.fn().mockImplementation(async (args: { where?: any }) => {
          if (args.where?.threadId === 'm-root') return [triggerMsg];
          return [];
        }),
        findFirst: vi.fn().mockImplementation(async (args: { where?: { id?: string } }) =>
          args.where?.id === 'm-root' ? threadRoot : null,
        ),
        count: vi.fn().mockResolvedValue(0),
      },
      user: {
        findMany: vi.fn().mockResolvedValue([{ id: 'u-1', name: 'whistleryz', email: null }]),
      },
    } as any;

    const service = new TurnContextBuilderService(prisma, baseConfig, baseAuth);
    const knownAgents = [
      { id: 'bot-a', name: 'shuihu-game-leader', defaultName: 'shuihu-game-leader' },
      { id: 'bot-b', name: 'bubai-team-leader', defaultName: 'bubai-team-leader' },
    ] as any;
    const ctx = await service.buildContext({
      channelId: 'ch-1',
      threadId: 'm-root',
      saved: triggerMsg as any,
      trimmed: '@bot-b 打开白屏啊',
      attachments: [],
      knownAgents,
      targets: [knownAgents[1]],
    });

    // triggerAttachments keeps ONLY upload-backed files with their TRUE original sourceIndex (0, 2, 4)
    expect(
      ctx.triggerAttachments.map((a) => ({
        id: a.id,
        sourceMessageId: a.sourceMessageId,
        sourceIndex: a.sourceIndex,
      })),
    ).toEqual([
      { id: 'att-img-0', sourceMessageId: 'm-root', sourceIndex: 0 },
      { id: 'att-img-2', sourceMessageId: 'm-root', sourceIndex: 2 },
      { id: 'att-html-4', sourceMessageId: 'm-root', sourceIndex: 4 },
    ]);
    expect(ctx.attachmentNote).not.toContain('极限揉库王');
    expect(ctx.attachmentNote).not.toContain('README.md');
    expect(ctx.attachmentNote).toContain('cover.png');
    expect(ctx.attachmentNote).toContain('report.html');

    // History and replyTo STILL retain the static preview cards for context visibility
    expect(ctx.replyTo?.attachments?.map((a) => a.id)).toEqual([
      'att-img-0',
      hostedSite.id,
      'att-img-2',
      'att-tunnel-3',
      'att-html-4',
    ]);
    const histRoot = ctx.historyMessages.find((m) => m.id === 'm-root');
    expect(histRoot?.attachments?.map((a) => a.id)).toEqual([
      'att-img-0',
      hostedSite.id,
      'att-img-2',
      'att-tunnel-3',
      'att-html-4',
    ]);
  });
});
