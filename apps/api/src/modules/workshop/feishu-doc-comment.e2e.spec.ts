import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AUTH_DDL } from '@bubai/auth';
import { openChatDatabase, type Prisma } from '@bubai/db';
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
import { AgentMentionPolicy } from '../agents/policies/agent-mention.policy.js';
import { TurnReactionsService } from '../agents/services/turn-reactions.service.js';
import { TurnSettlementService } from '../agents/services/turn-settlement.service.js';
import { TurnStateService } from '../agents/services/turn-state.service.js';
import { MessageMapper } from '../messages/mappers/message.mapper.js';
import { PrismaMessageRepository } from '../messages/repositories/prisma-message.repository.js';
import { UploadsService } from '../uploads/services/uploads.service.js';
import { FeishuBridgeAdapter } from './feishu-bridge.adapter.js';
import { FeishuContextService } from './feishu-context.service.js';
import { DOC_COMMENT_WORKING_PLACEHOLDER_TEXT } from './feishu-doc-comment-placeholder.service.js';
import { FeishuDocCommentService } from './feishu-doc-comment.service.js';
import { FeishuMediaService } from './feishu-media.service.js';
import { FeishuReactionsService } from './feishu-reactions.service.js';
import {
  FeishuWsManagerService,
  type FeishuWsClientFactoryParams,
  type FeishuWsClientHandle,
} from './feishu-ws-manager.service.js';
import { ImBridgeDispatcherService } from './im-bridge-dispatcher.service.js';
import { SecretVaultService } from './secret-vault.service.js';
import { WorkshopBridgeService } from './workshop-bridge.service.js';

interface RecordedFeishuCall {
  method: string;
  url: string;
  body?: unknown;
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
    workshopVaultMasterKey: 'pglite-doc-comment-master-key-32-chars',
    workshopVaultKeyVersion: 1,
    workshopAllowPrivateWebhooks: false,
    authRequired: false,
    turnReactionEnv: {},
  }) as never;

function encryptFeishuPayload(payload: Record<string, unknown>, encryptKey: string): string {
  const key = createHash('sha256').update(encryptKey, 'utf8').digest();
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-cbc', key, iv);
  return Buffer.concat([iv, cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]).toString('base64');
}

function signWebhook(body: Record<string, unknown>, encryptKey: string) {
  const rawBody = JSON.stringify(body);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = 'nonce-doc-comment';
  const signature = createHash('sha256').update(`${timestamp}${nonce}${encryptKey}${rawBody}`, 'utf8').digest('hex');
  return {
    rawBody,
    headers: {
      'x-lark-request-timestamp': timestamp,
      'x-lark-request-nonce': nonce,
      'x-lark-signature': signature,
    },
  };
}

async function waitFor<T>(check: () => Promise<T | null | undefined | false>, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
}

