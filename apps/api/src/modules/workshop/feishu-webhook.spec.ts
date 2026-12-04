import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { FeishuProtocol } from './feishu-protocol.policy.js';
import { FeishuWebhookService } from './feishu-webhook.service.js';
import { WorkshopBridgeService } from './workshop-bridge.service.js';

function encryptFeishuForTest(payload: Record<string, unknown>, encryptKey: string): string {
  const key = createHash('sha256').update(encryptKey, 'utf8').digest();
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-cbc', key, iv);
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(payload), 'utf8'),
    cipher.final(),
  ]);
  return Buffer.concat([iv, encrypted]).toString('base64');
}

describe('FeishuWebhookService helpers', () => {
  it('decrypts AES-256-CBC Feishu encrypted event payloads', () => {
    const plain = { type: 'url_verification', challenge: 'ch_12345', token: 'tok_abc' };
    const encrypted = encryptFeishuForTest(plain, 'my-encrypt-key');
    expect(FeishuProtocol.decryptPayload(encrypted, 'my-encrypt-key')).toEqual(plain);
  });

  it('extracts text & post payloads and strips @_user_N placeholders', () => {
    expect(
      FeishuProtocol.extractText('text', JSON.stringify({ text: '@_user_1 帮我查下报错' })),
    ).toBe('帮我查下报错');
    expect(
      FeishuProtocol.extractText(
        'post',
        JSON.stringify({
          zh_cn: {
            title: '部署通知',
            content: [
              [
                { tag: 'text', text: '@_user_1 查看 ' },
                { tag: 'a', text: '日志', href: 'https://example.com/log' },
              ],
            ],
          },
        }),
      ),
    ).toBe('部署通知\n查看 [日志](https://example.com/log)');
  });

  it('detects terminal agent replies and ignores running/human payloads', () => {
    expect(
      FeishuProtocol.isTerminalAgentPayload({
        senderRole: 'agent',
        content: 'All done!',
        card: { status: 'completed' },
        justCompleted: true,
      }),
    ).toBe(true);
    expect(
      FeishuProtocol.isTerminalAgentPayload({
        senderRole: 'agent',
        content: 'Working...',
        card: { status: 'running' },
      }),
    ).toBe(false);
    expect(
      FeishuProtocol.isTerminalAgentPayload({
        senderRole: 'human',
        content: 'Hello',
      }),
    ).toBe(false);
  });
});

