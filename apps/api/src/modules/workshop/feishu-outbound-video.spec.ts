import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AUTH_DDL } from '@bubai/auth';
import { openChatDatabase } from '@bubai/db';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalUploadStorage } from '../../storage/local-upload.storage.js';
import { MediaProbeService } from '../../storage/media-probe.service.js';
import { RangeParserService } from '../../storage/range-parser.service.js';
import { UploadPathService } from '../../storage/upload-path.service.js';
import { BroadcastService } from '../../realtime/broadcast.service.js';
import { AgentMentionPolicy } from '../agents/policies/agent-mention.policy.js';
import { TurnSettlementService } from '../agents/services/turn-settlement.service.js';
import { TurnStateService } from '../agents/services/turn-state.service.js';
import { MessageMapper } from '../messages/mappers/message.mapper.js';
import { PrismaMessageRepository } from '../messages/repositories/prisma-message.repository.js';
import { UploadsService } from '../uploads/services/uploads.service.js';
import { FeishuBridgeAdapter } from './feishu-bridge.adapter.js';
import { FeishuContextService } from './feishu-context.service.js';
import { FeishuMediaOutboundPolicy } from './feishu-media-outbound.policy.js';
import {
  FeishuMediaService,
  MAX_FEISHU_OUTBOUND_FILE_BYTES,
  MAX_FEISHU_OUTBOUND_MEDIA_COUNT,
} from './feishu-media.service.js';
import { FeishuReactionsService } from './feishu-reactions.service.js';
import { ImBridgeDispatcherService } from './im-bridge-dispatcher.service.js';
import { SecretVaultService } from './secret-vault.service.js';
import { WorkshopBridgeService } from './workshop-bridge.service.js';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

/** Builds a valid minimal ISO-BMFF MP4 header (`ftyp` + `moov/mvhd` v0) with the given duration in ms. */
function makeMinimalMp4(durationMs: number): Buffer {
  const ftyp = Buffer.alloc(16);
  ftyp.writeUInt32BE(16, 0);
  ftyp.write('ftyp', 4, 'ascii');
  ftyp.write('isom', 8, 'ascii');
  ftyp.writeUInt32BE(512, 12);

  const mvhd = Buffer.alloc(32);
  mvhd.writeUInt32BE(32, 0);
  mvhd.write('mvhd', 4, 'ascii');
  mvhd[8] = 0; // version 0
  mvhd.writeUInt32BE(1000, 20); // timescale = 1000 ticks/sec
  mvhd.writeUInt32BE(durationMs, 24); // duration in ticks (= ms)

  const moov = Buffer.alloc(8 + mvhd.length);
  moov.writeUInt32BE(moov.length, 0);
  moov.write('moov', 4, 'ascii');
  mvhd.copy(moov, 8);

  return Buffer.concat([ftyp, moov]);
}

interface UploadCallRecord {
  kind: 'image' | 'file';
  fileType?: string;
  fileName?: string;
  duration?: string;
  size: number;
}

interface MessageSendRecord {
  url: string;
  msgType: string;
  content: Record<string, unknown>;
  uuid?: string;
  replyInThread?: boolean;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => undefined);
  }
});

