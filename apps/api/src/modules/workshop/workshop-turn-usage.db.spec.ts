import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AUTH_DDL } from '@bubai/auth';
import { openChatDatabase } from '@bubai/db';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { WorkspaceAccessPolicy } from '../../auth/workspace-access.policy.js';
import { AppConfigService } from '../../config/app-config.service.js';
import { BroadcastService } from '../../realtime/broadcast.service.js';
import type { ChatWsData, GatewaySocket } from '../../realtime/interfaces/gateway-socket.interface.js';
import { BotGatewayAdapter } from '../agents/adapters/bot-gateway.adapter.js';
import { BotGatewayRuntimeTracker } from '../agents/adapters/bot-gateway-runtime.adapter.js';
import { BotGatewayThreadExportTracker } from '../agents/adapters/bot-gateway-thread-export.adapter.js';
import { AgentMentionPolicy } from '../agents/policies/agent-mention.policy.js';
import { AgentScheduleSettlementService } from '../agents/services/agent-schedule-settlement.service.js';
import { TurnReactionsService } from '../agents/services/turn-reactions.service.js';
import { TurnSettlementService } from '../agents/services/turn-settlement.service.js';
import { TurnStateService } from '../agents/services/turn-state.service.js';
import { BotTurnUsageService } from '../bot-api/services/bot-turn-usage.service.js';
import { BootstrapService } from '../bootstrap/bootstrap.service.js';
import { ChannelMapper } from '../channels/mappers/channel.mapper.js';
import { ChannelAccessPolicy } from '../channels/policies/channel-access.policy.js';
import { PrismaChannelReadRepository } from '../channels/repositories/prisma-channel-read.repository.js';
import { ChannelsService } from '../channels/services/channels.service.js';
import { MessageMapper } from '../messages/mappers/message.mapper.js';
import { PrismaMessageRepository } from '../messages/repositories/prisma-message.repository.js';
import { MessagesService } from '../messages/services/messages.service.js';
import { ThreadsService } from '../messages/services/threads.service.js';
import { QuotaPlansPolicy } from '../quotas/quota-plans.policy.js';
import { WorkspaceQuotaRepository } from '../quotas/workspace-quota.repository.js';
import { WorkspaceQuotaService } from '../quotas/workspace-quota.service.js';
import type { ImBridgeDispatcherService } from './im-bridge-dispatcher.service.js';
import { SafeOutboundHttpService } from './safe-http.service.js';
import { SecretVaultService } from './secret-vault.service.js';
import type { WebhookDispatcherService } from './webhook-dispatcher.service.js';
import { WorkshopAgentSyncService } from './workshop-agent-sync.service.js';
import { WorkshopCatalogService } from './workshop-catalog.service.js';
import { WorkshopTurnUsageService } from './workshop-turn-usage.service.js';
import { WorkshopService } from './workshop.service.js';

