import { EventEmitter2 } from '@nestjs/event-emitter';
import { describe, expect, it, vi } from 'vitest';
import { BOTMUX_TRIGGER_SUMMARY_PREFIX } from '../../../common/constants/patterns.js';
import { BotMessagesService } from '../../bot-api/services/bot-messages.service.js';
import { BotTurnUpdatesService } from '../../bot-api/services/bot-turn-updates.service.js';
import { AgentDispatcherService } from '../adapters/agent-dispatcher.service.js';
import { WebhookAgentAdapter } from '../adapters/webhook-agent.adapter.js';
import { AgentMentionPolicy } from '../policies/agent-mention.policy.js';
import { AgentsService } from './agents.service.js';
import { BotmuxReconciliationService } from './botmux-reconciliation.service.js';
import { TurnStateService } from './turn-state.service.js';

describe('WebhookAgentAdapter SSRF & ghost online fixes', () => {
  it('blocks private/metadata/CGNAT/IPv6-mapped-IPv4/.internal hosts', () => {
    const adapter = new WebhookAgentAdapter({ allowLocalWebhooks: false } as never);
    const blocked = [
      'http://169.254.169.254/latest/meta-data/',
      'http://[::ffff:127.0.0.1]:8080/hook',
      'http://[::ffff:169.254.169.254]/hook',
      'https://100.64.0.10/hook',
      'https://100.127.255.1/hook',
      'https://service.corp.internal/hook',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://[fe80::1]/hook',
      'http://[::1]:3000/hook',
    ];
    for (const url of blocked) {
      const res = adapter.validateWebhookUrl(url, false);
      expect(res.ok, `Expected ${url} to be blocked`).toBe(false);
    }
    expect(adapter.isBlockedWebhookHost('::ffff:127.0.0.1', false)).toBe(true);
    // Cloud metadata remains blocked even when allowLocal is true
    expect(adapter.validateWebhookUrl('http://169.254.169.254/latest', true).ok).toBe(false);
    expect(adapter.validateWebhookUrl('http://metadata.google.internal/', true).ok).toBe(false);
    expect(adapter.validateWebhookUrl('https://hooks.example.com/bub', false).ok).toBe(true);
  });

  it('unregisters webhook agent online state when webhookUrl is cleared or agent is archived', async () => {
    const webhook = new WebhookAgentAdapter({ allowLocalWebhooks: false } as never);
    let storedRow: Record<string, unknown> = {
      agentId: 'agent-wh-1',
      organizationId: null,
      ownerUserId: 'u-1',
      adapterType: 'webhook',
      externalId: 'agent-wh-1',
      defaultName: 'Hook Bot',
      displayName: 'Hook Bot',
      description: null,
      systemPrompt: null,
      avatarUrl: null,
      cliId: null,
      workingDir: null,
      capabilities: ['progress_steps'],
      runtimeConfig: null,
      webhookUrl: 'https://hooks.example.com/bot',
      webhookSecret: null,
      archived: false,
      lastSeenAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const prisma = {
      agentProfile: {
        findUnique: vi.fn(async () => storedRow),
        findMany: vi.fn(async () => [storedRow]),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      user: { updateMany: vi.fn(async () => ({ count: 1 })) },
      $queryRaw: vi.fn(async () => [{ id: 'agent-wh-1' }]),
    };

    const dispatcher = new AgentDispatcherService(
      prisma as never,
      { getAgentPresence: () => null, isAgentOnline: () => false, isEnabled: () => false } as never,
      { getAgentPresence: () => null, isAgentOnline: () => false } as never,
      webhook,
    );

    await dispatcher.upsertAgents([
      {
        agentId: 'agent-wh-1',
        adapterType: 'webhook',
        defaultName: 'Hook Bot',
        webhookUrl: 'https://hooks.example.com/bot',
      },
    ]);
    expect(webhook.isAgentOnline('agent-wh-1')).toBe(true);

    // Clearing webhookUrl via upsertAgents unregisters ghost online presence
    storedRow = { ...storedRow, webhookUrl: null };
    await dispatcher.upsertAgents([
      {
        agentId: 'agent-wh-1',
        adapterType: 'gateway',
        defaultName: 'Hook Bot',
        webhookUrl: null,
      },
    ]);
    expect(webhook.isAgentOnline('agent-wh-1')).toBe(false);

    // Re-register, then archive via AgentsService.updateAgent -> unregisters online presence
    storedRow = { ...storedRow, webhookUrl: 'https://hooks.example.com/bot', archived: false };
    webhook.registerWebhookAgent('agent-wh-1', 'https://hooks.example.com/bot');
    expect(webhook.isAgentOnline('agent-wh-1')).toBe(true);

    const agentsService = new AgentsService(
      prisma as never,
      {} as never,
      { isOrgMember: async () => true, hasWorkspaceAccess: async () => true } as never,
      { channelAccessSql: () => ({}), channelBelongsToOrg: () => true } as never,
      {} as never,
      {} as never,
      dispatcher,
      {} as never,
      {} as never,
      new EventEmitter2(),
      { canManageRuntime: async () => true } as never,
    );
    vi.spyOn(agentsService, 'buildAgentDetail').mockResolvedValue({ id: 'agent-wh-1' } as never);

    storedRow = { ...storedRow, archived: true };
    await agentsService.updateAgent('agent-wh-1', 'u-1', 'u-1', null, { archived: true });
    expect(webhook.isAgentOnline('agent-wh-1')).toBe(false);
    const listed = await dispatcher.listAgents();
    expect(listed[0]?.online).toBe(false);
  });
});

describe('AgentDispatcherService HTTP heartbeat DB fallback across restarts', () => {
  it('falls back to row.lastSeenAt within DEFAULT_HEARTBEAT_TTL_MS when in-memory map misses', async () => {
    const now = Date.now();
    const rows = [
      {
        agentId: 'bot-recent-hb',
        adapterType: 'gateway',
        defaultName: 'Recent HB',
        archived: false,
        webhookUrl: null,
        lastSeenAt: new Date(now - 20_000),
        createdAt: new Date(now - 100_000),
        updatedAt: new Date(now - 20_000),
      },
      {
        agentId: 'bot-stale-hb',
        adapterType: 'gateway',
        defaultName: 'Stale HB',
        archived: false,
        webhookUrl: null,
        lastSeenAt: new Date(now - 180_000),
        createdAt: new Date(now - 300_000),
        updatedAt: new Date(now - 180_000),
      },
    ];
    const prisma = {
      agentProfile: {
        findMany: vi.fn(async () => rows),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
    };
    const dispatcher = new AgentDispatcherService(
      prisma as never,
      { getAgentPresence: () => null } as never,
      { getAgentPresence: () => null } as never,
      new WebhookAgentAdapter({ allowLocalWebhooks: false } as never),
    );

    const resolved = await dispatcher.listAgents();
    expect(resolved.find((a) => a.id === 'bot-recent-hb')?.online).toBe(true);
    expect(resolved.find((a) => a.id === 'bot-stale-hb')?.online).toBe(false);

    // Explicit offline heartbeat overrides recent DB lastSeenAt
    await dispatcher.recordHeartbeat('bot-recent-hb', { status: 'offline' });
    const afterOffline = await dispatcher.listAgents();
    expect(afterOffline.find((a) => a.id === 'bot-recent-hb')?.online).toBe(false);
  });
});

describe('BotmuxReconciliationService orphan async_agent_turns & justCompleted parity', () => {
  it('includes justCompleted: true on reconcileBotmuxTurn and expires orphaned async_agent_turns', async () => {
    const orphanTurnId = '33333333-3333-4333-8333-333333333333';
    const staleSettledId = '44444444-4444-4444-8444-444444444444';
    const channelId = '55555555-5555-4555-8555-555555555555';
    const msgId = '66666666-6666-4666-8666-666666666666';
    const now = Date.now();

    const runningRow = {
      id: msgId,
      channelId,
      threadId: null,
      replyToId: null,
      agentRequestId: null,
      senderUserId: null,
      senderAgentId: 'bot-1',
      content: '',
      botmuxSessionId: 'sess-1',
      adapterMeta: null,
      attachments: null,
      createdAt: new Date(now - 5_000),
      updatedAt: new Date(now - 5_000),
      deletedAt: null,
      card: {
        title: 'Bot 1',
        status: 'running',
        summary: `${BOTMUX_TRIGGER_SUMMARY_PREFIX}trig-1`,
        startedAt: now - 5_000,
      },
    };

    const deletedSettled: unknown[] = [];
    const prisma = {
      $queryRaw: vi.fn(async () => [runningRow]),
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          $queryRaw: vi.fn(async () => [
            {
              ...runningRow,
              content: 'Final Botmux reply',
              card: { ...runningRow.card, status: 'completed' },
            },
          ]),
        }),
      ),
      channel: {
        findUnique: vi.fn(async () => ({ id: channelId, archived: false })),
      },
      agentScheduleRun: {
        findMany: vi.fn(async () => []),
      },
      asyncAgentTurn: {
        findMany: vi.fn(async ({ where }: { where?: { settledSilently?: boolean } }) => {
          if (where?.settledSilently === false) {
            return [
              {
                id: orphanTurnId,
                channelId,
                settledSilently: false,
                context: {
                  threadId: null,
                  agentRequestId: null,
                  botId: 'bot-orphan',
                  botName: 'Orphan Bot',
                  startedAt: now - 120_000,
                  phase: 'working',
                  initialAdapterMeta: null,
                  nextHop: 0,
                },
              },
            ];
          }
          if (where?.settledSilently === true) {
            return [
              {
                id: staleSettledId,
                context: { startedAt: now - 120_000 },
              },
            ];
          }
          return [];
        }),
        deleteMany: vi.fn(async (args: unknown) => {
          deletedSettled.push(args);
          return { count: 1 };
        }),
      },
    };

    const broadcasts: Array<{ event: { type: string; payload: Record<string, unknown> }; ch: unknown }> = [];
    const broadcast = {
      broadcastChannel: vi.fn(async (event: { type: string; payload: Record<string, unknown> }, ch: unknown) => {
        broadcasts.push({ event, ch });
      }),
    };
    const turnState = new TurnStateService(prisma as never, broadcast as never, {} as never, {} as never);
    const completeActiveWorkingTurn = vi.fn(async () => ({ settled: true, message: null }));

    const service = new BotmuxReconciliationService(
      prisma as never,
      {
        botTurnTimeoutMs: 60_000,
        botTurnMaxDurationMs: 3_600_000,
        isLocalBotmux: false,
      } as never,
      new EventEmitter2(),
      broadcast as never,
      {
        getReactionsForMessages: async () => new Map(),
        formatMessageRow: (row: { id: string; content: string }) => ({ id: row.id, content: row.content }),
      } as never,
      { settleTurnReaction: vi.fn(async () => {}) } as never,
      turnState,
      {
        completeActiveWorkingTurn,
        settleBotTurn: vi.fn(async () => undefined),
      } as never,
      {
        isEnabled: () => true,
        getSessions: async () => [],
        getCachedBots: () => [],
        pollTriggerResult: async () => ({ state: 'completed', output: { content: 'Final Botmux reply' } }),
      } as never,
      {} as never,
      {
        settleRunInTransaction: async () => null,
        emitUpdated: async () => {},
      } as never,
    );

    await service.pollBotmuxTurns();
    const updatedBroadcast = broadcasts.find((b) => b.event.type === 'message.updated');
    expect(updatedBroadcast?.event.payload).toMatchObject({
      id: msgId,
      content: 'Final Botmux reply',
      justCompleted: true,
    });

    // Reset $queryRaw for expired message scan (none), so we test orphan async_agent_turns expiration
    prisma.$queryRaw.mockResolvedValueOnce([]);
    await service.expireUntrackedBotTurns();

    expect(completeActiveWorkingTurn).toHaveBeenCalledWith(
      expect.objectContaining({ turnId: orphanTurnId, botId: 'bot-orphan' }),
      { content: '等待回复超时', status: 'timeout', timedOutBy: 'server' },
    );
    expect(deletedSettled).toEqual([
      { where: { id: { in: [staleSettledId] }, settledSilently: true } },
    ]);
  });
});

