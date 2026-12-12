import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AUTH_DDL } from '@bubai/auth';
import { openChatDatabase } from '@bubai/db';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MessageUpdatedEvent, TurnReactionChangedEvent } from '../../common/events/domain-events.js';
import { EventNames } from '../../common/events/event-names.js';
import { LocalUploadStorage } from '../../storage/local-upload.storage.js';
import { RangeParserService } from '../../storage/range-parser.service.js';
import { UploadPathService } from '../../storage/upload-path.service.js';
import { TurnReactionsService } from '../agents/services/turn-reactions.service.js';
import { MessageMapper } from '../messages/mappers/message.mapper.js';
import { PrismaMessageRepository } from '../messages/repositories/prisma-message.repository.js';
import { FeishuBridgeAdapter } from './feishu-bridge.adapter.js';
import { FeishuContextService } from './feishu-context.service.js';
import { FeishuMediaService } from './feishu-media.service.js';
import { FeishuReactionsService } from './feishu-reactions.service.js';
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
    uploadDir,
    workshopVaultMasterKey: 'pglite-integration-master-key-32-chars',
    workshopVaultKeyVersion: 1,
    workshopAllowPrivateWebhooks: false,
    authRequired: false,
    turnReactionEnv: {},
  }) as never;

async function createRealHarness(opts?: {
  reactionPermissionDenied?: boolean;
  imageUploadFails?: boolean;
  historyPermissionDenied?: boolean;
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
  const messageMapper = new MessageMapper(new PrismaMessageRepository(db.prisma));
  const turnReactions = new TurnReactionsService(db.prisma, cfg, messageMapper, events);
  const vault = new SecretVaultService(db.prisma, cfg);
  const mediaService = new FeishuMediaService();
  const reactionsService = new FeishuReactionsService();
  const contextService = new FeishuContextService(mediaService);
  const feishuAdapter = new FeishuBridgeAdapter(vault, contextService, mediaService, reactionsService);
  const bridgeService = new WorkshopBridgeService(db.prisma, events);
  const dispatcher = new ImBridgeDispatcherService(
    db.prisma,
    bridgeService,
    feishuAdapter,
    reactionsService,
    storage,
  );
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
    storage,
    uploadPath,
    turnReactions,
    feishuAdapter,
    dispatcher,
    workshopService,
    channel,
    installation,
    calls,
    cleanup: async () => {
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
});
