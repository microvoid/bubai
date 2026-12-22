import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AUTH_DDL } from '@bubai/auth';
import { openChatDatabase } from '@bubai/db';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceAccessPolicy } from '../../auth/workspace-access.policy.js';
import type { ChannelRow, MessageCreatedEvent, MessageUpdatedEvent, TurnReactionChangedEvent } from '../../common/events/domain-events.js';
import { EventNames } from '../../common/events/event-names.js';
import { ActivityReadService } from '../bootstrap/activity-read.service.js';
import { ActivityService } from '../bootstrap/activity.service.js';
import { SearchService } from '../bootstrap/search.service.js';
import { UnreadService } from '../bootstrap/unread.service.js';
import { ChannelMapper } from '../channels/mappers/channel.mapper.js';
import { ChannelAccessPolicy } from '../channels/policies/channel-access.policy.js';
import { PrismaChannelReadRepository } from '../channels/repositories/prisma-channel-read.repository.js';
import { PrismaVisibleReadsRepository } from '../channels/repositories/prisma-visible-reads.repository.js';
import { ChannelsService } from '../channels/services/channels.service.js';
import { VisibleReadsService } from '../channels/services/visible-reads.service.js';
import { MessageMapper } from '../messages/mappers/message.mapper.js';
import { PrismaMessageRepository } from '../messages/repositories/prisma-message.repository.js';
import { RemindersService } from '../reminders/reminders.service.js';
import { SessionAccessPolicy } from '../sessions/policies/session-access.policy.js';
import { BridgeChatPolicy } from './bridge-chat-policy.policy.js';
import { FeishuBridgeAdapter } from './feishu-bridge.adapter.js';
import { FeishuContextService } from './feishu-context.service.js';
import { FeishuMediaService } from './feishu-media.service.js';
import { FeishuReactionsService } from './feishu-reactions.service.js';
import { ImBridgeDispatcherService } from './im-bridge-dispatcher.service.js';
import { SecretVaultService } from './secret-vault.service.js';
import { WorkshopBridgeBindingsService } from './workshop-bridge-bindings.service.js';
import { WorkshopBridgeService } from './workshop-bridge.service.js';

interface RecordedCall {
  method: string;
  url: string;
  body?: Record<string, unknown>;
}