async function createRealDocCommentHarness(opts?: {
  customFetch?: (url: string, method: string, body?: unknown) => Promise<Response | null> | Response | null;
}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bubai-feishu-doc-comment-e2e-'));
  const uploadDir = path.join(tmpDir, 'uploads');
  const db = await openChatDatabase({
    dataDir: path.join(tmpDir, 'pglite'),
    databaseUrl: '',
    beforeDdl: AUTH_DDL,
  });

  const cfg = mockAppConfig(uploadDir);
  const events = new EventEmitter2();
  const storage = new LocalUploadStorage(cfg, new RangeParserService());
  const uploadsService = new UploadsService(
    db.prisma, storage, new UploadPathService(), new MediaProbeService(), cfg,
    {} as never, {} as never, {} as never,
  );
  const messageMapper = new MessageMapper(new PrismaMessageRepository(db.prisma));
  const turnReactions = new TurnReactionsService(db.prisma, cfg, messageMapper, events);
  const vault = new SecretVaultService(db.prisma, cfg);
  const mediaService = new FeishuMediaService();
  const reactionsService = new FeishuReactionsService();
  const contextService = new FeishuContextService(mediaService);
  const docCommentService = new FeishuDocCommentService(contextService);
  const feishuAdapter = new FeishuBridgeAdapter(vault, contextService, mediaService, reactionsService, docCommentService);
  const bridgeService = new WorkshopBridgeService(db.prisma, events, messageMapper, uploadsService);
  const dispatcher = new ImBridgeDispatcherService(db.prisma, bridgeService, feishuAdapter, reactionsService, storage);

  let wsEventDispatcher: EventDispatcher | null = null;
  const wsManager = new FeishuWsManagerService(
    db.prisma, cfg, vault, feishuAdapter, dispatcher,
    (params: FeishuWsClientFactoryParams): FeishuWsClientHandle => ({
      start: async ({ eventDispatcher }) => {
        wsEventDispatcher = eventDispatcher;
        queueMicrotask(() => params.onReady());
      },
      close: async () => undefined,
    }),
  );

  const createdEvents: MessageCreatedEvent[] = [];
  events.on(EventNames.MessageCreated, (evt: MessageCreatedEvent) => { createdEvents.push(evt); });
  events.on(EventNames.MessageUpdated, (evt: MessageUpdatedEvent) => dispatcher.onMessageUpdated(evt));
  events.on(EventNames.TurnReactionChanged, (evt: TurnReactionChangedEvent) => dispatcher.onTurnReactionChanged(evt));

  const calls: RecordedFeishuCall[] = [];
  let replySeq = 0;

  feishuAdapter.setFetchForTest(
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || 'GET').toUpperCase();
      let parsedBody: unknown;
      if (typeof init?.body === 'string') {
        try { parsedBody = JSON.parse(init.body); } catch { parsedBody = init.body; }
      }
      calls.push({ method, url, body: parsedBody });

      if (opts?.customFetch) {
        const custom = await opts.customFetch(url, method, parsedBody);
        if (custom) return custom;
      }

      if (url.includes('/open-apis/auth/v3/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 't-doc-e2e', expire: 7200 }), { status: 200 });
      }
      if (url.includes('/open-apis/bot/v3/info')) {
        return new Response(JSON.stringify({ code: 0, bot: { open_id: 'ou_bot_doc' } }), { status: 200 });
      }
      if (url.includes('/open-apis/contact/v3/users/ou_alice')) {
        return new Response(JSON.stringify({ code: 0, data: { user: { name: 'Alice' } } }), { status: 200 });
      }
      if (url.includes('/open-apis/contact/v3/users/ou_bob')) {
        return new Response(JSON.stringify({ code: 0, data: { user: { name: 'Bob' } } }), { status: 200 });
      }
      if (url.includes('/open-apis/drive/v1/metas/batch_query')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              metas: [
                {
                  doc_token: 'doxcn_prd_1',
                  doc_type: 'docx',
                  title: '产品方案评审',
                  url: 'https://acme.feishu.cn/docx/doxcn_prd_1',
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/comments/') && url.includes('/replies?') && method === 'POST') {
        replySeq += 1;
        return new Response(JSON.stringify({ code: 0, data: { reply_id: `rep_bot_${replySeq}` } }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
    }) as typeof fetch,
  );

  const channel = await db.prisma.channel.create({
    data: { name: 'doc-review-channel', visibility: 'public', kind: 'channel' },
  });
  await db.prisma.agentProfile.create({
    data: { agentId: 'agent-doc-bot', defaultName: 'DocReviewBot', adapterType: 'direct' },
  });
  const installation = await db.prisma.workshopInstallation.create({
    data: {
      organizationId: null,
      pluginId: 'bub.feishu-bridge',
      version: '1.0.0',
      kind: 'remote-bot',
      name: 'Feishu Doc Bridge',
      enabled: true,
      transportMode: 'feishu_ws',
      status: 'active',
      createdBy: 'u-owner',
      configJson: JSON.stringify({
        appId: 'cli_doc_e2e',
        domain: 'feishu',
        connectionMode: 'long_connection',
        targetChannelId: channel.id,
        reactionsEnabled: true,
      }),
      botId: 'agent-doc-bot',
    },
  });
  await vault.putSecret({ organizationId: null, installationId: installation.id, secretKey: 'appSecret', plaintext: 'sec_doc_e2e' });
  await vault.putSecret({ organizationId: null, installationId: installation.id, secretKey: 'encryptKey', plaintext: 'enc_doc_e2e_key' });
  await vault.putSecret({ organizationId: null, installationId: installation.id, secretKey: 'verificationToken', plaintext: 'vtok_doc_e2e' });

  await wsManager.syncInstallation(installation.id);
  await waitFor(async () => wsEventDispatcher);

  const simulateAgentComplete = async (params: {
    triggerMessageId: string;
    threadId: string | null;
    content: string;
    attachments?: Array<{ name: string; mimeType: string; buffer: Buffer }>;
  }) => {
    await turnReactions.markTurnWorking({
      channel,
      messageId: params.triggerMessageId,
      botId: 'agent-doc-bot',
      useAsyncPush: false,
    });
    await dispatcher.handleTurnReactionChanged(channel.id, {
      messageId: params.triggerMessageId,
      botId: 'agent-doc-bot',
      phase: 'working',
      useAsyncPush: false,
    });

    const storedAtts = [];
    for (const att of params.attachments ?? []) {
      const saved = await uploadsService.storeServerUpload({
        file: { originalname: att.name, mimetype: att.mimeType, size: att.buffer.length, buffer: att.buffer },
        channelId: channel.id,
        organizationId: null,
        privateChannelId: null,
        uploadedByUserId: null,
      });
      storedAtts.push(saved);
    }

    const agentMsg = await db.prisma.message.create({
      data: {
        channelId: channel.id,
        ...(params.threadId ? { threadId: params.threadId } : {}),
        senderAgentId: 'agent-doc-bot',
        agentRequestId: params.triggerMessageId,
        content: params.content,
        ...(storedAtts.length > 0 ? { attachments: storedAtts as never } : {}),
        card: { status: 'completed', triggerMessageId: params.triggerMessageId } as never,
      },
    });
    await events.emitAsync(
      EventNames.MessageUpdated,
      new MessageUpdatedEvent(channel.id, {
        id: agentMsg.id,
        senderId: 'agent-doc-bot',
        senderRole: 'agent',
        content: agentMsg.content,
        attachments: agentMsg.attachments,
        card: { status: 'completed', triggerMessageId: params.triggerMessageId },
        justCompleted: true,
      }),
    );
    await turnReactions.settleTurnReaction({
      channel,
      messageId: params.triggerMessageId,
      botId: 'agent-doc-bot',
      status: 'completed',
      useAsyncPush: false,
    });
    await dispatcher.handleTurnReactionChanged(channel.id, {
      messageId: params.triggerMessageId,
      botId: 'agent-doc-bot',
      phase: 'settled',
      status: 'completed',
      useAsyncPush: false,
    });
    return agentMsg;
  };

  return {
    db,
    channel,
    installation,
    feishuAdapter,
    dispatcher,
    wsManager,
    calls,
    createdEvents,
    getWsDispatcher: () => wsEventDispatcher!,
    simulateAgentComplete,
    cleanup: async () => {
      await wsManager.onModuleDestroy();
      await db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    },
  };
}

describe('Feishu cloud doc / Wiki comment @Bot real PGlite E2E', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  it('Positive 1 (WS): add_comment with quote -> PGlite isolated thread -> in-place comment reply + externalMessageId + 0 IM reactions', async () => {
    const h = await createRealDocCommentHarness({
      customFetch: (url) => {
        if (url.includes('/comments/batch_query')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                items: [
                  {
                    comment_id: 'cmt_ws_1',
                    is_whole: false,
                    quote: '上线前必须完成压测',
                    reply_list: {
                      replies: [
                        {
                          reply_id: 'rep_ws_1',
                          user_id: 'ou_alice',
                          create_time: 1730000001,
                          content: {
                            elements: [
                              { type: 'person', person: { user_id: 'ou_bot_doc' } },
                              { type: 'text_run', text_run: { text: ' 帮我补充压测指标建议' } },
                            ],
                          },
                        },
                      ],
                    },
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        return null;
      },
    });
    cleanups.push(h.cleanup);

    await h.getWsDispatcher().invoke({
      schema: '2.0',
      header: { event_id: 'ev_ws_1', event_type: 'drive.notice.comment_add_v1', app_id: 'cli_doc_e2e' },
      event: {
        notice_meta: {
          file_type: 'docx',
          file_token: 'doxcn_prd_1',
          from_user_id: { open_id: 'ou_alice' },
          notice_type: 'add_comment',
        },
        comment_id: 'cmt_ws_1',
        reply_id: 'rep_ws_1',
        is_mentioned: true,
      },
    });

    const triggerMsg = await waitFor(async () => {
      const msgs = await h.db.prisma.message.findMany({ where: { channelId: h.channel.id }, orderBy: { createdAt: 'asc' } });
      return msgs.find((m) => m.content.includes('帮我补充压测指标建议'));
    });

    expect(triggerMsg.threadId).toBeTruthy();
    expect(triggerMsg.content).toContain('[Alice]');
    expect(triggerMsg.content).toContain('[飞书文档] 产品方案评审 (https://acme.feishu.cn/docx/doxcn_prd_1)');
    expect(triggerMsg.content).toContain('> 划词引用：上线前必须完成压测');
    expect(triggerMsg.adapterMeta).toMatchObject({
      bridge: {
        provider: 'feishu',
        externalChatId: 'doc_comment:docx:doxcn_prd_1',
        externalMessageId: 'doc_comment:cmt_ws_1:rep_ws_1',
        externalThreadId: 'cmt_ws_1',
      },
    });

    const agentMsg = await h.simulateAgentComplete({
      triggerMessageId: triggerMsg.id,
      threadId: triggerMsg.threadId,
      content: '### 压测建议\n**P99 < 200ms**，参考 https://acme.feishu.cn/docx/doxcn_bench',
    });

    const updatedAgent = await waitFor(async () => {
      const row = await h.db.prisma.message.findUnique({ where: { id: agentMsg.id } });
      const extId = (row?.adapterMeta as { bridge?: { externalMessageId?: string } } | null)?.bridge?.externalMessageId;
      return extId ? row : null;
    });

    expect((updatedAgent.adapterMeta as { bridge?: { externalMessageId?: string } }).bridge?.externalMessageId).toBe(
      'doc_comment:cmt_ws_1:rep_bot_1',
    );
    const placeholderCall = h.calls.find((c) => c.method === 'POST' && c.url.includes('/comments/cmt_ws_1/replies?'));
    expect(placeholderCall?.body).toEqual({
      content: { elements: [{ type: 'text_run', text_run: { text: DOC_COMMENT_WORKING_PLACEHOLDER_TEXT } }] },
    });
    const replyCall = h.calls.find((c) => c.method === 'PUT' && c.url.includes('/comments/cmt_ws_1/replies/rep_bot_1?'));
    expect(replyCall).toBeDefined();
    expect(replyCall?.url).toContain('file_type=docx');
    expect(replyCall?.body).toEqual({
      content: {
        elements: [
          { type: 'text_run', text_run: { text: '压测建议\nP99 < 200ms，参考 ' } },
          { type: 'docs_link', docs_link: { url: 'https://acme.feishu.cn/docx/doxcn_bench' } },
        ],
      },
    });
    expect(h.calls.filter((c) => c.method === 'POST' && c.url.includes('/comments/cmt_ws_1/replies?'))).toHaveLength(1);
    expect(h.calls.filter((c) => c.url.includes('/reactions'))).toHaveLength(0);
    expect(h.calls.filter((c) => c.url.includes('/open-apis/im/v1/messages'))).toHaveLength(0);
  });

  it('Positive 2 (Encrypted Webhook): handleInboundWebhook decrypts drive.notice.comment_add_v1 and completes roundtrip', async () => {
    const h = await createRealDocCommentHarness({
      customFetch: (url) => {
        if (url.includes('/comments/batch_query')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                items: [
                  {
                    comment_id: 'cmt_wh_1',
                    is_whole: false,
                    quote: 'Webhook 方案对比',
                    reply_list: {
                      replies: [
                        {
                          reply_id: 'rep_wh_1',
                          user_id: 'ou_alice',
                          content: {
                            elements: [
                              { type: 'person', person: { user_id: 'ou_bot_doc' } },
                              { type: 'text_run', text_run: { text: ' 总结下优缺点' } },
                            ],
                          },
                        },
                      ],
                    },
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        return null;
      },
    });
    cleanups.push(h.cleanup);

    const plainPayload = {
      schema: '2.0',
      header: {
        event_id: 'ev_wh_1',
        event_type: 'drive.notice.comment_add_v1',
        token: 'vtok_doc_e2e',
        app_id: 'cli_doc_e2e',
      },
      event: {
        notice_meta: {
          file_type: 'docx',
          file_token: 'doxcn_prd_1',
          from_user_id: { open_id: 'ou_alice' },
          notice_type: 'add_comment',
        },
        comment_id: 'cmt_wh_1',
        reply_id: 'rep_wh_1',
        is_mentioned: true,
      },
    };
    const encryptedBody = { encrypt: encryptFeishuPayload(plainPayload, 'enc_doc_e2e_key') };
    const signed = signWebhook(encryptedBody, 'enc_doc_e2e_key');

    const ingestRes = await h.dispatcher.handleInboundWebhook(h.installation, encryptedBody, signed.headers, signed.rawBody);
    expect(ingestRes).toMatchObject({ ok: true, duplicate: false });

    const msgId = String(ingestRes.messageId);
    const triggerMsg = await h.db.prisma.message.findUnique({ where: { id: msgId } });
    expect(triggerMsg?.content).toContain('> 划词引用：Webhook 方案对比');

    await h.simulateAgentComplete({
      triggerMessageId: msgId,
      threadId: triggerMsg?.threadId ?? null,
      content: '优点是支持公网无状态部署。',
    });

    const outCall = h.calls.find((c) => c.method === 'POST' && c.url.includes('/comments/cmt_wh_1/replies?'));
    expect(outCall).toBeDefined();
  });

  it('Positive 3 (Multi-turn follow-up + has_more pagination): Turn 2 unmentioned add_reply lands in same Thread without duplicating history', async () => {
    let turn = 1;
    const h = await createRealDocCommentHarness({
      customFetch: (url, method) => {
        if (url.includes('/comments/batch_query')) {
          if (turn === 1) {
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  items: [
                    {
                      comment_id: 'cmt_multi',
                      is_whole: false,
                      quote: '多轮讨论划词',
                      reply_list: {
                        replies: [
                          {
                            reply_id: 'rep_t1',
                            user_id: 'ou_alice',
                            create_time: 1730000010,
                            content: {
                              elements: [
                                { type: 'person', person: { user_id: 'ou_bot_doc' } },
                                { type: 'text_run', text_run: { text: ' 给出两个方案' } },
                              ],
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              }),
              { status: 200 },
            );
          }
          // Turn 2: first screen only returns rep_t1 with has_more=true; rep_bot_1 and rep_t2 are on page 2
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                items: [
                  {
                    comment_id: 'cmt_multi',
                    is_whole: false,
                    quote: '多轮讨论划词',
                    has_more: true,
                    page_token: 'pt_turn2',
                    reply_list: {
                      replies: [
                        {
                          reply_id: 'rep_t1',
                          user_id: 'ou_alice',
                          create_time: 1730000010,
                          content: {
                            elements: [
                              { type: 'person', person: { user_id: 'ou_bot_doc' } },
                              { type: 'text_run', text_run: { text: ' 给出两个方案' } },
                            ],
                          },
                        },
                      ],
                    },
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        if (url.includes('/comments/cmt_multi/replies?') && method === 'GET' && url.includes('page_token=pt_turn2')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                has_more: false,
                items: [
                  {
                    reply_id: 'rep_bot_1',
                    user_id: 'ou_bot_doc',
                    create_time: 1730000020,
                    content: { elements: [{ type: 'text_run', text_run: { text: '方案 A 和方案 B' } }] },
                  },
                  {
                    reply_id: 'rep_t2',
                    user_id: 'ou_alice',
                    create_time: 1730000030,
                    content: { elements: [{ type: 'text_run', text_run: { text: '展开讲讲方案 B' } }] },
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        return null;
      },
    });
    cleanups.push(h.cleanup);

    // Turn 1
    await h.getWsDispatcher().invoke({
      schema: '2.0',
      header: { event_id: 'ev_t1', event_type: 'drive.notice.comment_add_v1', app_id: 'cli_doc_e2e' },
      event: {
        notice_meta: { file_type: 'docx', file_token: 'doxcn_prd_1', from_user_id: { open_id: 'ou_alice' }, notice_type: 'add_comment' },
        comment_id: 'cmt_multi',
        reply_id: 'rep_t1',
        is_mentioned: true,
      },
    });
    const t1Msg = await waitFor(async () =>
      (await h.db.prisma.message.findMany({ where: { channelId: h.channel.id } })).find((m) => m.content.includes('给出两个方案')),
    );
    await h.simulateAgentComplete({ triggerMessageId: t1Msg.id, threadId: t1Msg.threadId, content: '方案 A 和方案 B' });

    // Turn 2: unmentioned add_reply requiring has_more pagination
    turn = 2;
    await h.getWsDispatcher().invoke({
      schema: '2.0',
      header: { event_id: 'ev_t2', event_type: 'drive.notice.comment_add_v1', app_id: 'cli_doc_e2e' },
      event: {
        notice_meta: { file_type: 'docx', file_token: 'doxcn_prd_1', from_user_id: { open_id: 'ou_alice' }, notice_type: 'add_reply' },
        comment_id: 'cmt_multi',
        reply_id: 'rep_t2',
        is_mentioned: false,
      },
    });

    const t2Msg = await waitFor(async () =>
      (await h.db.prisma.message.findMany({ where: { channelId: h.channel.id } })).find((m) => m.content.includes('展开讲讲方案 B')),
    );
    expect(t2Msg.threadId).toBe(t1Msg.threadId);
    expect(h.calls.some((c) => c.method === 'GET' && c.url.includes('/comments/cmt_multi/replies?') && c.url.includes('page_token=pt_turn2'))).toBe(true);

    // Verify no duplicate backfilled rows for rep_t1 or rep_bot_1 in the Thread
    const threadMsgs = await h.db.prisma.message.findMany({
      where: { channelId: h.channel.id, threadId: t1Msg.threadId },
      orderBy: { createdAt: 'asc' },
    });
    expect(threadMsgs).toHaveLength(3); // Turn 1 user + Turn 1 bot + Turn 2 user

    await h.simulateAgentComplete({ triggerMessageId: t2Msg.id, threadId: t2Msg.threadId, content: '方案 B 细节如下' });
    const replyPosts = h.calls.filter((c) => c.method === 'POST' && c.url.includes('/comments/cmt_multi/replies?'));
    expect(replyPosts).toHaveLength(2);
  });

  it('Counterexample 1 (Anti-self-loop): ignores cached outbound reply_id, from_user_id === botOpenId, and fetched user_id === botOpenId', async () => {
    let currentBatchReplyUser = 'ou_alice';
    const h = await createRealDocCommentHarness({
      customFetch: (url) => {
        if (url.includes('/comments/batch_query')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                items: [
                  {
                    comment_id: 'cmt_loop',
                    reply_list: {
                      replies: [
                        {
                          reply_id: 'rep_loop_seed',
                          user_id: currentBatchReplyUser,
                          content: {
                            elements: [
                              { type: 'person', person: { user_id: 'ou_bot_doc' } },
                              { type: 'text_run', text_run: { text: ' 触发自回环测试' } },
                            ],
                          },
                        },
                      ],
                    },
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        return null;
      },
    });
    cleanups.push(h.cleanup);

    // First send an outbound reply so rep_bot_1 enters recentOutboundReplyIds
    await h.feishuAdapter.sendReply(h.installation, {
      chatId: 'doc_comment:docx:doxcn_prd_1',
      replyToMessageId: 'doc_comment:cmt_loop:rep_seed',
      content: 'Bot reply',
    });
    const callsBefore = h.calls.length;

    // 1. Echoed reply_id in memory cache
    const r1 = await h.feishuAdapter.parseDocCommentEvent(h.installation, {
      app_id: 'cli_doc_e2e',
      notice_meta: { file_type: 'docx', file_token: 'doxcn_prd_1', from_user_id: { open_id: 'ou_other' }, notice_type: 'add_reply' },
      comment_id: 'cmt_loop',
      reply_id: 'rep_bot_1',
      is_mentioned: true,
    });
    expect(r1).toEqual({ kind: 'ignore', reason: 'bot_comment_reply' });
    expect(h.calls.length).toBe(callsBefore); // 0 API calls

    // 2. from_user_id.open_id === botOpenId (fresh reply_id not in cache)
    const r2 = await h.feishuAdapter.parseDocCommentEvent(h.installation, {
      app_id: 'cli_doc_e2e',
      notice_meta: { file_type: 'docx', file_token: 'doxcn_prd_1', from_user_id: { open_id: 'ou_bot_doc' }, notice_type: 'add_reply' },
      comment_id: 'cmt_loop',
      reply_id: 'rep_bot_fresh',
      is_mentioned: true,
    });
    expect(r2).toEqual({ kind: 'ignore', reason: 'bot_comment_reply' });
    expect(h.calls.filter((c) => c.url.includes('/comments/batch_query'))).toHaveLength(0);

    // 3. Fetched reply user_id === botOpenId
    currentBatchReplyUser = 'ou_bot_doc';
    const r3 = await h.feishuAdapter.parseDocCommentEvent(h.installation, {
      app_id: 'cli_doc_e2e',
      notice_meta: { file_type: 'docx', file_token: 'doxcn_prd_1', from_user_id: { open_id: 'ou_unknown' }, notice_type: 'add_reply' },
      comment_id: 'cmt_loop',
      reply_id: 'rep_loop_seed',
      is_mentioned: true,
    });
    expect(r3).toEqual({ kind: 'ignore', reason: 'bot_comment_reply' });
    expect(await h.db.prisma.message.count({ where: { channelId: h.channel.id } })).toBe(0);
  });

  it('Counterexample 2 (403 / 99991672 permissions): read & write denials degrade cleanly, log ok=false, and surface in testInstallation/testAndReconnect', async () => {
    let denyRead = true;
    const h = await createRealDocCommentHarness({
      customFetch: (url, method) => {
        if (url.includes('/comments/batch_query')) {
          if (denyRead) {
            return new Response(JSON.stringify({ code: 99991672, msg: 'Missing docs:document.comment:read' }), { status: 403 });
          }
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                items: [
                  {
                    comment_id: 'cmt_perm',
                    reply_list: {
                      replies: [
                        {
                          reply_id: 'rep_perm_1',
                          user_id: 'ou_alice',
                          content: {
                            elements: [
                              { type: 'person', person: { user_id: 'ou_bot_doc' } },
                              { type: 'text_run', text_run: { text: ' 权限测试' } },
                            ],
                          },
                        },
                      ],
                    },
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        if (url.includes('/comments/cmt_perm/replies?') && method === 'POST') {
          return new Response(JSON.stringify({ code: 99991672, msg: 'Missing docs:document.comment:create' }), { status: 403 });
        }
        return null;
      },
    });
    cleanups.push(h.cleanup);

    // Read denied
    const readRes = await h.feishuAdapter.parseDocCommentEvent(h.installation, {
      app_id: 'cli_doc_e2e',
      notice_meta: { file_type: 'docx', file_token: 'doxcn_prd_1', from_user_id: { open_id: 'ou_alice' }, notice_type: 'add_comment' },
      comment_id: 'cmt_perm',
      reply_id: 'rep_perm_1',
      is_mentioned: true,
    });
    expect(readRes).toEqual({ kind: 'ignore', reason: 'doc_comment_permission_denied' });

    const instCheck1 = await h.dispatcher.testInstallation(h.installation);
    const diag1 = instCheck1.checks.find((c) => c.name === 'Feishu Permission Diagnostics');
    expect(diag1?.status).toBe('fail');
    expect(diag1?.detail).toContain('docs:document.comment:read');

    // Allow read, deny write -> agent reply fails cleanly with WorkshopDeliveryLog(ok=false)
    denyRead = false;
    const parsedOk = await h.feishuAdapter.parseDocCommentEvent(h.installation, {
      app_id: 'cli_doc_e2e',
      notice_meta: { file_type: 'docx', file_token: 'doxcn_prd_1', from_user_id: { open_id: 'ou_alice' }, notice_type: 'add_comment' },
      comment_id: 'cmt_perm',
      reply_id: 'rep_perm_1',
      is_mentioned: true,
    });
    const ingested = await h.dispatcher.handleInboundEvent(h.installation, parsedOk, 'feishu');
    const trig = await h.db.prisma.message.findUnique({ where: { id: String(ingested.messageId) } });

    const agentMsg = await h.simulateAgentComplete({
      triggerMessageId: trig!.id,
      threadId: trig!.threadId,
      content: '准备写回评论',
    });

    const failLog = await waitFor(async () =>
      h.db.prisma.workshopDeliveryLog.findFirst({
        where: { installationId: h.installation.id, direction: 'outbound', deliveryId: agentMsg.id, ok: false },
      }),
    );
    expect(failLog.error).toContain('99991672');

    const reconnectRes = await h.wsManager.testAndReconnect(h.installation.id, { waitTimeoutMs: 1000 });
    const wsDiag = reconnectRes.checks.find((c) => c.name === 'Feishu Permission Diagnostics');
    expect(wsDiag?.status).toBe('fail');
    expect(wsDiag?.detail).toContain('docs:document.comment:read');
    expect(wsDiag?.detail).toContain('docs:document.comment:create');
    expect(h.calls.filter((c) => c.url.includes('/reactions'))).toHaveLength(0);
  });

  it('Counterexample 3 (Unmentioned noise & human side-chat isolation): ignores unmentioned add_comment (0 batch_query), non-participated add_reply, and @Alice side-chat', async () => {
    const h = await createRealDocCommentHarness({
      customFetch: (url, _method, body) => {
        if (url.includes('/comments/batch_query')) {
          const cid = (body as { comment_ids?: string[] })?.comment_ids?.[0];
          if (cid === 'cmt_no_bot') {
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  items: [
                    {
                      comment_id: 'cmt_no_bot',
                      reply_list: {
                        replies: [
                          { reply_id: 'r1', user_id: 'ou_alice', content: { elements: [{ type: 'text_run', text_run: { text: '人类评论' } }] } },
                          { reply_id: 'r2', user_id: 'ou_bob', content: { elements: [{ type: 'text_run', text_run: { text: '同意' } }] } },
                        ],
                      },
                    },
                  ],
                },
              }),
              { status: 200 },
            );
          }
          if (cid === 'cmt_side_chat') {
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  items: [
                    {
                      comment_id: 'cmt_side_chat',
                      reply_list: {
                        replies: [
                          { reply_id: 'r1', user_id: 'ou_alice', content: { elements: [{ type: 'person', person: { user_id: 'ou_bot_doc' } }, { type: 'text_run', text_run: { text: ' 看看' } }] } },
                          { reply_id: 'r2', user_id: 'ou_bot_doc', content: { elements: [{ type: 'text_run', text_run: { text: '好的' } }] } },
                          {
                            reply_id: 'r3',
                            user_id: 'ou_bob',
                            content: {
                              elements: [
                                { type: 'person', person: { user_id: 'ou_alice' } },
                                { type: 'text_run', text_run: { text: ' 你下周排期确认一下' } },
                              ],
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              }),
              { status: 200 },
            );
          }
        }
        return null;
      },
    });
    cleanups.push(h.cleanup);

    // 1. add_comment is_mentioned: false -> 0 batch_query
    const r1 = await h.feishuAdapter.parseDocCommentEvent(h.installation, {
      app_id: 'cli_doc_e2e',
      notice_meta: { file_type: 'docx', file_token: 'doxcn_prd_1', from_user_id: { open_id: 'ou_alice' }, notice_type: 'add_comment' },
      comment_id: 'cmt_unmentioned',
      reply_id: 'r0',
      is_mentioned: false,
    });
    expect(r1).toEqual({ kind: 'ignore', reason: 'doc_comment_not_mentioned' });
    expect(h.calls.filter((c) => c.url.includes('/comments/batch_query'))).toHaveLength(0);

    // 2. add_reply where bot never participated
    const r2 = await h.feishuAdapter.parseDocCommentEvent(h.installation, {
      app_id: 'cli_doc_e2e',
      notice_meta: { file_type: 'docx', file_token: 'doxcn_prd_1', from_user_id: { open_id: 'ou_bob' }, notice_type: 'add_reply' },
      comment_id: 'cmt_no_bot',
      reply_id: 'r2',
      is_mentioned: false,
    });
    expect(r2).toEqual({ kind: 'ignore', reason: 'doc_comment_not_mentioned' });

    // 3. add_reply where bot participated but Bob @Alice (non-bot)
    const r3 = await h.feishuAdapter.parseDocCommentEvent(h.installation, {
      app_id: 'cli_doc_e2e',
      notice_meta: { file_type: 'docx', file_token: 'doxcn_prd_1', from_user_id: { open_id: 'ou_bob' }, notice_type: 'add_reply' },
      comment_id: 'cmt_side_chat',
      reply_id: 'r3',
      is_mentioned: false,
    });
    expect(r3).toEqual({ kind: 'ignore', reason: 'doc_comment_mentions_other' });
    expect(await h.db.prisma.message.count({ where: { channelId: h.channel.id } })).toBe(0);
  });

  it('Counterexample 4 (Cross-app / illegal params / duplicate delivery): blocks wrong app_id, injection tokens, and deduplicates replay in PGlite', async () => {
    const h = await createRealDocCommentHarness({
      customFetch: (url) => {
        if (url.includes('/comments/batch_query')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                items: [
                  {
                    comment_id: 'cmt_dup',
                    reply_list: {
                      replies: [
                        {
                          reply_id: 'rep_dup_1',
                          user_id: 'ou_alice',
                          content: {
                            elements: [
                              { type: 'person', person: { user_id: 'ou_bot_doc' } },
                              { type: 'text_run', text_run: { text: ' 去重测试消息' } },
                            ],
                          },
                        },
                      ],
                    },
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        return null;
      },
    });
    cleanups.push(h.cleanup);

    // Cross-app WS ignored
    expect(
      await h.feishuAdapter.parseDocCommentEvent(h.installation, {
        app_id: 'cli_foreign',
        notice_meta: { file_type: 'docx', file_token: 'doxcn_prd_1', notice_type: 'add_comment' },
        comment_id: 'cmt_dup',
        reply_id: 'rep_dup_1',
        is_mentioned: true,
      }),
    ).toEqual({ kind: 'ignore', reason: 'app_id_mismatch' });

    // Cross-app Webhook rejected
    const badWhBody = {
      encrypt: encryptFeishuPayload(
        {
          header: { app_id: 'cli_foreign', event_type: 'drive.notice.comment_add_v1', token: 'vtok_doc_e2e' },
          event: { notice_meta: { file_type: 'docx', file_token: 'doxcn_prd_1', notice_type: 'add_comment' }, comment_id: 'cmt_dup' },
        },
        'enc_doc_e2e_key',
      ),
    };
    const signedBad = signWebhook(badWhBody, 'enc_doc_e2e_key');
    await expect(
      h.dispatcher.handleInboundWebhook(h.installation, badWhBody, signedBad.headers, signedBad.rawBody),
    ).rejects.toThrow('app_id mismatch');

    // Illegal file_type and colon-injection token
    expect(
      await h.feishuAdapter.parseDocCommentEvent(h.installation, {
        app_id: 'cli_doc_e2e',
        notice_meta: { file_type: 'folder', file_token: 'doxcn_prd_1', notice_type: 'add_comment' },
        comment_id: 'cmt_dup',
        is_mentioned: true,
      }),
    ).toEqual({ kind: 'ignore', reason: 'invalid_doc_comment_file_type' });

    expect(
      await h.feishuAdapter.parseDocCommentEvent(h.installation, {
        app_id: 'cli_doc_e2e',
        notice_meta: { file_type: 'docx', file_token: 'doxcn:injected', notice_type: 'add_comment' },
        comment_id: 'cmt_dup',
        is_mentioned: true,
      }),
    ).toEqual({ kind: 'ignore', reason: 'invalid_doc_comment_file_token' });

    // Duplicate delivery deduplicated by WorkshopDeliveryLog
    const validEvent = {
      app_id: 'cli_doc_e2e',
      notice_meta: { file_type: 'docx', file_token: 'doxcn_prd_1', from_user_id: { open_id: 'ou_alice' }, notice_type: 'add_comment' },
      comment_id: 'cmt_dup',
      reply_id: 'rep_dup_1',
      is_mentioned: true,
    };
    const p1 = await h.feishuAdapter.parseDocCommentEvent(h.installation, validEvent);
    const p2 = await h.feishuAdapter.parseDocCommentEvent(h.installation, validEvent);
    const res1 = await h.dispatcher.handleInboundEvent(h.installation, p1, 'feishu');
    const res2 = await h.dispatcher.handleInboundEvent(h.installation, p2, 'feishu');
    expect(res1.duplicate).toBe(false);
    expect(res2.duplicate).toBe(true);
    expect(res2.messageId).toBe(res1.messageId);
  });

  it('Counterexample 5 (Attachment-only reply & docs_link 4xx fallback): emits readable attachment note with 0 IM uploads and retries docs_link 400 as plain text_run', async () => {
    let docsLinkAttempts = 0;
    const h = await createRealDocCommentHarness({
      customFetch: (url, method, body) => {
        if (url.includes('/comments/batch_query')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                items: [
                  {
                    comment_id: 'cmt_edge',
                    reply_list: {
                      replies: [
                        {
                          reply_id: 'rep_edge_1',
                          user_id: 'ou_alice',
                          content: {
                            elements: [
                              { type: 'person', person: { user_id: 'ou_bot_doc' } },
                              { type: 'text_run', text_run: { text: ' 给我发图和链接' } },
                            ],
                          },
                        },
                      ],
                    },
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        if (url.includes('/comments/cmt_edge/replies?') && method === 'POST') {
          const elements = (body as { content?: { elements?: Array<{ type?: string }> } })?.content?.elements ?? [];
          if (elements.some((e) => e.type === 'docs_link')) {
            docsLinkAttempts += 1;
            return new Response(JSON.stringify({ code: 1069002, msg: 'invalid docs_link' }), { status: 400 });
          }
          return new Response(JSON.stringify({ code: 0, data: { reply_id: `rep_edge_out_${docsLinkAttempts + 1}` } }), { status: 200 });
        }
        return null;
      },
    });
    cleanups.push(h.cleanup);

    const parsed = await h.feishuAdapter.parseDocCommentEvent(h.installation, {
      app_id: 'cli_doc_e2e',
      notice_meta: { file_type: 'docx', file_token: 'doxcn_prd_1', from_user_id: { open_id: 'ou_alice' }, notice_type: 'add_comment' },
      comment_id: 'cmt_edge',
      reply_id: 'rep_edge_1',
      is_mentioned: true,
    });
    const ingested = await h.dispatcher.handleInboundEvent(h.installation, parsed, 'feishu');
    const trig = await h.db.prisma.message.findUnique({ where: { id: String(ingested.messageId) } });

    // 1. Attachment-only reply: 0 IM image/file upload calls
    await h.simulateAgentComplete({
      triggerMessageId: trig!.id,
      threadId: trig!.threadId,
      content: '',
      attachments: [{ name: 'diagram.png', mimeType: 'image/png', buffer: PNG_1X1 }],
    });
    const attReply = h.calls.find((c) => c.method === 'PUT' && c.url.includes('/comments/cmt_edge/replies/rep_edge_out_'));
    expect(attReply?.body).toEqual({
      content: {
        elements: [{ type: 'text_run', text_run: { text: '[附件] diagram.png（飞书文档评论暂不支持直接上传文件，请前往 BubAI 查看）' } }],
      },
    });
    expect(h.calls.filter((c) => c.url.includes('/open-apis/im/v1/images') || c.url.includes('/open-apis/im/v1/files'))).toHaveLength(0);

    // 2. docs_link 400 -> automatic plain text_run retry succeeds
    const res = await h.feishuAdapter.sendReply(h.installation, {
      chatId: 'doc_comment:docx:doxcn_prd_1',
      replyToMessageId: 'doc_comment:cmt_edge:rep_edge_1',
      content: '请查看 [外部空间文档](https://acme.feishu.cn/docx/doxcn_no_perm)',
    });
    expect(docsLinkAttempts).toBe(1);
    expect(res).toEqual({ httpStatus: 200, externalMessageId: 'doc_comment:cmt_edge:rep_edge_out_2' });
    const postReplies = h.calls.filter((c) => c.method === 'POST' && c.url.includes('/comments/cmt_edge/replies?'));
    expect(postReplies[postReplies.length - 1]?.body).toEqual({
      content: {
        elements: [{ type: 'text_run', text_run: { text: '请查看 外部空间文档 https://acme.feishu.cn/docx/doxcn_no_perm' } }],
      },
    });
  });

  it('Positive 4 (Bare @Bot in doc comments): preserves bare @Bot follow-up after unmentioned comment and bare @Bot on quote while ignoring unmentioned empty reply', async () => {
    const h = await createRealDocCommentHarness({
      customFetch: (url, _method, body) => {
        if (url.includes('/comments/batch_query')) {
          const cid = (body as { comment_ids?: string[] })?.comment_ids?.[0];
          if (cid === 'cmt_bare_followup') {
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  items: [
                    {
                      comment_id: 'cmt_bare_followup',
                      is_whole: false,
                      quote: '核心结论（仅治理 V4 剧本）',
                      reply_list: {
                        replies: [
                          {
                            reply_id: 'rep_orig',
                            user_id: 'ou_alice',
                            create_time: 1730000100,
                            content: { elements: [{ type: 'text_run', text_run: { text: '所有数据需要基于 V3 项目重新计算' } }] },
                          },
                          {
                            reply_id: 'rep_bare_mention',
                            user_id: 'ou_alice',
                            create_time: 1730000105,
                            content: { elements: [{ type: 'person', person: { user_id: 'ou_bot_doc' } }] },
                          },
                        ],
                      },
                    },
                  ],
                },
              }),
              { status: 200 },
            );
          }
          if (cid === 'cmt_bare_quote') {
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  items: [
                    {
                      comment_id: 'cmt_bare_quote',
                      is_whole: false,
                      quote: 'LCP (P75) 7,063 ms',
                      reply_list: {
                        replies: [
                          {
                            reply_id: 'rep_quote_only_bot',
                            user_id: 'ou_alice',
                            create_time: 1730000200,
                            content: { elements: [{ type: 'person', person: { user_id: 'ou_bot_doc' } }] },
                          },
                        ],
                      },
                    },
                  ],
                },
              }),
              { status: 200 },
            );
          }
          if (cid === 'cmt_unmentioned_empty') {
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  items: [
                    {
                      comment_id: 'cmt_unmentioned_empty',
                      reply_list: {
                        replies: [
                          { reply_id: 'r1', user_id: 'ou_bot_doc', content: { elements: [{ type: 'text_run', text_run: { text: '好的' } }] } },
                          { reply_id: 'r2', user_id: 'ou_alice', content: { elements: [{ type: 'text_run', text_run: { text: '   ' } }] } },
                        ],
                      },
                    },
                  ],
                },
              }),
              { status: 200 },
            );
          }
        }
        return null;
      },
    });
    cleanups.push(h.cleanup);

    // 1. Bare @Bot follow-up after an unmentioned comment -> ingests with prior comment backfilled!
    await h.getWsDispatcher().invoke({
      schema: '2.0',
      header: { event_id: 'ev_bare_1', event_type: 'drive.notice.comment_add_v1', app_id: 'cli_doc_e2e' },
      event: {
        notice_meta: { file_type: 'docx', file_token: 'doxcn_prd_1', from_user_id: { open_id: 'ou_alice' }, notice_type: 'add_reply' },
        comment_id: 'cmt_bare_followup',
        reply_id: 'rep_bare_mention',
        is_mentioned: true,
      },
    });
    const bareTrigger = await waitFor(async () =>
      (await h.db.prisma.message.findMany({ where: { channelId: h.channel.id }, orderBy: { createdAt: 'asc' } }))
        .find((m) => m.content === '[Alice] @bot'),
    );
    const threadMsgs = await h.db.prisma.message.findMany({
      where: { channelId: h.channel.id, threadId: bareTrigger.threadId },
      orderBy: { createdAt: 'asc' },
    });
    expect(threadMsgs.some((m) => m.content.includes('所有数据需要基于 V3 项目重新计算') && m.content.includes('核心结论（仅治理 V4 剧本）'))).toBe(true);

    // 2. Single-comment bare @Bot on highlighted quote -> ingests with quote header + @bot!
    const parsedQuote = await h.feishuAdapter.parseDocCommentEvent(h.installation, {
      app_id: 'cli_doc_e2e',
      notice_meta: { file_type: 'docx', file_token: 'doxcn_prd_1', from_user_id: { open_id: 'ou_alice' }, notice_type: 'add_comment' },
      comment_id: 'cmt_bare_quote',
      reply_id: 'rep_quote_only_bot',
      is_mentioned: true,
    });
    expect(parsedQuote.kind).toBe('message');
    if (parsedQuote.kind === 'message') {
      expect(parsedQuote.message.content).toContain('> 划词引用：LCP (P75) 7,063 ms');
      expect(parsedQuote.message.content).toContain('@bot');
    }

    // 3. Counterexample: unmentioned blank reply in bot-participated thread is STILL ignored as empty_text
    const blankRes = await h.feishuAdapter.parseDocCommentEvent(h.installation, {
      app_id: 'cli_doc_e2e',
      notice_meta: { file_type: 'docx', file_token: 'doxcn_prd_1', from_user_id: { open_id: 'ou_alice' }, notice_type: 'add_reply' },
      comment_id: 'cmt_unmentioned_empty',
      reply_id: 'r2',
      is_mentioned: false,
    });
    expect(blankRes).toEqual({ kind: 'ignore', reason: 'empty_text' });
  });

  it('Positive 5 & Counterexamples (Doc comment placeholder lifecycle): anti-self-loop echo, auxiliary preserves placeholder, multi-chunk PUT+POST, PUT 403 fallback+negative cache, failed turn DELETE cleanup, reactionsEnabled=false bypass', async () => {
    let denyUpdate = false;
    const h = await createRealDocCommentHarness({
      customFetch: (url, method) => {
        if (url.includes('/comments/batch_query')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                items: [
                  {
                    comment_id: 'cmt_ph',
                    reply_list: {
                      replies: [
                        {
                          reply_id: 'rep_ph_u1',
                          user_id: 'ou_alice',
                          content: {
                            elements: [
                              { type: 'person', person: { user_id: 'ou_bot_doc' } },
                              { type: 'text_run', text_run: { text: ' 占位生命周期验证' } },
                            ],
                          },
                        },
                      ],
                    },
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        if (method === 'PUT' && url.includes('/comments/cmt_ph/replies/') && denyUpdate) {
          return new Response(JSON.stringify({ code: 99991672, msg: 'Missing docs:document.comment:update' }), { status: 403 });
        }
        return null;
      },
    });
    cleanups.push(h.cleanup);

    const parsed = await h.feishuAdapter.parseDocCommentEvent(h.installation, {
      app_id: 'cli_doc_e2e',
      notice_meta: { file_type: 'docx', file_token: 'doxcn_prd_1', from_user_id: { open_id: 'ou_alice' }, notice_type: 'add_comment' },
      comment_id: 'cmt_ph',
      reply_id: 'rep_ph_u1',
      is_mentioned: true,
    });
    const ingested = await h.dispatcher.handleInboundEvent(h.installation, parsed, 'feishu');
    const trig = await h.db.prisma.message.findUnique({ where: { id: String(ingested.messageId) } });

    // A. working -> posts 👀 placeholder; echoed WS event for placeholder reply_id is ignored (0 self-loop!)
    await h.dispatcher.handleTurnReactionChanged(h.channel.id, {
      messageId: trig!.id,
      botId: 'agent-doc-bot',
      phase: 'working',
      useAsyncPush: false,
    });
    // Duplicate working on same comment thread coalesces (still only 1 POST!)
    await h.dispatcher.handleTurnReactionChanged(h.channel.id, {
      messageId: trig!.id,
      botId: 'agent-doc-bot',
      phase: 'working',
      useAsyncPush: false,
    });
    expect(h.calls.filter((c) => c.method === 'POST' && c.url.includes('/comments/cmt_ph/replies?'))).toHaveLength(1);
    const echoRes = await h.feishuAdapter.parseDocCommentEvent(h.installation, {
      app_id: 'cli_doc_e2e',
      notice_meta: { file_type: 'docx', file_token: 'doxcn_prd_1', from_user_id: { open_id: 'ou_other' }, notice_type: 'add_reply' },
      comment_id: 'cmt_ph',
      reply_id: 'rep_bot_1',
      is_mentioned: true,
    });
    expect(echoRes).toEqual({ kind: 'ignore', reason: 'bot_comment_reply' });

    // B. Standalone auxiliary reply (isOwnTurn=false) uses POST and preserves placeholder!
    const auxMsg = await h.db.prisma.message.create({
      data: {
        channelId: h.channel.id,
        threadId: trig!.threadId,
        senderAgentId: 'agent-doc-bot',
        replyToId: trig!.id,
        content: '正在拉取最新数据，稍候同步',
        card: { status: 'completed' } as never,
      },
    });
    await h.dispatcher.maybeDispatchOutbound(h.channel.id, {
      id: auxMsg.id,
      senderId: 'agent-doc-bot',
      senderRole: 'agent',
      content: auxMsg.content,
      card: { status: 'completed' },
      justCompleted: true,
    });
    expect(h.calls.filter((c) => c.method === 'PUT' && c.url.includes('/comments/cmt_ph/replies/'))).toHaveLength(0);
    expect(h.calls.filter((c) => c.method === 'POST' && c.url.includes('/comments/cmt_ph/replies?'))).toHaveLength(2);

    // C. Multi-chunk final reply updates placeholder via PUT for chunk 0 and POST for chunk 1
    const longContent = `${'甲'.repeat(2200)}\n\n${'乙'.repeat(2200)}`;
    const finalMsg = await h.db.prisma.message.create({
      data: {
        channelId: h.channel.id,
        threadId: trig!.threadId,
        senderAgentId: 'agent-doc-bot',
        agentRequestId: trig!.id,
        content: longContent,
        card: { status: 'completed', triggerMessageId: trig!.id } as never,
      },
    });
    await h.dispatcher.maybeDispatchOutbound(h.channel.id, {
      id: finalMsg.id,
      senderId: 'agent-doc-bot',
      senderRole: 'agent',
      content: finalMsg.content,
      card: { status: 'completed', triggerMessageId: trig!.id },
      justCompleted: true,
    });
    const putCalls = h.calls.filter((c) => c.method === 'PUT' && c.url.includes('/comments/cmt_ph/replies/rep_bot_1?'));
    expect(putCalls).toHaveLength(1);
    expect(h.calls.filter((c) => c.method === 'POST' && c.url.includes('/comments/cmt_ph/replies?'))).toHaveLength(3);

    // D. Counterexample: failed turn without outbound reply deletes the placeholder cleanly
    const trigFail = await h.db.prisma.message.create({
      data: {
        channelId: h.channel.id,
        threadId: trig!.threadId,
        content: '[Alice] 失败清理测试',
        adapterMeta: {
          bridge: {
            provider: 'feishu',
            installationId: h.installation.id,
            externalChatId: 'doc_comment:docx:doxcn_prd_1',
            externalMessageId: 'doc_comment:cmt_ph:rep_ph_fail',
            externalThreadId: 'cmt_ph',
          },
        } as never,
      },
    });
    await h.dispatcher.handleTurnReactionChanged(h.channel.id, {
      messageId: trigFail.id,
      botId: 'agent-doc-bot',
      phase: 'working',
      useAsyncPush: false,
    });
    await h.dispatcher.handleTurnReactionChanged(h.channel.id, {
      messageId: trigFail.id,
      botId: 'agent-doc-bot',
      phase: 'settled',
      status: 'failed',
      useAsyncPush: false,
    });
    expect(h.calls.filter((c) => c.method === 'DELETE' && c.url.includes('/comments/cmt_ph/replies/'))).toHaveLength(1);

    // E. Counterexample: PUT 403 / 99991672 -> falls back to POST (answer delivered!), deletes stale placeholder, records warning, caches negative TTL
    denyUpdate = true;
    const trigNoPerm = await h.db.prisma.message.create({
      data: {
        channelId: h.channel.id,
        threadId: trig!.threadId,
        content: '[Alice] 无 update 权限降级测试',
        adapterMeta: {
          bridge: {
            provider: 'feishu',
            installationId: h.installation.id,
            externalChatId: 'doc_comment:docx:doxcn_prd_1',
            externalMessageId: 'doc_comment:cmt_ph:rep_ph_noperm',
            externalThreadId: 'cmt_ph',
          },
        } as never,
      },
    });
    await h.dispatcher.handleTurnReactionChanged(h.channel.id, {
      messageId: trigNoPerm.id,
      botId: 'agent-doc-bot',
      phase: 'working',
      useAsyncPush: false,
    });
    const postsBeforeFallback = h.calls.filter((c) => c.method === 'POST' && c.url.includes('/comments/cmt_ph/replies?')).length;
    const fallbackAgent = await h.db.prisma.message.create({
      data: {
        channelId: h.channel.id,
        threadId: trig!.threadId,
        senderAgentId: 'agent-doc-bot',
        agentRequestId: trigNoPerm.id,
        content: '降级直发正文，不能丢失',
        card: { status: 'completed', triggerMessageId: trigNoPerm.id } as never,
      },
    });
    const delivered = await h.dispatcher.maybeDispatchOutbound(h.channel.id, {
      id: fallbackAgent.id,
      senderId: 'agent-doc-bot',
      senderRole: 'agent',
      content: fallbackAgent.content,
      card: { status: 'completed', triggerMessageId: trigNoPerm.id },
      justCompleted: true,
    });
    expect(delivered).toBe(true);
    const postsAfterFallback = h.calls.filter((c) => c.method === 'POST' && c.url.includes('/comments/cmt_ph/replies?'));
    expect(postsAfterFallback).toHaveLength(postsBeforeFallback + 1);
    expect(postsAfterFallback[postsAfterFallback.length - 1]?.body).toEqual({
      content: { elements: [{ type: 'text_run', text_run: { text: '降级直发正文，不能丢失' } }] },
    });
    expect(h.calls.filter((c) => c.method === 'DELETE' && c.url.includes('/comments/cmt_ph/replies/'))).toHaveLength(2);
    const diag = (await h.dispatcher.testInstallation(h.installation)).checks.find((c) => c.name === 'Feishu Permission Diagnostics');
    expect(diag?.status).toBe('fail');
    expect(diag?.detail).toContain('docs:document.comment:update');

    // Negative TTL cached: next working call creates 0 placeholder POSTs
    const postsBeforeCachedSkip = postsAfterFallback.length;
    const trigCachedSkip = await h.db.prisma.message.create({
      data: {
        channelId: h.channel.id,
        threadId: trig!.threadId,
        content: '[Alice] 缓存跳过测试',
        adapterMeta: {
          bridge: {
            provider: 'feishu',
            installationId: h.installation.id,
            externalChatId: 'doc_comment:docx:doxcn_prd_1',
            externalMessageId: 'doc_comment:cmt_ph:rep_ph_cached_skip',
            externalThreadId: 'cmt_ph',
          },
        } as never,
      },
    });
    await h.dispatcher.handleTurnReactionChanged(h.channel.id, {
      messageId: trigCachedSkip.id,
      botId: 'agent-doc-bot',
      phase: 'working',
      useAsyncPush: false,
    });
    expect(h.calls.filter((c) => c.method === 'POST' && c.url.includes('/comments/cmt_ph/replies?'))).toHaveLength(postsBeforeCachedSkip);

    // F. Counterexample: reactionsEnabled=false skips placeholder completely
    await h.db.prisma.workshopInstallation.update({
      where: { id: h.installation.id },
      data: {
        configJson: JSON.stringify({
          appId: 'cli_doc_e2e_no_rxn',
          domain: 'feishu',
          connectionMode: 'long_connection',
          targetChannelId: h.channel.id,
          reactionsEnabled: false,
        }),
      },
    });
    const trigDisabled = await h.db.prisma.message.create({
      data: {
        channelId: h.channel.id,
        threadId: trig!.threadId,
        content: '[Alice] 关闭 reactions 测试',
        adapterMeta: {
          bridge: {
            provider: 'feishu',
            installationId: h.installation.id,
            externalChatId: 'doc_comment:docx:doxcn_prd_1',
            externalMessageId: 'doc_comment:cmt_ph:rep_ph_disabled',
            externalThreadId: 'cmt_ph',
          },
        } as never,
      },
    });
    const worked = await h.dispatcher.handleTurnReactionChanged(h.channel.id, {
      messageId: trigDisabled.id,
      botId: 'agent-doc-bot',
      phase: 'working',
      useAsyncPush: false,
    });
    expect(worked).toBe(false);
    expect(h.calls.filter((c) => c.method === 'POST' && c.url.includes('/comments/cmt_ph/replies?'))).toHaveLength(postsBeforeCachedSkip);
  });

  it('Positive 6 & Counterexamples (Real TurnSettlementService): in-place PUT beats settleTurnReaction (0 premature DELETE), async failed turn notifies Feishu without agent dispatch loop, and follow-up context filters bot working placeholder', async () => {
    let phase: 'first' | 'followup' = 'first';
    const h = await createRealDocCommentHarness({
      customFetch: (url) => {
        if (url.includes('/comments/batch_query')) {
          const replies =
            phase === 'first'
              ? [
                  {
                    reply_id: 'rep_ts_u1',
                    user_id: 'ou_alice',
                    content: {
                      elements: [
                        { type: 'person', person: { user_id: 'ou_bot_doc' } },
                        { type: 'text_run', text_run: { text: ' 把图片换成飞书画板' } },
                      ],
                    },
                  },
                ]
              : [
                  {
                    reply_id: 'rep_ts_u1',
                    user_id: 'ou_alice',
                    content: {
                      elements: [
                        { type: 'person', person: { user_id: 'ou_bot_doc' } },
                        { type: 'text_run', text_run: { text: ' 把图片换成飞书画板' } },
                      ],
                    },
                  },
                  {
                    reply_id: 'rep_bot_1',
                    user_id: 'ou_bot_doc',
                    content: {
                      elements: [{ type: 'text_run', text_run: { text: DOC_COMMENT_WORKING_PLACEHOLDER_TEXT } }],
                    },
                  },
                  {
                    reply_id: 'rep_ts_u2',
                    user_id: 'ou_alice',
                    content: {
                      elements: [
                        { type: 'person', person: { user_id: 'ou_bot_doc' } },
                        { type: 'text_run', text_run: { text: ' 看看 3 项修复有没有初步结论？' } },
                      ],
                    },
                  },
                ];
          return new Response(
            JSON.stringify({ code: 0, data: { items: [{ comment_id: 'cmt_real_settle', reply_list: { replies } }] } }),
            { status: 200 },
          );
        }
        return null;
      },
    });
    cleanups.push(h.cleanup);

    const events = new EventEmitter2();
    const emittedCreated: MessageCreatedEvent[] = [];
    events.on(EventNames.MessageCreated, (evt: MessageCreatedEvent) => {
      emittedCreated.push(evt);
      void h.dispatcher.onMessageCreated(evt);
    });
    events.on(EventNames.TurnReactionChanged, (evt: TurnReactionChangedEvent) =>
      h.dispatcher.onTurnReactionChanged(evt),
    );

    const messageMapper = new MessageMapper(new PrismaMessageRepository(h.db.prisma));
    const turnReactions = new TurnReactionsService(h.db.prisma, mockAppConfig(os.tmpdir()), messageMapper, events);
    const broadcast = { broadcastChannel: vi.fn(async () => {}) };
    const turnState = new TurnStateService(h.db.prisma as never, broadcast as never, messageMapper as never, turnReactions);
    const settlement = new TurnSettlementService(
      h.db.prisma as never,
      events,
      broadcast as never,
      { isBotChannelMember: vi.fn(async () => true) } as never,
      messageMapper,
      turnReactions,
      turnState,
      new AgentMentionPolicy(h.db.prisma as never),
      { removeTurnPermissions: vi.fn(async () => {}), clearActiveTurn: vi.fn() } as never,
      { settleRunInTransaction: vi.fn(async () => null), emitUpdated: vi.fn(async () => {}) } as never,
    );

    // 1. First comment arrives -> markTurnWorking creates 👀 placeholder (rep_bot_1)
    const parsed1 = await h.feishuAdapter.parseDocCommentEvent(h.installation, {
      app_id: 'cli_doc_e2e',
      notice_meta: { file_type: 'docx', file_token: 'doxcn_prd_1', from_user_id: { open_id: 'ou_alice' }, notice_type: 'add_comment' },
      comment_id: 'cmt_real_settle',
      reply_id: 'rep_ts_u1',
      is_mentioned: true,
    });
    const ingested1 = await h.dispatcher.handleInboundEvent(h.installation, parsed1, 'feishu');
    const trig1 = await h.db.prisma.message.findUnique({ where: { id: String(ingested1.messageId) } });
    await turnReactions.markTurnWorking({ channel: h.channel, messageId: trig1!.id, botId: 'agent-doc-bot', useAsyncPush: true });
    await waitFor(async () => h.calls.find((c) => c.method === 'POST' && c.url.includes('/comments/cmt_real_settle/replies?')));

    // 2. Follow-up comment arrives while 👀 placeholder exists -> backfill MUST filter out bot's placeholder text!
    phase = 'followup';
    const parsed2 = await h.feishuAdapter.parseDocCommentEvent(h.installation, {
      app_id: 'cli_doc_e2e',
      notice_meta: { file_type: 'docx', file_token: 'doxcn_prd_1', from_user_id: { open_id: 'ou_alice' }, notice_type: 'add_reply' },
      comment_id: 'cmt_real_settle',
      reply_id: 'rep_ts_u2',
      is_mentioned: true,
    });
    expect(parsed2.kind).toBe('message');
    if (parsed2.kind === 'message') {
      const ctxTexts = (parsed2.message.contextMessages ?? []).map((m) => m.content);
      expect(ctxTexts.some((t) => t.includes(DOC_COMMENT_WORKING_PLACEHOLDER_TEXT))).toBe(false);
      expect(ctxTexts.some((t) => t.includes('把图片换成飞书画板'))).toBe(true);
    }
    const ingested2 = await h.dispatcher.handleInboundEvent(h.installation, parsed2, 'feishu');
    const trig2 = await h.db.prisma.message.findUnique({ where: { id: String(ingested2.messageId) } });

    // 3. Real TurnSettlementService.completeActiveWorkingTurn(completed) -> MUST update placeholder IN-PLACE via PUT with ZERO premature DELETE!
    const turn1Id = randomUUID();
    const ctx1 = {
      threadId: trig1!.threadId,
      triggerMessageId: trig1!.id,
      agentRequestId: trig1!.id,
      attachmentSourceId: trig1!.id,
      botId: 'agent-doc-bot',
      botName: 'DocReviewBot',
      startedAt: Date.now() - 1000,
      phase: 'working' as const,
      initialAdapterMeta: null,
      nextHop: 0,
    };
    await h.db.prisma.asyncAgentTurn.create({
      data: { id: turn1Id, channelId: h.channel.id, context: ctx1 as unknown as Prisma.InputJsonValue },
    });
    turnState.setActiveTurn(turn1Id, { ...ctx1, turnId: turn1Id, channelId: h.channel.id });
    await settlement.completeActiveWorkingTurn(
      turnState.getActiveTurn(turn1Id)!,
      { content: '画板已替换为 P5SrwSGoDhRXnBb10Vvmt8mmyce', status: 'completed' },
      { requireChannelMembership: false },
    );
    await waitFor(async () => h.calls.find((c) => c.method === 'PUT' && c.url.includes('/comments/cmt_real_settle/replies/rep_bot_1?')));
    expect(h.calls.filter((c) => c.method === 'DELETE' && c.url.includes('/comments/cmt_real_settle/replies/'))).toHaveLength(0);
    expect(h.calls.filter((c) => c.method === 'POST' && c.url.includes('/comments/cmt_real_settle/replies?'))).toHaveLength(1);

    // 4. Counterexample: Real TurnSettlementService.completeActiveWorkingTurn(failed) -> notifies Feishu via PUT (not silently swallowed!) and sets dispatchAgents: false (no @mention loop!)
    await turnReactions.markTurnWorking({ channel: h.channel, messageId: trig2!.id, botId: 'agent-doc-bot', useAsyncPush: true });
    await waitFor(async () => h.calls.filter((c) => c.method === 'POST' && c.url.includes('/comments/cmt_real_settle/replies?')).length >= 2);
    const turn2Id = randomUUID();
    const ctx2 = {
      threadId: trig2!.threadId,
      triggerMessageId: trig2!.id,
      agentRequestId: trig2!.id,
      attachmentSourceId: trig2!.id,
      botId: 'agent-doc-bot',
      botName: 'DocReviewBot',
      startedAt: Date.now() - 500,
      phase: 'working' as const,
      initialAdapterMeta: null,
      nextHop: 0,
    };
    await h.db.prisma.asyncAgentTurn.create({
      data: { id: turn2Id, channelId: h.channel.id, context: ctx2 as unknown as Prisma.InputJsonValue },
    });
    turnState.setActiveTurn(turn2Id, { ...ctx2, turnId: turn2Id, channelId: h.channel.id });
    emittedCreated.length = 0;

    await settlement.completeActiveWorkingTurn(
      turnState.getActiveTurn(turn2Id)!,
      { content: '下游执行异常：连接超时 @DocReviewBot', status: 'failed' },
      { requireChannelMembership: false },
    );

    const failPut = await waitFor(async () =>
      h.calls.find((c) => c.method === 'PUT' && c.url.includes('/comments/cmt_real_settle/replies/rep_bot_2?')),
    );
    expect(JSON.stringify(failPut.body)).toContain('⚠️ 下游执行异常：连接超时');
    expect(emittedCreated).toHaveLength(1);
    expect(emittedCreated[0]!.options?.dispatchAgents).toBe(false);
    expect(h.calls.filter((c) => c.method === 'DELETE' && c.url.includes('/comments/cmt_real_settle/replies/'))).toHaveLength(0);
  });
});
