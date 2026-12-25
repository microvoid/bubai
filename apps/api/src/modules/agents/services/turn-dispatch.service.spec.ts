import { describe, expect, it, vi } from 'vitest';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import type { ChatPrismaClient, MessageCardData } from '@bubai/db';
import type { ChannelRow, MessageRow } from '../../../common/events/domain-events.js';
import type { AppConfigService } from '../../../config/app-config.service.js';
import type { BroadcastService } from '../../../realtime/broadcast.service.js';
import type { ChannelMapper } from '../../channels/mappers/channel.mapper.js';
import type { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import type { MessageMapper } from '../../messages/mappers/message.mapper.js';
import type { ResolvedAgent } from '../adapters/agent-adapter.interface.js';
import type { AgentDispatcherService } from '../adapters/agent-dispatcher.service.js';
import type { BotmuxAgentAdapter } from '../adapters/botmux-agent.adapter.js';
import type { AgentMentionPolicy } from '../policies/agent-mention.policy.js';
import type { SmartGateService } from './smart-gate.service.js';
import type { BuiltTurnContext, TurnContextBuilderService } from './turn-context-builder.service.js';
import { TurnDispatchService, type SingleAgentDispatchParams } from './turn-dispatch.service.js';
import type { TurnReactionsService } from './turn-reactions.service.js';
import type { TurnSettlementService } from './turn-settlement.service.js';
import type { TurnStateService } from './turn-state.service.js';

function createChannelRow(overrides: Partial<ChannelRow> = {}): ChannelRow {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    organizationId: 'org-1',
    name: 'general',
    kind: 'channel',
    topic: '',
    replyMode: 'always_thread',
    archived: false,
    ...overrides,
  } as unknown as ChannelRow;
}

function createMessageRow(overrides: Partial<MessageRow> = {}): MessageRow {
  return {
    id: '22222222-2222-4222-8222-222222222222',
    channelId: '33333333-3333-4333-8333-333333333333',
    threadId: null,
    replyToId: null,
    agentRequestId: null,
    senderUserId: 'user-1',
    senderAgentId: null,
    content: '@local-bot',
    card: null,
    attachments: null,
    botmuxSessionId: null,
    adapterMeta: null,
    createdAt: new Date(1_700_000_000_000),
    updatedAt: null,
    deletedAt: null,
    ...overrides,
  } as MessageRow;
}

function createAgent(overrides: Partial<ResolvedAgent> = {}): ResolvedAgent {
  return {
    id: 'bot-1',
    name: 'local-bot',
    defaultName: 'local-bot',
    adapterType: 'gateway',
    capabilities: [],
    archived: false,
    ...overrides,
  } as unknown as ResolvedAgent;
}

