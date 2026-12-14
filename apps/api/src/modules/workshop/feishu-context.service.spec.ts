import type { ChatPrismaClient, MessageAttachment } from '@bubai/db';
import { describe, expect, it, vi } from 'vitest';
import type { UploadsService } from '../uploads/services/uploads.service.js';
import { FeishuContextService, type FeishuApiClient, type FeishuCredentials } from './feishu-context.service.js';
import {
  CARD_EMBEDDED_PLACEHOLDER,
  CARD_UPGRADE_FALLBACK,
  FeishuProtocol,
} from './feishu-protocol.policy.js';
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

  it('expands nested merge_forward with userCardContent:true 500 fallback, per-sub v2 card recovery, and downloads sub-message images under rootMessageId', async () => {
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);

      // Parent merge_forward with userCardContent:true returns Lark 500 / code 2200
      if (url.includes('/open-apis/im/v1/messages/om_mf_root?') && url.includes('card_msg_content_type=user_card_content')) {
        return jsonResponse({ code: 2200, msg: 'internal error' }, 500);
      }
      // Fallback userCardContent:false returns full descendant tree with degraded interactive sub-card
      if (url.includes('/open-apis/im/v1/messages/om_mf_root?')) {
        return jsonResponse({
          code: 0,
          data: {
            items: [
              {
                message_id: 'om_mf_root',
                msg_type: 'merge_forward',
                body: { content: 'Merged and Forwarded Message' },
                sender: { id: 'ou_alice', sender_type: 'user', sender_name: 'Alice' },
              },
              {
                message_id: 'om_sub_txt',
                upper_message_id: 'om_mf_root',
                msg_type: 'text',
                body: { content: JSON.stringify({ text: '<p>排查开始</p>' }) },
                sender: { id: 'ou_alice', sender_type: 'user', sender_name: 'Alice' },
              },
              {
                message_id: 'om_sub_nested',
                upper_message_id: 'om_mf_root',
                msg_type: 'merge_forward',
                body: { content: 'Merged and Forwarded Message' },
                sender: { id: 'ou_bob', sender_type: 'user', sender_name: 'Bob' },
              },
              {
                message_id: 'om_sub_card',
                upper_message_id: 'om_sub_nested',
                msg_type: 'interactive',
                body: {
                  content: JSON.stringify({
                    elements: [[{ tag: 'text', text: `${CARD_UPGRADE_FALLBACK}，以查看内容` }]],
                  }),
                },
                sender: { id: 'cli_other_bot', sender_type: 'app', sender_name: 'AlertBot' },
              },
              {
                message_id: 'om_sub_img',
                upper_message_id: 'om_sub_nested',
                msg_type: 'image',
                body: { content: JSON.stringify({ image_key: 'img_sub_1' }) },
                sender: { id: 'ou_bob', sender_type: 'user', sender_name: 'Bob' },
              },
            ],
          },
        });
      }
      // Per-sub refetch with userCardContent:true recovers real v2 card
      if (url.includes('/open-apis/im/v1/messages/om_sub_card?') && url.includes('card_msg_content_type=user_card_content')) {
        return jsonResponse({
          code: 0,
          data: {
            items: [
              {
                message_id: 'om_sub_card',
                msg_type: 'interactive',
                body: {
                  content: JSON.stringify({
                    schema: '2.0',
                    header: { title: { content: '告警详情' } },
                    body: { elements: [{ tag: 'markdown', content: 'CPU 98%' }] },
                  }),
                },
              },
            ],
          },
        });
      }
      // Sub-message image MUST be downloaded via top-level rootMessageId (om_mf_root), NOT om_sub_img
      if (url.includes('/open-apis/im/v1/messages/om_mf_root/resources/img_sub_1?type=image')) {
        return binaryResponse(PNG_HEADER_BYTES, 'image/png');
      }
      if (url.includes('/open-apis/contact/v3/users/')) {
        return jsonResponse({ code: 0, data: { user: { name: 'Sender' } } });
      }
      return jsonResponse({ code: 404, msg: `unexpected ${url}` }, 404);
    });

    const client: FeishuApiClient = {
      fetchTenantAccessToken: vi.fn().mockResolvedValue('t-token'),
      getFetch: () => fetchMock as unknown as typeof fetch,
    };

    const contextService = new FeishuContextService();
    const res = await contextService.enrichInboundContext(client, CREDS, {
      chatId: 'oc_dm_1',
      chatType: 'dm',
      messageId: 'om_mf_root',
      messageType: 'merge_forward',
      rawContent: 'Merged and Forwarded Message',
      senderExternalId: 'ou_alice',
      triggerText: '[合并转发消息]',
      triggerMediaRefs: [],
      contextHistoryLimit: 15,
    });

    expect(res.content).toContain('<forwarded_messages>');
    expect(res.content).toContain('<p id="A" open_id="ou_alice" type="user" name="Alice" />');
    expect(res.content).toContain('<p id="B" open_id="ou_bob" type="user" name="Bob" />');
    expect(res.content).toContain('<p id="C" open_id="cli_other_bot" type="app" name="AlertBot" />');
    expect(res.content).toContain('<msg from="A">排查开始</msg>');
    expect(res.content).toContain('<msg from="B" type="merged_forward">');
    expect(res.content).toContain('告警详情');
    expect(res.content).toContain('CPU 98%');
    expect(res.content).toContain('<msg from="B">[图片]</msg>');
    expect(res.attachments).toHaveLength(1);
    expect(res.attachments[0]?.mimeType).toBe('image/png');
    expect(requestedUrls.some((u) => u.includes('/messages/om_sub_img/resources/'))).toBe(false);
    expect(requestedUrls.some((u) => u.includes('/messages/om_mf_root/resources/img_sub_1'))).toBe(true);
    expect(
      requestedUrls
        .filter((u) => u.includes('/open-apis/im/v1/messages/om_mf_root?'))
        .every((u) => u.includes('with_sender_name=true')),
    ).toBe(true);

    // Empty / failed merge_forward gracefully falls back to [合并转发消息]
    const emptyClient: FeishuApiClient = {
      fetchTenantAccessToken: vi.fn().mockResolvedValue('t-token'),
      getFetch: () => vi.fn(async () => jsonResponse({ code: 500, msg: 'err' }, 500)) as unknown as typeof fetch,
    };
    const fallback = await contextService.expandMergeForward(emptyClient, CREDS, 'om_broken');
    expect(fallback).toEqual({ text: '[合并转发消息]', mediaRefs: [] });
  });

  it('backfills missing merge_forward participant names via FeishuContextService.resolveUserName with cache and 403 negative cache', async () => {
    const contactCalls: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/open-apis/im/v1/messages/om_mf_noname?')) {
        return jsonResponse({
          code: 0,
          data: {
            items: [
              {
                message_id: 'om_mf_noname',
                msg_type: 'merge_forward',
                body: { content: 'Merged and Forwarded Message' },
                sender: { id: 'ou_1', sender_type: 'user' },
              },
              {
                message_id: 'om_c1',
                upper_message_id: 'om_mf_noname',
                msg_type: 'text',
                body: { content: JSON.stringify({ text: '第一条' }) },
                sender: { id: 'ou_missing_1', sender_type: 'user' },
              },
              {
                message_id: 'om_c2',
                upper_message_id: 'om_mf_noname',
                msg_type: 'text',
                body: { content: JSON.stringify({ text: '第二条' }) },
                sender: { id: 'ou_missing_1', sender_type: 'user' },
              },
              {
                message_id: 'om_c3',
                upper_message_id: 'om_mf_noname',
                msg_type: 'text',
                body: { content: JSON.stringify({ text: '已有姓名' }) },
                sender: { id: 'ou_named_2', sender_type: 'user', sender_name: 'Bob Direct' },
              },
              {
                message_id: 'om_c4',
                upper_message_id: 'om_mf_noname',
                msg_type: 'text',
                body: { content: JSON.stringify({ text: '机器人通知' }) },
                sender: { id: 'cli_notify_bot', sender_type: 'app' },
              },
            ],
          },
        });
      }
      if (url.includes('/open-apis/contact/v3/users/')) {
        contactCalls.push(url);
        if (url.includes('ou_missing_1')) {
          return jsonResponse({ code: 0, data: { user: { name: '张三' } } });
        }
      }
      return jsonResponse({ code: 404, msg: `unexpected ${url}` }, 404);
    });

    const client: FeishuApiClient = {
      fetchTenantAccessToken: vi.fn().mockResolvedValue('t-token'),
      getFetch: () => fetchMock as unknown as typeof fetch,
    };
    const contextService = new FeishuContextService();
    const expanded1 = await contextService.expandMergeForward(client, CREDS, 'om_mf_noname');
    expect(expanded1.text).toContain('<p id="A" open_id="ou_missing_1" type="user" name="张三" />');
    expect(expanded1.text).toContain('<p id="B" open_id="ou_named_2" type="user" name="Bob Direct" />');
    expect(expanded1.text).toContain('<p id="C" open_id="cli_notify_bot" type="app" />');
    // Only queried ou_missing_1 once (not ou_named_2 and not app cli_notify_bot)
    expect(contactCalls).toHaveLength(1);

    // Second expansion hits userNameCache -> zero additional Contact API calls
    await contextService.expandMergeForward(client, CREDS, 'om_mf_noname');
    expect(contactCalls).toHaveLength(1);

    // 403 negative cache short-circuits subsequent missing users immediately
    const deniedCalls: string[] = [];
    const deniedFetch = vi.fn(async (input: string | URL | Request): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/open-apis/im/v1/messages/om_mf_denied?')) {
        return jsonResponse({
          code: 0,
          data: {
            items: [
              {
                message_id: 'om_d1',
                upper_message_id: 'om_mf_denied',
                msg_type: 'text',
                body: { content: JSON.stringify({ text: 'u1' }) },
                sender: { id: 'ou_deny_1', sender_type: 'user' },
              },
              {
                message_id: 'om_d2',
                upper_message_id: 'om_mf_denied',
                msg_type: 'text',
                body: { content: JSON.stringify({ text: 'u2' }) },
                sender: { id: 'ou_deny_2', sender_type: 'user' },
              },
              {
                message_id: 'om_d3',
                upper_message_id: 'om_mf_denied',
                msg_type: 'text',
                body: { content: JSON.stringify({ text: 'u3' }) },
                sender: { id: 'ou_deny_3', sender_type: 'user' },
              },
            ],
          },
        });
      }
      if (url.includes('/open-apis/contact/v3/users/')) {
        deniedCalls.push(url);
        return jsonResponse({ code: 99991672, msg: 'Access denied' }, 403);
      }
      return jsonResponse({ code: 404, msg: 'not found' }, 404);
    });

    const deniedClient: FeishuApiClient = {
      fetchTenantAccessToken: vi.fn().mockResolvedValue('t-token'),
      getFetch: () => deniedFetch as unknown as typeof fetch,
    };
    const deniedContext = new FeishuContextService();
    const deniedExpanded = await deniedContext.expandMergeForward(deniedClient, CREDS, 'om_mf_denied');
    expect(deniedExpanded.text).toContain('<p id="A" open_id="ou_deny_1" type="user" />');
    expect(deniedExpanded.text).toContain('<p id="C" open_id="ou_deny_3" type="user" />');
    // Strictly 1 Contact API call before 403 negative cache short-circuits ou_deny_2 and ou_deny_3
    expect(deniedCalls).toHaveLength(1);
  });

  it('recovers interactive upgrade-fallback cards without leaking ghost shell images and resolves nonsupport triggers', async () => {
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      if (url.includes('/open-apis/im/v1/messages/om_card_1?') && url.includes('card_msg_content_type=user_card_content')) {
        return jsonResponse({
          code: 0,
          data: {
            items: [
              {
                message_id: 'om_card_1',
                msg_type: 'interactive',
                body: {
                  content: JSON.stringify({
                    schema: '2.0',
                    header: { title: { content: '发布单 #42' } },
                    body: {
                      elements: [
                        { tag: 'markdown', content: '值班人:' },
                        { tag: 'img', image_key: 'img_real_chart' },
                      ],
                    },
                  }),
                },
              },
            ],
          },
        });
      }
      if (url.includes('/open-apis/im/v1/messages/om_card_1?')) {
        return jsonResponse({
          code: 0,
          data: {
            items: [
              {
                message_id: 'om_card_1',
                msg_type: 'interactive',
                body: {
                  content: JSON.stringify({
                    elements: [
                      [{ tag: 'img', image_key: 'img_ghost_shell' }],
                      [{ tag: 'text', text: '值班人: 李四' }],
                      [{ tag: 'text', text: `${CARD_UPGRADE_FALLBACK}，以查看内容` }],
                    ],
                  }),
                },
              },
            ],
          },
        });
      }
      if (url.includes('/open-apis/im/v1/messages/om_card_1/resources/img_real_chart')) {
        return binaryResponse(PNG_HEADER_BYTES, 'image/png');
      }
      if (url.includes('/open-apis/im/v1/messages/om_pure_fallback?')) {
        return jsonResponse({
          code: 0,
          data: {
            items: [
              {
                message_id: 'om_pure_fallback',
                msg_type: 'interactive',
                body: {
                  content: JSON.stringify({
                    elements: [
                      [
                        { tag: 'img', image_key: 'img_ghost_only' },
                        { tag: 'text', text: `${CARD_UPGRADE_FALLBACK}，以查看内容` },
                      ],
                    ],
                  }),
                },
              },
            ],
          },
        });
      }
      if (url.includes('/open-apis/im/v1/messages/om_nonsupport?')) {
        return jsonResponse({
          code: 0,
          data: {
            items: [
              {
                message_id: 'om_nonsupport',
                msg_type: 'text',
                body: { content: JSON.stringify({ text: '恢复后的真实文本' }) },
              },
            ],
          },
        });
      }
      return jsonResponse({ code: 404, msg: 'not found' }, 404);
    });

    const client: FeishuApiClient = {
      fetchTenantAccessToken: vi.fn().mockResolvedValue('t-token'),
      getFetch: () => fetchMock as unknown as typeof fetch,
    };

    const contextService = new FeishuContextService();
    const res = await contextService.enrichInboundContext(client, CREDS, {
      chatId: 'oc_dm_1',
      chatType: 'dm',
      messageId: 'om_card_1',
      messageType: 'interactive',
      rawContent: JSON.stringify({
        elements: [
          [
            { tag: 'img', image_key: 'img_ghost_shell' },
            { tag: 'text', text: `${CARD_UPGRADE_FALLBACK}，以查看内容` },
          ],
        ],
      }),
      triggerText: `${CARD_UPGRADE_FALLBACK}，以查看内容`,
      triggerMediaRefs: [{ kind: 'image', key: 'img_ghost_shell' }],
      contextHistoryLimit: 15,
    });

    expect(res.content).toContain('发布单 #42');
    expect(res.content).toContain('值班人: 李四');
    expect(res.content).toContain(CARD_EMBEDDED_PLACEHOLDER);
    expect(res.attachments).toHaveLength(1);
    expect(requestedUrls.some((u) => u.includes('img_ghost_shell'))).toBe(false);
    expect(requestedUrls.some((u) => u.includes('img_real_chart'))).toBe(true);

    // Pure client-only fallback card falls back to CARD_EMBEDDED_PLACEHOLDER with 0 attachments
    const pureRes = await contextService.enrichInboundContext(client, CREDS, {
      chatId: 'oc_dm_1',
      chatType: 'dm',
      messageId: 'om_pure_fallback',
      messageType: 'interactive',
      rawContent: JSON.stringify({
        elements: [[{ tag: 'text', text: `${CARD_UPGRADE_FALLBACK}，以查看内容` }]],
      }),
      triggerText: `${CARD_UPGRADE_FALLBACK}，以查看内容`,
      triggerMediaRefs: [{ kind: 'image', key: 'img_ghost_only' }],
      contextHistoryLimit: 15,
    });
    expect(pureRes.content).toBe(CARD_EMBEDDED_PLACEHOLDER);
    expect(pureRes.attachments).toEqual([]);
    expect(requestedUrls.some((u) => u.includes('img_ghost_only'))).toBe(false);

    // Real-time nonsupport resolves via fetchMessageDetail
    const nonsupportRes = await contextService.enrichInboundContext(client, CREDS, {
      chatId: 'oc_dm_1',
      chatType: 'dm',
      messageId: 'om_nonsupport',
      messageType: 'nonsupport',
      rawContent: '{}',
      triggerText: '[Unsupported Feishu message type: nonsupport]',
      triggerMediaRefs: [],
      contextHistoryLimit: 15,
    });
    expect(nonsupportRes.content).toBe('恢复后的真实文本');
  });

  it('skips own app 2.0 card in group history, uses sender_name without Contact API, and fetches only parentId in DM without full chat list', async () => {
    const nowMs = Date.now();
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      if (url.includes('/open-apis/im/v1/chats/oc_grp_hist')) {
        return jsonResponse({ code: 0, data: { name: '测试群' } });
      }
      if (url.includes('/open-apis/im/v1/messages?')) {
        return jsonResponse({
          code: 0,
          data: {
            items: [
              {
                message_id: 'om_self_app_by_appid',
                msg_type: 'interactive',
                create_time: String(nowMs - 10_000),
                body: { content: JSON.stringify({ elements: [[{ tag: 'text', text: `${CARD_UPGRADE_FALLBACK}` }]] }) },
                sender: { id: CREDS.appId, sender_type: 'app', sender_name: 'BubSelf' },
              },
              {
                message_id: 'om_self_app_by_openid',
                msg_type: 'interactive',
                create_time: String(nowMs - 15_000),
                body: { content: JSON.stringify({ elements: [[{ tag: 'text', text: '旧卡片' }]] }) },
                sender: { id: 'ou_bot_self', sender_type: 'app', sender_name: 'BubSelf' },
              },
              {
                message_id: 'om_third_party_bot',
                msg_type: 'text',
                create_time: String(nowMs - 20_000),
                body: { content: JSON.stringify({ text: 'CI 构建成功' }) },
                sender: { id: 'cli_ci_bot', sender_type: 'app', sender_name: 'CI Bot' },
              },
              {
                message_id: 'om_human_1',
                msg_type: 'text',
                create_time: String(nowMs - 30_000),
                body: { content: JSON.stringify({ text: '麻烦看看 CI' }) },
                sender: { id: 'ou_alice', sender_type: 'user', sender_name: 'Alice Direct' },
              },
            ],
          },
        });
      }
      if (url.includes('/open-apis/im/v1/messages/om_quoted_bot_card?') && url.includes('card_msg_content_type=user_card_content')) {
        return jsonResponse({
          code: 0,
          data: {
            items: [
              {
                message_id: 'om_quoted_bot_card',
                msg_type: 'interactive',
                create_time: String(nowMs - 5_000),
                body: {
                  content: JSON.stringify({
                    schema: '2.0',
                    body: { elements: [{ tag: 'markdown', content: '这是 Bot 自己发的真实 2.0 回答' }] },
                  }),
                },
                sender: { id: CREDS.appId, sender_type: 'app', sender_name: 'BubSelf' },
              },
            ],
          },
        });
      }
      if (url.includes('/open-apis/im/v1/messages/om_quoted_bot_card?')) {
        return jsonResponse({
          code: 0,
          data: {
            items: [
              {
                message_id: 'om_quoted_bot_card',
                msg_type: 'interactive',
                create_time: String(nowMs - 5_000),
                body: {
                  content: JSON.stringify({
                    elements: [[{ tag: 'text', text: `${CARD_UPGRADE_FALLBACK}，以查看内容` }]],
                  }),
                },
                sender: { id: CREDS.appId, sender_type: 'app', sender_name: 'BubSelf' },
              },
            ],
          },
        });
      }
      if (url.includes('/open-apis/contact/v3/users/ou_trigger')) {
        return jsonResponse({ code: 0, data: { user: { name: 'TriggerUser' } } });
      }
      return jsonResponse({ code: 404, msg: `unexpected ${url}` }, 404);
    });

    const client: FeishuApiClient = {
      fetchTenantAccessToken: vi.fn().mockResolvedValue('t-token'),
      getFetch: () => fetchMock as unknown as typeof fetch,
    };

    const contextService = new FeishuContextService();
    const grpRes = await contextService.enrichInboundContext(client, CREDS, {
      chatId: 'oc_grp_hist',
      chatType: 'group',
      messageId: 'om_trigger_grp',
      createTimeRaw: String(nowMs),
      senderExternalId: 'ou_trigger',
      botOpenId: 'ou_bot_self',
      triggerText: '总结下',
      triggerMediaRefs: [],
      contextHistoryLimit: 15,
    });

    expect(grpRes.contextMessages.map((m) => m.externalMessageId)).toEqual([
      'om_human_1',
      'om_third_party_bot',
    ]);
    expect(grpRes.contextMessages[0]?.senderName).toBe('Alice Direct');
    expect(grpRes.contextMessages[1]?.senderName).toBe('CI Bot');
    // History list passed with_sender_name=true and did NOT hit Contact API for Alice or CI Bot
    expect(requestedUrls.some((u) => u.includes('/open-apis/im/v1/messages?') && u.includes('with_sender_name=true'))).toBe(true);
    expect(requestedUrls.some((u) => u.includes('/contact/v3/users/ou_alice'))).toBe(false);
    expect(requestedUrls.some((u) => u.includes('/contact/v3/users/cli_ci_bot'))).toBe(false);

    // DM with parentId (quoting own bot's 2.0 card): MUST NOT fetch full DM chat list,
    // and MUST include & recover the explicitly quoted bot card via resolveInteractiveCard!
    requestedUrls.length = 0;
    const dmRes = await contextService.enrichInboundContext(client, CREDS, {
      chatId: 'oc_dm_quote',
      chatType: 'dm',
      messageId: 'om_dm_reply',
      parentId: 'om_quoted_bot_card',
      createTimeRaw: String(nowMs),
      senderExternalId: 'ou_trigger',
      botOpenId: 'ou_bot_self',
      triggerText: '展开说下这段',
      triggerMediaRefs: [],
      contextHistoryLimit: 15,
    });

    expect(requestedUrls.some((u) => u.includes('/open-apis/im/v1/messages?'))).toBe(false);
    expect(dmRes.contextMessages).toHaveLength(1);
    expect(dmRes.contextMessages[0]).toMatchObject({
      externalMessageId: 'om_quoted_bot_card',
      senderName: 'BubSelf',
      content: '这是 Bot 自己发的真实 2.0 回答',
      isQuotedParent: true,
    });
  });

  it('keeps DM topic replies inside continuous DM thread and avoids splitting bare root_id quote bubbles in group chats', async () => {
    const harness = createBridgeHarness({ targetChannelId: 'ch-shared' });

    await harness.bridgeService.ingestMessage('org-1', 'user-1', {
      installationId: 'inst-1',
      provider: 'feishu',
      externalChatId: 'oc_dm_cont',
      externalMessageId: 'om_dm_1',
      chatType: 'dm',
      senderExternalId: 'ou_1',
      content: 'DM first message',
    });
    await harness.bridgeService.ingestMessage('org-1', 'user-1', {
      installationId: 'inst-1',
      provider: 'feishu',
      externalChatId: 'oc_dm_cont',
      externalMessageId: 'om_dm_topic_2',
      externalThreadId: 'omt_dm_topic_1',
      externalRootId: 'om_unseen_bot_card',
      externalParentId: 'om_unseen_bot_card',
      chatType: 'dm',
      senderExternalId: 'ou_1',
      content: 'DM reply inside topic on bot card',
    });

    const dm1 = harness.messages.find(
      (m) => (m.adapterMeta?.bridge as { externalMessageId?: string } | undefined)?.externalMessageId === 'om_dm_1',
    );
    const dm2 = harness.messages.find(
      (m) => (m.adapterMeta?.bridge as { externalMessageId?: string } | undefined)?.externalMessageId === 'om_dm_topic_2',
    );
    expect(dm1?.threadId).toBeTruthy();
    expect(dm2?.threadId).toBe(dm1?.threadId);
    expect((dm2?.adapterMeta?.bridge as { externalThreadId?: string } | undefined)?.externalThreadId).toBe('omt_dm_topic_1');

    await harness.bridgeService.ingestMessage('org-1', 'user-1', {
      installationId: 'inst-1',
      provider: 'feishu',
      externalChatId: 'oc_grp_quote',
      externalChatName: 'Group Quote',
      externalMessageId: 'om_grp_1',
      chatType: 'group',
      senderExternalId: 'ou_1',
      content: 'Group top-level message',
    });
    await harness.bridgeService.ingestMessage('org-1', 'user-1', {
      installationId: 'inst-1',
      provider: 'feishu',
      externalChatId: 'oc_grp_quote',
      externalChatName: 'Group Quote',
      externalMessageId: 'om_grp_quote_2',
      externalRootId: 'om_old_unseen_root',
      externalParentId: 'om_old_unseen_root',
      chatType: 'group',
      senderExternalId: 'ou_2',
      content: 'Group quote bubble without thread_id',
    });

    const grp1 = harness.messages.find(
      (m) => (m.adapterMeta?.bridge as { externalMessageId?: string } | undefined)?.externalMessageId === 'om_grp_1',
    );
    const grp2 = harness.messages.find(
      (m) => (m.adapterMeta?.bridge as { externalMessageId?: string } | undefined)?.externalMessageId === 'om_grp_quote_2',
    );
    expect(grp1?.threadId).toBeTruthy();
    expect(grp2?.threadId).toBe(grp1?.threadId);
  });
});
