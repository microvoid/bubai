import type { ChatPrismaClient, MessageAttachment } from '@bubai/db';
import { describe, expect, it, vi } from 'vitest';
import type { UploadsService } from '../uploads/services/uploads.service.js';
import { FeishuContextService, type FeishuApiClient, type FeishuCredentials } from './feishu-context.service.js';
import { FeishuProtocol } from './feishu-protocol.policy.js';
import { WorkshopBridgeThreadService } from './workshop-bridge-thread.service.js';
import { WorkshopBridgeService } from './workshop-bridge.service.js';

const PNG_HEADER_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);

const CREDS: FeishuCredentials = {
  appId: 'cli_test_app',
  appSecret: 'sec_test_secret',
  domain: 'feishu',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function binaryResponse(buf: Buffer, contentType: string, disposition?: string): Response {
  const headers: Record<string, string> = {
    'content-type': contentType,
    'content-length': String(buf.length),
  };
  if (disposition) {
    headers['content-disposition'] = disposition;
  }
  return new Response(new Uint8Array(buf), { status: 200, headers });
}

interface StoredMessage {
  id: string;
  channelId: string;
  threadId: string | null;
  senderUserId: string | null;
  content: string;
  attachments: MessageAttachment[] | null;
  adapterMeta: Record<string, unknown> | null;
  deletedAt: Date | null;
  createdAt: Date;
}

interface StoredBinding {
  id: string;
  organizationId: string | null;
  installationId: string;
  platform: string;
  externalChatId: string;
  bubChannelId: string;
  botId: string | null;
  syncMode: string;
}

function createBridgeHarness(options: {
  installationId?: string;
  organizationId?: string;
  targetChannelId: string;
  botId?: string;
}) {
  const installationId = options.installationId ?? 'inst-1';
  const organizationId = options.organizationId ?? 'org-1';
  const targetChannelId = options.targetChannelId;
  const botId = options.botId ?? 'bot-1';

  const messages: StoredMessage[] = [];
  const bindings: StoredBinding[] = [];
  const deliveryLogs: Array<{ id: string; installationId: string; direction: string; deliveryId: string; turnId: string | null }> = [];
  let seq = 0;

  const prisma = {
    workshopInstallation: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        where.id === installationId
          ? {
              id: installationId,
              organizationId,
              botId,
              configJson: JSON.stringify({
                targetChannelId,
                threadIsolation: 'auto',
                contextHistoryLimit: 15,
              }),
            }
          : null,
      ),
    },
    workshopDeliveryLog: {
      findFirst: vi.fn(
        async ({
          where,
        }: {
          where: { installationId: string; direction: string; deliveryId: string };
        }) => {
          const hit = deliveryLogs.find(
            (l) =>
              l.installationId === where.installationId &&
              l.direction === where.direction &&
              l.deliveryId === where.deliveryId,
          );
          return hit ? { id: `log-${hit.deliveryId}`, turnId: hit.turnId } : null;
        },
      ),
      create: vi.fn(
        async ({
          data,
        }: {
          data: { installationId: string; direction: string; deliveryId: string; turnId: string | null };
        }) => {
          const rec = { id: `log-${deliveryLogs.length + 1}`, ...data };
          deliveryLogs.push(rec);
          return rec;
        },
      ),
      update: vi.fn(
        async ({ where, data }: { where: { id: string }; data: { turnId?: string | null } }) => {
          const target = deliveryLogs.find((l) => l.id === where.id);
          if (target && 'turnId' in data) target.turnId = data.turnId ?? null;
          return target ?? { id: where.id, ...data };
        },
      ),
    },
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
    externalChannelBinding: {
      findUnique: vi.fn(
        async ({
          where,
        }: {
          where: {
            installationId_platform_externalChatId: {
              installationId: string;
              platform: string;
              externalChatId: string;
            };
          };
        }) => {
          const k = where.installationId_platform_externalChatId;
          return (
            bindings.find(
              (b) =>
                b.installationId === k.installationId &&
                b.platform === k.platform &&
                b.externalChatId === k.externalChatId,
            ) ?? null
          );
        },
      ),
      create: vi.fn(async ({ data }: { data: Omit<StoredBinding, 'id'> }) => {
        const created: StoredBinding = { id: `bind-${bindings.length + 1}`, ...data };
        bindings.push(created);
        return created;
      }),
    },
    channel: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        where.id === targetChannelId
          ? {
              id: targetChannelId,
              name: 'target-channel',
              organizationId,
              archived: false,
              visibility: 'public',
              kind: 'channel',
            }
          : null,
      ),
    },
    channelMember: {
      findFirst: vi.fn().mockResolvedValue({ id: 'cm-1' }),
      create: vi.fn(),
    },
    message: {
      findMany: vi.fn(
        async ({
          where,
        }: {
          where: { channelId?: string; threadId?: string | null; deletedAt?: null };
        }) => {
          return messages
            .filter((m) => {
              if (where.channelId !== undefined && m.channelId !== where.channelId) return false;
              if ('threadId' in where && m.threadId !== where.threadId) return false;
              if (where.deletedAt === null && m.deletedAt !== null) return false;
              return true;
            })
            .slice()
            .reverse();
        },
      ),
      create: vi.fn(
        async ({
          data,
        }: {
          data: {
            channelId: string;
            threadId?: string | null;
            senderUserId?: string | null;
            content: string;
            attachments?: MessageAttachment[] | null;
            adapterMeta?: Record<string, unknown> | null;
          };
        }) => {
          seq += 1;
          const row: StoredMessage = {
            id: `msg-${seq}`,
            channelId: data.channelId,
            threadId: data.threadId ?? null,
            senderUserId: data.senderUserId ?? null,
            content: data.content,
            attachments: data.attachments ?? null,
            adapterMeta: data.adapterMeta ?? null,
            deletedAt: null,
            createdAt: new Date(Date.now() + seq),
          };
          messages.push(row);
          return row;
        },
      ),
    },
  } as unknown as ChatPrismaClient;

  let uploadSeq = 0;
  const storeServerUpload = vi.fn(
    async ({
      file,
      channelId,
    }: {
      file: { originalname: string; mimetype: string; size: number; buffer: Buffer };
      channelId: string;
    }): Promise<MessageAttachment> => {
      uploadSeq += 1;
      const id = `att-${uploadSeq}`;
      return {
        id,
        name: file.originalname,
        mimeType: file.mimetype,
        size: file.size,
        url: `/api/uploads/organization/${organizationId}/uploads/channel/${channelId}/2026/12/${id}-${file.originalname}`,
      };
    },
  );
  const uploadsService = { storeServerUpload } as unknown as UploadsService;

  const bridgeService = new WorkshopBridgeService(
    prisma,
    undefined,
    undefined,
    uploadsService,
    new WorkshopBridgeThreadService(),
  );

  return { prisma, bridgeService, messages, bindings, storeServerUpload };
}

