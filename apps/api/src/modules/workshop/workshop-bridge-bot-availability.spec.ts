import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AUTH_DDL } from '@bubai/auth';
import { openChatDatabase } from '@bubai/db';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceAccessPolicy } from '../../auth/workspace-access.policy.js';
import type { MessageCreatedEvent } from '../../common/events/domain-events.js';
import { EventNames } from '../../common/events/event-names.js';
import { AgentDispatcherService } from '../agents/adapters/agent-dispatcher.service.js';
import { BotGatewayRuntimeTracker } from '../agents/adapters/bot-gateway-runtime.adapter.js';
import { BotGatewayThreadExportTracker } from '../agents/adapters/bot-gateway-thread-export.adapter.js';
import { BotGatewayAdapter } from '../agents/adapters/bot-gateway.adapter.js';
import { BotmuxAgentAdapter } from '../agents/adapters/botmux-agent.adapter.js';
import { WebhookAgentAdapter } from '../agents/adapters/webhook-agent.adapter.js';
import { ChannelAccessPolicy } from '../channels/policies/channel-access.policy.js';
import { MessageMapper } from '../messages/mappers/message.mapper.js';
import { PrismaMessageRepository } from '../messages/repositories/prisma-message.repository.js';
import { FeishuBridgeAdapter } from './feishu-bridge.adapter.js';
import { FeishuContextService } from './feishu-context.service.js';
import { FeishuMediaService } from './feishu-media.service.js';
import { FeishuReactionsService } from './feishu-reactions.service.js';
import { ImBridgeDispatcherService } from './im-bridge-dispatcher.service.js';
import { SecretVaultService } from './secret-vault.service.js';
import { WorkshopBridgeBindingsService } from './workshop-bridge-bindings.service.js';
import { WorkshopBridgeService } from './workshop-bridge.service.js';

interface RecordedFeishuCall {
  method: string;
  url: string;
  body?: Record<string, unknown>;
}

