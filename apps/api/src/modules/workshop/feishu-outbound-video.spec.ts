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
  let seq = 0;

  feishuAdapter.setFetchForTest((async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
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
        reactionsEnabled: false,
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
  const triggerMsg = await db.prisma.message.create({
    data: {
      channelId: channel.id,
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
    channel,
    installation,
    triggerMsg,
    uploadsService,
    messageMapper,
    dispatcher,
    uploads,
    sentMessages,
  };
}

describe('Feishu outbound video & multi-attachment real PGlite integration', () => {
  it('delivers all 10 attachments (6 MP4 videos as msg_type=media + 4 PNG images) without 6-item truncation or mp4/file mismatch', async () => {
    const h = await createOutboundHarness();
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

    // Verify MP4 uploads used file_type=mp4 + probed duration=12500 and replied in thread
    const mp4Uploads = h.uploads.filter((u) => u.kind === 'file');
    expect(mp4Uploads).toHaveLength(6);
    for (const u of mp4Uploads) {
      expect(u.fileType).toBe('mp4');
      expect(u.duration).toBe('12500');
    }
    for (const m of mediaSends) {
      expect(m.replyInThread).toBe(true);
      expect(String(m.content.file_key)).toContain('_mp4_');
      expect(m.content.duration).toBe(12_500);
      expect(typeof m.content.file_name).toBe('string');
    }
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

  it('counterexample 3: enforces 30MB outbound file limit and pure policy classification edge cases', () => {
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
  });
});