describe('FeishuProtocol.extractMessagePayload', () => {
  it('strips bot @mention while preserving other @username mentions', () => {
    const raw = JSON.stringify({ text: '@_user_1 请协助 @_user_2 查看一下' });
    const res = FeishuProtocol.extractMessagePayload('text', raw, {
      botOpenId: 'ou_bot_1',
      mentions: [
        { key: '@_user_1', name: 'BubBot', id: { open_id: 'ou_bot_1' } },
        { key: '@_user_2', name: '张三', id: { open_id: 'ou_user_2' } },
      ],
    });
    expect(res).toEqual({
      text: '请协助 @张三 查看一下',
      mediaRefs: [],
    });
  });

  it('extracts image and file mediaRefs', () => {
    const imgRes = FeishuProtocol.extractMessagePayload(
      'image',
      JSON.stringify({ image_key: 'img_v3_abc' }),
    );
    expect(imgRes).toEqual({
      text: '',
      mediaRefs: [{ kind: 'image', key: 'img_v3_abc' }],
    });

    const fileRes = FeishuProtocol.extractMessagePayload(
      'file',
      JSON.stringify({ file_key: 'file_v3_xyz', file_name: 'spec.pdf' }),
    );
    expect(fileRes).toEqual({
      text: '',
      mediaRefs: [{ kind: 'file', key: 'file_v3_xyz', fileName: 'spec.pdf' }],
    });
  });

  it('extracts post rich text with embedded img and at nodes', () => {
    const postRaw = JSON.stringify({
      zh_cn: {
        title: '需求变更',
        content: [
          [
            { tag: 'at', user_id: 'ou_bot_1', user_name: 'BubBot' },
            { tag: 'text', text: ' 同步给 ' },
            { tag: 'at', user_id: 'ou_alice', user_name: 'Alice' },
            { tag: 'img', image_key: 'img_post_1' },
          ],
        ],
      },
    });
    const res = FeishuProtocol.extractMessagePayload('post', postRaw, {
      botOpenId: 'ou_bot_1',
    });
    expect(res).toEqual({
      text: '需求变更\n同步给 @Alice',
      mediaRefs: [{ kind: 'image', key: 'img_post_1' }],
    });
  });

  it('extracts interactive card header, markdown, and img elements', () => {
    const cardRaw = JSON.stringify({
      header: { title: { content: '告警通知' } },
      elements: [
        { tag: 'markdown', content: '服务延迟升高' },
        { tag: 'img', img_key: 'img_card_1' },
      ],
    });
    const res = FeishuProtocol.extractMessagePayload('interactive', cardRaw);
    expect(res).toEqual({
      text: '告警通知\n服务延迟升高',
      mediaRefs: [{ kind: 'image', key: 'img_card_1' }],
    });
  });
});

