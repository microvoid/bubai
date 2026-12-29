import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import type { ChatPrismaClient } from '@bubai/db';
import { describe, expect, it, vi } from 'vitest';
import { FeishuBridgeAdapter } from './feishu-bridge.adapter.js';
import { FeishuProtocol } from './feishu-protocol.policy.js';
import type { ImBridgeAdapter } from './im-bridge-adapter.interface.js';
import { ImBridgeDispatcherService } from './im-bridge-dispatcher.service.js';
import type { SecretVaultService } from './secret-vault.service.js';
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

function signFeishuHeaders(
  body: Record<string, unknown>,
  encryptKey: string,
  overrides?: { timestamp?: string; nonce?: string; signature?: string },
): { headers: Record<string, string>; rawBody: string } {
  const rawBody = JSON.stringify(body);
  const timestamp = overrides?.timestamp ?? String(Math.floor(Date.now() / 1000));
  const nonce = overrides?.nonce ?? 'nonce-test-123';
  const signature =
    overrides?.signature ??
    createHash('sha256').update(`${timestamp}${nonce}${encryptKey}${rawBody}`, 'utf8').digest('hex');
  return {
    rawBody,
    headers: {
      'x-lark-request-timestamp': timestamp,
      'x-lark-request-nonce': nonce,
      'x-lark-signature': signature,
    },
  };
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
                d.deliveryId === where.deliveryId &&
                (where.ok === undefined || d.ok === where.ok),
            ) ?? null
          );
        }),
      },
      message: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
          if (where.id === 'msg-agent-final-1') return { agentRequestId: 'msg-bub-1' };
          if (where.id === 'msg-bub-1') {
            return { adapterMeta: { bridge: { provider: 'feishu', externalMessageId: 'om_msg_1' } } };
          }
          if (where.id === 'msg-agent-local-only') return { agentRequestId: 'msg-local-human' };
          if (where.id === 'msg-local-human') return { adapterMeta: {} };
          return null;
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

    const feishuAdapter = new FeishuBridgeAdapter(vault as never);
    const service = new ImBridgeDispatcherService(prisma as never, bridge as never, feishuAdapter);

    const installation = {
      id: 'inst-feishu-1',
      organizationId: 'org-1',
      pluginId: 'bub.feishu-bridge',
      botId: 'bot-1',
      configJson: JSON.stringify({ appId: 'cli_test_app', domain: 'feishu' }),
      createdBy: 'user-1',
    };

    // 1. Missing timestamp, tampered signature, & plaintext rejection when encryptKey is set
    const plainBody = {
      type: 'url_verification',
      challenge: 'plain_should_fail',
      token: 'ver_tok_123',
    };
    await expect(
      service.handleInboundWebhook(installation, plainBody),
    ).rejects.toThrow('Missing Feishu webhook timestamp');

    const badSig = signFeishuHeaders(plainBody, 'enc_key_123', { signature: '0'.repeat(64) });
    await expect(
      service.handleInboundWebhook(installation, plainBody, badSig.headers, badSig.rawBody),
    ).rejects.toThrow('Invalid Feishu webhook signature');

    const signedPlain = signFeishuHeaders(plainBody, 'enc_key_123');
    await expect(
      service.handleInboundWebhook(installation, plainBody, signedPlain.headers, signedPlain.rawBody),
    ).rejects.toThrow('Encrypted Feishu payload required');

    // Missing encryptKey is rejected even if verificationToken is set
    const savedEncryptKey = secrets.encryptKey;
    delete secrets.encryptKey;
    await expect(
      service.handleInboundWebhook(installation, plainBody, signedPlain.headers, signedPlain.rawBody),
    ).rejects.toThrow('Feishu HTTP webhook requires encryptKey');
    secrets.encryptKey = savedEncryptKey;

    const encryptedChallenge = encryptFeishuForTest(
      { type: 'url_verification', challenge: 'ok_challenge', token: 'ver_tok_123' },
      'enc_key_123',
    );
    const challengeBody = { encrypt: encryptedChallenge };
    const signedChallenge = signFeishuHeaders(challengeBody, 'enc_key_123');
    const verifyRes = await service.handleInboundWebhook(
      installation,
      challengeBody,
      signedChallenge.headers,
      signedChallenge.rawBody,
    );
    expect(verifyRes).toEqual({ challenge: 'ok_challenge' });

    // 2. Encrypted inbound im.message.receive_v1 (app_id mismatch rejected)
    const wrongAppEncrypted = encryptFeishuForTest(
      {
        header: {
          event_id: 'evt-bad-app',
          event_type: 'im.message.receive_v1',
          token: 'ver_tok_123',
          app_id: 'cli_other_app',
        },
        event: { sender: { sender_type: 'user' }, message: { message_id: 'om_bad', chat_id: 'oc_1' } },
      },
      'enc_key_123',
    );
    const wrongAppBody = { encrypt: wrongAppEncrypted };
    const signedWrongApp = signFeishuHeaders(wrongAppBody, 'enc_key_123');
    await expect(
      service.handleInboundWebhook(
        installation,
        wrongAppBody,
        signedWrongApp.headers,
        signedWrongApp.rawBody,
      ),
    ).rejects.toThrow('Feishu app_id mismatch');

    const dmInboundBody = {
      encrypt: encryptFeishuForTest(
        {
          header: {
            event_id: 'evt-1',
            event_type: 'im.message.receive_v1',
            token: 'ver_tok_123',
            app_id: 'cli_test_app',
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
        },
        'enc_key_123',
      ),
    };
    const signedDm = signFeishuHeaders(dmInboundBody, 'enc_key_123');
    const inboundRes = await service.handleInboundWebhook(
      installation,
      dmInboundBody,
      signedDm.headers,
      signedDm.rawBody,
    );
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
    const groupInboundBody = {
      encrypt: encryptFeishuForTest(
        {
          header: {
            event_id: 'evt-2',
            event_type: 'im.message.receive_v1',
            token: 'ver_tok_123',
            app_id: 'cli_test_app',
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
        },
        'enc_key_123',
      ),
    };
    const signedGroup = signFeishuHeaders(groupInboundBody, 'enc_key_123');
    await service.handleInboundWebhook(
      installation,
      groupInboundBody,
      signedGroup.headers,
      signedGroup.rawBody,
    );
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
    feishuAdapter.setFetchForTest(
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
    const replyCalls = fetchCalls.filter((c) => c.url.includes('/open-apis/im/v1/messages/om_msg_1/reply'));
    expect(replyCalls).toHaveLength(1);
    const doneReactionCalls = fetchCalls.filter(
      (c) => c.url.includes('/open-apis/im/v1/messages/om_msg_1/reactions') && c.body.includes('"DONE"'),
    );
    expect(doneReactionCalls).toHaveLength(1);
    const callsAfterFirst = fetchCalls.length;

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
    expect(fetchCalls.length).toBe(callsAfterFirst);

    // Non-Feishu triggered agent reply is NOT leaked to Feishu
    const sentLocal = await service.maybeDispatchOutbound('ch-shadow-1', {
      id: 'msg-agent-local-only',
      senderId: 'bot-1',
      senderRole: 'agent',
      content: 'Internal BubAI reply',
      card: { status: 'completed' },
      justCompleted: true,
    });
    expect(sentLocal).toBe(false);
  });

  it('dispatches outbound Feishu replies for isolated thread turns where agentRequestId is null and card.triggerMessageId links the inbound Feishu message', async () => {
    const deliveryLogs: Array<Record<string, unknown>> = [];
    const prisma = {
      workshopDeliveryLog: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          deliveryLogs.push(data);
          return data;
        }),
        findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
          return (
            deliveryLogs.find(
              (d) =>
                d.installationId === where.installationId &&
                d.direction === where.direction &&
                d.deliveryId === where.deliveryId &&
                (where.ok === undefined || d.ok === where.ok),
            ) ?? null
          );
        }),
      },
      workshopInstallation: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
          where.id === 'inst-feishu-thread'
            ? {
                id: 'inst-feishu-thread',
                organizationId: 'org-1',
                pluginId: 'bub.feishu-bridge',
                enabled: true,
                botId: 'bot-local-leader',
                configJson: JSON.stringify({ appId: 'cli_thread_test', domain: 'feishu' }),
              }
            : null,
        ),
      },
      message: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
          if (where.id === 'msg-agent-thread-reply') {
            return {
              agentRequestId: null,
              card: { status: 'completed', triggerMessageId: 'msg-feishu-in-thread' },
            };
          }
          if (where.id === 'msg-feishu-in-thread') {
            return {
              adapterMeta: {
                bridge: {
                  provider: 'feishu',
                  installationId: 'inst-feishu-thread',
                  externalChatId: 'oc_dm_thread_1',
                  externalMessageId: 'om_thread_msg_1',
                },
              },
            };
          }
          if (where.id === 'msg-agent-local-thread-reply') {
            return {
              agentRequestId: null,
              card: { status: 'completed', triggerMessageId: 'msg-local-thread-trigger' },
            };
          }
          if (where.id === 'msg-local-thread-trigger') {
            return { adapterMeta: null };
          }
          return null;
        }),
      },
    } as unknown as ChatPrismaClient;

    const vault = {
      getSecret: vi.fn(async (_id: string, field: string) =>
        field === 'appSecret' ? 'secret_thread' : null,
      ),
    } as unknown as SecretVaultService;

    const feishuAdapter = new FeishuBridgeAdapter(vault);
    const fetchCalls: Array<{ url: string; body: string }> = [];
    feishuAdapter.setFetchForTest(
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = String(url);
        fetchCalls.push({ url: urlStr, body: String(init?.body ?? '') });
        if (urlStr.includes('tenant_access_token')) {
          return new Response(
            JSON.stringify({ code: 0, tenant_access_token: 't-token-thread', expire: 7200 }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ code: 0, data: { message_id: 'om_reply_thread_1' } }), {
          status: 200,
        });
      }) as typeof fetch,
    );

    const dispatcher = new ImBridgeDispatcherService(
      prisma,
      {} as WorkshopBridgeService,
      feishuAdapter,
    );

    const sent = await dispatcher.maybeDispatchOutbound('ch-target-1', {
      id: 'msg-agent-thread-reply',
      senderId: 'bot-local-leader',
      senderRole: 'agent',
      content: '我在 dreamina-novel 仓库运行。',
      card: { status: 'completed', triggerMessageId: 'msg-feishu-in-thread' },
      justCompleted: true,
    });
    expect(sent).toBe(true);
    expect(fetchCalls.some((c) => c.url.includes('/open-apis/im/v1/messages/om_thread_msg_1/reply'))).toBe(true);
    expect(
      fetchCalls.some(
        (c) => c.url.includes('/open-apis/im/v1/messages/om_thread_msg_1/reactions') && c.body.includes('"DONE"'),
      ),
    ).toBe(true);
    const callsAfterReply = fetchCalls.length;

    // Deduplicated on repeat event
    const sentAgain = await dispatcher.maybeDispatchOutbound('ch-target-1', {
      id: 'msg-agent-thread-reply',
      senderId: 'bot-local-leader',
      senderRole: 'agent',
      content: '我在 dreamina-novel 仓库运行。',
      card: { status: 'completed', triggerMessageId: 'msg-feishu-in-thread' },
      justCompleted: true,
    });
    expect(sentAgain).toBe(false);

    // Local threaded reply without Feishu bridge metadata does not leak to Feishu
    const sentLocal = await dispatcher.maybeDispatchOutbound('ch-target-1', {
      id: 'msg-agent-local-thread-reply',
      senderId: 'bot-local-leader',
      senderRole: 'agent',
      content: 'Internal thread reply',
      card: { status: 'completed', triggerMessageId: 'msg-local-thread-trigger' },
      justCompleted: true,
    });
    expect(sentLocal).toBe(false);
    expect(fetchCalls.length).toBe(callsAfterReply);
  });

  it('rejects Feishu HTTP 200 with non-zero business code and allows retry after failure', async () => {
    const deliveryLogs: Array<Record<string, unknown>> = [];
    const prisma = {
      workshopDeliveryLog: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          deliveryLogs.push(data);
          return data;
        }),
        findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
          return (
            deliveryLogs.find(
              (d) =>
                d.installationId === where.installationId &&
                d.direction === where.direction &&
                d.deliveryId === where.deliveryId &&
                (where.ok === undefined || d.ok === where.ok),
            ) ?? null
          );
        }),
      },
      externalChannelBinding: {
        findFirst: vi.fn(async () => ({
          installationId: 'inst-feishu-2',
          platform: 'feishu',
          externalChatId: 'oc_chat_2',
          bubChannelId: 'ch-shadow-2',
          botId: 'bot-1',
        })),
      },
      workshopInstallation: {
        findUnique: vi.fn(async () => ({
          id: 'inst-feishu-2',
          organizationId: 'org-1',
          pluginId: 'bub.feishu-bridge',
          enabled: true,
          botId: 'bot-1',
          configJson: JSON.stringify({ appId: 'cli_test_2', domain: 'feishu' }),
          createdBy: 'user-1',
        })),
        update: vi.fn(async () => ({})),
      },
      message: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
          if (where.id === 'msg-retry-1') return { agentRequestId: 'msg-req-1' };
          if (where.id === 'msg-req-1') {
            return { adapterMeta: { bridge: { provider: 'feishu', externalMessageId: 'om_req_1' } } };
          }
          return null;
        }),
      },
    };
    const vault = { getSecret: vi.fn(async (_id: string, key: string) => (key === 'appSecret' ? 'sec-ok' : null)) };
    const bridge = { ingestMessage: vi.fn() };
    const feishuAdapter = new FeishuBridgeAdapter(vault as never);
    const service = new ImBridgeDispatcherService(prisma as never, bridge as never, feishuAdapter);

    let failBizCode = true;
    feishuAdapter.setFetchForTest(
      vi.fn(async (url: string | URL | Request) => {
        if (String(url).includes('tenant_access_token')) {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tok-2', expire: 7200 }), { status: 200 });
        }
        if (failBizCode) {
          return new Response(JSON.stringify({ code: 230001, msg: 'card rejected' }), { status: 200 });
        }
        return new Response(JSON.stringify({ code: 0, data: { message_id: 'om_ok' } }), { status: 200 });
      }) as typeof fetch,
    );

    const firstAttempt = await service.maybeDispatchOutbound('ch-shadow-2', {
      id: 'msg-retry-1',
      senderId: 'bot-1',
      senderRole: 'agent',
      content: 'Hello retry',
      card: { status: 'completed' },
      justCompleted: true,
    });
    expect(firstAttempt).toBe(false);
    expect(deliveryLogs[0]?.ok).toBe(false);

    // Retry succeeds because failed delivery log does NOT block retry
    failBizCode = false;
    const secondAttempt = await service.maybeDispatchOutbound('ch-shadow-2', {
      id: 'msg-retry-1',
      senderId: 'bot-1',
      senderRole: 'agent',
      content: 'Hello retry',
      card: { status: 'completed' },
      justCompleted: true,
    });
    expect(secondAttempt).toBe(true);
    expect(deliveryLogs[1]?.ok).toBe(true);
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
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'log-1', ...data })),
        update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'log-1', ...data })),
      },
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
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

  it('dispatches any registered ImBridgeAdapter (e.g. Telegram) through the shared pipeline', async () => {
    const sentReplies: Array<{ chatId: string; replyToMessageId: string; content: string }> = [];
    const telegramAdapter: ImBridgeAdapter = {
      pluginId: 'bub.telegram-bridge',
      platform: 'telegram',
      parseInbound: vi.fn(async (_inst, body) => ({
        kind: 'message' as const,
        message: {
          externalChatId: String(body.chatId),
          externalMessageId: String(body.msgId),
          senderExternalId: String(body.userId),
          content: String(body.text),
          chatType: 'dm' as const,
          mentionedBot: false,
        },
      })),
      sendReply: vi.fn(async (_inst, params) => {
        sentReplies.push(params);
        return { httpStatus: 200 };
      }),
      testConnection: vi.fn(async () => ({
        ok: true,
        checkName: 'Telegram Bot API',
        detail: 'getMe OK',
      })),
    };

    const prisma = {
      workshopDeliveryLog: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => data),
        findFirst: vi.fn(async () => null),
      },
      externalChannelBinding: {
        findFirst: vi.fn(async () => ({
          installationId: 'inst-tg-1',
          platform: 'telegram',
          externalChatId: 'tg-chat-42',
          bubChannelId: 'ch-tg-1',
          botId: 'bot-1',
        })),
      },
      workshopInstallation: {
        findUnique: vi.fn(async () => ({
          id: 'inst-tg-1',
          organizationId: 'org-1',
          pluginId: 'bub.telegram-bridge',
          enabled: true,
          botId: 'bot-1',
          configJson: '{}',
          createdBy: 'u-1',
        })),
      },
      message: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
          if (where.id === 'msg-tg-reply') return { agentRequestId: 'msg-tg-req' };
          if (where.id === 'msg-tg-req') {
            return { adapterMeta: { bridge: { provider: 'telegram', externalMessageId: 'tg-99' } } };
          }
          return null;
        }),
      },
    };
    const bridge = {
      ingestMessage: vi.fn(async () => ({ ok: true, duplicate: false, channelId: 'ch-tg-1', messageId: 'msg-tg-req' })),
    };
    const dispatcher = new ImBridgeDispatcherService(
      prisma as never,
      bridge as never,
      new FeishuBridgeAdapter({ getSecret: vi.fn() } as never),
    );
    dispatcher.registerAdapter(telegramAdapter);

    expect(dispatcher.hasAdapter('bub.telegram-bridge')).toBe(true);
    await dispatcher.handleInboundWebhook(
      {
        id: 'inst-tg-1',
        organizationId: 'org-1',
        pluginId: 'bub.telegram-bridge',
        botId: 'bot-1',
        configJson: '{}',
        createdBy: 'u-1',
      },
      { chatId: 'tg-chat-42', msgId: 'tg-99', userId: '12345', text: 'Hi from TG' },
    );
    expect(bridge.ingestMessage).toHaveBeenCalledWith(
      'org-1',
      'u-1',
      expect.objectContaining({ provider: 'telegram', externalChatId: 'tg-chat-42', content: 'Hi from TG' }),
    );

    const dispatched = await dispatcher.maybeDispatchOutbound('ch-tg-1', {
      id: 'msg-tg-reply',
      senderId: 'bot-1',
      senderRole: 'agent',
      content: 'Hello Telegram!',
      card: { status: 'completed' },
      justCompleted: true,
    });
    expect(dispatched).toBe(true);
    expect(sentReplies).toEqual([
      { chatId: 'tg-chat-42', replyToMessageId: 'tg-99', content: 'Hello Telegram!' },
    ]);
  });

  it('persists Feishu outbound externalMessageId back onto agent message adapterMeta.bridge for dedup', async () => {
    const updatedMessages: Array<{ where: { id: string }; data: Record<string, unknown> }> = [];
    const prisma = {
      workshopDeliveryLog: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => data),
        findFirst: vi.fn(async () => null),
      },
      workshopInstallation: {
        findUnique: vi.fn(async () => ({
          id: 'inst-meta-1',
          organizationId: 'org-1',
          pluginId: 'bub.feishu-bridge',
          enabled: true,
          botId: 'bot-1',
          configJson: JSON.stringify({ appId: 'cli_meta_1', domain: 'feishu' }),
          createdBy: 'u-1',
        })),
      },
      message: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
          if (where.id === 'msg-agent-out-1') {
            return {
              agentRequestId: 'msg-feishu-trigger-1',
              card: { status: 'completed' },
              adapterMeta: { existingFlag: true },
            };
          }
          if (where.id === 'msg-feishu-trigger-1') {
            return {
              adapterMeta: {
                bridge: {
                  provider: 'feishu',
                  installationId: 'inst-meta-1',
                  externalChatId: 'oc_meta_chat',
                  externalMessageId: 'om_trigger_meta',
                },
              },
            };
          }
          return null;
        }),
        update: vi.fn(async (args: { where: { id: string }; data: Record<string, unknown> }) => {
          updatedMessages.push(args);
          return args;
        }),
      },
    } as unknown as ChatPrismaClient;

    const vault = {
      getSecret: vi.fn(async (_id: string, key: string) => (key === 'appSecret' ? 'sec_meta' : null)),
    } as unknown as SecretVaultService;
    const feishuAdapter = new FeishuBridgeAdapter(vault);
    feishuAdapter.setFetchForTest(
      vi.fn(async (url: string | URL | Request) => {
        if (String(url).includes('tenant_access_token')) {
          return new Response(
            JSON.stringify({ code: 0, tenant_access_token: 'tok-meta', expire: 7200 }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({ code: 0, data: { message_id: 'om_bot_sent_card_99' } }),
          { status: 200 },
        );
      }) as typeof fetch,
    );

    const dispatcher = new ImBridgeDispatcherService(
      prisma,
      {} as WorkshopBridgeService,
      feishuAdapter,
    );

    const sent = await dispatcher.maybeDispatchOutbound('ch-1', {
      id: 'msg-agent-out-1',
      senderId: 'bot-1',
      senderRole: 'agent',
      content: '已处理完成',
      card: { status: 'completed' },
      justCompleted: true,
    });
    expect(sent).toBe(true);
    expect(updatedMessages).toHaveLength(1);
    expect(updatedMessages[0]).toEqual({
      where: { id: 'msg-agent-out-1' },
      data: {
        adapterMeta: {
          existingFlag: true,
          bridge: {
            provider: 'feishu',
            installationId: 'inst-meta-1',
            externalChatId: 'oc_meta_chat',
            externalMessageId: 'om_bot_sent_card_99',
          },
        },
      },
    });
  });

  it('passes reply_in_thread=true with uuid when trigger has externalThreadId and forbids chat_id fallback on failure', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const prisma = {
      workshopInstallation: {
        findUnique: vi.fn(async () => ({
          id: 'inst-th-1',
          organizationId: 'org-1',
          pluginId: 'bub.feishu-bridge',
          botId: 'bot-1',
          enabled: true,
          configJson: JSON.stringify({ appId: 'cli_th', domain: 'feishu' }),
          createdBy: 'u-1',
        })),
      },
      workshopDeliveryLog: {
        findFirst: vi.fn(async () => null),
        create: vi.fn(async () => ({ id: 'log-1' })),
      },
      message: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
          if (where.id === 'msg-agent-th-1') {
            return { agentRequestId: 'msg-trigger-th-1', card: { status: 'completed' }, attachments: null, adapterMeta: null };
          }
          return {
            adapterMeta: {
              bridge: {
                provider: 'feishu',
                installationId: 'inst-th-1',
                externalChatId: 'oc_th_chat',
                externalMessageId: 'om_trigger_in_topic',
                externalThreadId: 'omt_topic_1',
              },
            },
          };
        }),
        update: vi.fn(async () => ({})),
      },
    } as unknown as ChatPrismaClient;

    const vault = {
      getSecret: vi.fn(async (_id: string, key: string) => (key === 'appSecret' ? 'sec_th' : null)),
    } as unknown as SecretVaultService;
    const feishuAdapter = new FeishuBridgeAdapter(vault);
    feishuAdapter.setFetchForTest(
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        if (u.includes('tenant_access_token')) {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tok-th', expire: 7200 }), { status: 200 });
        }
        calls.push({ url: u, body: JSON.parse(String(init?.body || '{}')) as Record<string, unknown> });
        return new Response(JSON.stringify({ code: 230019, msg: 'thread rejected' }), { status: 400 });
      }) as typeof fetch,
    );

    const dispatcher = new ImBridgeDispatcherService(prisma, {} as WorkshopBridgeService, feishuAdapter);
    const sent = await dispatcher.maybeDispatchOutbound('ch-1', {
      id: 'msg-agent-th-1',
      senderId: 'bot-1',
      senderRole: 'agent',
      content: '话题内回复',
      card: { status: 'completed' },
      justCompleted: true,
    });
    expect(sent).toBe(false);
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.url.includes('/messages/om_trigger_in_topic/reply'))).toBe(true);
    expect(calls.every((c) => c.body.reply_in_thread === true && c.body.uuid === 'msg-agent-th-1')).toBe(true);
    expect(calls.some((c) => c.url.includes('receive_id_type=chat_id'))).toBe(false);
  });

  it('preserves bare @Bot mention in Feishu IM chat while still ignoring unmentioned empty messages', async () => {
    const vault = {
      getSecret: vi.fn(async (_id: string, key: string) => (key === 'appSecret' ? 'sec_bare_im' : null)),
    };
    const adapter = new FeishuBridgeAdapter(vault as unknown as SecretVaultService);
    adapter.setFetchForTest(
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/tenant_access_token/internal')) {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: 't-bare-im', expire: 7200 }), { status: 200 });
        }
        if (url.includes('/bot/v3/info')) {
          return new Response(JSON.stringify({ code: 0, bot: { open_id: 'ou_bot_im' } }), { status: 200 });
        }
        return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
      }) as typeof fetch,
    );
    const installation = {
      id: 'inst-bare-im',
      organizationId: null,
      pluginId: 'bub.feishu-bridge',
      botId: 'bot-im',
      configJson: JSON.stringify({ appId: 'cli_bare_im', domain: 'feishu' }),
      createdBy: 'u-1',
    };

    const bareMention = await adapter.parseMessageReceiveEvent(installation, {
      header: { app_id: 'cli_bare_im' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_alice' } },
        message: {
          message_id: 'om_bare_1',
          chat_id: 'oc_grp_1',
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: '@_user_1' }),
          mentions: [{ key: '@_user_1', name: '短的 Bot', id: { open_id: 'ou_bot_im' } }],
        },
      },
    });
    expect(bareMention).toMatchObject({
      kind: 'message',
      message: {
        externalChatId: 'oc_grp_1',
        externalMessageId: 'om_bare_1',
        content: '@短的 Bot',
        mentionedBot: true,
      },
    });

    const unmentionedEmpty = await adapter.parseMessageReceiveEvent(installation, {
      header: { app_id: 'cli_bare_im' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_alice' } },
        message: {
          message_id: 'om_empty_1',
          chat_id: 'oc_grp_1',
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: '   ' }),
        },
      },
    });
    expect(unmentionedEmpty).toEqual({ kind: 'ignore', reason: 'empty_text' });
  });
});