describe('Workshop bub.turn-usage real PGlite end-to-end integration', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function createHarness() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-turn-usage-db-'));
    const db = await openChatDatabase({
      dataDir: path.join(tmpDir, 'pgdata'),
      databaseUrl: '',
      beforeDdl: AUTH_DDL,
    });
    cleanups.push(async () => {
      await db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const config = {
      isProduction: false,
      authRequired: true,
      allowLocalWebhooks: true,
      workshopAllowPrivateWebhooks: true,
      betterAuthSecret: 'test-turn-usage-secret-0123456789abcdef',
      workshopVaultMasterKey: 'test-vault-master-key-0123456789abcdef',
      workshopVaultKeyVersion: 1,
      quotaMode: 'enforce' as const,
      trustedAttachmentOrigins: [],
      turnReactionEnv: {},
      defaultReplyMode: 'auto' as const,
    } as unknown as AppConfigService;

    const events = new EventEmitter2();
    const workspaceAccess = new WorkspaceAccessPolicy(db.prisma, config);
    const channelAccess = new ChannelAccessPolicy(db.prisma, config, workspaceAccess);
    const channelReadRepo = new PrismaChannelReadRepository(db.prisma);
    const channelMapper = new ChannelMapper(config);
    const messageRepo = new PrismaMessageRepository(db.prisma);
    const messageMapper = new MessageMapper(messageRepo);
    const broadcast = new BroadcastService(db.prisma, workspaceAccess);

    const fakeAuthService = {
      resolveDisplayName: (name?: string | null, email?: string | null) => name || email || 'User',
    } as any;
    const channelsService = new ChannelsService(
      db.prisma,
      channelReadRepo,
      fakeAuthService,
      workspaceAccess,
      channelAccess,
      channelMapper,
      { batchChannelUnreadCounts: async () => new Map() } as any,
      broadcast,
      events,
    );
    const bootstrap = new BootstrapService(
      db.prisma,
      channelReadRepo,
      config,
      workspaceAccess,
      channelAccess,
      channelMapper,
      channelsService,
    );

    const fakeChatGateway = { registerIngress: vi.fn() } as any;
    const messagesService = new MessagesService(
      messageRepo,
      channelAccess,
      channelMapper,
      messageMapper,
      fakeChatGateway,
      events,
      db.prisma,
      config,
    );
    const threadsService = new ThreadsService(messageRepo, messageMapper);

    const turnUsageService = new WorkshopTurnUsageService(
      db.prisma,
      config,
      broadcast,
      bootstrap,
      messageMapper,
    );
    turnUsageService.onModuleInit();

    const quotaPolicy = new QuotaPlansPolicy();
    const quotaRepo = new WorkspaceQuotaRepository(db.prisma, quotaPolicy);
    const quotaService = new WorkspaceQuotaService(db.prisma, config, quotaPolicy, undefined, quotaRepo);
    const vault = new SecretVaultService(db.prisma, config);
    const safeHttp = new SafeOutboundHttpService(config);
    const catalog = new WorkshopCatalogService(db.prisma);
    const agentSync = new WorkshopAgentSyncService(db.prisma, undefined, undefined, events, quotaService);
    const workshopService = new WorkshopService(
      db.prisma,
      catalog,
      vault,
      safeHttp,
      {} as WebhookDispatcherService,
      { hasAdapter: () => false } as unknown as ImBridgeDispatcherService,
      agentSync,
      undefined,
      config,
      channelAccess,
      quotaService,
      undefined,
      turnUsageService,
    );

    const gatewayAdapter = new BotGatewayAdapter(
      new BotGatewayRuntimeTracker(),
      new BotGatewayThreadExportTracker(),
      events,
    );
    const turnState = new TurnStateService(db.prisma, broadcast, messageMapper, gatewayAdapter);
    const mentionPolicy = new AgentMentionPolicy(db.prisma, config);
    const turnReactions = new TurnReactionsService(db.prisma, config, messageMapper, events);
    const scheduleSettlement = new AgentScheduleSettlementService(db.prisma, events);
    const turnSettlement = new TurnSettlementService(
      db.prisma,
      events,
      broadcast,
      channelAccess,
      messageMapper,
      turnReactions,
      turnState,
      mentionPolicy,
      gatewayAdapter,
      scheduleSettlement,
    );
    const botTurnUsageService = new BotTurnUsageService(
      db.prisma,
      channelAccess,
      messageMapper,
      broadcast,
    );

    const now = new Date();
    // Seed Org A (owner + member + 2 bots) and Org B (owner + bot)
    await db.prisma.organization.createMany({
      data: [
        { id: 'org-a', name: 'Org A', slug: 'org-a', createdAt: now },
        { id: 'org-b', name: 'Org B', slug: 'org-b', createdAt: now },
      ],
    });
    await db.prisma.user.createMany({
      data: [
        { id: 'u-admin', name: 'Admin A', email: 'admin@a.test', emailVerified: true, kind: 'HUMAN', createdAt: now, updatedAt: now },
        { id: 'u-member', name: 'Member A', email: 'member@a.test', emailVerified: true, kind: 'HUMAN', createdAt: now, updatedAt: now },
        { id: 'u-b', name: 'Owner B', email: 'owner@b.test', emailVerified: true, kind: 'HUMAN', createdAt: now, updatedAt: now },
        { id: 'bot-a1', name: 'DeepSeek Pi', email: 'bot-a1@bot.test', emailVerified: true, kind: 'BOT', createdAt: now, updatedAt: now },
        { id: 'bot-a2', name: 'Claude Dev', email: 'bot-a2@bot.test', emailVerified: true, kind: 'BOT', createdAt: now, updatedAt: now },
      ],
    });
    await db.prisma.member.createMany({
      data: [
        { id: 'm-1', organizationId: 'org-a', userId: 'u-admin', role: 'owner', createdAt: now },
        { id: 'm-2', organizationId: 'org-a', userId: 'u-member', role: 'member', createdAt: now },
        { id: 'm-3', organizationId: 'org-a', userId: 'bot-a1', role: 'member', createdAt: now },
        { id: 'm-4', organizationId: 'org-a', userId: 'bot-a2', role: 'member', createdAt: now },
        { id: 'm-5', organizationId: 'org-b', userId: 'u-b', role: 'owner', createdAt: now },
      ],
    });
    await db.prisma.agentProfile.createMany({
      data: [
        { agentId: 'bot-a1', organizationId: 'org-a', adapterType: 'gateway', defaultName: 'DeepSeek Pi', displayName: 'DeepSeek Pi', cliId: 'pi', archived: false },
        { agentId: 'bot-a2', organizationId: 'org-a', adapterType: 'gateway', defaultName: 'Claude Dev', displayName: 'Claude Dev', cliId: 'claude', archived: false },
      ],
    });

    const chA = await db.prisma.channel.create({
      data: {
        name: 'general-a',
        kind: 'channel',
        visibility: 'public',
        organizationId: 'org-a',
        createdByUserId: 'u-admin',
      },
    });
    await db.prisma.channelMember.createMany({
      data: [
        { channelId: chA.id, userId: 'u-admin' },
        { channelId: chA.id, userId: 'u-member' },
        { channelId: chA.id, agentId: 'bot-a1' },
        { channelId: chA.id, agentId: 'bot-a2' },
      ],
    });

    return {
      db,
      chA,
      broadcast,
      bootstrap,
      messagesService,
      threadsService,
      workshopService,
      turnUsageService,
      turnSettlement,
      botTurnUsageService,
      quotaService,
    };
  }

  function createFakeSocket(userId: string, organizationId: string) {
    const sent: string[] = [];
    const ws = {
      readyState: WebSocket.OPEN,
      data: { userId, organizationId } as ChatWsData,
      send: (payload: string) => {
        sent.push(payload);
      },
      close: vi.fn(),
    } as unknown as GatewaySocket<ChatWsData>;
    return { ws, sent };
  }

  it('installs bub.turn-usage at 0 seat cost even on full Free workspace, enforces visibility, and aggregates 7d overview', async () => {
    const h = await createHarness();
    const now = new Date();

    // Fill Free workspace up to 10/10 members (already has 4; add 6 more)
    for (let i = 0; i < 6; i += 1) {
      const uid = `u-extra-${i}`;
      await h.db.prisma.user.create({
        data: { id: uid, name: `Extra ${i}`, email: `extra-${i}@a.test`, emailVerified: true, kind: 'HUMAN', createdAt: now, updatedAt: now },
      });
      await h.db.prisma.member.create({
        data: { id: `m-extra-${i}`, organizationId: 'org-a', userId: uid, role: 'member', createdAt: now },
      });
    }
    const quotaBefore = await h.quotaService.getQuotaSnapshot('org-a');
    expect(quotaBefore.usage.members).toBe(10);

    // 1. Install bub.turn-usage with workspace scope (no botId) succeeds at 10/10 full seats!
    const created = await h.workshopService.createInstallation('org-a', 'u-admin', {
      pluginId: 'bub.turn-usage',
      config: { scope: 'workspace', triggerVisibility: 'always', audience: 'all' },
    });
    expect(created.installation.pluginId).toBe('bub.turn-usage');
    expect(created.installation.botId).toBeNull();
    expect(created.installation.enabled).toBe(true);

    // Duplicate enabled workspace install is rejected
    await expect(
      h.workshopService.createInstallation('org-a', 'u-admin', {
        pluginId: 'bub.turn-usage',
        config: { scope: 'workspace' },
      }),
    ).rejects.toThrow(/already enabled/i);

    // 2. Settle a bot turn with rich usage + settle another with invalid/negative usage
    const rootMsg = await h.db.prisma.message.create({
      data: {
        channelId: h.chA.id,
        senderUserId: 'u-admin',
        content: 'Run report',
      },
    });
    const botMsg1 = await h.db.prisma.message.create({
      data: {
        channelId: h.chA.id,
        senderAgentId: 'bot-a1',
        content: '',
        card: {
          title: 'DeepSeek Pi',
          status: 'running',
          triggerMessageId: rootMsg.id,
          startedAt: Date.now() - 5_000,
        },
      },
    });
    await h.turnSettlement.settleBotTurn(
      botMsg1 as any,
      {
        content: 'Report complete.',
        status: 'completed',
        usage: {
          v: 1,
          provider: 'deepseek-official',
          model: 'deepseek-flash',
          uncachedInputTokens: 21084,
          cacheReadTokens: 62080,
          cacheWriteTokens: 0,
          outputTokens: 2769,
          totalTokens: 85933,
          durationMs: 17600,
          costUsd: 0.014,
          source: 'official_gateway',
        },
      },
      { requireChannelMembership: true },
    );

    const botMsgDirty = await h.db.prisma.message.create({
      data: {
        channelId: h.chA.id,
        senderAgentId: 'bot-a2',
        content: '',
        card: {
          title: 'Claude Dev',
          status: 'running',
          startedAt: Date.now() - 2_000,
        },
      },
    });
    await h.turnSettlement.settleBotTurn(
      botMsgDirty as any,
      {
        content: 'Dirty usage should drop cleanly.',
        status: 'completed',
        usage: { totalTokens: -50, uncachedInputTokens: Number.NaN },
      },
      { requireChannelMembership: true },
    );

    // Verify dirty usage did not pollute card.usage while valid usage persisted
    const listAll = await h.messagesService.listChannelMessages({
      channelId: h.chA.id,
      userId: 'u-member',
      orgId: 'org-a',
      preloaded: h.chA as any,
      query: {},
    });
    const m1 = listAll.messages.find((m) => m.id === botMsg1.id);
    const mDirty = listAll.messages.find((m) => m.id === botMsgDirty.id);
    expect(m1?.card?.usage?.totalTokens).toBe(85933);
    expect(m1?.card?.usage?.cacheHitRate).toBeCloseTo(62080 / (21084 + 62080), 4);
    expect(mDirty?.card?.usage).toBeUndefined();

    // 3. Backfill usage via PATCH /api/bot/messages/:id/usage (explicit --kind final scenario)
    // Counterexample: reject human message (403), cross-bot (403), invalid payload (400)
    await expect(
      h.botTurnUsageService.patchTurnUsage(
        { ok: true, method: 'bot-key', botUserId: 'bot-a2' },
        rootMsg.id,
        { usage: { totalTokens: 100, source: 'cli_stream' } },
      ),
    ).rejects.toThrow(/human messages/i);

    await expect(
      h.botTurnUsageService.patchTurnUsage(
        { ok: true, method: 'bot-key', botUserId: 'bot-a1' },
        botMsgDirty.id,
        { usage: { totalTokens: 100, source: 'cli_stream' } },
      ),
    ).rejects.toThrow(/another agent/i);

    await expect(
      h.botTurnUsageService.patchTurnUsage(
        { ok: true, method: 'bot-key', botUserId: 'bot-a2' },
        botMsgDirty.id,
        { usage: { totalTokens: 0 } },
      ),
    ).rejects.toThrow(/invalid or empty/i);

    // Valid backfill on bot-a2's settled message
    const adminSocket = createFakeSocket('u-admin', 'org-a');
    const memberSocket = createFakeSocket('u-member', 'org-a');
    h.broadcast.addClient(adminSocket.ws);
    h.broadcast.addClient(memberSocket.ws);

    // Switch audience to 'admins' FIRST to test live WS per-viewer stripping!
    await h.workshopService.updateInstallation('org-a', created.installation.id, {
      config: { scope: 'workspace', triggerVisibility: 'always', audience: 'admins' },
    });

    // Both sockets got personalized workshop.turn_usage.updated
    const adminUpdate = adminSocket.sent.map((s) => JSON.parse(s)).find((e) => e.type === 'workshop.turn_usage.updated');
    const memberUpdate = memberSocket.sent.map((s) => JSON.parse(s)).find((e) => e.type === 'workshop.turn_usage.updated');
    expect(adminUpdate?.payload?.turnUsage?.viewerCanSee).toBe(true);
    expect(memberUpdate?.payload?.turnUsage?.viewerCanSee).toBe(false);

    adminSocket.sent.length = 0;
    memberSocket.sent.length = 0;

    await h.botTurnUsageService.patchTurnUsage(
      { ok: true, method: 'bot-key', botUserId: 'bot-a2' },
      botMsgDirty.id,
      {
        usage: {
          v: 1,
          provider: 'anthropic',
          model: 'claude-sonnet-4-5',
          uncachedInputTokens: 4000,
          cacheReadTokens: 16000,
          cacheWriteTokens: 1000,
          outputTokens: 1200,
          totalTokens: 22200,
          costUsd: 0.031,
          source: 'cli_stream',
        },
      },
    );

    // WS broadcast: admin receives card.usage, member receives stripped payload!
    const adminWsMsg = JSON.parse(adminSocket.sent[0]!);
    const memberWsMsg = JSON.parse(memberSocket.sent[0]!);
    expect(adminWsMsg.payload.card.usage.totalTokens).toBe(22200);
    expect(memberWsMsg.payload.card.usage).toBeUndefined();

    // HTTP endpoints: admin sees usage, member has card.usage hard-stripped!
    const listForAdmin = await h.messagesService.listChannelMessages({
      channelId: h.chA.id,
      userId: 'u-admin',
      orgId: 'org-a',
      preloaded: h.chA as any,
      query: {},
    });
    const listForMember = await h.messagesService.listChannelMessages({
      channelId: h.chA.id,
      userId: 'u-member',
      orgId: 'org-a',
      preloaded: h.chA as any,
      query: {},
    });
    expect(listForAdmin.messages.find((m) => m.id === botMsg1.id)?.card?.usage?.totalTokens).toBe(85933);
    expect(listForMember.messages.find((m) => m.id === botMsg1.id)?.card?.usage).toBeUndefined();

    const singleForMember = await h.messagesService.getMessage(botMsg1.id, 'u-member', 'org-a');
    expect(singleForMember.message.card?.usage).toBeUndefined();

    // 4. Thread detail stripping check + selected_bots filtering
    await h.workshopService.updateInstallation('org-a', created.installation.id, {
      config: { scope: 'selected_bots', botIds: ['bot-a1'], triggerVisibility: 'hover', audience: 'all' },
    });
    const listSelected = await h.messagesService.listChannelMessages({
      channelId: h.chA.id,
      userId: 'u-member',
      orgId: 'org-a',
      preloaded: h.chA as any,
      query: {},
    });
    expect(listSelected.messages.find((m) => m.id === botMsg1.id)?.card?.usage?.totalTokens).toBe(85933);
    expect(listSelected.messages.find((m) => m.id === botMsgDirty.id)?.card?.usage).toBeUndefined();

    // 5. Disable plugin -> hides everywhere while preserving DB data; Org B stays isolated
    await h.workshopService.updateInstallation('org-a', created.installation.id, { enabled: false });
    const listDisabled = await h.messagesService.listChannelMessages({
      channelId: h.chA.id,
      userId: 'u-admin',
      orgId: 'org-a',
      preloaded: h.chA as any,
      query: {},
    });
    expect(listDisabled.messages.find((m) => m.id === botMsg1.id)?.card?.usage).toBeUndefined();

    const bootOrgB = await h.bootstrap.getBootstrap({ userId: 'u-b', authenticated: true, organizationId: 'org-b' });
    expect(bootOrgB.plugins?.turnUsage?.enabled).toBe(false);

    // Re-enable -> historical data restored + 7-day overview accurate
    await h.workshopService.updateInstallation('org-a', created.installation.id, {
      enabled: true,
      config: { scope: 'workspace', triggerVisibility: 'always', audience: 'all' },
    });
    const { overview } = await h.workshopService.getTurnUsageOverview('org-a', created.installation.id, 7);
    expect(overview.totalTurns).toBe(2);
    expect(overview.totalTokens).toBe(85933 + 22200);
    expect(overview.totalCostUsd).toBeCloseTo(0.045, 4);
    expect(overview.byBot.map((b) => b.botId)).toEqual(['bot-a1', 'bot-a2']);

    const testRes = await h.workshopService.testInstallation('org-a', created.installation.id);
    expect(testRes.ok).toBe(true);
    expect(testRes.checks.length).toBeGreaterThanOrEqual(3);
  });
});