describe('FeishuContextService & WorkshopBridgeService integration', () => {
  it('backfills chat info, history with PNG attachment, writes isolatedThread, and deduplicates on re-trigger', async () => {
    const nowMs = Date.now();
    const fetchMock = vi.fn(async (input: string | URL | Request): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/open-apis/im/v1/chats/oc_group_1')) {
        return jsonResponse({ code: 0, data: { name: '研发讨论群' } });
      }
      if (url.includes('/open-apis/im/v1/messages?')) {
        return jsonResponse({
          code: 0,
          data: {
            items: [
              {
                message_id: 'om_hist_img',
                msg_type: 'image',
                create_time: String(nowMs - 30_000),
                body: { content: JSON.stringify({ image_key: 'img_hist_png' }) },
                sender: { id: 'ou_alice' },
              },
              {
                message_id: 'om_hist_txt',
                msg_type: 'text',
                create_time: String(nowMs - 60_000),
                body: { content: JSON.stringify({ text: '大家看下这张截图' }) },
                sender: { id: 'ou_alice' },
              },
            ],
          },
        });
      }
      if (url.includes('/open-apis/im/v1/messages/om_hist_img/resources/img_hist_png')) {
        return binaryResponse(PNG_HEADER_BYTES, 'application/octet-stream');
      }
      if (url.includes('/open-apis/contact/v3/users/ou_alice')) {
        return jsonResponse({ code: 0, data: { user: { name: 'Alice' } } });
      }
      if (url.includes('/open-apis/contact/v3/users/ou_bob')) {
        return jsonResponse({ code: 0, data: { user: { name: 'Bob' } } });
      }
      return jsonResponse({ code: 404, msg: 'not found' }, 404);
    });

    const client: FeishuApiClient = {
      fetchTenantAccessToken: vi.fn().mockResolvedValue('t-token'),
      getFetch: () => fetchMock as unknown as typeof fetch,
    };

    const contextService = new FeishuContextService();
    const enriched1 = await contextService.enrichInboundContext(client, CREDS, {
      chatId: 'oc_group_1',
      chatType: 'group',
      messageId: 'om_trigger_1',
      createTimeRaw: String(nowMs),
      senderExternalId: 'ou_bob',
      botOpenId: 'ou_bot_1',
      triggerText: '帮我分析下',
      triggerMediaRefs: [],
      contextHistoryLimit: 15,
    });

    expect(enriched1.externalChatName).toBe('研发讨论群');
    expect(enriched1.senderName).toBe('Bob');
    expect(enriched1.contextMessages).toHaveLength(2);
    expect(enriched1.contextMessages[1]?.attachments?.[0]?.mimeType).toBe('image/png');

    const harness = createBridgeHarness({ targetChannelId: 'ch-target-1' });
    await harness.bridgeService.ingestMessage('org-1', 'user-1', {
      installationId: 'inst-1',
      provider: 'feishu',
      externalChatId: 'oc_group_1',
      externalChatName: enriched1.externalChatName,
      externalMessageId: 'om_trigger_1',
      chatType: 'group',
      senderExternalId: 'ou_bob',
      senderName: enriched1.senderName,
      content: enriched1.content,
      attachments: enriched1.attachments,
      contextMessages: enriched1.contextMessages,
    });

    expect(harness.storeServerUpload).toHaveBeenCalledTimes(1);
    const anchor = harness.messages.find(
      (m) => (m.adapterMeta?.bridge as { isThreadAnchor?: boolean } | undefined)?.isThreadAnchor,
    );
    expect(anchor).toBeDefined();
    expect(
      (anchor?.adapterMeta?.bridge as { isolatedThread?: boolean } | undefined)?.isolatedThread,
    ).toBe(true);

    const backfilledImgMsg = harness.messages.find(
      (m) =>
        (m.adapterMeta?.bridge as { externalMessageId?: string } | undefined)?.externalMessageId ===
        'om_hist_img',
    );
    expect(backfilledImgMsg?.threadId).toBe(anchor?.id);
    expect(backfilledImgMsg?.attachments).toHaveLength(1);
    expect(backfilledImgMsg?.attachments?.[0]?.mimeType).toBe('image/png');

    const countAfterFirst = harness.messages.length;

    // Re-trigger in same group with overlapping history -> history must be deduplicated
    await harness.bridgeService.ingestMessage('org-1', 'user-1', {
      installationId: 'inst-1',
      provider: 'feishu',
      externalChatId: 'oc_group_1',
      externalChatName: enriched1.externalChatName,
      externalMessageId: 'om_trigger_2',
      chatType: 'group',
      senderExternalId: 'ou_bob',
      senderName: enriched1.senderName,
      content: '再补充一个问题',
      contextMessages: enriched1.contextMessages,
    });

    // Only the new trigger message should be added (no duplicate anchor or history messages)
    expect(harness.messages.length).toBe(countAfterFirst + 1);
    expect(harness.storeServerUpload).toHaveBeenCalledTimes(1);
  });

  it('routes two different Feishu groups to the same targetChannelId into two separate Threads', async () => {
    const harness = createBridgeHarness({ targetChannelId: 'ch-shared' });

    await harness.bridgeService.ingestMessage('org-1', 'user-1', {
      installationId: 'inst-1',
      provider: 'feishu',
      externalChatId: 'oc_group_A',
      externalChatName: 'Group A',
      externalMessageId: 'om_a_1',
      chatType: 'group',
      senderExternalId: 'ou_1',
      content: 'Hello from A',
    });

    await harness.bridgeService.ingestMessage('org-1', 'user-1', {
      installationId: 'inst-1',
      provider: 'feishu',
      externalChatId: 'oc_group_B',
      externalChatName: 'Group B',
      externalMessageId: 'om_b_1',
      chatType: 'group',
      senderExternalId: 'ou_2',
      content: 'Hello from B',
    });

    const msgA = harness.messages.find(
      (m) =>
        (m.adapterMeta?.bridge as { externalMessageId?: string } | undefined)?.externalMessageId ===
        'om_a_1',
    );
    const msgB = harness.messages.find(
      (m) =>
        (m.adapterMeta?.bridge as { externalMessageId?: string } | undefined)?.externalMessageId ===
        'om_b_1',
    );

    expect(msgA?.channelId).toBe('ch-shared');
    expect(msgB?.channelId).toBe('ch-shared');
    expect(msgA?.threadId).toBeTruthy();
    expect(msgB?.threadId).toBeTruthy();
    expect(msgA?.threadId).not.toBe(msgB?.threadId);
  });

  it('reuses original BubAI Thread when Feishu reply root_id points to an existing externalMessageId', async () => {
    const harness = createBridgeHarness({ targetChannelId: 'ch-shared' });

    await harness.bridgeService.ingestMessage('org-1', 'user-1', {
      installationId: 'inst-1',
      provider: 'feishu',
      externalChatId: 'oc_group_A',
      externalChatName: 'Group A',
      externalMessageId: 'om_root_1',
      chatType: 'group',
      senderExternalId: 'ou_1',
      content: 'Original question',
    });

    const originalMsg = harness.messages.find(
      (m) =>
        (m.adapterMeta?.bridge as { externalMessageId?: string } | undefined)?.externalMessageId ===
        'om_root_1',
    );
    expect(originalMsg?.threadId).toBeTruthy();

    await harness.bridgeService.ingestMessage('org-1', 'user-1', {
      installationId: 'inst-1',
      provider: 'feishu',
      externalChatId: 'oc_group_A',
      externalChatName: 'Group A',
      externalMessageId: 'om_reply_2',
      externalRootId: 'om_root_1',
      externalParentId: 'om_root_1',
      chatType: 'group',
      senderExternalId: 'ou_2',
      content: 'Follow-up reply',
    });

    const replyMsg = harness.messages.find(
      (m) =>
        (m.adapterMeta?.bridge as { externalMessageId?: string } | undefined)?.externalMessageId ===
        'om_reply_2',
    );
    expect(replyMsg?.threadId).toBe(originalMsg?.threadId);
  });

  it('gracefully degrades when chats, messages, resources, and contact APIs return 403 / code 99991672', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/resources/')) {
        return jsonResponse({ code: 99991672, msg: 'Access denied' }, 403);
      }
      return jsonResponse({ code: 99991672, msg: 'Access denied' }, 403);
    });

    const client: FeishuApiClient = {
      fetchTenantAccessToken: vi.fn().mockResolvedValue('t-token'),
      getFetch: () => fetchMock as unknown as typeof fetch,
    };

    const contextService = new FeishuContextService();
    const res = await contextService.enrichInboundContext(client, CREDS, {
      chatId: 'oc_denied',
      chatType: 'group',
      messageId: 'om_denied_1',
      senderExternalId: 'ou_denied_user',
      botOpenId: 'ou_bot_1',
      triggerText: '',
      triggerMediaRefs: [{ kind: 'image', key: 'img_denied_1' }],
      contextHistoryLimit: 15,
    });

    expect(res.externalChatName).toBeUndefined();
    expect(res.senderName).toBeUndefined();
    expect(res.contextMessages).toEqual([]);
    expect(res.attachments).toEqual([]);
    expect(res.content).toBe('[飞书图片]');
  });
});