function createHarness(options?: {
  dispatchResult?: {
    ok: boolean;
    adapterType?: string;
    sessionId?: string | null;
    triggerId?: string;
    parallel?: boolean;
    adapterMeta?: Record<string, unknown> | null;
    error?: string;
  };
  builtContext?: BuiltTurnContext;
  replyThreadId?: string | null;
}) {
  const placeholderId = '11111111-1111-4111-8111-111111111111';
  const createCalls: Array<{ data: Record<string, unknown> }> = [];
  const updateCalls: Array<{ where: Record<string, unknown>; data: Record<string, unknown> }> = [];

  const prisma = {
    message: {
      create: vi.fn(async (arg: { data: Record<string, unknown> }) => {
        createCalls.push(arg);
        return createMessageRow({
          id: placeholderId,
          channelId: arg.data.channelId as string,
          threadId: (arg.data.threadId as string | null) ?? null,
          agentRequestId: (arg.data.agentRequestId as string | null) ?? null,
          senderUserId: null,
          senderAgentId: arg.data.senderAgentId as string,
          content: arg.data.content as string,
          card: arg.data.card as MessageCardData,
        });
      }),
      updateManyAndReturn: vi.fn(async (arg: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        updateCalls.push(arg);
        return [
          createMessageRow({
            id: placeholderId,
            threadId: options?.replyThreadId ?? '22222222-2222-4222-8222-222222222222',
            agentRequestId: null,
            senderUserId: null,
            senderAgentId: 'bot-1',
            content: (arg.data.content as string) ?? '',
            card: arg.data.card as MessageCardData,
          }),
        ];
      }),
    },
  };

  const agent = createAgent();
  const dispatcher = {
    listAgents: vi.fn(async () => [agent]),
    syncBotmuxAgents: vi.fn(async () => {}),
    findMentionedAgents: vi.fn(() => [agent]),
    dispatchTurn: vi.fn(
      async () =>
        options?.dispatchResult ?? {
          ok: true,
          adapterType: 'gateway',
          sessionId: null,
        },
    ),
    getSessions: vi.fn(async () => []),
  };

  const service = new TurnDispatchService(
    prisma as unknown as ChatPrismaClient,
    {
      maxAgentMentionHops: 3,
      smartGateCooldownMs: 30_000,
      publicUrl: 'http://localhost:3000',
      port: 3000,
      asyncPushEnabled: false,
      buzzSendCliPath: '/tmp/buzz-send.mjs',
    } as unknown as AppConfigService,
    { emit: vi.fn() } as unknown as EventEmitter2,
    { broadcastChannel: vi.fn(async () => {}) } as unknown as BroadcastService,
    { requiresAgentMembership: vi.fn(() => false) } as unknown as ChannelAccessPolicy,
    { parseReplyMode: vi.fn(() => 'always_thread') } as unknown as ChannelMapper,
    {
      resolveReplyThreadId: vi.fn(() => options?.replyThreadId ?? '22222222-2222-4222-8222-222222222222'),
      formatMessageRow: vi.fn((row: MessageRow) => ({ id: row.id, card: row.card })),
      getReactionsForMessages: vi.fn(async () => new Map()),
    } as unknown as MessageMapper,
    dispatcher as unknown as AgentDispatcherService,
    { isEnabled: vi.fn(() => false) } as unknown as BotmuxAgentAdapter,
    {
      getAgentMentionHop: vi.fn(() => 0),
      resolveEffectiveMaxAgentMentionHops: vi.fn(() => 3),
      selectAgentReplyTargets: vi.fn(() => ({ targets: [agent], blockedTargets: [], nextHop: 0, hopLimitReached: false })),
      mergeAgentMentionHop: vi.fn(() => null),
    } as unknown as AgentMentionPolicy,
    {
      buildContext: vi.fn(async () => options?.builtContext),
    } as unknown as TurnContextBuilderService,
    { markTurnWorking: vi.fn(async () => {}) } as unknown as TurnReactionsService,
    { hasRunningTopLevelTurn: vi.fn(async () => false) } as unknown as TurnStateService,
    { completeActiveWorkingTurn: vi.fn(async () => {}) } as unknown as TurnSettlementService,
    {
      loadChannelDispatchPolicies: vi.fn(async () => ({
        channelAgentIds: new Set([agent.id]),
        profileByAgentId: new Map(),
        policyByAgentId: new Map(),
        acceptedAgentIds: new Set([agent.id]),
        autoReplyBotIds: new Set<string>(),
      })),
    } as unknown as SmartGateService,
  );

  return { service, agent, createCalls, updateCalls };
}