describe('FeishuWebhookService inbound & outbound flow', () => {
  it('handles encrypted url_verification, inbound im.message.receive_v1, and outbound Feishu reply', async () => {
    const deliveryLogs: Array<Record<string, unknown>> = [];
    const prisma = {
      workshopDeliveryLog: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          deliveryLogs.push(data);
          return { id: `log-${deliveryLogs.length}`, ...data };
        }),
        findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
          return (
            deliveryLogs.find(
              (d) =>
                d.installationId === where.installationId &&
                d.direction === where.direction &&
                d.deliveryId === where.deliveryId,
            ) ?? null
          );
        }),
      },
      externalChannelBinding: {
        findFirst: vi.fn(async () => ({
          installationId: 'inst-feishu-1',
          platform: 'feishu',
          externalChatId: 'oc_chat_1',
          bubChannelId: 'ch-shadow-1',
          botId: 'bot-1',
        })),
      },
      workshopInstallation: {
        findUnique: vi.fn(async () => ({
          id: 'inst-feishu-1',
          organizationId: 'org-1',
          pluginId: 'bub.feishu-bridge',
          enabled: true,
          botId: 'bot-1',
          configJson: JSON.stringify({ appId: 'cli_test_app', domain: 'feishu' }),
          createdBy: 'user-1',
        })),
      },
    };

    const secrets: Record<string, string> = {
      appSecret: 'sec_test_123',
      encryptKey: 'enc_key_123',
      verificationToken: 'ver_tok_123',
    };
    const vault = {
      getSecret: vi.fn(async (_id: string, key: string) => secrets[key] ?? null),
    };
    const bridge = {
      ingestMessage: vi.fn(async (_org: string | null, _actor: string | null, dto: { externalChatId: string }) => ({
        ok: true,
        duplicate: false,
        channelId: dto.externalChatId === 'oc_group_1' ? 'ch-group-1' : 'ch-shadow-1',
        messageId: 'msg-bub-1',
      })),
    };

    const service = new FeishuWebhookService(prisma as never, vault as never, bridge as never);

    const installation = {
      id: 'inst-feishu-1',
      organizationId: 'org-1',
      botId: 'bot-1',
      configJson: JSON.stringify({ appId: 'cli_test_app', domain: 'feishu' }),
      createdBy: 'user-1',
    };

    // 1. Encrypted url_verification
    const encryptedChallenge = encryptFeishuForTest(
      { type: 'url_verification', challenge: 'ok_challenge', token: 'ver_tok_123' },
      'enc_key_123',
    );
    const verifyRes = await service.handleInboundEvent(installation, {
      encrypt: encryptedChallenge,
    });
    expect(verifyRes).toEqual({ challenge: 'ok_challenge' });

    // 2. Inbound im.message.receive_v1
    const inboundRes = await service.handleInboundEvent(installation, {
      header: {
        event_id: 'evt-1',
        event_type: 'im.message.receive_v1',
        token: 'ver_tok_123',
      },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_alice' } },
        message: {
          message_id: 'om_msg_1',
          chat_id: 'oc_chat_1',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: 'Hello from Feishu' }),
        },
      },
    });
    expect(inboundRes).toMatchObject({ ok: true, channelId: 'ch-shadow-1' });
    expect(bridge.ingestMessage).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      expect.objectContaining({
        provider: 'feishu',
        externalChatId: 'oc_chat_1',
        externalMessageId: 'om_msg_1',
        content: 'Hello from Feishu',
        targetBotId: 'bot-1',
        chatType: 'dm',
        mentionedBot: false,
      }),
    );

    // 2b. Non-mentioned group message is forwarded with chatType='group', mentionedBot=false
    await service.handleInboundEvent(installation, {
      header: {
        event_id: 'evt-2',
        event_type: 'im.message.receive_v1',
        token: 'ver_tok_123',
      },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_bob' } },
        message: {
          message_id: 'om_msg_group_1',
          chat_id: 'oc_group_1',
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: 'Group chat without mention' }),
        },
      },
    });
    expect(bridge.ingestMessage).toHaveBeenLastCalledWith(
      'org-1',
      'user-1',
      expect.objectContaining({
        provider: 'feishu',
        externalChatId: 'oc_group_1',
        externalMessageId: 'om_msg_group_1',
        senderExternalId: 'ou_bob',
        chatType: 'group',
        mentionedBot: false,
      }),
    );

    // 3. Outbound agent reply -> Feishu Open API (token + reply card) + idempotent dedup
    const fetchCalls: Array<{ url: string; body: string }> = [];
    service.setFetchForTest(
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = String(url);
        fetchCalls.push({ url: urlStr, body: String(init?.body ?? '') });
        if (urlStr.includes('tenant_access_token')) {
          return new Response(
            JSON.stringify({ code: 0, tenant_access_token: 't-token-xyz', expire: 7200 }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ code: 0, data: { message_id: 'om_reply_1' } }), {
          status: 200,
        });
      }) as typeof fetch,
    );

    const sentFirst = await service.maybeDispatchOutbound('ch-shadow-1', {
      id: 'msg-agent-final-1',
      senderId: 'bot-1',
      senderRole: 'agent',
      content: 'Hi from BubAI!',
      card: { status: 'completed' },
      justCompleted: true,
    });
    expect(sentFirst).toBe(true);
    expect(fetchCalls.length).toBe(2);
    expect(fetchCalls[1]?.url).toContain('/open-apis/im/v1/messages/om_msg_1/reply');

    // Second dispatch for same message ID is deduplicated
    const sentSecond = await service.maybeDispatchOutbound('ch-shadow-1', {
      id: 'msg-agent-final-1',
      senderId: 'bot-1',
      senderRole: 'agent',
      content: 'Hi from BubAI!',
      card: { status: 'completed' },
      justCompleted: true,
    });
    expect(sentSecond).toBe(false);
    expect(fetchCalls.length).toBe(2);
  });

  it('maps ownerOpenId to actorUserId, sets non-owner senderUserId to null, and respects channel reply policy', async () => {
    const createdMembers: Array<Record<string, unknown>> = [];
    const createdMessages: Array<Record<string, unknown>> = [];
    const emittedEvents: Array<{ name: string; event: { options?: Record<string, unknown> } }> = [];

    const prisma = {
      workshopInstallation: {
        findUnique: vi.fn(async () => ({
          id: 'inst-1',
          organizationId: 'org-1',
          botId: 'bot-1',
          configJson: JSON.stringify({ ownerOpenId: 'ou_owner' }),
        })),
      },
      workshopDeliveryLog: {
        findFirst: vi.fn(async () => null),
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => data),
      },
      externalChannelBinding: {
        findUnique: vi.fn(async () => null),
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
          id: 'bind-1',
          ...data,
        })),
      },
      channel: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
          id: 'ch-1',
          ...data,
        })),
      },
      channelMember: {
        findFirst: vi.fn(async () => null),
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          createdMembers.push(data);
          return data;
        }),
      },
      message: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          const row = { id: `msg-${createdMessages.length + 1}`, ...data };
          createdMessages.push(row);
          return row;
        }),
      },
    };
    const events = {
      emitAsync: vi.fn(async (name: string, event: { options?: Record<string, unknown> }) => {
        emittedEvents.push({ name, event });
      }),
    };
    const messageMapper = {
      formatMessageRow: vi.fn((row: Record<string, unknown>) => ({ id: row.id })),
    };

    const bridge = new WorkshopBridgeService(prisma as never, events as never, messageMapper as never);

    // Non-owner in group without @mention
    await bridge.ingestMessage('org-1', 'u-owner', {
      installationId: 'inst-1',
      provider: 'feishu',
      externalChatId: 'oc_group_1',
      externalMessageId: 'om_1',
      senderExternalId: 'ou_stranger',
      content: 'hello group',
      targetBotId: 'bot-1',
      chatType: 'group',
      mentionedBot: false,
    });

    expect(createdMembers[0]).toMatchObject({
      agentId: 'bot-1',
      autoReply: false,
      triggerMode: null,
    });
    expect(createdMessages[0]?.senderUserId).toBeNull();
    expect(emittedEvents[0]?.event.options?.mentions).toBeUndefined();

    // Mapped owner in group with @mention
    await bridge.ingestMessage('org-1', 'u-owner', {
      installationId: 'inst-1',
      provider: 'feishu',
      externalChatId: 'oc_group_1',
      externalMessageId: 'om_2',
      senderExternalId: 'ou_owner',
      content: 'owner ping',
      targetBotId: 'bot-1',
      chatType: 'group',
      mentionedBot: true,
    });

    expect(createdMessages[1]?.senderUserId).toBe('u-owner');
    expect(emittedEvents[1]?.event.options?.mentions).toEqual([{ id: 'bot-1', role: 'agent' }]);
  });
});
