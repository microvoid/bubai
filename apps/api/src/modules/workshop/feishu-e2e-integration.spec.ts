import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AUTH_DDL } from '@bubai/auth';
import { openChatDatabase } from '@bubai/db';
import type { EventDispatcher } from '@larksuiteoapi/node-sdk';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MessageCreatedEvent,
  MessageUpdatedEvent,
  TurnReactionChangedEvent,
} from '../../common/events/domain-events.js';
import { EventNames } from '../../common/events/event-names.js';
import { LocalUploadStorage } from '../../storage/local-upload.storage.js';
import { MediaProbeService } from '../../storage/media-probe.service.js';
import { RangeParserService } from '../../storage/range-parser.service.js';
import { UploadPathService } from '../../storage/upload-path.service.js';
import { TurnReactionsService } from '../agents/services/turn-reactions.service.js';
import { MessageMapper } from '../messages/mappers/message.mapper.js';
import { PrismaMessageRepository } from '../messages/repositories/prisma-message.repository.js';
import { UploadsService } from '../uploads/services/uploads.service.js';
import { FeishuBridgeAdapter } from './feishu-bridge.adapter.js';
import { FeishuContextService } from './feishu-context.service.js';
import { FeishuMediaService } from './feishu-media.service.js';
import { FeishuReactionsService } from './feishu-reactions.service.js';
import {
  FeishuWsManagerService,
  type FeishuWsClientFactoryParams,
  type FeishuWsClientHandle,
} from './feishu-ws-manager.service.js';
import { ImBridgeDispatcherService } from './im-bridge-dispatcher.service.js';
import { SafeOutboundHttpService } from './safe-http.service.js';
import { SecretVaultService } from './secret-vault.service.js';
import { WorkshopBridgeService } from './workshop-bridge.service.js';
import { WorkshopCatalogService } from './workshop-catalog.service.js';
import { WorkshopService } from './workshop.service.js';

interface RecordedFeishuCall {
  method: string;
  url: string;
  body?: unknown;
  isFormData?: boolean;
}

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const mockAppConfig = (uploadDir: string) =>
  ({
    nodeEnv: 'development',
    feishuWsDisabled: false,
    feishuForwardFollowupEnv: {},
    uploadDir,
    workshopVaultMasterKey: 'pglite-integration-master-key-32-chars',
    workshopVaultKeyVersion: 1,
    workshopAllowPrivateWebhooks: false,
    authRequired: false,
    turnReactionEnv: {},
  }) as never;

async function waitFor<T>(check: () => Promise<T | null | undefined | false>, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
}