async function createOutboundHarness(opts?: {
  rejectMediaMsgType?: boolean;
  rejectAudioMsgType?: boolean;
  requireMediaImageKey?: boolean;
  reactionsEnabled?: boolean;
}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bubai-feishu-video-e2e-'));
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
    nodeEnv: 'development',
    uploadDir,
    workshopVaultMasterKey: 'pglite-integration-master-key-32-chars',
    workshopVaultKeyVersion: 1,
    workshopAllowPrivateWebhooks: false,
    authRequired: false,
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
  const messageMapper = new MessageMapper(new PrismaMessageRepository(db.prisma));
  const vault = new SecretVaultService(db.prisma, cfg);
  const mediaService = new FeishuMediaService();
  const reactionsService = new FeishuReactionsService();
  const feishuAdapter = new FeishuBridgeAdapter(
    vault,
    new FeishuContextService(mediaService),
    mediaService,
    reactionsService,
  );
  const bridgeService = new WorkshopBridgeService(db.prisma, events, messageMapper, uploadsService);
  const dispatcher = new ImBridgeDispatcherService(
    db.prisma,
    bridgeService,
    feishuAdapter,
    reactionsService,
    storage,
  );

  const uploads: UploadCallRecord[] = [];
  const sentMessages: MessageSendRecord[] = [];
  const reactionCalls: Array<{ url: string; method: string; body?: string }> = [];
  let seq = 0;

  feishuAdapter.setFetchForTest((async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/reactions')) {
      reactionCalls.push({ url, method: init?.method || 'GET', body: typeof init?.body === 'string' ? init.body : undefined });
      return new Response(JSON.stringify({ code: 0, data: { reaction_id: 'rx_1' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/auth/v3/tenant_access_token/internal')) {
      return new Response(
        JSON.stringify({ code: 0, tenant_access_token: 'tok-video-test', expire: 7200 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.endsWith('/open-apis/im/v1/images')) {
      const form = init?.body as FormData;
      const file = form.get('image') as File;
      uploads.push({ kind: 'image', fileName: file?.name, size: file?.size ?? 0 });
      seq += 1;
      return new Response(JSON.stringify({ code: 0, data: { image_key: `img_key_${seq}` } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.endsWith('/open-apis/im/v1/files')) {
      const form = init?.body as FormData;
      const file = form.get('file') as File;
      const fileType = String(form.get('file_type') ?? '');
      const fileName = String(form.get('file_name') ?? '');
      const duration = form.get('duration') ? String(form.get('duration')) : undefined;
      uploads.push({ kind: 'file', fileType, fileName, duration, size: file?.size ?? 0 });
      seq += 1;
      return new Response(JSON.stringify({ code: 0, data: { file_key: `file_key_${fileType}_${seq}` } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/open-apis/im/v1/messages')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        msg_type: string;
        content: string;
        uuid?: string;
        reply_in_thread?: boolean;
      };
      const parsedContent = JSON.parse(body.content || '{}') as Record<string, unknown>;
      sentMessages.push({
        url,
        msgType: body.msg_type,
        content: parsedContent,
        uuid: body.uuid,
        replyInThread: body.reply_in_thread,
      });

      // Enforce real Feishu API rule: an `mp4`-uploaded file_key MUST NOT be sent with `msg_type: 'file'`!
      if (
        body.msg_type === 'file' &&
        typeof parsedContent.file_key === 'string' &&
        parsedContent.file_key.includes('_mp4_')
      ) {
        return new Response(
          JSON.stringify({ code: 230001, msg: 'file_type mp4 requires msg_type media' }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (
        opts?.requireMediaImageKey &&
        body.msg_type === 'media' &&
        (typeof parsedContent.image_key !== 'string' || !parsedContent.image_key.trim())
      ) {
        return new Response(
          JSON.stringify({ code: 230001, msg: 'media message requires image_key cover' }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (opts?.rejectMediaMsgType && body.msg_type === 'media') {
        return new Response(
          JSON.stringify({ code: 230001, msg: 'media rejected by simulated tenant' }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (opts?.rejectAudioMsgType && body.msg_type === 'audio') {
        return new Response(
          JSON.stringify({ code: 230001, msg: 'audio rejected by simulated tenant' }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      seq += 1;
      return new Response(JSON.stringify({ code: 0, data: { message_id: `om_out_${seq}` } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ code: 0, data: {} }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch);

  const channel = await db.prisma.channel.create({
    data: { name: 'lark-video-test', visibility: 'public', kind: 'channel' },
  });
  const installation = await db.prisma.workshopInstallation.create({
    data: {
      pluginId: 'bub.feishu-bridge',
      version: '1.0.0',
      kind: 'remote-bot',
      name: 'Feishu Video Bridge',
      enabled: true,
      botId: 'bot-novel-leader',
      transportMode: 'feishu_ws',
      configJson: JSON.stringify({
        appId: 'cli_video_test',
        domain: 'feishu',
        targetChannelId: channel.id,
        reactionsEnabled: opts?.reactionsEnabled ?? false,
      }),
    },
  });
  await vault.putSecret({
    organizationId: null,
    installationId: installation.id,
    secretKey: 'appSecret',
    plaintext: 'secret-video-test',
  });
  await db.prisma.externalChannelBinding.create({
    data: {
      installationId: installation.id,
      platform: 'feishu',
      externalChatId: 'oc_video_chat',
      bubChannelId: channel.id,
      botId: 'bot-novel-leader',
      syncMode: 'target_channel',
    },
  });
  const threadAnchor = await db.prisma.message.create({
    data: {
      channelId: channel.id,
      content: '[feishu] 即梦漫剧流式输出 · Thread',
      adapterMeta: {
        bridge: {
          provider: 'feishu',
          installationId: installation.id,
          externalChatId: 'oc_video_chat',
          externalThreadId: 'omt_video_thread',
          threadKey: 'feishu:oc_video_chat:thread:omt_video_thread',
          isolatedThread: true,
          isThreadAnchor: true,
        },
      },
    },
  });
  const triggerMsg = await db.prisma.message.create({
    data: {
      channelId: channel.id,
      threadId: threadAnchor.id,
      content: '请回归录屏并发回飞书',
      adapterMeta: {
        bridge: {
          provider: 'feishu',
          installationId: installation.id,
          externalChatId: 'oc_video_chat',
          externalMessageId: 'om_trigger_video',
          externalThreadId: 'omt_video_thread',
        },
      },
    },
  });

  return {
    db,
    events,
    channel,
    installation,
    threadAnchor,
    triggerMsg,
    uploadsService,
    messageMapper,
    dispatcher,
    uploads,
    sentMessages,
    reactionCalls,
  };
}

describe('Feishu outbound video & multi-attachment real PGlite integration', () => {
  it('delivers all 10 attachments (6 MP4 videos as msg_type=media with required image_key cover + 4 PNG images) without 6-item truncation or mp4/file mismatch', async () => {
    const h = await createOutboundHarness({ requireMediaImageKey: true });
    const mp4Buf = makeMinimalMp4(12_500);

    // Exact alphabetical mix from production screenshot: 6 MP4s + 4 PNGs = 10 files
    const specs = [
      { name: '01-streaming-and-edit-mutex.mp4', mime: 'video/mp4', buf: mp4Buf },
      { name: '01b-mutex-edit-prev-while-streaming.png', mime: 'image/png', buf: PNG_1X1 },
      { name: '02-interrupt-cancel-and-offline.mp4', mime: 'video/mp4', buf: mp4Buf },
      { name: '02b-cancel-after-rollback.png', mime: 'image/png', buf: PNG_1X1 },
      { name: '02b-offline-deep-check.mp4', mime: 'video/mp4', buf: mp4Buf },
      { name: '03-episode-ops-and-nonsequential.mp4', mime: 'video/mp4', buf: mp4Buf },
      { name: '04-parallel-scripts-streaming.mp4', mime: 'video/mp4', buf: mp4Buf },
      { name: '04a-parallel-tabA.png', mime: 'image/png', buf: PNG_1X1 },
      { name: '05-related-main-flows.mp4', mime: 'video/mp4', buf: mp4Buf },
      { name: '05b-character-node.png', mime: 'image/png', buf: PNG_1X1 },
    ];
    expect(specs.length).toBe(10);
    expect(MAX_FEISHU_OUTBOUND_MEDIA_COUNT).toBeGreaterThanOrEqual(10);

    const storedAttachments = [];
    for (const s of specs) {
      storedAttachments.push(
        await h.uploadsService.storeServerUpload({
          file: { originalname: s.name, mimetype: s.mime, size: s.buf.length, buffer: s.buf },
          channelId: h.channel.id,
          organizationId: null,
          privateChannelId: null,
          uploadedByUserId: null,
        }),
      );
    }

    const agentMsg = await h.db.prisma.message.create({
      data: {
        channelId: h.channel.id,
        threadId: h.threadAnchor.id,
        senderAgentId: 'bot-novel-leader',
        agentRequestId: h.triggerMsg.id,
        content: '附 6 段 MP4 录屏与 4 张实证截图。',
        attachments: storedAttachments as never,
        card: { status: 'completed', triggerMessageId: h.triggerMsg.id },
      },
    });
    const formatted = h.messageMapper.formatMessageRow(agentMsg as never);
    const ok = await h.dispatcher.maybeDispatchOutbound(h.channel.id, formatted as never);
    expect(ok).toBe(true);

    const mediaSends = h.sentMessages.filter((m) => m.msgType === 'media');
    const imageSends = h.sentMessages.filter((m) => m.msgType === 'image');
    const fileSends = h.sentMessages.filter((m) => m.msgType === 'file');

    expect(mediaSends).toHaveLength(6);
    expect(imageSends).toHaveLength(4);
    expect(fileSends).toHaveLength(0);

    // Verify MP4 uploads used file_type=mp4 + probed duration=12500 and replied in thread with strict {file_key, image_key}
    const mp4Uploads = h.uploads.filter((u) => u.kind === 'file');
    expect(mp4Uploads).toHaveLength(6);
    for (const u of mp4Uploads) {
      expect(u.fileType).toBe('mp4');
      expect(u.duration).toBe('12500');
    }
    const coverUploads = h.uploads.filter((u) => u.kind === 'image' && u.fileName === 'video-cover.png');
    // Fallback cover PNG is synthesized once and cached across all 6 MP4s when host ffmpeg cannot decode
    expect(coverUploads).toHaveLength(1);
    for (const m of mediaSends) {
      expect(m.replyInThread).toBe(true);
      expect(Object.keys(m.content).sort()).toEqual(['file_key', 'image_key']);
      expect(String(m.content.file_key)).toContain('_mp4_');
      expect(String(m.content.image_key)).toMatch(/^img_key_/);
    }
  });

  it('repro: delivers standalone auxiliary `bub chat post --file ...mp4` inside a Feishu thread without clearing in-flight reaction', async () => {
    const h = await createOutboundHarness({ requireMediaImageKey: true, reactionsEnabled: true });
    const mp4Buf = makeMinimalMp4(215_400);
    const stored = await h.uploadsService.storeServerUpload({
      file: { originalname: '01-streaming-and-edit-mutex.mp4', mimetype: 'video/mp4', size: mp4Buf.length, buffer: mp4Buf },
      channelId: h.channel.id,
      organizationId: null,
      privateChannelId: null,
      uploadedByUserId: null,
    });

    // Simulate active turn still running in async_agent_turns when bot runs `bub chat post --file ...`
    await h.db.prisma.asyncAgentTurn.create({
      data: {
        id: '11111111-1111-4111-8111-111111111111',
        channelId: h.channel.id,
        settledSilently: false,
        context: {
          botId: 'bot-novel-leader',
          threadId: h.threadAnchor.id,
          triggerMessageId: h.triggerMsg.id,
          agentRequestId: h.triggerMsg.id,
          startedAt: Date.now(),
        },
      },
    });

    // Exact shape created by `POST /api/bot/messages` with `standalone: true` (`bub chat post --kind auxiliary`)
    const standaloneMsg = await h.db.prisma.message.create({
      data: {
        channelId: h.channel.id,
        threadId: h.threadAnchor.id,
        senderAgentId: 'bot-novel-leader',
        content: '录屏 1/6 · 流式展示与生成中编辑互斥（01-streaming-and-edit-mutex.mp4）',
        attachments: [stored] as never,
        adapterMeta: { messageKind: 'auxiliary' },
      },
    });
    const formatted = h.messageMapper.formatMessageRow(standaloneMsg as never);
    const ok = await h.dispatcher.maybeDispatchOutbound(h.channel.id, formatted as never);
    expect(ok).toBe(true);

    const mediaSends = h.sentMessages.filter((m) => m.msgType === 'media');
    expect(mediaSends).toHaveLength(1);
    expect(mediaSends[0]?.replyInThread).toBe(true);
    expect(mediaSends[0]?.url).toContain('/messages/om_trigger_video/reply');
    expect(String(mediaSends[0]?.content.file_key)).toContain('_mp4_');
    expect(String(mediaSends[0]?.content.image_key)).toMatch(/^img_key_/);
    // Mid-turn auxiliary post MUST NOT settle the Feishu turn reaction prematurely
    expect(h.reactionCalls).toHaveLength(0);
  });

  it('delivers post-turn / scheduled standalone `bub chat post --file ...mp4` inside a Feishu thread when no turn is active', async () => {
    const h = await createOutboundHarness({ requireMediaImageKey: true });
    const mp4Buf = makeMinimalMp4(9_000);
    const stored = await h.uploadsService.storeServerUpload({
      file: { originalname: 'scheduled-render.mp4', mimetype: 'video/mp4', size: mp4Buf.length, buffer: mp4Buf },
      channelId: h.channel.id,
      organizationId: null,
      privateChannelId: null,
      uploadedByUserId: null,
    });

    const scheduledPost = await h.db.prisma.message.create({
      data: {
        channelId: h.channel.id,
        threadId: h.threadAnchor.id,
        senderAgentId: 'bot-novel-leader',
        content: '渲染完成，附成片视频',
        attachments: [stored] as never,
      },
    });
    const ok = await h.dispatcher.maybeDispatchOutbound(
      h.channel.id,
      h.messageMapper.formatMessageRow(scheduledPost as never) as never,
    );
    expect(ok).toBe(true);
    const mediaSends = h.sentMessages.filter((m) => m.msgType === 'media');
    expect(mediaSends).toHaveLength(1);
    expect(mediaSends[0]?.replyInThread).toBe(true);
    expect(mediaSends[0]?.url).toContain('/messages/om_trigger_video/reply');
  });

  it('emits MessageCreatedEvent and delivers attachment-only completed turns via TurnSettlementService', async () => {
    const h = await createOutboundHarness({ requireMediaImageKey: true });
    const mp4Buf = makeMinimalMp4(6_000);
    const stored = await h.uploadsService.storeServerUpload({
      file: { originalname: 'only-video.mp4', mimetype: 'video/mp4', size: mp4Buf.length, buffer: mp4Buf },
      channelId: h.channel.id,
      organizationId: null,
      privateChannelId: null,
      uploadedByUserId: null,
    });

    const emitted: Array<{ dispatchAgents?: boolean }> = [];
    const dispatchPromises: Array<Promise<boolean>> = [];
    h.events.on('message.created', (evt: { options?: { dispatchAgents?: boolean }; channel: { id: string }; formattedPayload: Record<string, unknown> }) => {
      emitted.push({ dispatchAgents: evt.options?.dispatchAgents });
      dispatchPromises.push(h.dispatcher.maybeDispatchOutbound(evt.channel.id, evt.formattedPayload));
    });

    const turnId = '22222222-2222-4222-8222-222222222222';
    await h.db.prisma.asyncAgentTurn.create({
      data: {
        id: turnId,
        channelId: h.channel.id,
        settledSilently: false,
        context: {
          botId: 'bot-novel-leader',
          threadId: h.threadAnchor.id,
          triggerMessageId: h.triggerMsg.id,
          agentRequestId: h.triggerMsg.id,
          startedAt: Date.now(),
        },
      },
    });

    const turnState = new TurnStateService(
      h.db.prisma,
      { broadcastChannel: async () => undefined } as unknown as BroadcastService,
      h.messageMapper,
      { settleTurnReaction: async () => undefined } as never,
    );
    const settlement = new TurnSettlementService(
      h.db.prisma,
      h.events,
      { broadcastChannel: async () => undefined } as unknown as BroadcastService,
      { isBotChannelMember: async () => true } as never,
      h.messageMapper,
      { settleTurnReaction: async () => undefined } as never,
      turnState,
      new AgentMentionPolicy({ maxAgentMentionHopsRaw: '3' } as never),
      { removeTurnPermissions: async () => undefined } as never,
      { settleRunInTransaction: async () => null, emitUpdated: async () => undefined } as never,
    );

    const outcome = await settlement.completeActiveWorkingTurn(
      {
        turnId,
        channelId: h.channel.id,
        threadId: h.threadAnchor.id,
        botId: 'bot-novel-leader',
        botName: 'Novel Leader',
        triggerMessageId: h.triggerMsg.id,
        agentRequestId: h.triggerMsg.id,
        startedAt: Date.now() - 1000,
        nextHop: 1,
        phase: 'working',
        initialAdapterMeta: null,
      },
      { content: '', status: 'completed', attachments: [stored] },
    );
    expect('settled' in outcome && outcome.settled).toBe(true);
    await Promise.all(dispatchPromises);
    expect(emitted).toEqual([{ dispatchAgents: false }]);
    expect(h.sentMessages.filter((m) => m.msgType === 'media')).toHaveLength(1);
  });

  it('counterexample 1: falls back to file_type=stream + msg_type=file when Feishu rejects msg_type=media', async () => {
    const h = await createOutboundHarness({ rejectMediaMsgType: true });
    const mp4Buf = makeMinimalMp4(5_000);
    const stored = await h.uploadsService.storeServerUpload({
      file: { originalname: 'recording.mp4', mimetype: 'video/mp4', size: mp4Buf.length, buffer: mp4Buf },
      channelId: h.channel.id,
      organizationId: null,
      privateChannelId: null,
      uploadedByUserId: null,
    });

    const agentMsg = await h.db.prisma.message.create({
      data: {
        channelId: h.channel.id,
        senderAgentId: 'bot-novel-leader',
        agentRequestId: h.triggerMsg.id,
        content: '录屏回传测试',
        attachments: [stored] as never,
        card: { status: 'completed', triggerMessageId: h.triggerMsg.id },
      },
    });
    const formatted = h.messageMapper.formatMessageRow(agentMsg as never);
    const ok = await h.dispatcher.maybeDispatchOutbound(h.channel.id, formatted as never);
    expect(ok).toBe(true);

    // Tried mp4 + media first, then re-uploaded as stream + sent as msg_type=file
    const fileUploads = h.uploads.filter((u) => u.kind === 'file');
    expect(fileUploads.map((u) => u.fileType)).toEqual(['mp4', 'stream']);
    const mediaAttempt = h.sentMessages.find((m) => m.msgType === 'media');
    const fileFallback = h.sentMessages.find((m) => m.msgType === 'file');
    expect(mediaAttempt).toBeDefined();
    expect(fileFallback).toBeDefined();
    expect(String(fileFallback?.content.file_key)).toContain('_stream_');
    expect(fileFallback?.uuid).not.toBe(mediaAttempt?.uuid);
  });

  it('counterexample 2: sends non-MP4 video (.mov) directly as stream/file and opus audio as audio with stream/file fallback', async () => {
    const h = await createOutboundHarness({ rejectAudioMsgType: true });
    const movStored = await h.uploadsService.storeServerUpload({
      file: { originalname: 'screen.mov', mimetype: 'video/quicktime', size: 16, buffer: Buffer.alloc(16, 1) },
      channelId: h.channel.id,
      organizationId: null,
      privateChannelId: null,
      uploadedByUserId: null,
    });
    const opusStored = await h.uploadsService.storeServerUpload({
      file: { originalname: 'voice.opus', mimetype: 'audio/opus', size: 16, buffer: Buffer.alloc(16, 2) },
      channelId: h.channel.id,
      organizationId: null,
      privateChannelId: null,
      uploadedByUserId: null,
    });

    const agentMsg = await h.db.prisma.message.create({
      data: {
        channelId: h.channel.id,
        senderAgentId: 'bot-novel-leader',
        agentRequestId: h.triggerMsg.id,
        content: '多格式附件测试',
        attachments: [movStored, opusStored] as never,
        card: { status: 'completed', triggerMessageId: h.triggerMsg.id },
      },
    });
    const formatted = h.messageMapper.formatMessageRow(agentMsg as never);
    await h.dispatcher.maybeDispatchOutbound(h.channel.id, formatted as never);

    const fileUploads = h.uploads.filter((u) => u.kind === 'file');
    expect(fileUploads[0]?.fileType).toBe('stream');
    expect(fileUploads[0]?.fileName).toBe('screen.mov');
    expect(fileUploads[1]?.fileType).toBe('opus');
    expect(fileUploads[2]?.fileType).toBe('stream');
    expect(h.sentMessages.filter((m) => m.msgType === 'file')).toHaveLength(2);
    expect(h.sentMessages.filter((m) => m.msgType === 'audio')).toHaveLength(1);
  });

  it('counterexample 3: enforces 30MB outbound file limit, pure policy classification, and valid 320x180 fallback cover PNG', () => {
    expect(MAX_FEISHU_OUTBOUND_FILE_BYTES).toBe(30 * 1024 * 1024);
    expect(FeishuMediaOutboundPolicy.classifyAttachment('clip.MP4', 'application/octet-stream')).toBe('media');
    expect(FeishuMediaOutboundPolicy.classifyAttachment('clip.bin', 'video/mp4; codecs=avc1')).toBe('media');
    expect(FeishuMediaOutboundPolicy.classifyAttachment('icon.svg', 'image/svg+xml')).toBe('file');
    expect(FeishuMediaOutboundPolicy.classifyAttachment('capture.mov', 'video/quicktime')).toBe('file');
    expect(FeishuMediaOutboundPolicy.resolveUploadFileType('clip.mp4', 'video/mp4', true)).toBe('stream');
    expect(
      FeishuMediaOutboundPolicy.resolveDurationMs({
        name: 'probe.mp4',
        mimeType: 'video/mp4',
        buffer: makeMinimalMp4(8_420),
      }),
    ).toBe(8_420);
    const coverPng = FeishuMediaOutboundPolicy.getDefaultVideoCoverPng();
    expect(FeishuMediaOutboundPolicy.detectMagicMime(coverPng)).toEqual({ mime: 'image/png', ext: '.png' });
    expect(new MediaProbeService().probe(coverPng, 'image/png')).toEqual({ width: 320, height: 180 });
  });

  it('counterexample 4: never leaks standalone posts from native BubAI threads, shared channel top-level, or active native turns into Feishu', async () => {
    const h = await createOutboundHarness({ requireMediaImageKey: true });
    const nativeRoot = await h.db.prisma.message.create({
      data: { channelId: h.channel.id, content: '原生 Web 线程讨论（未桥接飞书）' },
    });
    const nativeThreadPost = await h.db.prisma.message.create({
      data: {
        channelId: h.channel.id,
        threadId: nativeRoot.id,
        senderAgentId: 'bot-novel-leader',
        content: '原生线程里的辅助消息',
      },
    });
    expect(
      await h.dispatcher.maybeDispatchOutbound(
        h.channel.id,
        h.messageMapper.formatMessageRow(nativeThreadPost as never) as never,
      ),
    ).toBe(false);

    const sharedTopLevelPost = await h.db.prisma.message.create({
      data: {
        channelId: h.channel.id,
        senderAgentId: 'bot-novel-leader',
        content: '共享频道顶层未绑定飞书的辅助消息',
      },
    });
    expect(
      await h.dispatcher.maybeDispatchOutbound(
        h.channel.id,
        h.messageMapper.formatMessageRow(sharedTopLevelPost as never) as never,
      ),
    ).toBe(false);

    // Active turn triggered by a native Web message inside a previously bridged thread must NOT leak to Feishu
    const nativeHumanInBridgedThread = await h.db.prisma.message.create({
      data: {
        channelId: h.channel.id,
        threadId: h.threadAnchor.id,
        content: '仅在 BubAI 网页端私下补充的问题',
      },
    });
    await h.db.prisma.asyncAgentTurn.create({
      data: {
        id: '33333333-3333-4333-8333-333333333333',
        channelId: h.channel.id,
        settledSilently: false,
        context: {
          botId: 'bot-novel-leader',
          threadId: h.threadAnchor.id,
          triggerMessageId: nativeHumanInBridgedThread.id,
          agentRequestId: nativeHumanInBridgedThread.id,
          startedAt: Date.now(),
        },
      },
    });
    const auxDuringNativeTurn = await h.db.prisma.message.create({
      data: {
        channelId: h.channel.id,
        threadId: h.threadAnchor.id,
        senderAgentId: 'bot-novel-leader',
        content: '回答网页端问题的辅助消息',
      },
    });
    expect(
      await h.dispatcher.maybeDispatchOutbound(
        h.channel.id,
        h.messageMapper.formatMessageRow(auxDuringNativeTurn as never) as never,
      ),
    ).toBe(false);
    expect(h.sentMessages).toHaveLength(0);
  });

  it('counterexample 5: preserves cross-chat isolation in shared target_channel and routes top-level standalone posts in dedicated 1:1 bridge channels', async () => {
    const h = await createOutboundHarness({ requireMediaImageKey: true });
    await h.db.prisma.externalChannelBinding.create({
      data: {
        installationId: h.installation.id,
        platform: 'feishu',
        externalChatId: 'oc_other_chat',
        bubChannelId: h.channel.id,
        botId: 'bot-novel-leader',
        syncMode: 'target_channel',
      },
    });
    const otherAnchor = await h.db.prisma.message.create({
      data: {
        channelId: h.channel.id,
        content: '[feishu] 另一个群 · Thread',
        adapterMeta: {
          bridge: {
            provider: 'feishu',
            installationId: h.installation.id,
            externalChatId: 'oc_other_chat',
            externalThreadId: 'omt_other_thread',
            threadKey: 'feishu:oc_other_chat:thread:omt_other_thread',
            isolatedThread: true,
            isThreadAnchor: true,
          },
        },
      },
    });
    await h.db.prisma.message.create({
      data: {
        channelId: h.channel.id,
        threadId: otherAnchor.id,
        content: '另一个群的触发消息',
        adapterMeta: {
          bridge: {
            provider: 'feishu',
            installationId: h.installation.id,
            externalChatId: 'oc_other_chat',
            externalMessageId: 'om_other_trigger',
            externalThreadId: 'omt_other_thread',
          },
        },
      },
    });

    // Standalone post in oc_video_chat thread MUST hit om_trigger_video only, never om_other_trigger
    const postInChatA = await h.db.prisma.message.create({
      data: {
        channelId: h.channel.id,
        threadId: h.threadAnchor.id,
        senderAgentId: 'bot-novel-leader',
        content: '仅属于 chat A 的进度',
      },
    });
    expect(
      await h.dispatcher.maybeDispatchOutbound(
        h.channel.id,
        h.messageMapper.formatMessageRow(postInChatA as never) as never,
      ),
    ).toBe(true);
    expect(h.sentMessages.every((m) => m.url.includes('om_trigger_video'))).toBe(true);
    expect(h.sentMessages.some((m) => m.url.includes('om_other_trigger'))).toBe(false);

    // Dedicated 1:1 isolated bridge channel supports top-level standalone post
    const isolatedChannel = await h.db.prisma.channel.create({
      data: { name: 'bridge-isolated-video', visibility: 'private', kind: 'bridge' },
    });
    await h.db.prisma.externalChannelBinding.create({
      data: {
        installationId: h.installation.id,
        platform: 'feishu',
        externalChatId: 'oc_isolated_chat',
        bubChannelId: isolatedChannel.id,
        botId: 'bot-novel-leader',
        syncMode: 'isolated_bridge',
      },
    });
    await h.db.prisma.message.create({
      data: {
        channelId: isolatedChannel.id,
        content: '隔离群消息',
        adapterMeta: {
          bridge: {
            provider: 'feishu',
            installationId: h.installation.id,
            externalChatId: 'oc_isolated_chat',
            externalMessageId: 'om_isolated_trigger',
          },
        },
      },
    });
    const isolatedStandalone = await h.db.prisma.message.create({
      data: {
        channelId: isolatedChannel.id,
        senderAgentId: 'bot-novel-leader',
        content: '隔离频道顶层主动回传',
      },
    });
    expect(
      await h.dispatcher.maybeDispatchOutbound(
        isolatedChannel.id,
        h.messageMapper.formatMessageRow(isolatedStandalone as never) as never,
      ),
    ).toBe(true);
    expect(h.sentMessages.some((m) => m.url.includes('om_isolated_trigger'))).toBe(true);
  });
});
