import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AUTH_DDL } from '@bubai/auth';
import { openChatDatabase } from '@bubai/db';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BotAuthResult } from '../../auth/auth.service.js';
import { WorkspaceAccessPolicy } from '../../auth/workspace-access.policy.js';
import type { MessageCreatedEvent, MessageUpdatedEvent } from '../../common/events/domain-events.js';
import { EventNames } from '../../common/events/event-names.js';
import { AttachmentUrlPolicy } from '../../common/security/attachment-url.policy.js';
import { LocalUploadStorage } from '../../storage/local-upload.storage.js';
import { MediaProbeService } from '../../storage/media-probe.service.js';
import { RangeParserService } from '../../storage/range-parser.service.js';
import { UploadPathService } from '../../storage/upload-path.service.js';
import { AgentMentionPolicy } from '../agents/policies/agent-mention.policy.js';
import { AgentScheduleSettlementService } from '../agents/services/agent-schedule-settlement.service.js';
import { TurnSettlementService } from '../agents/services/turn-settlement.service.js';
import { TurnStateService, type ActiveWorkingTurnRecord } from '../agents/services/turn-state.service.js';
import { BotImController } from '../bot-api/bot-im.controller.js';
import { ChannelAccessPolicy } from '../channels/policies/channel-access.policy.js';
import { MessageMapper } from '../messages/mappers/message.mapper.js';
import { PrismaMessageRepository } from '../messages/repositories/prisma-message.repository.js';
import { UploadsService } from '../uploads/services/uploads.service.js';
import { FeishuBridgeAdapter } from './feishu-bridge.adapter.js';
import { FeishuContextService } from './feishu-context.service.js';
import { FeishuMediaService } from './feishu-media.service.js';
import { FeishuReactionsService } from './feishu-reactions.service.js';
import { ImBridgeAdapterRegistry } from './im-bridge-adapter-registry.service.js';
import { ImBridgeDispatcherService } from './im-bridge-dispatcher.service.js';
import { ImBridgeProactiveService } from './im-bridge-proactive.service.js';
import { SecretVaultService } from './secret-vault.service.js';
import { WorkshopBridgeService } from './workshop-bridge.service.js';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function makeMinimalMp4(durationMs: number): Buffer {
  const ftyp = Buffer.alloc(16);
  ftyp.writeUInt32BE(16, 0);
  ftyp.write('ftyp', 4, 'ascii');
  ftyp.write('isom', 8, 'ascii');
  ftyp.writeUInt32BE(512, 12);

  const mvhd = Buffer.alloc(32);
  mvhd.writeUInt32BE(32, 0);
  mvhd.write('mvhd', 4, 'ascii');
  mvhd[8] = 0;
  mvhd.writeUInt32BE(1000, 20);
  mvhd.writeUInt32BE(durationMs, 24);

  const moov = Buffer.alloc(8 + mvhd.length);
  moov.writeUInt32BE(moov.length, 0);
  moov.write('moov', 4, 'ascii');
  mvhd.copy(moov, 8);

  return Buffer.concat([ftyp, moov]);
}

interface UploadRecord {
  kind: 'image' | 'file';
  fileType?: string;
  fileName?: string;
  duration?: string;
}

interface SentMessageRecord {
  url: string;
  receiveId?: string;
  msgType: string;
  content: Record<string, unknown>;
  uuid?: string;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.().catch(() => undefined);
  }
});