async function createRealHarness(opts?: {
  reactionPermissionDenied?: boolean;
  imageUploadFails?: boolean;
  historyPermissionDenied?: boolean;
  forwardFollowupWaitMs?: number;
  customFetch?: (url: string, method: string) => Promise<Response | null> | Response | null;
}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bubai-feishu-e2e-'));
  const uploadDir = path.join(tmpDir, 'uploads');
  const db = await openChatDatabase({
    dataDir: path.join(tmpDir, 'pglite'),
    databaseUrl: '',
    beforeDdl: AUTH_DDL,
  });

  const cfg = mockAppConfig(uploadDir);
  const events = new EventEmitter2();
  const storage = new LocalUploadStorage(cfg, new RangeParserService());
  const uploadPath = new UploadPathService();
  const uploadsService = new UploadsService(
    db.prisma,
    storage,
    uploadPath,
    new MediaProbeService(),
    cfg,
    {} as never,
    {} as never,
    {} as never,
  );
  const messageMapper = new MessageMapper(new PrismaMessageRepository(db.prisma));
  const turnReactions = new TurnReactionsService(db.prisma, cfg, messageMapper, events);
  const vault = new SecretVaultService(db.prisma, cfg);
  const mediaService = new FeishuMediaService();
  const reactionsService = new FeishuReactionsService();
  const contextService = new FeishuContextService(mediaService);
  const feishuAdapter = new FeishuBridgeAdapter(vault, contextService, mediaService, reactionsService);
  const bridgeService = new WorkshopBridgeService(db.prisma, events, messageMapper, uploadsService);
  const dispatcher = new ImBridgeDispatcherService(
    db.prisma,
    bridgeService,
    feishuAdapter,
    reactionsService,
    storage,
  );
  let wsEventDispatcher: EventDispatcher | null = null;
  const wsManager = new FeishuWsManagerService(
    db.prisma,
    cfg,
    vault,
    feishuAdapter,
    dispatcher,
    (params: FeishuWsClientFactoryParams): FeishuWsClientHandle => ({
      start: async ({ eventDispatcher }) => {
        wsEventDispatcher = eventDispatcher;
        queueMicrotask(() => params.onReady());
      },
      close: async () => undefined,
    }),
  );
  if (opts?.forwardFollowupWaitMs !== undefined) {
    wsManager.setForwardFollowupWaitMsForTest(opts.forwardFollowupWaitMs);
  }
  const catalog = new WorkshopCatalogService(db.prisma);
  const workshopService = new WorkshopService(
    db.prisma,
    catalog,
    vault,
    new SafeOutboundHttpService(cfg),
    {} as never,
    dispatcher,
    undefined,
    undefined,
    cfg,
  );

  // Wire EventEmitter2 listeners just like NestJS @OnEvent does at runtime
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

  const calls: RecordedFeishuCall[] = [];
  let reactionCounter = 0;

  feishuAdapter.setFetchForTest(
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || 'GET').toUpperCase();
      const isFormData = init?.body instanceof FormData;
      let parsedBody: unknown;
      if (typeof init?.body === 'string') {
        try {
          parsedBody = JSON.parse(init.body);
        } catch {
          parsedBody = init.body;
        }
      }
      calls.push({ method, url, body: parsedBody, isFormData });

      if (opts?.customFetch) {
        const customRes = await opts.customFetch(url, method);
        if (customRes) return customRes;
      }

      if (url.includes('/open-apis/auth/v3/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 't-e2e-token', expire: 7200 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/open-apis/bot/v3/info')) {
        return new Response(JSON.stringify({ code: 0, bot: { open_id: 'ou_bot_e2e' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/open-apis/im/v1/messages?') && opts?.historyPermissionDenied) {
        return new Response(
          JSON.stringify({ code: 99991672, msg: 'Access denied. One of the following scopes is required: im:message.group_msg' }),
          { status: 403, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/reactions') && method === 'POST') {
        if (opts?.reactionPermissionDenied) {
          return new Response(
            JSON.stringify({ code: 99991672, msg: 'Missing im:message.reactions:write_only' }),
            { status: 403, headers: { 'Content-Type': 'application/json' } },
          );
        }
        reactionCounter += 1;
        return new Response(
          JSON.stringify({ code: 0, data: { reaction_id: `rxn_${reactionCounter}` } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/reactions/') && method === 'DELETE') {
        return new Response(JSON.stringify({ code: 0, data: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/open-apis/im/v1/images') && method === 'POST') {
        if (opts?.imageUploadFails) {
          return new Response(JSON.stringify({ code: 99991400, msg: 'Simulated upload failure' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ code: 0, data: { image_key: 'img_v3_uploaded_1' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/open-apis/im/v1/messages/') && url.endsWith('/reply')) {
        return new Response(JSON.stringify({ code: 0, data: { message_id: 'om_feishu_reply' } }), {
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

  const channel = await db.prisma.channel.create({
    data: { name: 'lark-short-bot', visibility: 'public', kind: 'channel' },
  });
  await db.prisma.agentProfile.create({
    data: { agentId: 'bot-old', defaultName: 'Old Bot', adapterType: 'direct' },
  });
  await db.prisma.agentProfile.create({
    data: { agentId: 'bot-new', defaultName: 'New Bot', adapterType: 'direct' },
  });

  const installation = await db.prisma.workshopInstallation.create({
    data: {
      pluginId: 'bub.feishu-bridge',
      version: '1.0.0',
      kind: 'remote-bot',
      name: '短的 Bot',
      enabled: true,
      botId: 'bot-old',
      transportMode: 'feishu_ws',
      configJson: JSON.stringify({
        appId: 'cli_e2e_test',
        domain: 'feishu',
        connectionMode: 'long_connection',
        targetChannelId: channel.id,
        threadIsolation: 'auto',
      }),
    },
  });
  await vault.putSecret({
    organizationId: null,
    installationId: installation.id,
    secretKey: 'appSecret',
    plaintext: 'sec_e2e_test_secret',
  });

  return {
    tmpDir,
    db,
    events,
    createdEvents,
    storage,
    uploadPath,
    uploadsService,
    turnReactions,
    feishuAdapter,
    dispatcher,
    wsManager,
    startWs: async () => {
      await wsManager.syncInstallation(installation.id);
      return waitFor(async () => wsEventDispatcher);
    },
    workshopService,
    channel,
    installation,
    calls,
    cleanup: async () => {
      await wsManager.onModuleDestroy();
      await db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    },
  };
}

describe('Feishu Bridge real PGlite + EventEmitter2 integration', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('delivers isolated shadow-thread reply (agentRequestId=null + card.triggerMessageId), runs OnIt -> remove -> DONE reactions, and uploads outbound PNG attachment', async () => {
    const h = await createRealHarness();
    cleanups.push(h.cleanup);

    const parsed = await h.feishuAdapter.parseMessageReceiveEvent(h.installation, {
      header: { app_id: 'cli_e2e_test', event_type: 'im.message.receive_v1' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_human_1' } },
        message: {
          message_id: 'om_in_001',
          chat_id: 'oc_dm_001',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: '请把结果截图发给我' }),
        },
      },
    });
    expect(parsed.kind).toBe('message');

    const ingested = await h.dispatcher.handleInboundEvent(h.installation, parsed, 'feishu');
    expect(ingested.ok).toBe(true);
    expect(ingested.duplicate).toBe(false);
    const triggerMsgId = ingested.messageId as string;

    // Inbound ingest alone must NOT prematurely add OnIt before an agent turn is actually dispatched
    expect(h.calls.filter((c) => c.url.includes('/reactions'))).toHaveLength(0);

    // Real TurnReactionsService fires working -> TurnReactionChangedEvent -> Feishu OnIt
    await h.turnReactions.markTurnWorking({
      channel: h.channel,
      messageId: triggerMsgId,
      botId: 'bot-old',
      useAsyncPush: false,
    });
    // Flush async event queue (idempotent working call)
    await h.dispatcher.handleTurnReactionChanged(h.channel.id, {
      messageId: triggerMsgId,
      botId: 'bot-old',
      phase: 'working',
      useAsyncPush: false,
    });

    // Persist a real PNG attachment under a production-style multi-segment S3/R2 objectKey path
    const storedName = 'att-e2e-result.png';
    const structuredObjectPath = `bubai/${h.uploadPath.buildObjectPath({
      scope: 'chat',
      storedName,
      organizationId: 'org-e2e',
      channelId: h.channel.id,
      now: new Date('2026-12-12T00:00:00Z'),
    })}`;
    const stored = await h.storage.put(storedName, PNG_1X1, 'image/png', {
      objectPath: structuredObjectPath,
    });
    await h.db.prisma.upload.create({
      data: {
        storedName,
        objectKey: stored.objectKey,
        originalName: 'result.png',
        size: PNG_1X1.length,
        channelId: h.channel.id,
        scope: 'chat',
        mimeType: 'image/png',
      },
    });
    const multiSegmentUrl = UploadPathService.toAppUploadUrl(stored.objectKey);
    expect(multiSegmentUrl).toContain('/api/uploads/bubai/organization/org-e2e/uploads/channel/');

    // Simulate isolated thread bot reply where agentRequestId is NULL and triggerMessageId lives in card
    const triggerRow = await h.db.prisma.message.findUniqueOrThrow({ where: { id: triggerMsgId } });
    expect(triggerRow.threadId).toBeTruthy();

    const agentMsg = await h.db.prisma.message.create({
      data: {
        channelId: h.channel.id,
        threadId: triggerRow.threadId,
        senderAgentId: 'bot-old',
        agentRequestId: null,
        content: '排查完成，见附图。',
        attachments: [
          {
            id: 'att-1',
            name: 'result.png',
            mimeType: 'image/png',
            size: PNG_1X1.length,
            url: multiSegmentUrl,
          },
          {
            id: 'att-traversal',
            name: 'evil.png',
            mimeType: 'image/png',
            size: 10,
            url: '/api/uploads/../../etc/passwd',
          },
        ] as never,
        card: {
          status: 'completed',
          triggerMessageId: triggerMsgId,
        } as never,
      },
    });

    await h.events.emitAsync(
      EventNames.MessageUpdated,
      new MessageUpdatedEvent(h.channel.id, {
        id: agentMsg.id,
        senderId: 'bot-old',
        senderRole: 'agent',
        content: agentMsg.content,
        attachments: agentMsg.attachments,
        card: { status: 'completed', triggerMessageId: triggerMsgId },
        justCompleted: true,
      }),
    );
    await h.turnReactions.settleTurnReaction({
      channel: h.channel,
      messageId: triggerMsgId,
      botId: 'bot-old',
      status: 'completed',
      useAsyncPush: false,
    });
    // Ensure idempotent second settle does not duplicate DONE
    await h.dispatcher.handleTurnReactionChanged(h.channel.id, {
      messageId: triggerMsgId,
      botId: 'bot-old',
      phase: 'settled',
      status: 'completed',
      useAsyncPush: false,
    });

    // 1. Verify OnIt added, then deleted, then DONE added in order
    const reactionCalls = h.calls.filter((c) => c.url.includes('/reactions'));
    expect(reactionCalls.map((c) => `${c.method}:${(c.body as { reaction_type?: { emoji_type?: string } } | undefined)?.reaction_type?.emoji_type ?? 'DELETE'}`)).toEqual([
      'POST:OnIt',
      'DELETE:DELETE',
      'POST:DONE',
    ]);
    expect(reactionCalls[1]?.url).toContain('/open-apis/im/v1/messages/om_in_001/reactions/rxn_1');

    // 2. Verify Markdown reply AND image upload + image reply were sent
    const replyCalls = h.calls.filter((c) => c.url.endsWith('/open-apis/im/v1/messages/om_in_001/reply'));
    expect(replyCalls).toHaveLength(2);
    expect((replyCalls[0]?.body as { msg_type: string }).msg_type).toBe('interactive');
    expect((replyCalls[1]?.body as { msg_type: string }).msg_type).toBe('image');
    expect((replyCalls[1]?.body as { content: string }).content).toContain('img_v3_uploaded_1');

    const imgUploads = h.calls.filter((c) => c.url.includes('/open-apis/im/v1/images'));
    expect(imgUploads).toHaveLength(1);
    expect(imgUploads[0]?.isFormData).toBe(true);

    // 3. Verify delivery log recorded in PGlite
    const outboundLogs = await h.db.prisma.workshopDeliveryLog.findMany({
      where: { installationId: h.installation.id, direction: 'outbound' },
    });
    expect(outboundLogs).toHaveLength(1);
    expect(outboundLogs[0]?.ok).toBe(true);
    expect(outboundLogs[0]?.deliveryId).toBe(agentMsg.id);
  });

  it('counter-example: image upload failure does NOT block text reply, and local non-Feishu messages never leak to Feishu', async () => {
    const h = await createRealHarness({ imageUploadFails: true });
    cleanups.push(h.cleanup);

    // Local human message in the same channel (no bridge adapterMeta) -> agent reply must NOT trigger Feishu outbound
    const localHuman = await h.db.prisma.message.create({
      data: { channelId: h.channel.id, content: 'local only question' },
    });
    const localReply = await h.db.prisma.message.create({
      data: {
        channelId: h.channel.id,
        senderAgentId: 'bot-old',
        agentRequestId: localHuman.id,
        content: 'local only answer',
        card: { status: 'completed', triggerMessageId: localHuman.id } as never,
      },
    });
    const leaked = await h.dispatcher.maybeDispatchOutbound(h.channel.id, {
      id: localReply.id,
      senderId: 'bot-old',
      senderRole: 'agent',
      content: localReply.content,
      card: { status: 'completed', triggerMessageId: localHuman.id },
      justCompleted: true,
    });
    expect(leaked).toBe(false);
    expect(h.calls).toHaveLength(0);

    // Feishu message with broken image upload -> text reply STILL succeeds and DONE is added
    const parsed = await h.feishuAdapter.parseMessageReceiveEvent(h.installation, {
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_human_2' } },
        message: {
          message_id: 'om_in_002',
          chat_id: 'oc_dm_002',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: 'test degraded media' }),
        },
      },
    });
    const ingested = await h.dispatcher.handleInboundEvent(h.installation, parsed, 'feishu');
    const storedName = 'att-e2e-fail.png';
    const stored = await h.storage.put(storedName, PNG_1X1, 'image/png');
    await h.db.prisma.upload.create({
      data: {
        storedName,
        objectKey: stored.objectKey,
        originalName: 'fail.png',
        size: PNG_1X1.length,
        channelId: h.channel.id,
        scope: 'chat',
        mimeType: 'image/png',
      },
    });

    const agentMsg = await h.db.prisma.message.create({
      data: {
        channelId: h.channel.id,
        senderAgentId: 'bot-old',
        agentRequestId: null,
        content: '文字回复必须照常送达',
        attachments: [
          { id: 'att-fail', name: 'fail.png', mimeType: 'image/png', size: PNG_1X1.length, url: `/api/uploads/${storedName}` },
        ] as never,
        card: { status: 'completed', triggerMessageId: ingested.messageId } as never,
      },
    });

    const delivered = await h.dispatcher.maybeDispatchOutbound(h.channel.id, {
      id: agentMsg.id,
      senderId: 'bot-old',
      senderRole: 'agent',
      content: agentMsg.content,
      attachments: agentMsg.attachments,
      card: { status: 'completed', triggerMessageId: ingested.messageId },
      justCompleted: true,
    });
    expect(delivered).toBe(true);
    const replyCalls = h.calls.filter((c) => c.url.endsWith('/om_in_002/reply'));
    expect(replyCalls).toHaveLength(1);
    expect((replyCalls[0]?.body as { msg_type: string }).msg_type).toBe('interactive');
  });

  it('rebinds botId via WorkshopService.updateInstallation, updates externalChannelBinding in PGlite, and gates old vs new bot replies', async () => {
    const h = await createRealHarness();
    cleanups.push(h.cleanup);

    // First inbound creates externalChannelBinding with bot-old
    const parsed1 = await h.feishuAdapter.parseMessageReceiveEvent(h.installation, {
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_human_3' } },
        message: {
          message_id: 'om_rebind_1',
          chat_id: 'oc_rebind_chat',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: 'hello before rebind' }),
        },
      },
    });
    const ingested1 = await h.dispatcher.handleInboundEvent(h.installation, parsed1, 'feishu');

    // Rebind installation from bot-old -> bot-new via WorkshopService
    await h.workshopService.updateInstallation(null, h.installation.id, {
      config: {
        ...JSON.parse(h.installation.configJson),
        botId: 'bot-new',
      },
    });

    const binding = await h.db.prisma.externalChannelBinding.findFirstOrThrow({
      where: { installationId: h.installation.id },
    });
    expect(binding.botId).toBe('bot-new');

    // Counter-example: reply from old bot is rejected
    const oldBotReply = await h.db.prisma.message.create({
      data: {
        channelId: h.channel.id,
        senderAgentId: 'bot-old',
        content: 'stale old bot answer',
        card: { status: 'completed', triggerMessageId: ingested1.messageId } as never,
      },
    });
    expect(
      await h.dispatcher.maybeDispatchOutbound(h.channel.id, {
        id: oldBotReply.id,
        senderId: 'bot-old',
        senderRole: 'agent',
        content: oldBotReply.content,
        card: { status: 'completed', triggerMessageId: ingested1.messageId },
        justCompleted: true,
      }),
    ).toBe(false);

    // Reply from new bot succeeds
    const newBotReply = await h.db.prisma.message.create({
      data: {
        channelId: h.channel.id,
        senderAgentId: 'bot-new',
        content: 'new bot answer',
        card: { status: 'completed', triggerMessageId: ingested1.messageId } as never,
      },
    });
    expect(
      await h.dispatcher.maybeDispatchOutbound(h.channel.id, {
        id: newBotReply.id,
        senderId: 'bot-new',
        senderRole: 'agent',
        content: newBotReply.content,
        card: { status: 'completed', triggerMessageId: ingested1.messageId },
        justCompleted: true,
      }),
    ).toBe(true);
  });

  it('removes OnIt without adding DONE when an agent turn fails/times out', async () => {
    const h = await createRealHarness();
    cleanups.push(h.cleanup);

    const parsed = await h.feishuAdapter.parseMessageReceiveEvent(h.installation, {
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_human_4' } },
        message: {
          message_id: 'om_timeout_1',
          chat_id: 'oc_timeout_chat',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: 'trigger timeout' }),
        },
      },
    });
    const ingested = await h.dispatcher.handleInboundEvent(h.installation, parsed, 'feishu');
    await h.dispatcher.handleTurnReactionChanged(h.channel.id, {
      messageId: ingested.messageId as string,
      botId: 'bot-old',
      phase: 'working',
      useAsyncPush: false,
    });

    const failedMsg = await h.db.prisma.message.create({
      data: {
        channelId: h.channel.id,
        senderAgentId: 'bot-old',
        content: '',
        card: { status: 'timeout', triggerMessageId: ingested.messageId } as never,
      },
    });

    await h.dispatcher.maybeDispatchOutbound(h.channel.id, {
      id: failedMsg.id,
      senderId: 'bot-old',
      senderRole: 'agent',
      content: '',
      card: { status: 'timeout', triggerMessageId: ingested.messageId },
    });

    const reactionCalls = h.calls.filter((c) => c.url.includes('/reactions'));
    expect(reactionCalls.map((c) => c.method)).toEqual(['POST', 'DELETE']);
    expect(reactionCalls.some((c) => (c.body as { reaction_type?: { emoji_type?: string } } | undefined)?.reaction_type?.emoji_type === 'DONE')).toBe(false);
  });

  it('counter-example: attachment-only reply with failed upload records failed delivery and revokes premature DONE', async () => {
    const h = await createRealHarness({ imageUploadFails: true });
    cleanups.push(h.cleanup);

    const parsed = await h.feishuAdapter.parseMessageReceiveEvent(h.installation, {
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_human_att_only' } },
        message: {
          message_id: 'om_att_only_1',
          chat_id: 'oc_att_only_chat',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: '只发一张图给我' }),
        },
      },
    });
    const ingested = await h.dispatcher.handleInboundEvent(h.installation, parsed, 'feishu');
    const triggerId = ingested.messageId as string;

    // Simulate working -> premature completed turn reaction before outbound media upload fails
    await h.dispatcher.handleTurnReactionChanged(h.channel.id, {
      messageId: triggerId,
      botId: 'bot-old',
      phase: 'working',
      useAsyncPush: false,
    });
    await h.dispatcher.handleTurnReactionChanged(h.channel.id, {
      messageId: triggerId,
      botId: 'bot-old',
      phase: 'settled',
      status: 'completed',
      useAsyncPush: false,
    });

    const storedName = 'att-only-fail.png';
    const stored = await h.storage.put(storedName, PNG_1X1, 'image/png', {
      objectPath: `bubai/organization/org-e2e/uploads/channel/${h.channel.id}/2026/12/${storedName}`,
    });
    await h.db.prisma.upload.create({
      data: {
        storedName,
        objectKey: stored.objectKey,
        originalName: 'only.png',
        size: PNG_1X1.length,
        channelId: h.channel.id,
        scope: 'chat',
        mimeType: 'image/png',
      },
    });

    const agentMsg = await h.db.prisma.message.create({
      data: {
        channelId: h.channel.id,
        senderAgentId: 'bot-old',
        content: '',
        attachments: [
          {
            id: 'att-only',
            name: 'only.png',
            mimeType: 'image/png',
            size: PNG_1X1.length,
            url: UploadPathService.toAppUploadUrl(stored.objectKey),
          },
        ] as never,
        card: { status: 'completed', triggerMessageId: triggerId } as never,
      },
    });

    const sent = await h.dispatcher.maybeDispatchOutbound(h.channel.id, {
      id: agentMsg.id,
      senderId: 'bot-old',
      senderRole: 'agent',
      content: '',
      attachments: agentMsg.attachments,
      card: { status: 'completed', triggerMessageId: triggerId },
      justCompleted: true,
    });
    expect(sent).toBe(false);

    const logs = await h.db.prisma.workshopDeliveryLog.findMany({
      where: { installationId: h.installation.id, direction: 'outbound', deliveryId: agentMsg.id },
    });
    expect(logs).toHaveLength(1);
    expect(logs[0]?.ok).toBe(false);
    expect(logs[0]?.error).toContain('0/1 delivered');

    // Verify OnIt added -> deleted, DONE added -> deleted (revoked on outbound failure)
    const reactionCalls = h.calls.filter((c) => c.url.includes('/reactions'));
    expect(reactionCalls.map((c) => `${c.method}:${(c.body as { reaction_type?: { emoji_type?: string } } | undefined)?.reaction_type?.emoji_type ?? 'DELETE'}`)).toEqual([
      'POST:OnIt',
      'DELETE:DELETE',
      'POST:DONE',
      'DELETE:DELETE',
    ]);
  });

  it('silently degrades on 403/99991672 reaction & history permission denials and surfaces diagnostics in testInstallation', async () => {
    const h = await createRealHarness({
      reactionPermissionDenied: true,
      historyPermissionDenied: true,
    });
    cleanups.push(h.cleanup);

    // Group message with mention triggers history fetch (403) + working reaction (403)
    const parsed = await h.feishuAdapter.parseMessageReceiveEvent(h.installation, {
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_human_5' } },
        message: {
          message_id: 'om_perm_1',
          chat_id: 'oc_group_perm',
          chat_type: 'group',
          message_type: 'text',
          mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_e2e' }, name: '短的 Bot' }],
          content: JSON.stringify({ text: '@_user_1 检查权限降级' }),
        },
      },
    });
    const ingested = await h.dispatcher.handleInboundEvent(h.installation, parsed, 'feishu');
    expect(ingested.ok).toBe(true);
    await h.dispatcher.handleTurnReactionChanged(h.channel.id, {
      messageId: ingested.messageId as string,
      botId: 'bot-old',
      phase: 'working',
      useAsyncPush: false,
    });

    const agentMsg = await h.db.prisma.message.create({
      data: {
        channelId: h.channel.id,
        senderAgentId: 'bot-old',
        content: '权限降级后回复依然正常送达',
        card: { status: 'completed', triggerMessageId: ingested.messageId } as never,
      },
    });
    const sent = await h.dispatcher.maybeDispatchOutbound(h.channel.id, {
      id: agentMsg.id,
      senderId: 'bot-old',
      senderRole: 'agent',
      content: agentMsg.content,
      card: { status: 'completed', triggerMessageId: ingested.messageId },
      justCompleted: true,
    });
    expect(sent).toBe(true);

    // Diagnostics surface both missing scopes clearly
    const diag = await h.dispatcher.testInstallation(h.installation);
    expect(diag.ok).toBe(true);
    const permCheck = diag.checks.find((c) => c.name === 'Feishu Permission Diagnostics');
    expect(permCheck).toBeDefined();
    expect(permCheck?.detail).toContain('im:message.reactions:write_only');
    expect(permCheck?.detail).toContain('im:message.group_msg');
  });

  it('reproduces screenshot E2E via WS: merge_forward (4 group msgs + mixed post PNG) + immediate <p> reply -> 1 DB msg with [图片], no <p>, persisted PNG, 1 OnIt->DONE round, and externalMessageId writeback', async () => {
    const h = await createRealHarness({
      forwardFollowupWaitMs: 120,
      customFetch: (url) => {
        if (url.includes('/open-apis/im/v1/messages/om_mf_darkmode_1?')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                items: [
                  {
                    message_id: 'om_mf_darkmode_1',
                    msg_type: 'merge_forward',
                    body: { content: 'Merged and Forwarded Message' },
                    sender: { id: 'ou_requester', sender_type: 'user', sender_name: '发起人' },
                  },
                  {
                    message_id: 'om_mf_child_1',
                    upper_message_id: 'om_mf_darkmode_1',
                    msg_type: 'text',
                    body: { content: JSON.stringify({ text: '短剧工作室首页的暗黑模式开关点完没反应' }) },
                    // Omit sender_name intentionally to verify Contact API resolveUserName backfill
                    sender: { id: 'ou_fe_owner', sender_type: 'user' },
                  },
                  {
                    message_id: 'om_mf_child_2',
                    upper_message_id: 'om_mf_darkmode_1',
                    msg_type: 'post',
                    body: {
                      content: JSON.stringify({
                        zh_cn: {
                          title: '',
                          content: [
                            [
                              { tag: 'img', image_key: 'img_darkmode_shot_1' },
                              { tag: 'text', text: '就这种问题怎么出去的' },
                            ],
                          ],
                        },
                      }),
                    },
                    sender: { id: 'ou_tech_lead', sender_type: 'user', sender_name: '技术负责人' },
                  },
                  {
                    message_id: 'om_mf_child_3',
                    upper_message_id: 'om_mf_darkmode_1',
                    msg_type: 'text',
                    body: { content: JSON.stringify({ text: '刚在预发复现了，切暗黑后主题状态没同步' }) },
                    sender: { id: 'ou_qa_1', sender_type: 'user', sender_name: 'QA同学' },
                  },
                  {
                    message_id: 'om_mf_child_4',
                    upper_message_id: 'om_mf_darkmode_1',
                    msg_type: 'text',
                    body: { content: JSON.stringify({ text: '排查一下是否有线上巡检覆盖' }) },
                    sender: { id: 'ou_fe_owner', sender_type: 'user' },
                  },
                ],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        // Sub-message PNG MUST be downloaded via outer rootMessageId (om_mf_darkmode_1)
        if (url.includes('/open-apis/im/v1/messages/om_mf_darkmode_1/resources/img_darkmode_shot_1?type=image')) {
          return new Response(new Uint8Array(PNG_1X1), {
            status: 200,
            headers: { 'content-type': 'image/png', 'content-length': String(PNG_1X1.length) },
          });
        }
        if (url.includes('/open-apis/contact/v3/users/ou_fe_owner')) {
          return new Response(
            JSON.stringify({ code: 0, data: { user: { name: '前端同学' } } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/open-apis/contact/v3/users/ou_requester')) {
          return new Response(
            JSON.stringify({ code: 0, data: { user: { name: '提问者' } } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return null;
      },
    });
    cleanups.push(h.cleanup);

    const wsDispatcher = await h.startWs();

    // Consecutively emit merge_forward + immediate <p>...</p> reply back-to-back
    const p1 = wsDispatcher.invoke({
      schema: '2.0',
      header: { event_type: 'im.message.receive_v1', app_id: 'cli_e2e_test' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_requester' } },
        message: {
          message_id: 'om_mf_darkmode_1',
          chat_id: 'oc_dm_darkmode',
          chat_type: 'p2p',
          message_type: 'merge_forward',
          content: 'Merged and Forwarded Message',
        },
      },
    });
    const p2 = wsDispatcher.invoke({
      schema: '2.0',
      header: { event_type: 'im.message.receive_v1', app_id: 'cli_e2e_test' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_requester' } },
        message: {
          message_id: 'om_reply_darkmode_2',
          root_id: 'om_mf_darkmode_1',
          parent_id: 'om_mf_darkmode_1',
          chat_id: 'oc_dm_darkmode',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({
            text: '<p>关于短剧工作室首页这里，暗黑模式开关，有线上巡检 E2E 测试用例吗? </p>',
          }),
        },
      },
    });
    await Promise.all([p1, p2]);

    const triggerMsg = await waitFor(async () => {
      const rows = await h.db.prisma.message.findMany({
        where: { channelId: h.channel.id },
        orderBy: { createdAt: 'asc' },
      });
      return rows.find(
        (r) =>
          (r.adapterMeta as { bridge?: { externalMessageId?: string } } | null)?.bridge
            ?.externalMessageId === 'om_reply_darkmode_2',
      );
    });

    // Wait past forwardFollowupWaitMs to confirm seed timer was cancelled and no 2nd DB message lands
    await new Promise((r) => setTimeout(r, 160));
    const allMsgs = await h.db.prisma.message.findMany({
      where: { channelId: h.channel.id },
      orderBy: { createdAt: 'asc' },
    });
    const nonAnchorMsgs = allMsgs.filter(
      (m) => !(m.adapterMeta as { bridge?: { isThreadAnchor?: boolean } } | null)?.bridge?.isThreadAnchor,
    );
    expect(nonAnchorMsgs).toHaveLength(1);
    expect(h.createdEvents.filter((e) => e.options.dispatchAgents)).toHaveLength(1);

    // Content assertions: all 4 forwarded msgs expanded + [图片] preserved + Contact API name resolved + no <p> tags
    expect(triggerMsg.content).toContain('<forwarded_context>');
    expect(triggerMsg.content).toContain('<forwarded_messages>');
    expect(triggerMsg.content).toContain('name="前端同学"');
    expect(triggerMsg.content).toContain('name="技术负责人"');
    expect(triggerMsg.content).toContain('name="QA同学"');
    expect(triggerMsg.content).toContain('短剧工作室首页的暗黑模式开关点完没反应');
    expect(triggerMsg.content).toContain('[图片] 就这种问题怎么出去的');
    expect(triggerMsg.content).toContain('刚在预发复现了，切暗黑后主题状态没同步');
    expect(triggerMsg.content).toContain('排查一下是否有线上巡检覆盖');
    expect(triggerMsg.content).toContain(
      '<user_request>\n关于短剧工作室首页这里，暗黑模式开关，有线上巡检 E2E 测试用例吗?\n</user_request>',
    );
    expect(triggerMsg.content).not.toContain('Merged and Forwarded Message');
    expect(triggerMsg.content).not.toContain('<p>关于短剧');
    expect(triggerMsg.content).not.toContain('</p>');

    // Verify sub-message resource downloaded via rootMessageId (om_mf_darkmode_1), never child ID
    expect(
      h.calls.some((c) => c.url.includes('/messages/om_mf_darkmode_1/resources/img_darkmode_shot_1')),
    ).toBe(true);
    expect(h.calls.some((c) => c.url.includes('/messages/om_mf_child_2/resources/'))).toBe(false);

    // Verify real PNG attachment persisted in PGlite message.attachments + prisma.upload + LocalUploadStorage
    const atts = triggerMsg.attachments as Array<{ name: string; mimeType: string; size: number; url: string }>;
    expect(atts).toHaveLength(1);
    expect(atts[0]?.mimeType).toBe('image/png');
    expect(atts[0]?.size).toBe(PNG_1X1.length);
    const uploadRows = await h.db.prisma.upload.findMany({ where: { channelId: h.channel.id } });
    expect(uploadRows).toHaveLength(1);
    const storedStream = await h.storage.get(uploadRows[0]!.storedName, undefined, uploadRows[0]!.objectKey);
    expect(storedStream?.stream).toBeDefined();
    const chunks: Buffer[] = [];
    for await (const chunk of storedStream!.stream!) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    expect(Buffer.concat(chunks).equals(PNG_1X1)).toBe(true);

    // Single agent turn: OnIt -> reply (with externalMessageId writeback) -> remove OnIt -> DONE
    await h.turnReactions.markTurnWorking({
      channel: h.channel,
      messageId: triggerMsg.id,
      botId: 'bot-old',
      useAsyncPush: false,
    });
    await h.dispatcher.handleTurnReactionChanged(h.channel.id, {
      messageId: triggerMsg.id,
      botId: 'bot-old',
      phase: 'working',
      useAsyncPush: false,
    });

    const agentMsg = await h.db.prisma.message.create({
      data: {
        channelId: h.channel.id,
        threadId: triggerMsg.threadId,
        senderAgentId: 'bot-old',
        agentRequestId: null,
        content: '已核查：目前暗黑模式开关尚未纳入线上巡检 E2E，建议补齐回归用例。',
        card: { status: 'completed', triggerMessageId: triggerMsg.id } as never,
      },
    });
    await h.events.emitAsync(
      EventNames.MessageUpdated,
      new MessageUpdatedEvent(h.channel.id, {
        id: agentMsg.id,
        senderId: 'bot-old',
        senderRole: 'agent',
        content: agentMsg.content,
        card: { status: 'completed', triggerMessageId: triggerMsg.id },
        justCompleted: true,
      }),
    );

    const reactionCalls = h.calls.filter((c) => c.url.includes('/reactions'));
    expect(
      reactionCalls.map(
        (c) =>
          `${c.method}:${(c.body as { reaction_type?: { emoji_type?: string } } | undefined)?.reaction_type?.emoji_type ?? 'DELETE'}`,
      ),
    ).toEqual(['POST:OnIt', 'DELETE:DELETE', 'POST:DONE']);
    expect(reactionCalls[0]?.url).toContain('/open-apis/im/v1/messages/om_reply_darkmode_2/reactions');

    const refreshedAgentMsg = await h.db.prisma.message.findUniqueOrThrow({ where: { id: agentMsg.id } });
    expect(
      (refreshedAgentMsg.adapterMeta as { bridge?: { externalMessageId?: string } } | null)?.bridge
        ?.externalMessageId,
    ).toBe('om_feishu_reply');
  });

  it('counter-example 1: another user replying in a group chat does NOT hijack the original sender buffered merge_forward seed', async () => {
    const h = await createRealHarness({
      forwardFollowupWaitMs: 120,
      customFetch: (url) => {
        if (url.includes('/open-apis/im/v1/chats/oc_grp_hijack')) {
          return new Response(JSON.stringify({ code: 0, data: { name: '研发群' } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/open-apis/im/v1/messages?')) {
          return new Response(JSON.stringify({ code: 0, data: { items: [] } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/open-apis/im/v1/messages/om_grp_seed_a?')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                items: [
                  {
                    message_id: 'om_grp_seed_a',
                    msg_type: 'merge_forward',
                    body: { content: 'Merged and Forwarded Message' },
                    sender: { id: 'ou_alice', sender_type: 'user', sender_name: 'Alice' },
                  },
                  {
                    message_id: 'om_grp_child_1',
                    upper_message_id: 'om_grp_seed_a',
                    msg_type: 'text',
                    body: { content: JSON.stringify({ text: '核心报错日志' }) },
                    sender: { id: 'ou_alice', sender_type: 'user', sender_name: 'Alice' },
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

    const wsDispatcher = await h.startWs();

    // User A sends merge_forward
    await wsDispatcher.invoke({
      schema: '2.0',
      header: { event_type: 'im.message.receive_v1', app_id: 'cli_e2e_test' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_alice' } },
        message: {
          message_id: 'om_grp_seed_a',
          chat_id: 'oc_grp_hijack',
          chat_type: 'group',
          message_type: 'merge_forward',
          content: 'Merged and Forwarded Message',
        },
      },
    });
    // User B replies to User A's merge_forward -> MUST NOT steal Alice's held seed
    await wsDispatcher.invoke({
      schema: '2.0',
      header: { event_type: 'im.message.receive_v1', app_id: 'cli_e2e_test' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_bob' } },
        message: {
          message_id: 'om_grp_bob_interject',
          root_id: 'om_grp_seed_a',
          parent_id: 'om_grp_seed_a',
          chat_id: 'oc_grp_hijack',
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: '路人插话一句' }),
        },
      },
    });
    // User A sends her own follow-up -> pairs with her held seed!
    await wsDispatcher.invoke({
      schema: '2.0',
      header: { event_type: 'im.message.receive_v1', app_id: 'cli_e2e_test' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_alice' } },
        message: {
          message_id: 'om_grp_alice_followup',
          root_id: 'om_grp_seed_a',
          parent_id: 'om_grp_seed_a',
          chat_id: 'oc_grp_hijack',
          chat_type: 'group',
          message_type: 'text',
          mentions: [{ key: '@_user_1', name: '短的 Bot', id: { open_id: 'ou_bot_e2e' } }],
          content: JSON.stringify({ text: '@_user_1 帮我分析下' }),
        },
      },
    });

    const rows = await waitFor(async () => {
      const list = await h.db.prisma.message.findMany({ where: { channelId: h.channel.id } });
      const hasBob = list.some(
        (r) =>
          (r.adapterMeta as { bridge?: { externalMessageId?: string } } | null)?.bridge
            ?.externalMessageId === 'om_grp_bob_interject',
      );
      const hasAlice = list.some(
        (r) =>
          (r.adapterMeta as { bridge?: { externalMessageId?: string } } | null)?.bridge
            ?.externalMessageId === 'om_grp_alice_followup',
      );
      return hasBob && hasAlice ? list : null;
    });

    const bobMsg = rows.find(
      (r) =>
        (r.adapterMeta as { bridge?: { externalMessageId?: string } } | null)?.bridge
          ?.externalMessageId === 'om_grp_bob_interject',
    );
    const aliceMsg = rows.find(
      (r) =>
        (r.adapterMeta as { bridge?: { externalMessageId?: string } } | null)?.bridge
          ?.externalMessageId === 'om_grp_alice_followup',
    );
    expect(bobMsg?.content).not.toContain('<forwarded_context>');
    expect(aliceMsg?.content).toContain('<forwarded_context>');
    expect(aliceMsg?.content).toContain('核心报错日志');
    expect(aliceMsg?.content).toContain('<user_request>\n帮我分析下\n</user_request>');
  });

  it('counter-example 2: merge_forward detail 403/500 & resource failure degrades to [合并转发消息] without leaking English literal or breaking permission diagnostics', async () => {
    const h = await createRealHarness({
      historyPermissionDenied: true,
      forwardFollowupWaitMs: 0,
      customFetch: (url) => {
        if (url.includes('/open-apis/im/v1/messages/om_mf_denied_403?')) {
          return new Response(
            JSON.stringify({ code: 99991672, msg: 'Access denied' }),
            { status: 403, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/open-apis/im/v1/messages/om_mf_err_500?')) {
          return new Response(
            JSON.stringify({ code: 2200, msg: 'internal server error' }),
            { status: 500, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/open-apis/im/v1/messages/om_mf_res_fail?')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                items: [
                  {
                    message_id: 'om_mf_res_fail',
                    msg_type: 'merge_forward',
                    body: { content: 'Merged and Forwarded Message' },
                    sender: { id: 'ou_denied_grp', sender_type: 'user', sender_name: '测试员' },
                  },
                  {
                    message_id: 'om_mf_res_child',
                    upper_message_id: 'om_mf_res_fail',
                    msg_type: 'image',
                    body: { content: JSON.stringify({ image_key: 'img_broken_dl' }) },
                    sender: { id: 'ou_denied_grp', sender_type: 'user', sender_name: '测试员' },
                  },
                ],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/resources/')) {
          return new Response(JSON.stringify({ code: 500, msg: 'resource fail' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return null;
      },
    });
    cleanups.push(h.cleanup);

    const wsDispatcher = await h.startWs();
    for (const mid of ['om_mf_denied_403', 'om_mf_err_500', 'om_mf_res_fail']) {
      await wsDispatcher.invoke({
        schema: '2.0',
        header: { event_type: 'im.message.receive_v1', app_id: 'cli_e2e_test' },
        event: {
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_denied_grp' } },
          message: {
            message_id: mid,
            chat_id: 'oc_grp_denied_mf',
            chat_type: 'group',
            message_type: 'merge_forward',
            content: 'Merged and Forwarded Message',
          },
        },
      });
    }

    const stored = await waitFor(async () => {
      const list = await h.db.prisma.message.findMany({ where: { channelId: h.channel.id } });
      const byExt = (id: string) =>
        list.find(
          (r) =>
            (r.adapterMeta as { bridge?: { externalMessageId?: string } } | null)?.bridge
              ?.externalMessageId === id,
        );
      const m403 = byExt('om_mf_denied_403');
      const m500 = byExt('om_mf_err_500');
      const mRes = byExt('om_mf_res_fail');
      return m403 && m500 && mRes ? { m403, m500, mRes } : null;
    });
    expect(stored.m403.content).toContain('[合并转发消息]');
    expect(stored.m403.content).not.toContain('Merged and Forwarded Message');
    expect(stored.m500.content).toContain('[合并转发消息]');
    expect(stored.m500.content).not.toContain('Merged and Forwarded Message');
    expect(stored.mRes.content).toContain('<msg from="A">[图片]</msg>');
    expect(stored.mRes.content).not.toContain('Merged and Forwarded Message');
    expect(stored.mRes.attachments).toBeNull();
    expect(h.calls.some((c) => c.url.includes('/messages/om_mf_res_fail/resources/img_broken_dl'))).toBe(true);

    // Both WS testAndReconnect and dispatcher testInstallation still surface history permission warning
    const wsDiag = await h.wsManager.testAndReconnect(h.installation.id, { waitTimeoutMs: 500 });
    expect(wsDiag.checks.some((c) => c.name === 'Feishu Permission Diagnostics' && c.detail.includes('im:message.group_msg'))).toBe(true);
    const dispDiag = await h.dispatcher.testInstallation(h.installation);
    expect(dispDiag.checks.some((c) => c.name === 'Feishu Permission Diagnostics' && c.detail.includes('im:message.group_msg'))).toBe(true);
  });

  it('counter-example 3: ordinary message containing <p>hello</p> stays intact while pure <p> with <br/> unwraps cleanly', async () => {
    const h = await createRealHarness({ forwardFollowupWaitMs: 0 });
    cleanups.push(h.cleanup);

    const wsDispatcher = await h.startWs();
    await wsDispatcher.invoke({
      schema: '2.0',
      header: { event_type: 'im.message.receive_v1', app_id: 'cli_e2e_test' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_html_u' } },
        message: {
          message_id: 'om_html_normal',
          chat_id: 'oc_dm_html',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: '请在 HTML 中写 <p>hello</p> 标签' }),
        },
      },
    });
    await wsDispatcher.invoke({
      schema: '2.0',
      header: { event_type: 'im.message.receive_v1', app_id: 'cli_e2e_test' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_html_u' } },
        message: {
          message_id: 'om_html_wrapped',
          chat_id: 'oc_dm_html',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: '<p>第一行<br/>第二行</p>' }),
        },
      },
    });

    const rows = await waitFor(async () => {
      const list = await h.db.prisma.message.findMany({ where: { channelId: h.channel.id } });
      const a = list.find(
        (r) => (r.adapterMeta as { bridge?: { externalMessageId?: string } } | null)?.bridge?.externalMessageId === 'om_html_normal',
      );
      const b = list.find(
        (r) => (r.adapterMeta as { bridge?: { externalMessageId?: string } } | null)?.bridge?.externalMessageId === 'om_html_wrapped',
      );
      return a && b ? { a, b } : null;
    });

    expect(rows.a.content).toContain('请在 HTML 中写 <p>hello</p> 标签');
    expect(rows.b.content).toContain('第一行\n第二行');
    expect(rows.b.content).not.toContain('<p>');
    expect(rows.b.content).not.toContain('<br');
  });

  it('counter-example 4: after grace window expires, merge_forward expands and saves independently, and delayed parent_id reply reuses thread without duplicating storage', async () => {
    const h = await createRealHarness({
      forwardFollowupWaitMs: 40,
      customFetch: (url) => {
        if (url.includes('/open-apis/im/v1/messages/om_mf_expired_1?')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                items: [
                  {
                    message_id: 'om_mf_expired_1',
                    msg_type: 'merge_forward',
                    body: { content: 'Merged and Forwarded Message' },
                    sender: { id: 'ou_late_u', sender_type: 'user', sender_name: '晚到用户' },
                  },
                  {
                    message_id: 'om_mf_exp_child_1',
                    upper_message_id: 'om_mf_expired_1',
                    msg_type: 'post',
                    body: {
                      content: JSON.stringify({
                        zh_cn: {
                          content: [
                            [
                              { tag: 'img', image_key: 'img_expired_shot' },
                              { tag: 'text', text: '延迟场景截图说明' },
                            ],
                          ],
                        },
                      }),
                    },
                    sender: { id: 'ou_late_u', sender_type: 'user', sender_name: '晚到用户' },
                  },
                ],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/open-apis/im/v1/messages/om_mf_expired_1/resources/img_expired_shot?type=image')) {
          return new Response(new Uint8Array(PNG_1X1), {
            status: 200,
            headers: { 'content-type': 'image/png', 'content-length': String(PNG_1X1.length) },
          });
        }
        return null;
      },
    });
    cleanups.push(h.cleanup);

    const wsDispatcher = await h.startWs();

    // 1) Send merge_forward and let grace window (40ms) expire
    await wsDispatcher.invoke({
      schema: '2.0',
      header: { event_type: 'im.message.receive_v1', app_id: 'cli_e2e_test' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_late_u' } },
        message: {
          message_id: 'om_mf_expired_1',
          chat_id: 'oc_dm_expired',
          chat_type: 'p2p',
          message_type: 'merge_forward',
          content: 'Merged and Forwarded Message',
        },
      },
    });

    const mfRow = await waitFor(async () => {
      const list = await h.db.prisma.message.findMany({ where: { channelId: h.channel.id } });
      return list.find(
        (r) =>
          (r.adapterMeta as { bridge?: { externalMessageId?: string } } | null)?.bridge
            ?.externalMessageId === 'om_mf_expired_1',
      );
    });
    expect(mfRow.content).toContain('<forwarded_messages>');
    expect(mfRow.content).toContain('[图片] 延迟场景截图说明');
    expect((mfRow.attachments as unknown[])?.length).toBe(1);

    // 2) Delayed reply quoting om_mf_expired_1 arrives well after grace window
    await wsDispatcher.invoke({
      schema: '2.0',
      header: { event_type: 'im.message.receive_v1', app_id: 'cli_e2e_test' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_late_u' } },
        message: {
          message_id: 'om_delayed_reply_2',
          root_id: 'om_mf_expired_1',
          parent_id: 'om_mf_expired_1',
          chat_id: 'oc_dm_expired',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: '补问一句，这个截图有回归用例吗？' }),
        },
      },
    });

    const replyRow = await waitFor(async () => {
      const list = await h.db.prisma.message.findMany({ where: { channelId: h.channel.id } });
      return list.find(
        (r) =>
          (r.adapterMeta as { bridge?: { externalMessageId?: string } } | null)?.bridge
            ?.externalMessageId === 'om_delayed_reply_2',
      );
    });

    // Strictly 1 DB row for om_mf_expired_1 (not duplicated on backfill!), same thread reused, attachment message linked
    const finalMsgs = await h.db.prisma.message.findMany({ where: { channelId: h.channel.id } });
    const mfRows = finalMsgs.filter(
      (r) =>
        (r.adapterMeta as { bridge?: { externalMessageId?: string } } | null)?.bridge
          ?.externalMessageId === 'om_mf_expired_1',
    );
    expect(mfRows).toHaveLength(1);
    expect(replyRow.threadId).toBe(mfRow.threadId);
    expect(
      (replyRow.adapterMeta as { bridge?: { contextAttachmentMessageIds?: string[] } } | null)
        ?.bridge?.contextAttachmentMessageIds,
    ).toContain(mfRow.id);
  });
});