describe('TurnDispatchService placeholder card attachmentSourceId', () => {
  it('persists inherited attachmentSourceId on thread placeholder card creation and running update', async () => {
    const imageMsgId = '77777777-7777-4777-8777-777777777777';
    const triggerMsg = createMessageRow({
      id: '22222222-2222-4222-8222-222222222222',
      content: '@local-bot',
      attachments: null,
    });
    const imageMsg = createMessageRow({
      id: imageMsgId,
      content: '',
      attachments: [
        {
          id: 'att-1',
          name: 'photo.png',
          mimeType: 'image/png',
          size: 1024,
          url: '/api/uploads/organization/org-1/uploads/channel/33333333-3333-4333-8333-333333333333/2026/12/att-1-photo.png',
        },
      ],
    });
    const ctx: BuiltTurnContext = {
      senderId: 'user-1',
      senderName: 'Alice',
      request: imageMsg,
      triggerAttachments: imageMsg.attachments!,
      attachmentSourceId: imageMsgId,
      attachmentNote: '\n\n[附件]\n- photo.png',
      historyMessages: [],
    };

    const { service, createCalls, updateCalls } = createHarness({
      builtContext: ctx,
      replyThreadId: triggerMsg.id,
      dispatchResult: { ok: true, adapterType: 'gateway', sessionId: null },
    });

    await service.dispatchAgentTurnsForMessage({
      channelRow: createChannelRow(),
      saved: triggerMsg,
    });

    expect(createCalls).toHaveLength(1);
    expect(createCalls[0].data.threadId).toBe(triggerMsg.id);
    expect(createCalls[0].data.agentRequestId).toBeNull();
    expect(createCalls[0].data.card).toMatchObject({
      status: 'running',
      phase: 'connecting',
      triggerMessageId: triggerMsg.id,
      attachmentSourceId: imageMsgId,
    });

    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0].data.card).toMatchObject({
      status: 'running',
      phase: 'thinking',
      triggerMessageId: triggerMsg.id,
      attachmentSourceId: imageMsgId,
    });
  });

  it('preserves inherited attachmentSourceId on dispatch_failed placeholder card update', async () => {
    const imageMsgId = '77777777-7777-4777-8777-777777777777';
    const triggerMsg = createMessageRow({
      id: '22222222-2222-4222-8222-222222222222',
      content: '@local-bot',
    });
    const placeholder = createMessageRow({
      id: '11111111-1111-4111-8111-111111111111',
      threadId: triggerMsg.id,
      agentRequestId: null,
      senderUserId: null,
      senderAgentId: 'bot-1',
      content: '',
      card: {
        title: 'local-bot',
        status: 'running',
        phase: 'connecting',
        triggerMessageId: triggerMsg.id,
        attachmentSourceId: imageMsgId,
        startedAt: 1_700_000_000_000,
      },
    });
    const { service, agent, updateCalls } = createHarness({
      dispatchResult: { ok: false, adapterType: 'gateway', error: 'Bot offline' },
      replyThreadId: triggerMsg.id,
    });

    const params: SingleAgentDispatchParams = {
      agent,
      channelRow: createChannelRow(),
      channelReplyMode: 'always_thread',
      replyThreadId: triggerMsg.id,
      saved: triggerMsg,
      trimmed: '@local-bot',
      ctx: {
        senderId: 'user-1',
        senderName: 'Alice',
        request: createMessageRow({ id: imageMsgId }),
        triggerAttachments: [],
        attachmentSourceId: imageMsgId,
        attachmentNote: '',
        historyMessages: [],
      },
      initialAdapterMeta: null,
      nextHop: 0,
      turnStartedAt: 1_700_000_000_000,
      baseOutboundUrl: 'http://localhost:3000',
    };

    const result = await service.dispatchExistingPlaceholderTurn(placeholder, params);

    expect(result.dispatched).toBe(false);
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0].data.card).toMatchObject({
      status: 'dispatch_failed',
      triggerMessageId: triggerMsg.id,
      attachmentSourceId: imageMsgId,
      summary: 'Bot offline',
    });
  });

  it('omits attachmentSourceId from card when no attachment was inherited', async () => {
    const triggerMsg = createMessageRow({
      id: '22222222-2222-4222-8222-222222222222',
      content: '@local-bot hello',
    });
    const ctx: BuiltTurnContext = {
      senderId: 'user-1',
      senderName: 'Alice',
      request: triggerMsg,
      triggerAttachments: [],
      attachmentSourceId: null,
      attachmentNote: '',
      historyMessages: [],
    };

    const { service, createCalls, updateCalls } = createHarness({
      builtContext: ctx,
      replyThreadId: triggerMsg.id,
      dispatchResult: { ok: true, adapterType: 'gateway', sessionId: null },
    });

    await service.dispatchAgentTurnsForMessage({
      channelRow: createChannelRow(),
      saved: triggerMsg,
    });

    expect(createCalls[0].data.card).not.toHaveProperty('attachmentSourceId');
    expect(updateCalls[0].data.card).not.toHaveProperty('attachmentSourceId');
  });
});