async function createAvailabilityHarness(opts?: { failFeishuSend?: boolean }) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bubai-bridge-avail-'));
  const db = await openChatDatabase({
    dataDir: path.join(tmpDir, 'pglite'),
    databaseUrl: '',
    beforeDdl: AUTH_DDL,
  });

  const cfg = {
    nodeEnv: 'test',
    authRequired: true,
    defaultReplyMode: 'follow_source',
    workshopVaultMasterKey: 'pglite-bridge-availability-32chars!',
    workshopVaultKeyVersion: 1,
    workshopAllowPrivateWebhooks: false,
    allowLocalWebhooks: false,
    botmuxDisabled: true,
    botmuxEndpoint: 'http://127.0.0.1:0',
    botmuxToken: '',
  } as never;

  const events = new EventEmitter2();
  const workspaceAccess = new WorkspaceAccessPolicy(db.prisma, cfg);
  const channelAccess = new ChannelAccessPolicy(db.prisma, cfg, workspaceAccess);
  const messageMapper = new MessageMapper(new PrismaMessageRepository(db.prisma));
  const broadcast = {
    invalidateChannel: vi.fn(),
    invalidateChannelMembers: vi.fn(),
  } as never;

  const botmuxAdapter = new BotmuxAgentAdapter(db.prisma, cfg);
  const gatewayAdapter = new BotGatewayAdapter(
    new BotGatewayRuntimeTracker(),
    new BotGatewayThreadExportTracker(),
  );
  const webhookAdapter = new WebhookAgentAdapter(cfg);
  const agentDispatcher = new AgentDispatcherService(
    db.prisma,
    botmuxAdapter,
    gatewayAdapter,
    webhookAdapter,
    cfg,
  );

  const vault = new SecretVaultService(db.prisma, cfg);
  const mediaService = new FeishuMediaService();
  const reactionsService = new FeishuReactionsService();
  const contextService = new FeishuContextService(mediaService);
  const feishuAdapter = new FeishuBridgeAdapter(
    vault,
    contextService,
    mediaService,
    reactionsService,
    undefined,
    db.prisma,
  );

  const bridgeService = new WorkshopBridgeService(
    db.prisma,
    events,
    messageMapper,
    undefined,
    undefined,
    cfg,
    channelAccess,
    workspaceAccess,
    broadcast,
    agentDispatcher,
  );
  const dispatcher = new ImBridgeDispatcherService(
    db.prisma,
    bridgeService,
    feishuAdapter,
    reactionsService,
  );
  const bindingsService = new WorkshopBridgeBindingsService(
    db.prisma,
    bridgeService,
    dispatcher,
    messageMapper,
    cfg,
    channelAccess,
    broadcast,
    agentDispatcher,
  );

  const createdEvents: MessageCreatedEvent[] = [];
  events.on(EventNames.MessageCreated, (evt: MessageCreatedEvent) => {
    createdEvents.push(evt);
  });

  const feishuCalls: RecordedFeishuCall[] = [];
  let replySeq = 0;
  feishuAdapter.setFetchForTest(
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || 'GET').toUpperCase();
      let body: Record<string, unknown> | undefined;
      if (typeof init?.body === 'string') {
        try {
          body = JSON.parse(init.body) as Record<string, unknown>;
        } catch {
          // ignore
        }
      }
      feishuCalls.push({ method, url, body });

      if (url.includes('/open-apis/auth/v3/tenant_access_token/internal')) {
        return new Response(
          JSON.stringify({ code: 0, tenant_access_token: 't-avail-tok', expire: 7200 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/open-apis/im/v1/messages')) {
        if (opts?.failFeishuSend) {
          return new Response(JSON.stringify({ code: 500, msg: 'upstream error' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        replySeq += 1;
        return new Response(
          JSON.stringify({ code: 0, data: { message_id: `om_notice_${replySeq}` } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch,
  );

  // Seed 2 orgs, human owners, and bots in real PGlite
  const now = new Date();
  await db.prisma.organization.createMany({
    data: [
      { id: 'org-a', name: 'Org A', slug: 'org-a', createdAt: now },
      { id: 'org-b', name: 'Org B', slug: 'org-b', createdAt: now },
    ],
  });
  await db.prisma.user.createMany({
    data: [
      { id: 'u-owner-a', name: 'Owner A', email: 'ownera@avail.local', kind: 'HUMAN' },
      { id: 'u-owner-b', name: 'Owner B', email: 'ownerb@avail.local', kind: 'HUMAN' },
      { id: 'bot-online-a', name: 'Online Bot A', email: 'bot-online-a@avail.local', kind: 'BOT' },
      { id: 'bot-offline-a', name: 'Offline Bot A', email: 'bot-offline-a@avail.local', kind: 'BOT' },
      {
        id: 'direct-antigravity-archived-a',
        name: '[DEV_BOT] Novel Leader',
        email: 'bot-archived-a@avail.local',
        kind: 'BOT',
      },
      { id: 'bot-online-b', name: 'Secret OrgB Bot', email: 'bot-online-b@avail.local', kind: 'BOT' },
    ],
  });
  await db.prisma.member.createMany({
    data: [
      { id: 'm-oa', organizationId: 'org-a', userId: 'u-owner-a', role: 'owner', createdAt: now },
      { id: 'm-ob', organizationId: 'org-b', userId: 'u-owner-b', role: 'owner', createdAt: now },
      { id: 'm-b1', organizationId: 'org-a', userId: 'bot-online-a', role: 'member', createdAt: now },
      { id: 'm-b2', organizationId: 'org-a', userId: 'bot-offline-a', role: 'member', createdAt: now },
      {
        id: 'm-b3',
        organizationId: 'org-a',
        userId: 'direct-antigravity-archived-a',
        role: 'member',
        createdAt: now,
      },
      { id: 'm-b4', organizationId: 'org-b', userId: 'bot-online-b', role: 'member', createdAt: now },
    ],
  });
  await db.prisma.agentProfile.createMany({
    data: [
      {
        agentId: 'bot-online-a',
        organizationId: 'org-a',
        defaultName: 'Online Bot A',
        adapterType: 'gateway',
        archived: false,
        lastSeenAt: now,
      },
      {
        agentId: 'bot-offline-a',
        organizationId: 'org-a',
        defaultName: 'Offline Bot A',
        adapterType: 'gateway',
        archived: false,
        lastSeenAt: null,
      },
      {
        agentId: 'direct-antigravity-archived-a',
        organizationId: 'org-a',
        defaultName: 'Archived Default Name',
        displayName: '[DEV_BOT] Novel Leader',
        adapterType: 'gateway',
        archived: true,
        lastSeenAt: null,
      },
      {
        agentId: 'bot-online-b',
        organizationId: 'org-b',
        defaultName: 'Secret OrgB Bot',
        adapterType: 'gateway',
        archived: false,
        lastSeenAt: now,
      },
    ],
  });

  // Mark online bots via live HTTP heartbeat
  await agentDispatcher.recordHeartbeat('bot-online-a', { status: 'online' });
  await agentDispatcher.recordHeartbeat('bot-online-b', { status: 'online' });

  const createInstallation = async (params?: {
    orgId?: string;
    createdBy?: string;
    botId?: string | null;
    config?: Record<string, unknown>;
  }) => {
    const inst = await db.prisma.workshopInstallation.create({
      data: {
        organizationId: params?.orgId ?? 'org-a',
        pluginId: 'bub.feishu-bridge',
        version: '1.0.0',
        kind: 'remote-bot',
        name: 'Feishu Avail Test',
        enabled: true,
        botId: params && 'botId' in params ? params.botId : 'bot-online-a',
        transportMode: 'feishu_ws',
        configJson: JSON.stringify({
          appId: 'cli_avail_app',
          domain: 'feishu',
          groupTrigger: 'mention',
          replyMode: 'interactive_card',
          replyTarget: 'thread',
          ...(params?.config ?? {}),
        }),
        createdBy: params?.createdBy ?? 'u-owner-a',
      },
    });
    await vault.putSecret({
      organizationId: inst.organizationId,
      installationId: inst.id,
      secretKey: 'appSecret',
      plaintext: 'sec_avail_secret',
    });
    return inst;
  };

  const createBinding = async (params: {
    installationId: string;
    orgId?: string;
    externalChatId: string;
    externalChatName?: string;
    chatType?: 'dm' | 'group' | 'topic_group';
    botId?: string | null;
    enabled?: boolean;
    policyJson?: string;
  }) => {
    const isolated = await bridgeService.createIsolatedBridgeChannel({
      provider: 'feishu',
      installationId: params.installationId,
      externalChatId: params.externalChatId,
      externalChatName: params.externalChatName ?? params.externalChatId,
      organizationId: params.orgId ?? 'org-a',
      createdByUserId: 'u-owner-a',
    });
    return db.prisma.externalChannelBinding.create({
      data: {
        organizationId: params.orgId ?? 'org-a',
        installationId: params.installationId,
        platform: 'feishu',
        externalChatId: params.externalChatId,
        externalChatName: params.externalChatName ?? null,
        chatType: params.chatType ?? 'dm',
        bubChannelId: isolated.id,
        botId: params.botId ?? null,
        syncMode: 'isolated_bridge',
        enabled: params.enabled ?? true,
        policyJson: params.policyJson ?? '{}',
      },
    });
  };

  return {
    tmpDir,
    db,
    bridgeService,
    dispatcher,
    bindingsService,
    agentDispatcher,
    createdEvents,
    feishuCalls,
    createInstallation,
    createBinding,
    cleanup: async () => {
      await db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    },
  };
}

describe('Workshop IM Bridge bot availability & inbound degradation (real PGlite)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('enriches GET/PATCH bindings with real bot name & status across online/offline/archived/missing/null and enforces cross-org isolation', async () => {
    const h = await createAvailabilityHarness();
    cleanups.push(h.cleanup);

    const inst = await h.createInstallation({ botId: 'bot-online-a' });
    const instUnassigned = await h.createInstallation({ botId: null });

    const bOnline = await h.createBinding({
      installationId: inst.id,
      externalChatId: 'oc_online',
      externalChatName: 'Online Chat',
      botId: null,
    });
    const bOffline = await h.createBinding({
      installationId: inst.id,
      externalChatId: 'oc_offline',
      externalChatName: 'Offline Chat',
      botId: 'bot-offline-a',
    });
    const bArchived = await h.createBinding({
      installationId: inst.id,
      externalChatId: 'oc_archived',
      externalChatName: 'Archived Chat',
      botId: 'direct-antigravity-archived-a',
    });
    const bMissing = await h.createBinding({
      installationId: inst.id,
      externalChatId: 'oc_missing',
      externalChatName: 'Missing Chat',
      botId: 'bot-deleted-999',
    });
    // Counterexample 3a: stale binding referencing an ONLINE bot from org-b must resolve as missing with no name leak
    const bCrossOrg = await h.createBinding({
      installationId: inst.id,
      externalChatId: 'oc_cross_org',
      externalChatName: 'Cross Org Chat',
      botId: 'bot-online-b',
    });
    const bNullBot = await h.createBinding({
      installationId: instUnassigned.id,
      externalChatId: 'oc_unassigned',
      externalChatName: 'No Default Bot',
      botId: null,
    });

    const { bindings } = await h.bindingsService.listBindings('org-a', inst.id);
    const byId = new Map(bindings.map((b) => [b.id, b]));

    expect(byId.get(bOnline.id)).toMatchObject({
      effectiveBotId: 'bot-online-a',
      effectiveBotName: 'Online Bot A',
      effectiveBotStatus: 'online',
    });
    expect(byId.get(bOffline.id)).toMatchObject({
      effectiveBotId: 'bot-offline-a',
      effectiveBotName: 'Offline Bot A',
      effectiveBotStatus: 'offline',
    });
    expect(byId.get(bArchived.id)).toMatchObject({
      effectiveBotId: 'direct-antigravity-archived-a',
      effectiveBotName: '[DEV_BOT] Novel Leader',
      effectiveBotStatus: 'archived',
    });
    expect(byId.get(bMissing.id)).toMatchObject({
      effectiveBotId: 'bot-deleted-999',
      effectiveBotName: null,
      effectiveBotStatus: 'missing',
    });
    expect(byId.get(bCrossOrg.id)).toMatchObject({
      effectiveBotId: 'bot-online-b',
      effectiveBotName: null,
      effectiveBotStatus: 'missing',
    });

    const { bindings: unassignedBindings } = await h.bindingsService.listBindings('org-a', instUnassigned.id);
    expect(unassignedBindings.find((b) => b.id === bNullBot.id)).toMatchObject({
      effectiveBotId: null,
      effectiveBotName: null,
      effectiveBotStatus: null,
    });

    // PATCH reset to default (botId: null) immediately refreshes effectiveBotName & effectiveBotStatus
    const { binding: restored } = await h.bindingsService.updateBinding(
      'org-a',
      'u-owner-a',
      inst.id,
      bArchived.id,
      { botId: null },
    );
    expect(restored).toMatchObject({
      id: bArchived.id,
      botId: null,
      effectiveBotId: 'bot-online-a',
      effectiveBotName: 'Online Bot A',
      effectiveBotStatus: 'online',
    });
  });

  it('blocks dispatch, logs ok:false diagnostic, and sends single actionable Feishu reply for archived & missing bots (respecting policy & dedup)', async () => {
    const h = await createAvailabilityHarness();
    cleanups.push(h.cleanup);

    const inst = await h.createInstallation({ botId: 'bot-online-a' });
    await h.createBinding({
      installationId: inst.id,
      externalChatId: 'oc_archived_dm',
      chatType: 'dm',
      botId: 'direct-antigravity-archived-a',
      policyJson: JSON.stringify({ replyMode: 'plain_text', replyTarget: 'chat' }),
    });
    await h.createBinding({
      installationId: inst.id,
      externalChatId: 'oc_cross_org_dm',
      chatType: 'dm',
      botId: 'bot-online-b',
    });

    // 1. Archived bot inbound
    const archivedRes = await h.dispatcher.handleInboundEvent(
      inst,
      {
        kind: 'message',
        message: {
          externalChatId: 'oc_archived_dm',
          externalMessageId: 'om_arch_1',
          externalThreadId: 'omt_thread_1',
          senderExternalId: 'ou_human_1',
          senderName: 'Alice',
          content: 'Hello archived bot',
          chatType: 'dm',
          mentionedBot: true,
        },
      },
      'feishu',
    );
    expect(archivedRes).toMatchObject({ ok: true, duplicate: false });
    expect(h.createdEvents).toHaveLength(1);
    expect(h.createdEvents[0]!.options.dispatchAgents).toBe(false);

    const archivedLogs = await h.db.prisma.workshopDeliveryLog.findMany({
      where: { installationId: inst.id, deliveryId: 'om_arch_1' },
      orderBy: { createdAt: 'asc' },
    });
    const unavailLog = archivedLogs.find((l) => l.eventType === 'bridge.feishu.bot_unavailable');
    expect(unavailLog).toBeDefined();
    expect(unavailLog).toMatchObject({
      direction: 'inbound',
      deliveryId: 'om_arch_1',
      turnId: archivedRes.messageId,
      httpStatus: 503,
      ok: false,
    });
    expect(unavailLog?.error).toContain('[DEV_BOT] Novel Leader');
    expect(unavailLog?.error).toContain('direct-antigravity-archived-a');

    // Feishu reply respects externalThreadId (reply_in_thread) + plain_text + deterministic uuid
    const sendCalls = h.feishuCalls.filter((c) => c.url.includes('/open-apis/im/v1/messages'));
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0]!.url).toContain('/om_arch_1/reply');
    expect(sendCalls[0]!.body).toMatchObject({
      msg_type: 'text',
      reply_in_thread: true,
    });
    expect(typeof sendCalls[0]!.body?.uuid).toBe('string');
    expect((sendCalls[0]!.body?.uuid as string).length).toBeLessThanOrEqual(50);
    expect(String(sendCalls[0]!.body?.content)).toContain('[DEV_BOT] Novel Leader');
    expect(String(sendCalls[0]!.body?.content)).toContain('已归档');

    // Counterexample 2b: Duplicate externalMessageId must NOT send a second notice or log
    const dupRes = await h.dispatcher.handleInboundEvent(
      inst,
      {
        kind: 'message',
        message: {
          externalChatId: 'oc_archived_dm',
          externalMessageId: 'om_arch_1',
          externalThreadId: 'omt_thread_1',
          senderExternalId: 'ou_human_1',
          senderName: 'Alice',
          content: 'Hello archived bot',
          chatType: 'dm',
          mentionedBot: true,
        },
      },
      'feishu',
    );
    expect(dupRes).toMatchObject({ ok: true, duplicate: true });
    expect(h.feishuCalls.filter((c) => c.url.includes('/open-apis/im/v1/messages'))).toHaveLength(1);
    expect(
      await h.db.prisma.workshopDeliveryLog.count({
        where: { installationId: inst.id, eventType: 'bridge.feishu.bot_unavailable', deliveryId: 'om_arch_1' },
      }),
    ).toBe(1);

    // 2. Cross-org bot inbound resolves as missing with ZERO org-b name leakage
    const crossRes = await h.dispatcher.handleInboundEvent(
      inst,
      {
        kind: 'message',
        message: {
          externalChatId: 'oc_cross_org_dm',
          externalMessageId: 'om_cross_1',
          senderExternalId: 'ou_human_1',
          senderName: 'Alice',
          content: 'Ping cross-org bot',
          chatType: 'dm',
          mentionedBot: true,
        },
      },
      'feishu',
    );
    expect(crossRes).toMatchObject({ ok: true, duplicate: false });
    expect(h.createdEvents[1]!.options.dispatchAgents).toBe(false);

    const crossLog = await h.db.prisma.workshopDeliveryLog.findFirst({
      where: { installationId: inst.id, eventType: 'bridge.feishu.bot_unavailable', deliveryId: 'om_cross_1' },
    });
    expect(crossLog).toMatchObject({ ok: false, httpStatus: 503, turnId: crossRes.messageId });
    expect(crossLog?.error).not.toContain('Secret OrgB Bot');

    const crossSendCalls = h.feishuCalls.filter((c) => c.url.includes('/om_cross_1/reply'));
    expect(crossSendCalls).toHaveLength(1);
    expect(String(crossSendCalls[0]!.body?.content)).not.toContain('Secret OrgB Bot');
    expect(String(crossSendCalls[0]!.body?.content)).toContain('不存在或已移除');

    // 3. Unassigned installation (targetBotId === null) treated as missing
    const instNoBot = await h.createInstallation({ botId: null });
    const unassignedRes = await h.dispatcher.handleInboundEvent(
      instNoBot,
      {
        kind: 'message',
        message: {
          externalChatId: 'oc_no_bot_dm',
          externalMessageId: 'om_nobot_1',
          senderExternalId: 'ou_human_1',
          senderName: 'Alice',
          content: 'Nobody home?',
          chatType: 'dm',
          mentionedBot: true,
        },
      },
      'feishu',
    );
    expect(unassignedRes).toMatchObject({ ok: true, duplicate: false });
    expect(h.createdEvents[2]!.options.dispatchAgents).toBe(false);
    expect(
      await h.db.prisma.workshopDeliveryLog.findFirst({
        where: { installationId: instNoBot.id, eventType: 'bridge.feishu.bot_unavailable', ok: false },
      }),
    ).toBeTruthy();
    expect(h.feishuCalls.filter((c) => c.url.includes('/om_nobot_1/reply'))).toHaveLength(1);
  });

  it('logs ok:false diagnostic for offline bot WITHOUT double-sending Feishu reply and preserves TurnDispatchService dispatch_failed path', async () => {
    const h = await createAvailabilityHarness();
    cleanups.push(h.cleanup);

    const inst = await h.createInstallation({ botId: 'bot-online-a' });
    await h.createBinding({
      installationId: inst.id,
      externalChatId: 'oc_offline_dm',
      chatType: 'dm',
      botId: 'bot-offline-a',
    });

    const res = await h.dispatcher.handleInboundEvent(
      inst,
      {
        kind: 'message',
        message: {
          externalChatId: 'oc_offline_dm',
          externalMessageId: 'om_off_1',
          senderExternalId: 'ou_human_1',
          senderName: 'Alice',
          content: 'Are you online?',
          chatType: 'dm',
          mentionedBot: true,
        },
      },
      'feishu',
    );
    expect(res).toMatchObject({ ok: true, duplicate: false });
    // Keeps dispatchAgents: true so TurnDispatchService produces the single dispatch_failed notice
    expect(h.createdEvents).toHaveLength(1);
    expect(h.createdEvents[0]!.options.dispatchAgents).toBe(true);
    expect(h.createdEvents[0]!.options.mentions).toEqual([{ id: 'bot-offline-a', role: 'agent' }]);

    // Counterexample 2c: handleInboundEvent must NOT call adapter.sendReply for offline bots
    expect(h.feishuCalls.filter((c) => c.url.includes('/open-apis/im/v1/messages'))).toHaveLength(0);

    // Diagnostic log IS written so Workshop Diagnostics surfaces offline inbound failure
    const offlineLog = await h.db.prisma.workshopDeliveryLog.findFirst({
      where: { installationId: inst.id, eventType: 'bridge.feishu.bot_unavailable', deliveryId: 'om_off_1' },
    });
    expect(offlineLog).toMatchObject({
      direction: 'inbound',
      turnId: res.messageId,
      httpStatus: 503,
      ok: false,
    });
    expect(offlineLog?.error).toContain('Offline Bot A');
    expect(offlineLog?.error).toContain('offline');

    // Outbound dispatch_failed delivery still succeeds without dedup interference
    const agentReply = await h.db.prisma.message.create({
      data: {
        channelId: String(res.channelId),
        senderAgentId: 'bot-offline-a',
        agentRequestId: String(res.messageId),
        content: 'Agent "Offline Bot A" 当前离线',
        card: { title: 'Offline Bot A', status: 'dispatch_failed' },
      },
    });
    const outboundDispatched = await h.dispatcher.maybeDispatchOutbound(String(res.channelId), {
      id: agentReply.id,
      senderId: 'bot-offline-a',
      senderRole: 'agent',
      content: agentReply.content,
      card: agentReply.card,
    });
    expect(outboundDispatched).toBe(true);
    expect(h.feishuCalls.filter((c) => c.url.includes('/om_off_1/reply'))).toHaveLength(1);
  });

  it('counterexamples: silent on unmentioned group chat, paused binding, online bot, and resilient when Feishu sendReply fails', async () => {
    const h = await createAvailabilityHarness();
    cleanups.push(h.cleanup);

    const inst = await h.createInstallation({ botId: 'bot-online-a', config: { groupTrigger: 'mention' } });
    await h.createBinding({
      installationId: inst.id,
      externalChatId: 'oc_grp_archived',
      chatType: 'group',
      botId: 'direct-antigravity-archived-a',
    });
    await h.createBinding({
      installationId: inst.id,
      externalChatId: 'oc_grp_offline',
      chatType: 'group',
      botId: 'bot-offline-a',
    });
    await h.createBinding({
      installationId: inst.id,
      externalChatId: 'oc_paused_archived',
      chatType: 'dm',
      botId: 'direct-antigravity-archived-a',
      enabled: false,
    });
    await h.createBinding({
      installationId: inst.id,
      externalChatId: 'oc_online_dm',
      chatType: 'dm',
      botId: 'bot-online-a',
    });

    // Counterexample 1: group chat triggerMode='mention' without @Bot -> no reply, no bot_unavailable log
    for (const [chatId, msgId] of [
      ['oc_grp_archived', 'om_unmentioned_arch'],
      ['oc_grp_offline', 'om_unmentioned_off'],
    ] as const) {
      const res = await h.dispatcher.handleInboundEvent(
        inst,
        {
          kind: 'message',
          message: {
            externalChatId: chatId,
            externalMessageId: msgId,
            senderExternalId: 'ou_human_1',
            senderName: 'Alice',
            content: 'Casual chatter without mentioning bot',
            chatType: 'group',
            mentionedBot: false,
          },
        },
        'feishu',
      );
      expect(res).toMatchObject({ ok: true, duplicate: false });
      expect(res).not.toHaveProperty('botUnavailable');
    }

    // Counterexample 2a: paused binding -> ignored: 'chat_disabled', no reply, no bot_unavailable log
    const pausedRes = await h.dispatcher.handleInboundEvent(
      inst,
      {
        kind: 'message',
        message: {
          externalChatId: 'oc_paused_archived',
          externalMessageId: 'om_paused_1',
          senderExternalId: 'ou_human_1',
          senderName: 'Alice',
          content: 'Should be ignored',
          chatType: 'dm',
          mentionedBot: true,
        },
      },
      'feishu',
    );
    expect(pausedRes).toMatchObject({ ok: true, ignored: 'chat_disabled', duplicate: false });

    // Counterexample 3b: online bot -> dispatches normally, no bot_unavailable log, no unavailable reply
    const onlineRes = await h.dispatcher.handleInboundEvent(
      inst,
      {
        kind: 'message',
        message: {
          externalChatId: 'oc_online_dm',
          externalMessageId: 'om_online_1',
          senderExternalId: 'ou_human_1',
          senderName: 'Alice',
          content: 'Hello online bot',
          chatType: 'dm',
          mentionedBot: true,
        },
      },
      'feishu',
    );
    expect(onlineRes).toMatchObject({ ok: true, duplicate: false });
    expect(onlineRes).not.toHaveProperty('botUnavailable');
    expect(h.createdEvents.at(-1)?.options.dispatchAgents).toBe(true);

    expect(h.feishuCalls.filter((c) => c.url.includes('/open-apis/im/v1/messages'))).toHaveLength(0);
    expect(
      await h.db.prisma.workshopDeliveryLog.count({
        where: { installationId: inst.id, eventType: 'bridge.feishu.bot_unavailable' },
      }),
    ).toBe(0);

    // Send failure resilience: Feishu HTTP 500 during unavailable notice must NOT throw or block inbound
    const hFail = await createAvailabilityHarness({ failFeishuSend: true });
    cleanups.push(hFail.cleanup);
    const instFail = await hFail.createInstallation({ botId: 'direct-antigravity-archived-a' });
    const resFail = await hFail.dispatcher.handleInboundEvent(
      instFail,
      {
        kind: 'message',
        message: {
          externalChatId: 'oc_send_fail_dm',
          externalMessageId: 'om_send_fail_1',
          senderExternalId: 'ou_human_1',
          senderName: 'Alice',
          content: 'Hi when Feishu send fails',
          chatType: 'dm',
          mentionedBot: true,
        },
      },
      'feishu',
    );
    expect(resFail).toMatchObject({ ok: true, duplicate: false });
    expect(resFail.messageId).toBeTruthy();
  });
});