describe('Turn permission cleanup on postMessage and patchMessage', () => {
  it('calls removeTurnPermissions when settling a running placeholder via postMessage or patchMessage', async () => {
    const channelId = '77777777-7777-4777-8777-777777777777';
    const placeholderId = '88888888-8888-4888-8888-888888888888';
    const removeTurnPermissions = vi.fn(async () => {});
    const placeholderRow = {
      id: placeholderId,
      channelId,
      threadId: null,
      replyToId: null,
      agentRequestId: null,
      senderUserId: null,
      senderAgentId: 'bot-1',
      content: '',
      attachments: null,
      botmuxSessionId: null,
      adapterMeta: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
      card: { title: 'Bot 1', status: 'running', startedAt: Date.now() - 1000 },
    };

    const prisma = {
      channel: {
        findUnique: vi.fn(async () => ({
          id: channelId,
          name: 'general',
          archived: false,
          visibility: 'public',
        })),
      },
      message: {
        findFirst: vi.fn(async () => placeholderRow),
      },
      $queryRaw: vi.fn(async () => [placeholderRow]),
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          $queryRaw: vi.fn(async () => [
            { ...placeholderRow, content: 'Settled!', card: { ...placeholderRow.card, status: 'completed' } },
          ]),
          agentScheduleRun: { findFirst: vi.fn(async () => null) },
        }),
      ),
    };

    const botMessages = new BotMessagesService(
      prisma as never,
      { authRequired: false } as never,
      new EventEmitter2(),
      { broadcastChannel: vi.fn(async () => {}) } as never,
      { isBotChannelMember: async () => true } as never,
      {
        getReactionsForMessages: async () => new Map(),
        formatMessageRow: (r: { id: string; content: string }) => ({ id: r.id, content: r.content }),
      } as never,
      {
        listAgents: async () => [{ id: 'bot-1', name: 'Bot 1', defaultName: 'Bot 1', externalId: 'bot-1' }],
        gateway: { removeTurnPermissions },
      } as never,
      { isEnabled: () => false } as never,
      new AgentMentionPolicy({ maxAgentMentionHops: 3 } as never),
      { settleTurnReaction: vi.fn(async () => {}) } as never,
      { settleRunInTransaction: async () => null, emitUpdated: async () => {} } as never,
    );

    const postRes = await botMessages.postMessage(
      { method: 'bot-key', botUserId: 'bot-1' } as never,
      { channelId, messageId: placeholderId, content: 'Settled via postMessage' } as never,
    );
    expect(postRes.status).toBe(200);
    expect(removeTurnPermissions).toHaveBeenCalledWith(placeholderId);

    removeTurnPermissions.mockClear();
    const botTurnUpdates = new BotTurnUpdatesService(
      prisma as never,
      new EventEmitter2(),
      { broadcastChannel: vi.fn(async () => {}) } as never,
      { isBotChannelMember: async () => true } as never,
      {
        getReactionsForMessages: async () => new Map(),
        formatMessageRow: (r: { id: string; content: string }) => ({ id: r.id, content: r.content }),
      } as never,
      new AgentMentionPolicy({ maxAgentMentionHops: 3 } as never),
      { settleTurnReaction: vi.fn(async () => {}) } as never,
      {} as never,
      {} as never,
      { settleRunInTransaction: async () => null, emitUpdated: async () => {} } as never,
      {} as never,
      { gateway: { removeTurnPermissions } } as never,
    );

    await botTurnUpdates.patchMessage(
      { method: 'bot-key', botUserId: 'bot-1' } as never,
      placeholderId,
      { content: 'Settled via patchMessage', status: 'completed' } as never,
    );
    expect(removeTurnPermissions).toHaveBeenCalledWith(placeholderId);
  });
});
