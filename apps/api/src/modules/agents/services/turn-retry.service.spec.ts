import { describe, expect, it, vi } from 'vitest';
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
import type { BuiltTurnContext, TurnContextBuilderService } from './turn-context-builder.service.js';
import type { SingleAgentDispatchParams, TurnDispatchService } from './turn-dispatch.service.js';
import { TurnRetryService } from './turn-retry.service.js';

describe('TurnRetryService attachmentSourceId preservation', () => {
  it('preserves attachmentSourceId when resetting a failed thread placeholder card and passes rebuilt ctx to dispatch', async () => {
    const channelId = '33333333-3333-4333-8333-333333333333';
    const placeholderId = '11111111-1111-4111-8111-111111111111';
    const triggerMsgId = '22222222-2222-4222-8222-222222222222';
    const inheritedMsgId = '77777777-7777-4777-8777-777777777777';

    const channelRow = {
      id: channelId,
      organizationId: 'org-1',
      name: 'general',
      kind: 'channel',
      topic: '',
      replyMode: 'always_thread',
      archived: false,
    } as unknown as ChannelRow;

    const failedPlaceholder = {
      id: placeholderId,
      channelId,
      threadId: triggerMsgId,
      replyToId: null,
      agentRequestId: null,
      senderUserId: null,
      senderAgentId: 'bot-1',
      content: 'Agent 派发失败',
      card: {
        title: 'local-bot',
        status: 'dispatch_failed',
        triggerMessageId: triggerMsgId,
        attachmentSourceId: inheritedMsgId,
        startedAt: 1_700_000_000_000,
        finishedAt: 1_700_000_001_000,
      } as MessageCardData,
      attachments: null,
      botmuxSessionId: null,
      adapterMeta: null,
      createdAt: new Date(1_700_000_000_000),
      updatedAt: null,
      deletedAt: null,
      channel: channelRow,
    };

    const triggerRow = {
      id: triggerMsgId,
      channelId,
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
    } as MessageRow;

    const agent = {
      id: 'bot-1',
      name: 'local-bot',
      defaultName: 'local-bot',
      adapterType: 'gateway',
      archived: false,
    } as unknown as ResolvedAgent;

    const resetCalls: Array<{ data: Record<string, unknown> }> = [];
    const prisma = {
      message: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce(failedPlaceholder)
          .mockResolvedValueOnce(triggerRow),
        updateManyAndReturn: vi.fn(async (arg: { data: Record<string, unknown> }) => {
          resetCalls.push(arg);
          return [
            {
              ...failedPlaceholder,
              content: '',
              card: arg.data.card as MessageCardData,
            },
          ];
        }),
      },
    };

    const rebuiltCtx: BuiltTurnContext = {
      senderId: 'user-1',
      senderName: 'Alice',
      request: { ...triggerRow, id: inheritedMsgId },
      triggerAttachments: [],
      attachmentSourceId: inheritedMsgId,
      attachmentNote: '',
      historyMessages: [],
    };

    const dispatchExistingPlaceholderTurn = vi.fn(
      async (row: MessageRow, _params: SingleAgentDispatchParams) => ({
        dispatched: true,
        message: { id: row.id, card: row.card },
      }),
    );

    const service = new TurnRetryService(
      prisma as unknown as ChatPrismaClient,
      { publicUrl: 'http://localhost:3000', port: 3000 } as unknown as AppConfigService,
      { broadcastChannel: vi.fn(async () => {}) } as unknown as BroadcastService,
      {
        canReadChannel: vi.fn(async () => true),
        channelBelongsToOrg: vi.fn(() => true),
        requiresAgentMembership: vi.fn(() => false),
      } as unknown as ChannelAccessPolicy,
      { parseReplyMode: vi.fn(() => 'always_thread') } as unknown as ChannelMapper,
      {
        getReactionsForMessages: vi.fn(async () => new Map()),
        formatMessageRow: vi.fn((row: MessageRow) => ({ id: row.id, card: row.card })),
      } as unknown as MessageMapper,
      {
        listAgents: vi.fn(async () => [agent]),
        syncBotmuxAgents: vi.fn(async () => {}),
      } as unknown as AgentDispatcherService,
      { isEnabled: vi.fn(() => false) } as unknown as BotmuxAgentAdapter,
      { getAgentMentionHop: vi.fn(() => 0) } as unknown as AgentMentionPolicy,
      { buildContext: vi.fn(async () => rebuiltCtx) } as unknown as TurnContextBuilderService,
      { dispatchExistingPlaceholderTurn } as unknown as TurnDispatchService,
    );

    const res = await service.retryBotTurn({
      messageId: placeholderId,
      userId: 'user-1',
      orgId: 'org-1',
    });

    expect(res.ok).toBe(true);
    expect(resetCalls).toHaveLength(1);
    expect(resetCalls[0].data.card).toMatchObject({
      status: 'running',
      phase: 'connecting',
      triggerMessageId: triggerMsgId,
      attachmentSourceId: inheritedMsgId,
    });
    expect(dispatchExistingPlaceholderTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        id: placeholderId,
        threadId: triggerMsgId,
      }),
      expect.objectContaining({
        replyThreadId: triggerMsgId,
        ctx: expect.objectContaining({
          attachmentSourceId: inheritedMsgId,
        }),
      }),
    );
  });
});