async function createProactiveHarness(opts?: { authRequired?: boolean }) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bubai-im-proactive-'));
  const uploadDir = path.join(tmpDir, 'uploads');
  const db = await openChatDatabase({
    dataDir: path.join(tmpDir, 'pglite'),
    databaseUrl: '',
    beforeDdl: AUTH_DDL,
  });
  cleanups.push(async () => {
    await db.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const cfg = {
    nodeEnv: 'test',
    isProduction: false,
    trustedAttachmentOrigins: [],
    uploadDir,
    workshopVaultMasterKey: 'pglite-proactive-push-master-key-32',
    workshopVaultKeyVersion: 1,
    workshopAllowPrivateWebhooks: false,
    authRequired: opts?.authRequired ?? true,
    maxAgentMentionHopsRaw: '5',
  } as never;

  const events = new EventEmitter2();
  const storage = new LocalUploadStorage(cfg, new RangeParserService());
  const uploadsService = new UploadsService(
    db.prisma,
    storage,
    new UploadPathService(),
    new MediaProbeService(),
    cfg,
    {} as never,
    {} as never,
    {} as never,
  );
  const workspaceAccess = new WorkspaceAccessPolicy(db.prisma, cfg);
  const channelAccess = new ChannelAccessPolicy(db.prisma, cfg, workspaceAccess);
  const attachmentUrlPolicy = new AttachmentUrlPolicy(cfg);
  const messageMapper = new MessageMapper(new PrismaMessageRepository(db.prisma));
  const broadcast = {
    broadcastChannel: vi.fn(async () => undefined),
    invalidateChannelMembers: vi.fn(),
  } as never;
  const turnReactions = {
    settleTurnReaction: vi.fn(async () => undefined),
  } as never;
  const turnState = new TurnStateService(db.prisma, broadcast, messageMapper, turnReactions);
  const scheduleSettlement = new AgentScheduleSettlementService(db.prisma, broadcast);
  const turnSettlement = new TurnSettlementService(
    db.prisma,
    events,
    broadcast,
    channelAccess,
    messageMapper,
    turnReactions,
    turnState,
    new AgentMentionPolicy(cfg),
    { removeTurnPermissions: vi.fn(async () => undefined) } as never,
    scheduleSettlement,
  );

  const vault = new SecretVaultService(db.prisma, cfg);
  const mediaService = new FeishuMediaService();
  const reactionsService = new FeishuReactionsService();
  const feishuAdapter = new FeishuBridgeAdapter(
    vault,
    new FeishuContextService(mediaService),
    mediaService,
    reactionsService,
    undefined,
    db.prisma,
  );
  const registry = new ImBridgeAdapterRegistry(feishuAdapter);
  const proactiveService = new ImBridgeProactiveService(
    db.prisma,
    registry,
    cfg,
    channelAccess,
    attachmentUrlPolicy,
    storage,
  );
  const bridgeService = new WorkshopBridgeService(
    db.prisma,
    events,
    messageMapper,
    uploadsService,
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
    storage,
    registry,
    proactiveService,
  );
  const controller = new BotImController(proactiveService);

  const pendingEventWork: Array<Promise<unknown>> = [];
  const emittedCreatedEvents: MessageCreatedEvent[] = [];
  events.on(EventNames.MessageCreated, (evt: MessageCreatedEvent) => {
    emittedCreatedEvents.push(evt);
    pendingEventWork.push(dispatcher.onMessageCreated(evt));
  });
  events.on(EventNames.MessageUpdated, (evt: MessageUpdatedEvent) => {
    pendingEventWork.push(dispatcher.onMessageUpdated(evt));
  });

  const flushEvents = async () => {
    while (pendingEventWork.length > 0) {
      const batch = pendingEventWork.splice(0, pendingEventWork.length);
      await Promise.all(batch);
    }
  };

  const uploads: UploadRecord[] = [];
  const sentMessages: SentMessageRecord[] = [];
  let seq = 0;

  feishuAdapter.setFetchForTest((async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/auth/v3/tenant_access_token/internal')) {
      return new Response(
        JSON.stringify({ code: 0, tenant_access_token: 'tok-proactive', expire: 7200 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.endsWith('/open-apis/im/v1/images')) {
      const form = init?.body as FormData;
      const file = form.get('image') as File;
      uploads.push({ kind: 'image', fileName: file?.name });
      seq += 1;
      return new Response(JSON.stringify({ code: 0, data: { image_key: `img_pro_${seq}` } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.endsWith('/open-apis/im/v1/files')) {
      const form = init?.body as FormData;
      const fileType = String(form.get('file_type') ?? '');
      const fileName = String(form.get('file_name') ?? '');
      const duration = form.get('duration') ? String(form.get('duration')) : undefined;
      uploads.push({ kind: 'file', fileType, fileName, duration });
      seq += 1;
      return new Response(
        JSON.stringify({ code: 0, data: { file_key: `file_pro_${fileType}_${seq}` } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('/open-apis/im/v1/messages')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        receive_id?: string;
        msg_type: string;
        content: string;
        uuid?: string;
      };
      sentMessages.push({
        url,
        receiveId: body.receive_id,
        msgType: body.msg_type,
        content: JSON.parse(body.content || '{}') as Record<string, unknown>,
        uuid: body.uuid,
      });
      seq += 1;
      return new Response(JSON.stringify({ code: 0, data: { message_id: `om_pro_${seq}` } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ code: 0, data: {} }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch);

  const now = new Date();
  await db.prisma.organization.createMany({
    data: [
      { id: 'org-a', name: 'Org A', slug: 'org-a', createdAt: now },
      { id: 'org-b', name: 'Org B', slug: 'org-b', createdAt: now },
    ],
  });
  await db.prisma.user.createMany({
    data: [
      { id: 'u-owner-a', name: 'OwnerA', email: 'ownera@proactive.local', kind: 'HUMAN' },
      { id: 'u-owner-b', name: 'OwnerB', email: 'ownerb@proactive.local', kind: 'HUMAN' },
    ],
  });
  await db.prisma.agentProfile.createMany({
    data: [
      { agentId: 'bot-a', organizationId: 'org-a', defaultName: 'Bot A', adapterType: 'gateway' },
      { agentId: 'bot-b', organizationId: 'org-a', defaultName: 'Bot B', adapterType: 'gateway' },
      {
        agentId: 'bot-archived',
        organizationId: 'org-a',
        defaultName: 'Archived Bot',
        adapterType: 'gateway',
        archived: true,
      },
      { agentId: 'bot-org-b', organizationId: 'org-b', defaultName: 'Bot OrgB', adapterType: 'gateway' },
    ],
  });

  const createInstallation = async (params?: {
    orgId?: string;
    botId?: string;
    name?: string;
    enabled?: boolean;
    config?: Record<string, unknown>;
  }) => {
    const inst = await db.prisma.workshopInstallation.create({
      data: {
        organizationId: params?.orgId ?? 'org-a',
        pluginId: 'bub.feishu-bridge',
        version: '1.0.0',
        kind: 'remote-bot',
        name: params?.name ?? 'Feishu Bridge A',
        enabled: params?.enabled ?? true,
        botId: params?.botId ?? 'bot-a',
        transportMode: 'feishu_ws',
        configJson: JSON.stringify({
          appId: 'cli_proactive_app',
          domain: 'feishu',
          reactionsEnabled: false,
          ...(params?.config ?? {}),
        }),
        createdBy: params?.orgId === 'org-b' ? 'u-owner-b' : 'u-owner-a',
      },
    });
    await vault.putSecret({
      organizationId: inst.organizationId,
      installationId: inst.id,
      secretKey: 'appSecret',
      plaintext: 'sec-proactive',
    });
    return inst;
  };

  const createIsolatedBinding = async (params: {
    installationId: string;
    orgId?: string;
    externalChatId: string;
    externalChatName?: string;
    botId?: string | null;
    enabled?: boolean;
    syncMode?: 'isolated_bridge' | 'target_channel';
    channelId?: string;
    policyJson?: string;
  }) => {
    const orgId = params.orgId ?? 'org-a';
    const syncMode = params.syncMode ?? 'isolated_bridge';
    const channel = params.channelId
      ? await db.prisma.channel.findUniqueOrThrow({ where: { id: params.channelId } })
      : await db.prisma.channel.create({
          data: {
            name: `[bridge:feishu] ${params.installationId.slice(0, 8)}:${params.externalChatId}`,
            organizationId: orgId,
            visibility: 'private',
            kind: syncMode === 'isolated_bridge' ? 'bridge' : 'channel',
            createdByUserId: orgId === 'org-b' ? 'u-owner-b' : 'u-owner-a',
          },
        });
    const binding = await db.prisma.externalChannelBinding.create({
      data: {
        organizationId: orgId,
        installationId: params.installationId,
        platform: 'feishu',
        externalChatId: params.externalChatId,
        externalChatName: params.externalChatName ?? null,
        chatType: 'group',
        bubChannelId: channel.id,
        botId: params.botId ?? null,
        syncMode,
        enabled: params.enabled ?? true,
        policyJson: params.policyJson ?? '{}',
      },
    });
    const effectiveBot = params.botId ?? 'bot-a';
    await db.prisma.channelMember.create({
      data: { channelId: channel.id, agentId: effectiveBot, autoReply: false },
    }).catch(() => undefined);
    return { channel, binding };
  };

  return {
    db,
    events,
    emittedCreatedEvents,
    flushEvents,
    uploadsService,
    messageMapper,
    turnSettlement,
    feishuAdapter,
    proactiveService,
    dispatcher,
    controller,
    uploads,
    sentMessages,
    createInstallation,
    createIsolatedBinding,
  };
}

describe('IM Bridge Phase 1: controlled proactive push (real PGlite + EventEmitter2 + LocalUploadStorage)', () => {
  it('positive 1: non-silent scheduled turn in kind=bridge channel auto-pushes card + MP4 + PNG to Feishu chat_id, writes back externalMessageId, deduplicates replay, and supports attachment-only scheduled turns', async () => {
    const h = await createProactiveHarness();
    const inst = await h.createInstallation({ botId: 'bot-a' });
    const { channel: bridgeCh, binding } = await h.createIsolatedBinding({
      installationId: inst.id,
      externalChatId: 'oc_sched_daily',
      externalChatName: '每日视频日报群',
    });

    const mp4Buf = makeMinimalMp4(7_500);
    const mp4Att = await h.uploadsService.storeServerUpload({
      file: { originalname: 'daily-demo.mp4', mimetype: 'video/mp4', size: mp4Buf.length, buffer: mp4Buf },
      channelId: bridgeCh.id,
      organizationId: 'org-a',
      privateChannelId: bridgeCh.id,
      uploadedByUserId: null,
    });
    const pngAtt = await h.uploadsService.storeServerUpload({
      file: { originalname: 'summary.png', mimetype: 'image/png', size: PNG_1X1.length, buffer: PNG_1X1 },
      channelId: bridgeCh.id,
      organizationId: 'org-a',
      privateChannelId: bridgeCh.id,
      uploadedByUserId: null,
    });

    const turnId = randomUUID();
    const schedule = await h.db.prisma.agentSchedule.create({
      data: {
        organizationId: 'org-a',
        channelId: bridgeCh.id,
        botId: 'bot-a',
        prompt: '生成每日视频简报',
        scheduleKind: 'interval',
        intervalSec: 3600,
        silent: false,
        enabled: true,
        lastTurnId: turnId,
      },
    });
    await h.db.prisma.agentScheduleRun.create({
      data: { scheduleId: schedule.id, turnId, status: 'running' },
    });
    await h.db.prisma.asyncAgentTurn.create({
      data: { id: turnId, channelId: bridgeCh.id, context: {}, settledSilently: false },
    });

    const activeTurn: ActiveWorkingTurnRecord = {
      turnId,
      channelId: bridgeCh.id,
      threadId: null,
      agentRequestId: null,
      botId: 'bot-a',
      botName: 'Bot A',
      startedAt: Date.now() - 1000,
      phase: 'working',
      initialAdapterMeta: null,
      nextHop: 0,
      silent: false,
    };

    const settled = await h.turnSettlement.completeActiveWorkingTurn(activeTurn, {
      content: '每日视频日报已就绪，请查收。',
      status: 'completed',
      attachments: [mp4Att, pngAtt],
    });
    expect(settled.settled).toBe(true);
    await h.flushEvents();

    // Verify Feishu received interactive card + MP4 media + PNG image directly via chat_id (never /reply)
    expect(h.sentMessages).toHaveLength(3);
    for (const msg of h.sentMessages) {
      expect(msg.url).toContain('/open-apis/im/v1/messages?receive_id_type=chat_id');
      expect(msg.url).not.toContain('/reply');
      expect(msg.receiveId).toBe('oc_sched_daily');
    }
    expect(h.sentMessages[0]?.msgType).toBe('interactive');
    expect(h.sentMessages[1]?.msgType).toBe('media');
    expect(String(h.sentMessages[1]?.content.file_key)).toContain('_mp4_');
    expect(h.sentMessages[2]?.msgType).toBe('image');

    const logs = await h.db.prisma.workshopDeliveryLog.findMany({
      where: { installationId: inst.id, deliveryId: turnId },
    });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      direction: 'outbound',
      eventType: 'bridge.feishu.proactive',
      deliveryId: turnId,
      ok: true,
    });

    const persistedMsg = await h.db.prisma.message.findUniqueOrThrow({ where: { id: turnId } });
    expect((persistedMsg.adapterMeta as { bridge?: Record<string, unknown> })?.bridge).toMatchObject({
      provider: 'feishu',
      installationId: inst.id,
      externalChatId: 'oc_sched_daily',
      proactive: true,
    });
    expect(typeof (persistedMsg.adapterMeta as { bridge?: { externalMessageId?: unknown } })?.bridge?.externalMessageId).toBe('string');

    const updatedBinding = await h.db.prisma.externalChannelBinding.findUniqueOrThrow({ where: { id: binding.id } });
    expect(updatedBinding.lastActivityAt).not.toBeNull();

    // Idempotent replay: duplicate dispatch must not resend to Feishu
    const replayed = await h.dispatcher.maybeDispatchOutbound(
      bridgeCh.id,
      h.messageMapper.formatMessageRow(persistedMsg as never) as never,
    );
    expect(replayed).toBe(false);
    expect(h.sentMessages).toHaveLength(3);

    // Attachment-only scheduled turn completion (empty content + PNG) triggers MessageCreated and pushes PNG
    h.sentMessages.length = 0;
    const attOnlyTurnId = randomUUID();
    await h.db.prisma.agentScheduleRun.create({
      data: { scheduleId: schedule.id, turnId: attOnlyTurnId, status: 'running' },
    });
    await h.db.prisma.asyncAgentTurn.create({
      data: { id: attOnlyTurnId, channelId: bridgeCh.id, context: {}, settledSilently: false },
    });
    await h.turnSettlement.completeActiveWorkingTurn(
      { ...activeTurn, turnId: attOnlyTurnId },
      { content: '', status: 'completed', attachments: [pngAtt] },
    );
    await h.flushEvents();
    expect(h.sentMessages).toHaveLength(1);
    expect(h.sentMessages[0]?.msgType).toBe('image');
    expect(h.sentMessages[0]?.receiveId).toBe('oc_sched_daily');
  });

  it('positive 2: BotImController lists authorized chats, sends card + MP4 to authorized Feishu chat, replays idempotencyKey, and writes isolated_bridge audit context without duplicate outbound events', async () => {
    const h = await createProactiveHarness();
    const inst = await h.createInstallation({ botId: 'bot-a', name: 'Feishu Prod' });
    const { channel: bridgeCh, binding } = await h.createIsolatedBinding({
      installationId: inst.id,
      externalChatId: 'oc_ops_group',
      externalChatName: '研发值班群',
    });

    const internalCh = await h.db.prisma.channel.create({
      data: { name: 'internal-ops', organizationId: 'org-a', visibility: 'private', kind: 'channel' },
    });
    await h.db.prisma.channelMember.create({
      data: { channelId: internalCh.id, agentId: 'bot-a', autoReply: false },
    });

    const mp4Buf = makeMinimalMp4(4_200);
    const mp4Att = await h.uploadsService.storeServerUpload({
      file: { originalname: 'verify.mp4', mimetype: 'video/mp4', size: mp4Buf.length, buffer: mp4Buf },
      channelId: internalCh.id,
      organizationId: 'org-a',
      privateChannelId: internalCh.id,
      uploadedByUserId: null,
    });

    const botAuthA: BotAuthResult = { ok: true, method: 'bot-key', botUserId: 'bot-a' };

    const listed = await h.controller.listChats(botAuthA, undefined, 'feishu');
    expect(listed.ok).toBe(true);
    expect(listed.chats).toEqual([
      expect.objectContaining({
        id: binding.id,
        installationId: inst.id,
        installationName: 'Feishu Prod',
        platform: 'feishu',
        externalChatId: 'oc_ops_group',
        name: '研发值班群',
        chatType: 'group',
        syncMode: 'isolated_bridge',
        bubChannelId: bridgeCh.id,
      }),
    ]);

    const eventsBefore = h.emittedCreatedEvents.length;
    const sent = await h.controller.sendMessage(botAuthA, {
      chat: '  研发值班群  ',
      content: '线上验收通过，附回放视频。',
      attachments: [mp4Att],
      idempotencyKey: 'proactive-key-001',
    } as never);

    expect(sent).toMatchObject({
      ok: true,
      replayed: false,
      bindingId: binding.id,
      installationId: inst.id,
      platform: 'feishu',
      externalChatId: 'oc_ops_group',
      deliveryId: `proactive:${binding.id}:proactive-key-001`,
      sentAttachments: 1,
    });
    expect(sent.externalMessageId).toBeTruthy();
    expect(sent.messageId).toBeTruthy();

    expect(h.sentMessages).toHaveLength(2);
    expect(h.sentMessages[0]?.msgType).toBe('interactive');
    expect(h.sentMessages[0]?.receiveId).toBe('oc_ops_group');
    expect(h.sentMessages[1]?.msgType).toBe('media');
    expect(String(h.sentMessages[1]?.content.file_key)).toContain('_mp4_');

    // Audit message written to isolated_bridge channel without emitting MessageCreatedEvent
    expect(h.emittedCreatedEvents.length).toBe(eventsBefore);
    const auditMsg = await h.db.prisma.message.findUniqueOrThrow({ where: { id: sent.messageId! } });
    expect(auditMsg.channelId).toBe(bridgeCh.id);
    expect(auditMsg.senderAgentId).toBe('bot-a');
    expect((auditMsg.adapterMeta as { bridge?: Record<string, unknown> })?.bridge).toMatchObject({
      provider: 'feishu',
      installationId: inst.id,
      externalChatId: 'oc_ops_group',
      externalMessageId: sent.externalMessageId,
      proactive: true,
    });

    // Idempotent replay with same idempotencyKey sends 0 new Feishu requests
    const replayed = await h.controller.sendMessage(botAuthA, {
      chat: '研发值班群',
      content: '线上验收通过，附回放视频。',
      attachments: [mp4Att],
      idempotencyKey: 'proactive-key-001',
    } as never);
    expect(replayed).toMatchObject({
      ok: true,
      replayed: true,
      bindingId: binding.id,
      deliveryId: `proactive:${binding.id}:proactive-key-001`,
    });
    expect(h.sentMessages).toHaveLength(2);

    // Same idempotencyKey fanned out to a second group under the same installation MUST deliver cleanly
    const { binding: secondBinding } = await h.createIsolatedBinding({
      installationId: inst.id,
      externalChatId: 'oc_ops_group_2',
      externalChatName: '研发通报群二',
    });
    const fanout = await h.controller.sendMessage(botAuthA, {
      chat: '研发通报群二',
      content: '线上验收通过，附回放视频。',
      idempotencyKey: 'proactive-key-001',
    } as never);
    expect(fanout).toMatchObject({
      ok: true,
      replayed: false,
      bindingId: secondBinding.id,
      externalChatId: 'oc_ops_group_2',
      deliveryId: `proactive:${secondBinding.id}:proactive-key-001`,
    });
    expect(h.sentMessages).toHaveLength(3);
    expect(h.sentMessages[2]?.receiveId).toBe('oc_ops_group_2');
  });

  it('counterexample 1: silent schedule, failed/timeout schedule, non-scheduled auxiliary message (even with forged adapterMeta), and target_channel schedule emit 0 outbound pushes', async () => {
    const h = await createProactiveHarness();
    const inst = await h.createInstallation({ botId: 'bot-a' });
    const { channel: bridgeCh } = await h.createIsolatedBinding({
      installationId: inst.id,
      externalChatId: 'oc_ce1_bridge',
      externalChatName: 'CE1 Bridge',
    });

    // 1. silent=true schedule
    const silentSchedule = await h.db.prisma.agentSchedule.create({
      data: {
        organizationId: 'org-a', channelId: bridgeCh.id, botId: 'bot-a',
        prompt: 'silent check', scheduleKind: 'interval', intervalSec: 600, silent: true, enabled: true,
      },
    });
    const silentMsg = await h.db.prisma.message.create({
      data: {
        channelId: bridgeCh.id, senderAgentId: 'bot-a', content: 'silent output',
        card: { status: 'completed' } as never,
      },
    });
    await h.db.prisma.agentScheduleRun.create({
      data: { scheduleId: silentSchedule.id, turnId: silentMsg.id, messageId: silentMsg.id, status: 'completed' },
    });
    expect(
      await h.dispatcher.maybeDispatchOutbound(bridgeCh.id, h.messageMapper.formatMessageRow(silentMsg as never) as never),
    ).toBe(false);

    // 2. failed & timeout schedule runs
    const normalSchedule = await h.db.prisma.agentSchedule.create({
      data: {
        organizationId: 'org-a', channelId: bridgeCh.id, botId: 'bot-a',
        prompt: 'normal check', scheduleKind: 'interval', intervalSec: 600, silent: false, enabled: true,
      },
    });
    for (const status of ['failed', 'timeout'] as const) {
      const failMsg = await h.db.prisma.message.create({
        data: {
          channelId: bridgeCh.id, senderAgentId: 'bot-a', content: `run ${status}`,
          card: { status } as never,
        },
      });
      await h.db.prisma.agentScheduleRun.create({
        data: { scheduleId: normalSchedule.id, turnId: failMsg.id, messageId: failMsg.id, status: 'failed' },
      });
      expect(
        await h.dispatcher.maybeDispatchOutbound(bridgeCh.id, h.messageMapper.formatMessageRow(failMsg as never) as never),
      ).toBe(false);
    }

    // 3. non-scheduled ordinary auxiliary message with forged adapterMeta claiming scheduleId
    const auxMsg = await h.db.prisma.message.create({
      data: {
        channelId: bridgeCh.id,
        senderAgentId: 'bot-a',
        content: 'forged scheduled auxiliary message',
        adapterMeta: { messageKind: 'auxiliary', scheduleId: normalSchedule.id, scheduled: true } as never,
      },
    });
    expect(
      await h.dispatcher.maybeDispatchOutbound(bridgeCh.id, h.messageMapper.formatMessageRow(auxMsg as never) as never),
    ).toBe(false);

    // 4. target_channel schedule (non-bridge channel)
    const targetCh = await h.db.prisma.channel.create({
      data: { name: 'team-general', organizationId: 'org-a', visibility: 'public', kind: 'channel' },
    });
    await h.createIsolatedBinding({
      installationId: inst.id,
      externalChatId: 'oc_ce1_target',
      externalChatName: 'Target Sync Group',
      syncMode: 'target_channel',
      channelId: targetCh.id,
    });
    const targetSchedule = await h.db.prisma.agentSchedule.create({
      data: {
        organizationId: 'org-a', channelId: targetCh.id, botId: 'bot-a',
        prompt: 'target channel report', scheduleKind: 'interval', intervalSec: 600, silent: false, enabled: true,
      },
    });
    const targetMsg = await h.db.prisma.message.create({
      data: {
        channelId: targetCh.id, senderAgentId: 'bot-a', content: 'target schedule done',
        card: { status: 'completed' } as never,
      },
    });
    await h.db.prisma.agentScheduleRun.create({
      data: { scheduleId: targetSchedule.id, turnId: targetMsg.id, messageId: targetMsg.id, status: 'completed' },
    });
    expect(
      await h.dispatcher.maybeDispatchOutbound(targetCh.id, h.messageMapper.formatMessageRow(targetMsg as never) as never),
    ).toBe(false);

    expect(h.sentMessages).toHaveLength(0);
  });

  it('counterexample 2: disabled binding, disabled installation, and doc_comment:* binding are hidden from chats, return 404 on send, and never auto-dispatch', async () => {
    const h = await createProactiveHarness();
    const enabledInst = await h.createInstallation({ botId: 'bot-a', enabled: true, name: 'Enabled Inst' });
    const disabledInst = await h.createInstallation({ botId: 'bot-a', enabled: false, name: 'Disabled Inst' });

    const { channel: disabledBindCh, binding: disabledBind } = await h.createIsolatedBinding({
      installationId: enabledInst.id,
      externalChatId: 'oc_disabled_chat',
      externalChatName: '禁用群',
      enabled: false,
    });
    const { channel: disabledInstCh, binding: disabledInstBind } = await h.createIsolatedBinding({
      installationId: disabledInst.id,
      externalChatId: 'oc_disabled_inst_chat',
      externalChatName: '禁用安装群',
      enabled: true,
    });
    const { channel: docCh, binding: docBind } = await h.createIsolatedBinding({
      installationId: enabledInst.id,
      externalChatId: 'doc_comment:docx:doxcnTestDoc123',
      externalChatName: '需求文档评论',
      enabled: true,
    });

    expect(h.feishuAdapter.supportsProactiveChat('doc_comment:docx:doxcnTestDoc123')).toBe(false);
    expect(h.feishuAdapter.supportsProactiveChat('oc_normal_chat')).toBe(true);

    const botAuthA: BotAuthResult = { ok: true, method: 'bot-key', botUserId: 'bot-a' };
    const listed = await h.controller.listChats(botAuthA);
    expect(listed.chats).toEqual([]);

    for (const target of [disabledBind.id, disabledBind.externalChatId, disabledInstBind.id, docBind.id, docBind.externalChatId]) {
      await expect(
        h.controller.sendMessage(botAuthA, { chat: target, content: 'should not send' } as never),
      ).rejects.toThrow(NotFoundException);
    }

    // Scheduled runs on all 3 channels must also be blocked (0 outbound)
    for (const ch of [disabledBindCh, disabledInstCh, docCh]) {
      const sched = await h.db.prisma.agentSchedule.create({
        data: {
          organizationId: 'org-a', channelId: ch.id, botId: 'bot-a',
          prompt: 'ping', scheduleKind: 'interval', intervalSec: 600, silent: false, enabled: true,
        },
      });
      const msg = await h.db.prisma.message.create({
        data: { channelId: ch.id, senderAgentId: 'bot-a', content: 'scheduled ping', card: { status: 'completed' } as never },
      });
      await h.db.prisma.agentScheduleRun.create({
        data: { scheduleId: sched.id, turnId: msg.id, messageId: msg.id, status: 'completed' },
      });
      expect(
        await h.dispatcher.maybeDispatchOutbound(ch.id, h.messageMapper.formatMessageRow(msg as never) as never),
      ).toBe(false);
    }

    expect(h.sentMessages).toHaveLength(0);
  });

  it('counterexample 3: blocks cross-bot key mismatch, archived bot, binding.botId override, cross-org or unauthorized private-channel attachments, and ambiguous duplicate chat names', async () => {
    const h = await createProactiveHarness();
    const instA = await h.createInstallation({ orgId: 'org-a', botId: 'bot-a', name: 'OrgA Inst' });

    // Binding explicitly overridden to bot-b (bot-a must NOT see or send to it)
    const { binding: botBBinding } = await h.createIsolatedBinding({
      installationId: instA.id,
      externalChatId: 'oc_owned_by_bot_b',
      externalChatName: 'BotB 专属群',
      botId: 'bot-b',
    });

    // Two authorized bindings for bot-a with the exact same externalChatName -> ambiguous 400
    const { binding: dup1 } = await h.createIsolatedBinding({
      installationId: instA.id,
      externalChatId: 'oc_dup_1',
      externalChatName: '重名发布群',
    });
    const { binding: dup2 } = await h.createIsolatedBinding({
      installationId: instA.id,
      externalChatId: 'oc_dup_2',
      externalChatName: '重名发布群',
    });

    const botAuthA: BotAuthResult = { ok: true, method: 'bot-key', botUserId: 'bot-a' };
    const botAuthArchived: BotAuthResult = { ok: true, method: 'bot-key', botUserId: 'bot-archived' };

    // 1. bot-key mismatch -> 403
    await expect(h.controller.listChats(botAuthA, 'bot-b')).rejects.toThrow(ForbiddenException);
    await expect(
      h.controller.sendMessage(botAuthA, { botId: 'bot-b', chat: botBBinding.id, content: 'hijack' } as never),
    ).rejects.toThrow(ForbiddenException);

    // 2. archived bot -> 403
    await expect(h.controller.listChats(botAuthArchived)).rejects.toThrow(ForbiddenException);
    await expect(
      h.controller.sendMessage(botAuthArchived, { chat: dup1.id, content: 'archived' } as never),
    ).rejects.toThrow(ForbiddenException);

    // 3. binding.botId override to bot-b -> hidden from bot-a, 404 on send
    const listA = await h.controller.listChats(botAuthA);
    expect(listA.chats.map((c) => c.externalChatId).sort()).toEqual(['oc_dup_1', 'oc_dup_2']);
    await expect(
      h.controller.sendMessage(botAuthA, { chat: botBBinding.id, content: 'cross-bot' } as never),
    ).rejects.toThrow(NotFoundException);

    // 4. Cross-org attachment upload -> 403
    const crossOrgAtt = await h.uploadsService.storeServerUpload({
      file: { originalname: 'orgb.png', mimetype: 'image/png', size: PNG_1X1.length, buffer: PNG_1X1 },
      channelId: null,
      organizationId: 'org-b',
      privateChannelId: null,
      uploadedByUserId: null,
    });
    await expect(
      h.controller.sendMessage(botAuthA, {
        bindingId: dup1.id,
        content: 'try cross-org leak',
        attachments: [crossOrgAtt],
      } as never),
    ).rejects.toThrow(ForbiddenException);

    // 5. Private channel attachment where bot-a is NOT a member -> 403
    const secretPrivateCh = await h.db.prisma.channel.create({
      data: { name: 'exec-private', organizationId: 'org-a', visibility: 'private', kind: 'channel' },
    });
    const privateAtt = await h.uploadsService.storeServerUpload({
      file: { originalname: 'secret.png', mimetype: 'image/png', size: PNG_1X1.length, buffer: PNG_1X1 },
      channelId: secretPrivateCh.id,
      organizationId: 'org-a',
      privateChannelId: secretPrivateCh.id,
      uploadedByUserId: null,
    });
    await expect(
      h.controller.sendMessage(botAuthA, {
        bindingId: dup1.id,
        content: 'try private channel leak',
        attachments: [privateAtt],
      } as never),
    ).rejects.toThrow(ForbiddenException);

    // 6. Non-existent upload record -> fail-closed 403
    await expect(
      h.controller.sendMessage(botAuthA, {
        bindingId: dup1.id,
        content: 'try ghost upload',
        attachments: [
          { id: 'ghost-1', name: 'ghost.png', mimeType: 'image/png', size: 10, url: '/api/uploads/ghost-file.png' },
        ],
      } as never),
    ).rejects.toThrow(ForbiddenException);

    // 7. Ambiguous duplicate chat name -> 400 listing both candidate externalChatId & id
    let ambiguousErr: unknown;
    try {
      await h.controller.sendMessage(botAuthA, { chat: '重名发布群', content: 'which group?' } as never);
    } catch (err) {
      ambiguousErr = err;
    }
    expect(ambiguousErr).toBeInstanceOf(BadRequestException);
    const resp = (ambiguousErr as BadRequestException).getResponse() as { message?: string; candidates?: unknown[] };
    expect(resp.message).toContain(dup1.externalChatId);
    expect(resp.message).toContain(dup2.externalChatId);
    expect(resp.message).toContain(dup1.id);
    expect(resp.message).toContain(dup2.id);
    expect(resp.candidates).toHaveLength(2);
    expect(h.sentMessages).toHaveLength(0);

    // Disambiguating by externalChatId succeeds
    const ok = await h.controller.sendMessage(botAuthA, {
      chat: dup2.externalChatId,
      content: '精确推送到 dup2',
    } as never);
    expect(ok).toMatchObject({ ok: true, externalChatId: 'oc_dup_2', bindingId: dup2.id });
    expect(h.sentMessages).toHaveLength(1);
    expect(h.sentMessages[0]?.receiveId).toBe('oc_dup_2');
  });
});