async function createIsolationHarness(opts?: {
  authRequired?: boolean;
  customFetch?: (url: string, method: string) => Response | null;
}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bubai-bridge-iso-'));
  const db = await openChatDatabase({
    dataDir: path.join(tmpDir, 'pglite'),
    databaseUrl: '',
    beforeDdl: AUTH_DDL,
  });

  const cfg = {
    nodeEnv: 'test',
    authRequired: opts?.authRequired ?? true,
    defaultReplyMode: 'follow_source',
    workshopVaultMasterKey: 'pglite-bridge-isolation-key-32chars',
    workshopVaultKeyVersion: 1,
    workshopAllowPrivateWebhooks: false,
  } as never;

  const events = new EventEmitter2();
  const authService = {
    resolveDisplayName: (name?: string | null, email?: string | null) =>
      name?.trim() || email?.split('@')[0] || 'User',
  } as never;
  const workspaceAccess = new WorkspaceAccessPolicy(db.prisma, cfg);
  const channelAccess = new ChannelAccessPolicy(db.prisma, cfg, workspaceAccess);
  const channelReadRepo = new PrismaChannelReadRepository(db.prisma);
  const channelMapper = new ChannelMapper(cfg);
  const visibleReads = new VisibleReadsService(new PrismaVisibleReadsRepository(db.prisma));
  const broadcast = {
    invalidateChannel: vi.fn(),
    invalidateChannelMembers: vi.fn(),
    broadcastChannel: vi.fn(async () => undefined),
    channelRecipients: vi.fn(async () => []),
    sendChannelEvent: vi.fn(),
  } as never;
  const channelsService = new ChannelsService(
    db.prisma,
    channelReadRepo,
    authService,
    workspaceAccess,
    channelAccess,
    channelMapper,
    visibleReads,
    broadcast,
    events,
  );
  const unreadService = new UnreadService(
    channelReadRepo,
    authService,
    workspaceAccess,
    channelAccess,
    visibleReads,
  );
  const messageRepo = new PrismaMessageRepository(db.prisma);
  const messageMapper = new MessageMapper(messageRepo);
  const activityRead = new ActivityReadService(db.prisma);
  const activityService = new ActivityService(
    db.prisma,
    authService,
    workspaceAccess,
    channelAccess,
    visibleReads,
    messageMapper,
    activityRead,
  );
  const searchService = new SearchService(db.prisma, workspaceAccess, channelAccess, messageMapper);
  const remindersService = new RemindersService(db.prisma);
  const sessionAccess = new SessionAccessPolicy(
    db.prisma,
    cfg,
    workspaceAccess,
    { getSessions: async () => [], getPendingAsks: async () => [] } as never,
    { findRunningPermissionTurns: async () => [] } as never,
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
  );

  const createdEvents: MessageCreatedEvent[] = [];
  events.on(EventNames.MessageCreated, (evt: MessageCreatedEvent) => {
    createdEvents.push(evt);
  });
  events.on(EventNames.MessageUpdated, (evt: MessageUpdatedEvent) =>
    dispatcher.onMessageUpdated(evt),
  );
  events.on(EventNames.TurnReactionChanged, (evt: TurnReactionChangedEvent) =>
    dispatcher.onTurnReactionChanged(evt),
  );

  const calls: RecordedCall[] = [];
  let rxnSeq = 0;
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
      calls.push({ method, url, body });

      if (opts?.customFetch) {
        const res = opts.customFetch(url, method);
        if (res) return res;
      }

      if (url.includes('/open-apis/auth/v3/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 't-iso-tok', expire: 7200 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/open-apis/bot/v3/info')) {
        return new Response(JSON.stringify({ code: 0, bot: { open_id: 'ou_bot_iso' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/reactions') && method === 'POST') {
        rxnSeq += 1;
        return new Response(JSON.stringify({ code: 0, data: { reaction_id: `rxn_${rxnSeq}` } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/reactions/') && method === 'DELETE') {
        return new Response(JSON.stringify({ code: 0, data: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/open-apis/im/v1/messages')) {
        replySeq += 1;
        return new Response(JSON.stringify({ code: 0, data: { message_id: `om_out_${replySeq}` } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch,
  );

  // Seed 2 orgs, users, memberships, and bots in real PGlite
  const now = new Date();
  await db.prisma.organization.createMany({
    data: [
      { id: 'org-a', name: 'Org A', slug: 'org-a', createdAt: now },
      { id: 'org-b', name: 'Org B', slug: 'org-b', createdAt: now },
    ],
  });
  await db.prisma.user.createMany({
    data: [
      { id: 'u-owner-a', name: 'OwnerA', email: 'ownera@test.local', kind: 'HUMAN' },
      { id: 'u-member-a', name: 'MemberA', email: 'membera@test.local', kind: 'HUMAN' },
      { id: 'u-owner-b', name: 'OwnerB', email: 'ownerb@test.local', kind: 'HUMAN' },
    ],
  });
  await db.prisma.member.createMany({
    data: [
      { id: 'mem-1', organizationId: 'org-a', userId: 'u-owner-a', role: 'owner', createdAt: now },
      { id: 'mem-2', organizationId: 'org-a', userId: 'u-member-a', role: 'member', createdAt: now },
      { id: 'mem-3', organizationId: 'org-b', userId: 'u-owner-b', role: 'owner', createdAt: now },
    ],
  });
  await db.prisma.agentProfile.createMany({
    data: [
      { agentId: 'bot-a', organizationId: 'org-a', defaultName: 'Bot A', adapterType: 'gateway' },
      { agentId: 'bot-b', organizationId: 'org-a', defaultName: 'Bot B', adapterType: 'gateway' },
      { agentId: 'bot-org-b', organizationId: 'org-b', defaultName: 'Bot OrgB', adapterType: 'gateway' },
    ],
  });

  const generalChannel = await db.prisma.channel.create({
    data: {
      name: 'general',
      topic: 'Human team channel',
      organizationId: 'org-a',
      createdByUserId: 'u-owner-a',
      visibility: 'public',
      kind: 'channel',
    },
  });

  const createFeishuInstallation = async (params?: {
    orgId?: string;
    createdBy?: string;
    botId?: string;
    name?: string;
    config?: Record<string, unknown>;
  }) => {
    const inst = await db.prisma.workshopInstallation.create({
      data: {
        organizationId: params?.orgId ?? 'org-a',
        pluginId: 'bub.feishu-bridge',
        version: '1.0.0',
        kind: 'remote-bot',
        name: params?.name ?? 'Feishu Bridge',
        enabled: true,
        botId: params?.botId ?? 'bot-a',
        transportMode: 'feishu_ws',
        configJson: JSON.stringify({
          appId: 'cli_iso_app',
          domain: 'feishu',
          connectionMode: 'long_connection',
          ...(params?.config ?? {}),
        }),
        createdBy: params?.createdBy ?? 'u-owner-a',
      },
    });
    await vault.putSecret({
      organizationId: inst.organizationId,
      installationId: inst.id,
      secretKey: 'appSecret',
      plaintext: 'sec_iso_secret',
    });
    return inst;
  };

  return {
    db,
    events,
    createdEvents,
    calls,
    channelAccess,
    channelReadRepo,
    channelsService,
    unreadService,
    activityService,
    activityRead,
    searchService,
    remindersService,
    sessionAccess,
    feishuAdapter,
    bridgeService,
    dispatcher,
    bindingsService,
    generalChannel,
    createFeishuInstallation,
    cleanup: async () => {
      await db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    },
  };
}

describe('IM Bridge Phase 1: hard channel isolation, policy engine & bindings management (PGlite)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('counterexample 1: isolated kind=bridge channels never leak to creator/member sidebar, unread, search, activity, reminders, or sessions, and avoid org name collisions', async () => {
    const h = await createIsolationHarness({ authRequired: true });
    cleanups.push(h.cleanup);

    const inst1 = await h.createFeishuInstallation({ name: 'Bridge 1' });
    const inst2 = await h.createFeishuInstallation({ name: 'Bridge 2' });

    // Two installations with the EXACT same externalChatName must not collide on channels_org_name_uidx
    const in1 = await h.bridgeService.ingestMessage('org-a', 'u-owner-a', {
      installationId: inst1.id,
      provider: 'feishu',
      externalChatId: 'oc_shared_name_1',
      externalChatName: '研发值班群',
      externalMessageId: 'om_iso_1',
      senderExternalId: 'ou_ext_1',
      senderName: 'Alice',
      content: '@OwnerA bridge-secret-needle-9911 排查告警',
      chatType: 'group',
      mentionedBot: true,
    });
    const in2 = await h.bridgeService.ingestMessage('org-a', 'u-owner-a', {
      installationId: inst2.id,
      provider: 'feishu',
      externalChatId: 'oc_shared_name_1',
      externalChatName: '研发值班群',
      externalMessageId: 'om_iso_2',
      senderExternalId: 'ou_ext_2',
      senderName: 'Bob',
      content: 'Second bridge same chat name',
      chatType: 'group',
      mentionedBot: true,
    });

    expect(in1.ok).toBe(true);
    expect(in2.ok).toBe(true);
    expect(in1.channelId).toBeTruthy();
    expect(in2.channelId).toBeTruthy();
    expect(in1.channelId).not.toBe(in2.channelId);

    const bridgeCh1 = await h.db.prisma.channel.findUniqueOrThrow({ where: { id: in1.channelId! } });
    expect(bridgeCh1.kind).toBe('bridge');
    expect(bridgeCh1.visibility).toBe('private');
    expect(bridgeCh1.createdByUserId).toBe('u-owner-a');
    expect(bridgeCh1.name).toContain('[bridge:feishu]');

    // Verify notifyMobile is false on bridge inbound MessageCreatedEvent
    expect(h.createdEvents[0]?.options?.notifyMobile).toBe(false);

    // Add a reminder and botmux session binding to the bridge channel to verify zero leakage there too
    await h.db.prisma.messageReminder.create({
      data: { messageId: in1.messageId!, userId: 'u-owner-a', dueAt: new Date(Date.now() + 60_000) },
    });
    await h.db.prisma.botmuxBinding.create({
      data: { channelId: bridgeCh1.id, botId: 'bot-a', sessionId: 'sess-bridge-iso-1' },
    });

    // Even the installation creator (u-owner-a, who is createdByUserId!) MUST NOT see kind='bridge' anywhere in human views
    const snap = await h.channelReadRepo.loadUserChannelsSnapshot('u-owner-a', 'org-a', { strictOrg: true });
    expect(snap.channels.map((c) => c.id)).toEqual([h.generalChannel.id]);

    const unreadRows = await h.channelReadRepo.loadChannelsForUnread('u-owner-a', 'org-a');
    expect(unreadRows.rows.map((r) => r.channel.id)).toEqual([h.generalChannel.id]);

    const channelList = await h.channelsService.listChannelsWithUnread('u-owner-a', 'org-a');
    expect(channelList.map((c) => c.id)).toEqual([h.generalChannel.id]);

    const unreadSummary = await h.unreadService.getUnread('u-owner-a', 'org-a');
    expect(unreadSummary.channels.map((c) => c.id)).toEqual([h.generalChannel.id]);

    const searchRes = await h.searchService.search({
      query: 'bridge-secret-needle-9911',
      userId: 'u-owner-a',
      organizationId: 'org-a',
    });
    expect(searchRes.results).toEqual([]);

    const activityRes = await h.activityService.listActivity('u-owner-a', 'org-a', true);
    expect(activityRes.items.some((i) => i.channelId === bridgeCh1.id)).toBe(false);

    const msgRow = await h.db.prisma.message.findUniqueOrThrow({ where: { id: in1.messageId! } });
    const markOk = await h.activityRead.setActivityRead(
      bridgeCh1.id,
      'u-owner-a',
      msgRow.id,
      false,
      false,
      msgRow.activityAt!.getTime(),
    );
    expect(markOk).toBe(false);

    const reminders = await h.remindersService.listReminders('u-owner-a', 'org-a');
    expect(reminders.reminders).toEqual([]);

    const sessionMap = await h.sessionAccess.sessionChannelAccess(
      ['sess-bridge-iso-1'],
      'org-a',
      'u-owner-a',
    );
    expect(sessionMap.get('sess-bridge-iso-1')).toBe(false);

    // ChannelAccessPolicy: bridge never takes public branch, requiresAgentMembership is always true
    const nonAuthPolicy = new ChannelAccessPolicy(
      h.db.prisma,
      { authRequired: false } as never,
      new WorkspaceAccessPolicy(h.db.prisma, { authRequired: false } as never),
    );
    expect(nonAuthPolicy.requiresAgentMembership({ kind: 'bridge', visibility: 'public' })).toBe(true);
    expect(await nonAuthPolicy.canReadChannel(bridgeCh1 as unknown as ChannelRow, null)).toBe(false);
    expect(await h.channelAccess.canReadChannel(bridgeCh1 as unknown as ChannelRow, 'u-member-a')).toBe(false);
  });

  it('counterexample 2: enforces enabled=false, allowNewChatsByDefault=false, per-chat botId/triggerMode/replyMode/replyTarget/reactionsEnabled/systemPromptAppend overrides while keeping sibling chats on defaults', async () => {
    const h = await createIsolationHarness({ authRequired: true });
    cleanups.push(h.cleanup);

    const inst = await h.createFeishuInstallation({
      botId: 'bot-a',
      config: {
        groupTrigger: 'mention',
        replyMode: 'interactive_card',
        replyTarget: 'reply_quote',
        reactionsEnabled: true,
      },
    });

    // Seed bindings for Group A, Group B, Group C via inbound messages
    await h.bridgeService.ingestMessage('org-a', 'u-owner-a', {
      installationId: inst.id,
      provider: 'feishu',
      externalChatId: 'oc_group_a',
      externalChatName: 'Alpha 群',
      externalMessageId: 'om_seed_a',
      content: 'seed A',
      chatType: 'group',
      mentionedBot: true,
    });
    await h.bridgeService.ingestMessage('org-a', 'u-owner-a', {
      installationId: inst.id,
      provider: 'feishu',
      externalChatId: 'oc_group_b',
      externalChatName: 'Beta 群',
      externalMessageId: 'om_seed_b',
      content: 'seed B',
      chatType: 'group',
      mentionedBot: true,
    });
    await h.bridgeService.ingestMessage('org-a', 'u-owner-a', {
      installationId: inst.id,
      provider: 'feishu',
      externalChatId: 'oc_group_c',
      externalChatName: 'Muted 群',
      externalMessageId: 'om_seed_c',
      content: 'seed C',
      chatType: 'group',
      mentionedBot: true,
    });

    const { bindings } = await h.bindingsService.listBindings('org-a', inst.id);
    const bindingA = bindings.find((b) => b.externalChatId === 'oc_group_a')!;
    const bindingB = bindings.find((b) => b.externalChatId === 'oc_group_b')!;
    const bindingC = bindings.find((b) => b.externalChatId === 'oc_group_c')!;
    expect(bindingA.isIsolated).toBe(true);
    expect(bindingA.botId).toBeNull();
    expect(bindingA.effectiveBotId).toBe('bot-a');
    expect(bindingA.messageCount).toBe(1);
    expect(bindingA.lastMessagePreview).toContain('seed A');

    // Disable Group C -> subsequent inbound message is ignored, no message persisted, no event emitted
    await h.bindingsService.updateBinding('org-a', 'u-owner-a', inst.id, bindingC.id, { enabled: false });
    const eventsBeforeDisabled = h.createdEvents.length;
    const ignoredRes = await h.bridgeService.ingestMessage('org-a', 'u-owner-a', {
      installationId: inst.id,
      provider: 'feishu',
      externalChatId: 'oc_group_c',
      externalMessageId: 'om_blocked_c',
      content: 'should not land',
      chatType: 'group',
      mentionedBot: true,
    });
    expect(ignoredRes).toEqual({
      ok: true,
      ignored: 'chat_disabled',
      duplicate: false,
      channelId: bindingC.bubChannelId,
      messageId: null,
    });
    expect(h.createdEvents.length).toBe(eventsBeforeDisabled);
    expect(await h.db.prisma.message.count({ where: { channelId: bindingC.bubChannelId } })).toBe(1);

    // Override Group A: route to bot-b, triggerMode='all', replyMode='plain_text', replyTarget='chat', reactionsEnabled=false, systemPromptAppend
    const patchedA = await h.bindingsService.updateBinding('org-a', 'u-owner-a', inst.id, bindingA.id, {
      botId: 'bot-b',
      policy: {
        triggerMode: 'all',
        replyMode: 'plain_text',
        replyTarget: 'chat',
        reactionsEnabled: false,
        systemPromptAppend: 'Use terse bullets.',
      },
    });
    expect(patchedA.binding.botId).toBe('bot-b');
    expect(patchedA.binding.resolvedPolicy).toMatchObject({
      triggerMode: 'all',
      replyMode: 'plain_text',
      replyTarget: 'chat',
      reactionsEnabled: false,
      systemPromptAppend: 'Use terse bullets.',
    });

    // Verify ChannelMember switched on isolated channel A from bot-a -> bot-b
    const membersA = await h.db.prisma.channelMember.findMany({ where: { channelId: bindingA.bubChannelId } });
    expect(membersA.map((m) => m.agentId)).toEqual(['bot-b']);

    // Send unmentioned message to Group A -> triggers bot-b via triggerMode='all'
    h.createdEvents.length = 0;
    h.calls.length = 0;
    const inA = await h.dispatcher.handleInboundEvent(
      inst,
      {
        kind: 'message',
        message: {
          externalChatId: 'oc_group_a',
          externalChatName: 'Alpha 群',
          externalMessageId: 'om_a_unmentioned',
          content: 'no mention needed here',
          chatType: 'group',
          mentionedBot: false,
        },
      },
      'feishu',
    );
    expect(inA.ok).toBe(true);
    expect(h.createdEvents).toHaveLength(1);
    expect(h.createdEvents[0]?.options?.dispatchAgents).toBe(true);
    expect(h.createdEvents[0]?.options?.mentions).toEqual([{ id: 'bot-b', role: 'agent' }]);
    expect(BridgeChatPolicy.extractSystemPromptAppend(h.createdEvents[0]?.message.adapterMeta)).toBe(
      'Use terse bullets.',
    );

    // Group A has reactionsEnabled=false -> working reaction must do nothing
    const workedA = await h.dispatcher.handleTurnReactionChanged(bindingA.bubChannelId, {
      messageId: inA.messageId as string,
      botId: 'bot-b',
      phase: 'working',
      useAsyncPush: false,
    });
    expect(workedA).toBe(false);
    expect(h.calls.filter((c) => c.url.includes('/reactions'))).toHaveLength(0);

    // Outbound reply from wrong bot (bot-a) on Group A must be blocked
    const wrongBotMsg = await h.db.prisma.message.create({
      data: {
        channelId: bindingA.bubChannelId,
        senderAgentId: 'bot-a',
        content: 'wrong bot reply',
        card: { status: 'completed', triggerMessageId: inA.messageId } as never,
      },
    });
    expect(
      await h.dispatcher.maybeDispatchOutbound(bindingA.bubChannelId, {
        id: wrongBotMsg.id,
        senderId: 'bot-a',
        senderRole: 'agent',
        content: wrongBotMsg.content,
        card: { status: 'completed', triggerMessageId: inA.messageId },
      }),
    ).toBe(false);

    // Outbound reply from bot-b on Group A sends plain text directly to chat_id and skips reactions
    const rightBotMsg = await h.db.prisma.message.create({
      data: {
        channelId: bindingA.bubChannelId,
        senderAgentId: 'bot-b',
        content: 'plain bullet reply',
        card: { status: 'completed', triggerMessageId: inA.messageId } as never,
      },
    });
    expect(
      await h.dispatcher.maybeDispatchOutbound(bindingA.bubChannelId, {
        id: rightBotMsg.id,
        senderId: 'bot-b',
        senderRole: 'agent',
        content: rightBotMsg.content,
        card: { status: 'completed', triggerMessageId: inA.messageId },
      }),
    ).toBe(true);
    const sendCallsA = h.calls.filter((c) => c.url.includes('/open-apis/im/v1/messages'));
    expect(sendCallsA).toHaveLength(1);
    expect(sendCallsA[0]?.url).toContain('/open-apis/im/v1/messages?receive_id_type=chat_id');
    expect(sendCallsA[0]?.body).toMatchObject({ receive_id: 'oc_group_a', msg_type: 'text' });
    expect(h.calls.filter((c) => c.url.includes('/reactions'))).toHaveLength(0);

    // Meanwhile Group B still uses installation defaults (mention + interactive_card + reply_quote + reactionsEnabled=true)
    h.createdEvents.length = 0;
    h.calls.length = 0;
    await h.dispatcher.handleInboundEvent(
      inst,
      {
        kind: 'message',
        message: {
          externalChatId: 'oc_group_b',
          externalMessageId: 'om_b_no_mention',
          content: 'casual chat without mention',
          chatType: 'group',
          mentionedBot: false,
        },
      },
      'feishu',
    );
    expect(h.createdEvents[0]?.options?.dispatchAgents).toBe(false);
    expect(h.createdEvents[0]?.options?.mentions).toBeUndefined();

    // Patch Group B to thread_no_mention + replyTarget='thread' and verify thread reply triggers without @
    await h.bindingsService.updateBinding('org-a', 'u-owner-a', inst.id, bindingB.id, {
      policy: { triggerMode: 'thread_no_mention', replyTarget: 'thread' },
    });
    h.createdEvents.length = 0;
    const inBThread = await h.dispatcher.handleInboundEvent(
      inst,
      {
        kind: 'message',
        message: {
          externalChatId: 'oc_group_b',
          externalMessageId: 'om_b_thread_reply',
          externalRootId: 'om_seed_b',
          content: 'follow up inside thread without mention',
          chatType: 'group',
          mentionedBot: false,
        },
      },
      'feishu',
    );
    expect(h.createdEvents.at(-1)?.options?.dispatchAgents).toBe(true);
    expect(h.createdEvents.at(-1)?.options?.mentions).toEqual([{ id: 'bot-a', role: 'agent' }]);

    const replyB = await h.db.prisma.message.create({
      data: {
        channelId: bindingB.bubChannelId,
        senderAgentId: 'bot-a',
        content: 'threaded card reply',
        card: { status: 'completed', triggerMessageId: inBThread.messageId } as never,
      },
    });
    expect(
      await h.dispatcher.maybeDispatchOutbound(bindingB.bubChannelId, {
        id: replyB.id,
        senderId: 'bot-a',
        senderRole: 'agent',
        content: replyB.content,
        card: { status: 'completed', triggerMessageId: inBThread.messageId },
      }),
    ).toBe(true);
    const replyCallB = h.calls.find((c) => c.url.endsWith('/om_b_thread_reply/reply'));
    expect(replyCallB?.body).toMatchObject({ msg_type: 'interactive', reply_in_thread: true });
    expect(h.calls.some((c) => c.url.includes('/om_b_thread_reply/reactions'))).toBe(true);

    // Test allowNewChatsByDefault=false: new group starts disabled, new DM starts enabled
    const strictInst = await h.createFeishuInstallation({
      name: 'Strict Bridge',
      config: { allowNewChatsByDefault: false },
    });
    const strictGroupRes = await h.bridgeService.ingestMessage('org-a', 'u-owner-a', {
      installationId: strictInst.id,
      provider: 'feishu',
      externalChatId: 'oc_unseen_group',
      externalMessageId: 'om_unseen_g1',
      content: 'hello new group',
      chatType: 'group',
      mentionedBot: true,
    });
    expect(strictGroupRes.ignored).toBe('chat_disabled');
    expect(strictGroupRes.messageId).toBeNull();
    const strictDmRes = await h.bridgeService.ingestMessage('org-a', 'u-owner-a', {
      installationId: strictInst.id,
      provider: 'feishu',
      externalChatId: 'oc_unseen_dm',
      externalMessageId: 'om_unseen_dm1',
      content: 'hello new dm',
      chatType: 'dm',
      mentionedBot: false,
    });
    expect(strictDmRes.ignored).toBeUndefined();
    expect(strictDmRes.messageId).toBeTruthy();
  });

  it('counterexample 3: blocks cross-org and cross-installation binding/sync/messages access and supports target_channel -> isolated_bridge switch & MessageMapper reads', async () => {
    const h = await createIsolationHarness({ authRequired: true });
    cleanups.push(h.cleanup);

    const instA = await h.createFeishuInstallation({
      name: 'OrgA Inst 1',
      config: { targetChannelId: h.generalChannel.id },
    });
    const instA2 = await h.createFeishuInstallation({ name: 'OrgA Inst 2' });

    // Ingest into target_channel first, then migrate binding to isolated_bridge
    const targetIn = await h.bridgeService.ingestMessage('org-a', 'u-owner-a', {
      installationId: instA.id,
      provider: 'feishu',
      externalChatId: 'oc_target_switch',
      externalChatName: '迁移测试群',
      externalMessageId: 'om_sw_1',
      content: 'in target channel',
      chatType: 'group',
      mentionedBot: true,
    });
    expect(targetIn.channelId).toBe(h.generalChannel.id);

    const list1 = await h.bindingsService.listBindings('org-a', instA.id);
    const binding = list1.bindings[0]!;
    expect(binding.syncMode).toBe('target_channel');
    expect(binding.isIsolated).toBe(false);

    // Switch target_channel -> isolated_bridge creates a new kind='bridge' channel automatically
    const switched = await h.bindingsService.updateBinding('org-a', 'u-owner-a', instA.id, binding.id, {
      syncMode: 'isolated_bridge',
    });
    expect(switched.binding.syncMode).toBe('isolated_bridge');
    expect(switched.binding.isIsolated).toBe(true);
    expect(switched.binding.bubChannelId).not.toBe(h.generalChannel.id);
    const isoCh = await h.db.prisma.channel.findUniqueOrThrow({ where: { id: switched.binding.bubChannelId } });
    expect(isoCh.kind).toBe('bridge');

    // Add a root message with attachment, reaction, and a thread reply inside the isolated channel
    const rootMsg = await h.db.prisma.message.create({
      data: {
        channelId: isoCh.id,
        content: 'root with thread and attachment',
        attachments: [{ id: 'a1', name: 'log.txt', mimeType: 'text/plain', size: 12, url: '/api/uploads/log.txt' }] as never,
        card: { title: 'Bot A', status: 'completed' } as never,
      },
    });
    await h.db.prisma.messageReaction.create({
      data: { messageId: rootMsg.id, userId: 'u-owner-a', emoji: '👍' },
    });
    const threadReply = await h.db.prisma.message.create({
      data: { channelId: isoCh.id, threadId: rootMsg.id, senderAgentId: 'bot-a', content: 'thread answer' },
    });

    // Authorized Org A reads root timeline & thread via MessageMapper
    const rootPage = await h.bindingsService.listBindingMessages('org-a', instA.id, binding.id, { limit: 20 });
    expect(rootPage.messages).toHaveLength(1);
    expect(rootPage.messages[0]).toMatchObject({
      id: rootMsg.id,
      threadReplyCount: 1,
      attachments: [{ id: 'a1', name: 'log.txt' }],
      card: { status: 'completed' },
      reactions: [{ emoji: '👍', userIds: ['u-owner-a'] }],
    });
    const threadPage = await h.bindingsService.listBindingMessages('org-a', instA.id, binding.id, {
      limit: 20,
      threadId: rootMsg.id,
    });
    expect(threadPage.messages.map((m) => m.id)).toEqual([threadReply.id]);

    // Cross-org (org-b) MUST be rejected on every endpoint
    await expect(h.bindingsService.listBindings('org-b', instA.id)).rejects.toThrow(NotFoundException);
    await expect(
      h.bindingsService.updateBinding('org-b', 'u-owner-b', instA.id, binding.id, { enabled: false }),
    ).rejects.toThrow(NotFoundException);
    await expect(h.bindingsService.syncRemoteChats('org-b', 'u-owner-b', instA.id)).rejects.toThrow(
      NotFoundException,
    );
    await expect(
      h.bindingsService.listBindingMessages('org-b', instA.id, binding.id),
    ).rejects.toThrow(NotFoundException);

    // Null org with authRequired=true MUST throw ForbiddenException
    await expect(h.bindingsService.listBindings(null, instA.id)).rejects.toThrow(ForbiddenException);

    // Wrong installationId in the SAME org MUST be rejected (cannot access instA's binding via instA2)
    await expect(
      h.bindingsService.updateBinding('org-a', 'u-owner-a', instA2.id, binding.id, { enabled: false }),
    ).rejects.toThrow(NotFoundException);
    await expect(
      h.bindingsService.listBindingMessages('org-a', instA2.id, binding.id),
    ).rejects.toThrow(NotFoundException);

    // Cross-org botId assignment MUST be rejected
    await expect(
      h.bindingsService.updateBinding('org-a', 'u-owner-a', instA.id, binding.id, { botId: 'bot-org-b' }),
    ).rejects.toThrow('Selected bot does not belong to this workspace');
  });

  it('syncs remote Feishu chats across pages, filters out dissolved_save chats, creates kind=bridge channels idempotently, and handles unsupported adapters', async () => {
    let renamedNormalGroup = false;
    const h = await createIsolationHarness({
      authRequired: true,
      customFetch: (url) => {
        if (url.includes('/open-apis/im/v1/chats') && !url.includes('page_token=')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                has_more: true,
                page_token: 'page_2_tok',
                items: [
                  {
                    chat_id: 'oc_sync_normal_1',
                    name: renamedNormalGroup ? '核心研发群（已改名）' : '核心研发群',
                    chat_status: 'normal',
                    chat_mode: 'group',
                  },
                  {
                    chat_id: 'oc_sync_dissolved_1',
                    name: '已解散归档群',
                    chat_status: 'dissolved_save',
                    chat_mode: 'group',
                  },
                ],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/open-apis/im/v1/chats') && url.includes('page_token=page_2_tok')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                has_more: false,
                items: [
                  {
                    chat_id: 'oc_sync_topic_1',
                    name: '产品话题群',
                    chat_status: 'normal',
                    chat_mode: 'topic',
                  },
                ],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return null;
      },
    });
    cleanups.push(h.cleanup);

    const feishuInst = await h.createFeishuInstallation({ name: 'Sync Feishu' });
    const firstSync = await h.bindingsService.syncRemoteChats('org-a', 'u-owner-a', feishuInst.id);
    expect(firstSync.ok).toBe(true);
    expect(firstSync.supported).toBe(true);
    expect(firstSync.syncedCount).toBe(2);
    expect(firstSync.bindings.map((b) => b.externalChatId).sort()).toEqual([
      'oc_sync_normal_1',
      'oc_sync_topic_1',
    ]);
    expect(firstSync.bindings.find((b) => b.externalChatId === 'oc_sync_topic_1')?.chatType).toBe(
      'topic_group',
    );
    expect(firstSync.bindings.every((b) => b.isIsolated)).toBe(true);

    // Every synced channel in DB MUST be kind='bridge', visibility='private'
    const syncedChannels = await h.db.prisma.channel.findMany({
      where: { id: { in: firstSync.bindings.map((b) => b.bubChannelId) } },
    });
    expect(syncedChannels).toHaveLength(2);
    expect(syncedChannels.every((c) => c.kind === 'bridge' && c.visibility === 'private')).toBe(true);

    // Customize policy on normal group, then run sync again -> idempotent, updates name, preserves policy
    const normalBinding = firstSync.bindings.find((b) => b.externalChatId === 'oc_sync_normal_1')!;
    await h.bindingsService.updateBinding('org-a', 'u-owner-a', feishuInst.id, normalBinding.id, {
      enabled: false,
      policy: { triggerMode: 'all' },
    });
    renamedNormalGroup = true;

    const secondSync = await h.bindingsService.syncRemoteChats('org-a', 'u-owner-a', feishuInst.id);
    expect(secondSync.syncedCount).toBe(2);
    expect(secondSync.bindings).toHaveLength(2);
    const updatedNormal = secondSync.bindings.find((b) => b.externalChatId === 'oc_sync_normal_1')!;
    expect(updatedNormal.externalChatName).toBe('核心研发群（已改名）');
    expect(updatedNormal.enabled).toBe(false);
    expect(updatedNormal.policy.triggerMode).toBe('all');
    expect(await h.db.prisma.channel.count({ where: { organizationId: 'org-a', kind: 'bridge' } })).toBe(2);

    // Unsupported adapter (e.g. Slack without listRemoteChats) returns supported: false cleanly
    const slackInst = await h.db.prisma.workshopInstallation.create({
      data: {
        organizationId: 'org-a',
        pluginId: 'bub.slack-bridge',
        version: '1.0.0',
        kind: 'remote-bot',
        name: 'Slack Bridge',
        enabled: true,
        botId: 'bot-a',
        configJson: '{}',
        createdBy: 'u-owner-a',
      },
    });
    const unsupportedSync = await h.bindingsService.syncRemoteChats('org-a', 'u-owner-a', slackInst.id);
    expect(unsupportedSync).toEqual({ ok: true, supported: false, syncedCount: 0, bindings: [] });
  });

  it('defaults Feishu replyTarget to thread (reply_in_thread=true) when omitted, and honors explicit reply_quote override', async () => {
    const h = await createIsolationHarness({ authRequired: true });
    cleanups.push(h.cleanup);

    // Omitted replyTarget in installation config MUST default to 'thread'
    const inst = await h.createFeishuInstallation({ botId: 'bot-a', config: {} });
    const inbound = await h.bridgeService.ingestMessage('org-a', 'u-owner-a', {
      installationId: inst.id,
      provider: 'feishu',
      externalChatId: 'oc_default_thread_chat',
      externalChatName: '默认话题回复群',
      externalMessageId: 'om_default_thread_trigger',
      content: '请帮我查一下日志',
      chatType: 'group',
      mentionedBot: true,
    });
    const list = await h.bindingsService.listBindings('org-a', inst.id);
    const binding = list.bindings[0]!;
    expect(binding.resolvedPolicy.replyTarget).toBe('thread');
    const channelId = inbound.channelId!;
    expect(channelId).toBeTruthy();

    const defaultReply = await h.db.prisma.message.create({
      data: {
        channelId,
        senderAgentId: 'bot-a',
        content: '默认进入话题回复',
        card: { status: 'completed', triggerMessageId: inbound.messageId } as never,
      },
    });
    expect(
      await h.dispatcher.maybeDispatchOutbound(channelId, {
        id: defaultReply.id,
        senderId: 'bot-a',
        senderRole: 'agent',
        content: defaultReply.content,
        card: { status: 'completed', triggerMessageId: inbound.messageId },
      }),
    ).toBe(true);
    const threadCall = h.calls.find((c) => c.url.endsWith('/om_default_thread_trigger/reply'));
    expect(threadCall?.body).toMatchObject({ msg_type: 'interactive', reply_in_thread: true });

    // Counterexample: explicit per-chat override to 'reply_quote' MUST NOT set reply_in_thread
    await h.bindingsService.updateBinding('org-a', 'u-owner-a', inst.id, binding.id, {
      policy: { replyTarget: 'reply_quote' },
    });
    h.calls.length = 0;
    const inboundQuote = await h.bridgeService.ingestMessage('org-a', 'u-owner-a', {
      installationId: inst.id,
      provider: 'feishu',
      externalChatId: 'oc_default_thread_chat',
      externalMessageId: 'om_quote_override_trigger',
      content: '切回引用回复',
      chatType: 'group',
      mentionedBot: true,
    });
    const quoteChannelId = inboundQuote.channelId!;
    expect(quoteChannelId).toBeTruthy();
    const quoteReply = await h.db.prisma.message.create({
      data: {
        channelId: quoteChannelId,
        senderAgentId: 'bot-a',
        content: '引用原消息回复',
        card: { status: 'completed', triggerMessageId: inboundQuote.messageId } as never,
      },
    });
    expect(
      await h.dispatcher.maybeDispatchOutbound(quoteChannelId, {
        id: quoteReply.id,
        senderId: 'bot-a',
        senderRole: 'agent',
        content: quoteReply.content,
        card: { status: 'completed', triggerMessageId: inboundQuote.messageId },
      }),
    ).toBe(true);
    const quoteCall = h.calls.find((c) => c.url.endsWith('/om_quote_override_trigger/reply'));
    expect(quoteCall?.body).toMatchObject({ msg_type: 'interactive' });
    expect((quoteCall?.body as { reply_in_thread?: unknown })?.reply_in_thread).toBeUndefined();
  });

  it('counterexample 4: scopes shared target_channel bindings strictly by externalChatId & installationId without cross-group preview, timestamp, timeline, or thread leakage', async () => {
    const h = await createIsolationHarness({ authRequired: true });
    cleanups.push(h.cleanup);

    const inst1 = await h.createFeishuInstallation({
      name: 'Shared Inst 1',
      config: { targetChannelId: h.generalChannel.id },
    });
    const inst2 = await h.createFeishuInstallation({
      name: 'Shared Inst 2',
      config: { targetChannelId: h.generalChannel.id },
    });

    // 1. Native BubAI root + agent reply + native thread inside the shared channel (MUST NEVER appear in any Feishu binding)
    const nativeHuman = await h.db.prisma.message.create({
      data: {
        channelId: h.generalChannel.id,
        senderUserId: 'u-owner-a',
        content: 'native bubai avatar assignment request',
        createdAt: new Date('2026-12-08T10:00:00.000Z'),
      },
    });
    const nativeAgent = await h.db.prisma.message.create({
      data: {
        channelId: h.generalChannel.id,
        senderAgentId: 'bot-a',
        content: 'native bubai avatar assignment done',
        card: { status: 'completed', triggerMessageId: nativeHuman.id } as never,
        createdAt: new Date('2026-12-08T10:01:00.000Z'),
      },
    });
    await h.db.prisma.message.create({
      data: {
        channelId: h.generalChannel.id,
        threadId: nativeAgent.id,
        senderUserId: 'u-owner-a',
        content: 'native thread secret follow-up',
        createdAt: new Date('2026-12-08T10:02:00.000Z'),
      },
    });

    // 2. Legacy pre-anchor root message for Group C + untagged agent reply (linked via card.triggerMessageId) + reply under it
    const legacyBinding = await h.db.prisma.externalChannelBinding.create({
      data: {
        organizationId: 'org-a',
        installationId: inst1.id,
        platform: 'feishu',
        externalChatId: 'oc_legacy_c',
        externalChatName: '敏捷对一下剧本批注',
        chatType: 'group',
        bubChannelId: h.generalChannel.id,
        syncMode: 'shadow_channel',
        enabled: true,
        policyJson: '{}',
        lastActivityAt: null,
        createdAt: new Date('2026-12-08T09:00:00.000Z'),
      },
    });
    const legacyHuman = await h.db.prisma.message.create({
      data: {
        channelId: h.generalChannel.id,
        senderUserId: 'u-owner-a',
        content: '看看这个问题，复原一下',
        adapterMeta: {
          bridge: {
            provider: 'feishu',
            installationId: inst1.id,
            externalChatId: 'oc_legacy_c',
            externalMessageId: 'om_legacy_1',
          },
        } as never,
        createdAt: new Date('2026-12-08T11:00:00.000Z'),
      },
    });
    const legacyAgent = await h.db.prisma.message.create({
      data: {
        channelId: h.generalChannel.id,
        senderAgentId: 'bot-a',
        content: '本地 CLI 进程因重启已中断',
        card: { status: 'interrupted', triggerMessageId: legacyHuman.id } as never,
        createdAt: new Date('2026-12-08T11:01:00.000Z'),
      },
    });
    const legacyReply = await h.db.prisma.message.create({
      data: {
        channelId: h.generalChannel.id,
        threadId: legacyAgent.id,
        senderAgentId: 'bot-a',
        content: '遗留线程内的跟进结论',
        createdAt: new Date('2026-12-08T11:05:00.000Z'),
      },
    });

    // 3. Group A (stream) and Group B (billing) via real ingestMessage into the SAME shared targetChannelId
    const inA = await h.bridgeService.ingestMessage('org-a', 'u-owner-a', {
      installationId: inst1.id,
      provider: 'feishu',
      externalChatId: 'oc_stream_a',
      externalChatName: '即梦漫剧流式输出',
      externalMessageId: 'om_stream_1',
      content: '发到对话流里',
      chatType: 'group',
      mentionedBot: true,
    });
    const msgA = await h.db.prisma.message.findUniqueOrThrow({ where: { id: inA.messageId! } });
    expect(msgA.threadId).toBeTruthy();

    // Untagged auxiliary video message posted inside Group A's thread (latest in the whole shared channel!)
    const streamAuxTime = new Date(Date.now() + 60_000);
    await h.db.prisma.message.create({
      data: {
        channelId: h.generalChannel.id,
        threadId: msgA.threadId,
        senderAgentId: 'bot-a',
        content: '录屏 1/6 · 流式展示与生成中编辑互斥（01-streaming-and-edit-mutex.mp4）',
        createdAt: streamAuxTime,
      },
    });

    const inB = await h.bridgeService.ingestMessage('org-a', 'u-owner-a', {
      installationId: inst1.id,
      provider: 'feishu',
      externalChatId: 'oc_billing_b',
      externalChatName: '排查即梦短剧任务中断重复扣积分',
      externalMessageId: 'om_billing_1',
      content: '按照方案 B 实现一下',
      chatType: 'group',
      mentionedBot: true,
    });
    const msgB = await h.db.prisma.message.findUniqueOrThrow({ where: { id: inB.messageId! } });
    expect(msgB.threadId).toBeTruthy();

    // Empty running agent placeholder in Group B's thread MUST NOT turn preview into "[附件]"
    await h.db.prisma.message.create({
      data: {
        channelId: h.generalChannel.id,
        threadId: msgB.threadId,
        senderAgentId: 'bot-a',
        content: '',
        card: { status: 'running', triggerMessageId: msgB.id } as never,
        createdAt: new Date(msgB.createdAt.getTime() + 1_000),
      },
    });

    // 4. Second installation bound to the SAME shared channel AND the SAME externalChatId ('oc_billing_b')
    const inInst2 = await h.bridgeService.ingestMessage('org-a', 'u-owner-a', {
      installationId: inst2.id,
      provider: 'feishu',
      externalChatId: 'oc_billing_b',
      externalChatName: '排查即梦短剧任务中断重复扣积分',
      externalMessageId: 'om_inst2_billing_1',
      content: 'inst2 独立消息不得串到 inst1',
      chatType: 'group',
      mentionedBot: true,
    });
    const msgInst2 = await h.db.prisma.message.findUniqueOrThrow({ where: { id: inInst2.messageId! } });

    // Verify listBindings returns isolated preview, count, and timestamp per binding (sorted by real activity DESC)
    const { bindings } = await h.bindingsService.listBindings('org-a', inst1.id);
    expect(bindings.map((b) => b.externalChatId)).toEqual([
      'oc_stream_a',
      'oc_billing_b',
      'oc_legacy_c',
    ]);
    const bA = bindings[0]!;
    const bB = bindings[1]!;
    const bC = bindings[2]!;

    expect(bA.isIsolated).toBe(false);
    expect(bA.lastMessagePreview).toContain('录屏 1/6');
    expect(bA.messageCount).toBe(2); // human + auxiliary reply (synthetic anchor excluded)
    expect(bA.activeTurnCount).toBe(0);
    expect(bA.lastActivityAt?.getTime()).toBe(streamAuxTime.getTime());

    expect(bB.lastMessagePreview).toBe('按照方案 B 实现一下');
    expect(bB.messageCount).toBe(2); // human + running placeholder
    expect(bB.activeTurnCount).toBe(1); // running turn strictly scoped to bB (zero leak to bA/bC)
    expect(bB.lastMessagePreview).not.toContain('录屏 1/6');
    expect(bB.lastMessagePreview).not.toBe('[附件]');

    expect(bC.id).toBe(legacyBinding.id);
    expect(bC.lastMessagePreview).toBe('遗留线程内的跟进结论');
    expect(bC.messageCount).toBe(3); // legacyHuman + legacyAgent + legacyReply
    expect(bC.activeTurnCount).toBe(0);
    expect(bC.lastActivityAt?.toISOString()).toBe('2026-12-08T11:05:00.000Z');

    // Verify listBindingMessages(bB) ONLY contains Group B's anchor (zero cross-group, zero native, zero inst2)
    const bBRoots = await h.bindingsService.listBindingMessages('org-a', inst1.id, bB.id, { limit: 50 });
    expect(bBRoots.messages).toHaveLength(1);
    expect(bBRoots.messages[0]?.id).toBe(msgB.threadId);
    expect(bBRoots.messages[0]?.threadReplyCount).toBe(2);

    // Expanding Group B's own thread succeeds
    const bBReplies = await h.bindingsService.listBindingMessages('org-a', inst1.id, bB.id, {
      limit: 50,
      threadId: msgB.threadId!,
    });
    expect(bBReplies.messages.map((m) => m.content)).toEqual(['按照方案 B 实现一下', '']);

    // Counterexample: requesting Group A's thread, native thread, or inst2's thread via Group B's binding MUST throw 404
    await expect(
      h.bindingsService.listBindingMessages('org-a', inst1.id, bB.id, { threadId: msgA.threadId! }),
    ).rejects.toThrow(NotFoundException);
    await expect(
      h.bindingsService.listBindingMessages('org-a', inst1.id, bB.id, { threadId: nativeAgent.id }),
    ).rejects.toThrow(NotFoundException);
    await expect(
      h.bindingsService.listBindingMessages('org-a', inst1.id, bB.id, { threadId: msgInst2.threadId! }),
    ).rejects.toThrow(NotFoundException);

    // Verify legacy binding C includes both legacyHuman and untagged legacyAgent (and expands legacyReply)
    const bCRoots = await h.bindingsService.listBindingMessages('org-a', inst1.id, bC.id, { limit: 50 });
    expect(bCRoots.messages.map((m) => m.id)).toEqual([legacyHuman.id, legacyAgent.id]);
    const bCReplies = await h.bindingsService.listBindingMessages('org-a', inst1.id, bC.id, {
      limit: 50,
      threadId: legacyAgent.id,
    });
    expect(bCReplies.messages.map((m) => m.id)).toEqual([legacyReply.id]);

    // Verify inst2's binding ONLY sees inst2's own message
    const { bindings: inst2Bindings } = await h.bindingsService.listBindings('org-a', inst2.id);
    expect(inst2Bindings).toHaveLength(1);
    expect(inst2Bindings[0]?.lastMessagePreview).toBe('inst2 独立消息不得串到 inst1');
    const inst2Roots = await h.bindingsService.listBindingMessages('org-a', inst2.id, inst2Bindings[0]!.id);
    expect(inst2Roots.messages.map((m) => m.id)).toEqual([msgInst2.threadId]);
  });

  it('tracks activeTurnCount, serializes forwarded/markdown previews & participants, and paginates with before cursor (real PGlite)', async () => {
    const h = await createIsolationHarness({ authRequired: true });
    cleanups.push(h.cleanup);
    const installation = await h.createFeishuInstallation({
      name: 'Feishu Display & Running Test',
    });

    // 1. Unnamed DM with forwarded XML + markdown user request + running agent card
    const fwdContent = [
      '<forwarded_context>',
      '<forwarded_messages>',
      '  <participants>',
      '    <p id="A" open_id="ou_a" type="user" name="刘汪洋" />',
      '  </participants>',
      '  <msg from="A">看看这个 **空画布** 技能推荐</msg>',
      '</forwarded_messages>',
      '</forwarded_context>',
      '',
      '<user_request>',
      '帮我排查 **502** 和 `CONVERSATION_SKILL_RECOMMENDATIONS.scriptStart`',
      '</user_request>',
    ].join('\n');

    const dmIngest = await h.bridgeService.ingestMessage('org-a', 'u-owner-a', {
      provider: 'feishu',
      installationId: installation.id,
      externalChatId: 'oc_569b91dccd3a4b4bfa060999',
      externalMessageId: 'om_dm_fwd_1',
      senderExternalId: 'ou_xu',
      senderName: '许星',
      content: fwdContent,
      chatType: 'dm',
      mentionedBot: true,
    });

    const runningCard = await h.db.prisma.message.create({
      data: {
        channelId: dmIngest.channelId!,
        threadId: null,
        senderAgentId: 'bot-a',
        content: '',
        card: { title: 'Bot A', status: 'running', triggerMessageId: dmIngest.messageId! } as never,
      },
    });

    // 2. Second isolated group with 3 paginated messages and raw markdown in latest reply
    const g1 = await h.bridgeService.ingestMessage('org-a', 'u-owner-a', {
      provider: 'feishu',
      installationId: installation.id,
      externalChatId: 'oc_grp_paginated',
      externalChatName: '即梦漫剧流式输出',
      externalMessageId: 'om_g_1',
      senderName: '王智勇',
      content: '第一条需求',
      chatType: 'group',
      mentionedBot: true,
    });
    await h.bridgeService.ingestMessage('org-a', 'u-owner-a', {
      provider: 'feishu',
      installationId: installation.id,
      externalChatId: 'oc_grp_paginated',
      externalChatName: '即梦漫剧流式输出',
      externalMessageId: 'om_g_2',
      senderName: '刘汪洋',
      content: '第二条需求',
      chatType: 'group',
      mentionedBot: true,
    });
    await h.db.prisma.message.create({
      data: {
        channelId: g1.channelId!,
        senderAgentId: 'bot-a',
        content: '**结论**：已修复 `origin/master` 的 [MR !3981](https://example.com)',
        card: { title: 'Bot A', status: 'completed' } as never,
      },
    });

    const { bindings } = await h.bindingsService.listBindings('org-a', installation.id);
    const dmBinding = bindings.find((b) => b.externalChatId === 'oc_569b91dccd3a4b4bfa060999')!;
    const grpBinding = bindings.find((b) => b.externalChatId === 'oc_grp_paginated')!;

    expect(dmBinding.activeTurnCount).toBe(1);
    expect(dmBinding.participantNames).toEqual(['许星']);
    expect(dmBinding.lastMessagePreview).toBe(
      '[转发] 帮我排查 502 和 CONVERSATION_SKILL_RECOMMENDATIONS.scriptStart',
    );
    expect(dmBinding.lastMessagePreview).not.toContain('<forwarded_context>');
    expect(dmBinding.fallbackTopic).toContain('帮我排查 502');

    expect(grpBinding.activeTurnCount).toBe(0);
    expect(grpBinding.participantNames).toEqual(['王智勇', '刘汪洋']);
    expect(grpBinding.lastMessagePreview).toBe('结论：已修复 origin/master 的 MR !3981');

    // Settling the running card drops activeTurnCount back to 0
    await h.db.prisma.message.update({
      where: { id: runningCard.id },
      data: { content: '已完成排查', card: { title: 'Bot A', status: 'completed' } as never },
    });
    const { bindings: settledBindings } = await h.bindingsService.listBindings('org-a', installation.id);
    expect(
      settledBindings.find((b) => b.id === dmBinding.id)?.activeTurnCount,
    ).toBe(0);

    // Cursor pagination (`before`) returns older messages cleanly with zero duplicates
    const page1 = await h.bindingsService.listBindingMessages('org-a', installation.id, grpBinding.id, {
      limit: 2,
    });
    expect(page1.messages).toHaveLength(2);
    expect(page1.hasMore).toBe(true);
    const page2 = await h.bindingsService.listBindingMessages('org-a', installation.id, grpBinding.id, {
      limit: 2,
      before: page1.messages[0]!.id,
    });
    expect(page2.messages).toHaveLength(1);
    expect(page2.hasMore).toBe(false);
    expect(page2.messages[0]!.id).toBe(g1.messageId);
  });
});
