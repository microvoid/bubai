import type { EventDispatcher } from '@larksuiteoapi/node-sdk';
import { describe, expect, it, vi } from 'vitest';
import { FeishuBridgeAdapter } from './feishu-bridge.adapter.js';
import { FeishuContextService } from './feishu-context.service.js';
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

interface MockWsClientRecord {
  params: FeishuWsClientFactoryParams;
  handle: FeishuWsClientHandle;
  eventDispatcher: EventDispatcher | null;
  startMock: ReturnType<typeof vi.fn>;
  closeMock: ReturnType<typeof vi.fn>;
}

interface MockInstallationRow {
  id: string;
  organizationId: string | null;
  pluginId: string;
  version: string;
  kind: string;
  name: string;
  enabled: boolean;
  configJson: string;
  botId: string | null;
  endpointUrl: string | null;
  transportMode: string;
  status: string;
  consecutiveFailures: number;
  lastError: string | null;
  lastTestedAt: Date | null;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

function makeInstallation(
  id: string,
  overrides: Partial<MockInstallationRow> = {},
): MockInstallationRow {
  return {
    id,
    organizationId: 'org-1',
    pluginId: 'bub.feishu-bridge',
    version: '1.0.0',
    kind: 'im-bridge',
    name: 'Feishu Bridge',
    enabled: true,
    configJson: JSON.stringify({ appId: 'cli_app_1', connectionMode: 'long_connection' }),
    botId: 'bot-1',
    endpointUrl: null,
    transportMode: 'feishu_ws',
    status: 'active',
    consecutiveFailures: 0,
    lastError: null,
    lastTestedAt: null,
    createdBy: 'u-1',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function createHarness(options?: {
  nodeEnv?: string;
  feishuWsDisabled?: boolean;
  autoReady?: boolean;
  withContextService?: boolean;
  onStart?: (record: MockWsClientRecord) => void | Promise<void>;
}) {
  const installations = new Map<string, MockInstallationRow>();
  const secrets = new Map<string, string>();
  const channels = new Map<string, Record<string, unknown>>();
  const bindings = new Map<string, Record<string, unknown>>();
  const channelMembers: Array<Record<string, unknown>> = [];
  const messages: Array<Record<string, unknown>> = [];
  const deliveryLogs: Array<Record<string, unknown>> = [];
  const createdClients: MockWsClientRecord[] = [];
  let idSeq = 1;

  const secretKey = (installationId: string, key: string) => `${installationId}:${key}`;
  const bindingKey = (installationId: string, platform: string, externalChatId: string) =>
    `${installationId}:${platform}:${externalChatId}`;

  const prisma = {
    workshopPlugin: {
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(async () => null),
    },
    workshopInstallation: {
      findMany: vi.fn(
        async ({ where }: { where?: { pluginId?: string; enabled?: boolean } } = {}) =>
          [...installations.values()].filter(
            (row) =>
              (where?.pluginId === undefined || row.pluginId === where.pluginId) &&
              (where?.enabled === undefined || row.enabled === where.enabled),
          ),
      ),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => installations.get(where.id) ?? null),
      findFirst: vi.fn(
        async ({ where }: { where: { id: string; organizationId?: string | null } }) => {
          const row = installations.get(where.id);
          if (!row) return null;
          if (where.organizationId !== undefined && row.organizationId !== where.organizationId) {
            return null;
          }
          return row;
        },
      ),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const id = `inst-${idSeq++}`;
        const row = makeInstallation(id, data as Partial<MockInstallationRow>);
        installations.set(id, row);
        return row;
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const prev = installations.get(where.id);
        if (!prev) throw new Error(`Missing installation ${where.id}`);
        const next = { ...prev, ...data } as MockInstallationRow;
        installations.set(where.id, next);
        return next;
      }),
      delete: vi.fn(async ({ where }: { where: { id: string } }) => {
        const prev = installations.get(where.id);
        installations.delete(where.id);
        return prev;
      }),
    },
    workshopDeliveryLog: {
      count: vi.fn(async () => deliveryLogs.length),
      findFirst: vi.fn(
        async ({
          where,
        }: {
          where: { installationId: string; direction: string; deliveryId: string };
        }) =>
          deliveryLogs.find(
            (log) =>
              log.installationId === where.installationId &&
              log.direction === where.direction &&
              log.deliveryId === where.deliveryId,
          ) ?? null,
      ),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const rec = { id: `log-${idSeq++}`, ...data };
        deliveryLogs.push(rec);
        return rec;
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const rec = deliveryLogs.find((log) => log.id === where.id);
        if (rec) Object.assign(rec, data);
        return rec ?? { id: where.id, ...data };
      }),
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
          return bindings.get(bindingKey(k.installationId, k.platform, k.externalChatId)) ?? null;
        },
      ),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const rec = { id: `bind-${idSeq++}`, ...data };
        bindings.set(
          bindingKey(
            String(data.installationId),
            String(data.platform),
            String(data.externalChatId),
          ),
          rec,
        );
        return rec;
      }),
    },
    channel: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => channels.get(where.id) ?? null),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const rec = { id: `ch-created-${idSeq++}`, archived: false, ...data };
        channels.set(rec.id, rec);
        return rec;
      }),
    },
    channelMember: {
      findFirst: vi.fn(
        async ({ where }: { where: { channelId: string; agentId?: string } }) =>
          channelMembers.find(
            (m) => m.channelId === where.channelId && m.agentId === where.agentId,
          ) ?? null,
      ),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const rec = { id: `cm-${idSeq++}`, ...data };
        channelMembers.push(rec);
        return rec;
      }),
    },
    message: {
      findMany: vi.fn(
        async ({
          where,
        }: {
          where?: { channelId?: string; threadId?: string | null; deletedAt?: null };
        } = {}) =>
          messages
            .filter((m) => {
              if (where?.channelId !== undefined && m.channelId !== where.channelId) return false;
              if (where && 'threadId' in where && (m.threadId ?? null) !== where.threadId) return false;
              return true;
            })
            .slice()
            .reverse(),
      ),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const rec = { id: `msg-${idSeq++}`, threadId: null, ...data };
        messages.push(rec);
        return rec;
      }),
    },
    agentProfile: {
      findUnique: vi.fn(async () => null),
    },
  };

  const config = {
    nodeEnv: options?.nodeEnv ?? 'development',
    feishuWsDisabled: options?.feishuWsDisabled ?? false,
    workshopVaultMasterKey: 'workshop-test-master-key-32-chars!!',
    workshopVaultKeyVersion: 1,
    workshopAllowPrivateWebhooks: true,
    allowLocalWebhooks: true,
  };

  const vault = new SecretVaultService(prisma as never, config as never);
  vi.spyOn(vault, 'getSecret').mockImplementation(async (installationId, key) => {
    return secrets.get(secretKey(installationId, key)) ?? null;
  });
  vi.spyOn(vault, 'putSecret').mockImplementation(async ({ installationId, secretKey: key, plaintext }) => {
    secrets.set(secretKey(installationId, key), plaintext);
    return {} as never;
  });
  vi.spyOn(vault, 'listMaskedSecrets').mockResolvedValue([]);

  const contextService = options?.withContextService ? new FeishuContextService() : undefined;
  const feishuAdapter = new FeishuBridgeAdapter(vault, contextService);
  const bridge = new WorkshopBridgeService(prisma as never);
  const imBridge = new ImBridgeDispatcherService(prisma as never, bridge, feishuAdapter);

  const clientFactory = vi.fn((params: FeishuWsClientFactoryParams): FeishuWsClientHandle => {
    const record: MockWsClientRecord = {
      params,
      eventDispatcher: null,
      startMock: vi.fn(),
      closeMock: vi.fn(),
      handle: {
        start: async ({ eventDispatcher }) => {
          record.eventDispatcher = eventDispatcher;
          record.startMock({ eventDispatcher });
          if (options?.onStart) {
            await options.onStart(record);
          } else if (options?.autoReady !== false) {
            queueMicrotask(() => params.onReady());
          }
        },
        close: async (closeParams) => {
          record.closeMock(closeParams);
        },
      },
    };
    createdClients.push(record);
    return record.handle;
  });

  const manager = new FeishuWsManagerService(
    prisma as never,
    config as never,
    vault,
    feishuAdapter,
    imBridge,
    clientFactory,
  );
  manager.setConnectWaitTimeoutForTest(100);

  const catalog = new WorkshopCatalogService(prisma as never);
  const safeHttp = new SafeOutboundHttpService(config as never);
  const workshopService = new WorkshopService(
    prisma as never,
    catalog,
    vault,
    safeHttp,
    {} as never,
    imBridge,
    undefined,
    manager,
  );

  const setSecret = (installationId: string, key: string, value: string) => {
    secrets.set(secretKey(installationId, key), value);
  };

  return {
    prisma,
    config,
    vault,
    feishuAdapter,
    bridge,
    imBridge,
    manager,
    workshopService,
    clientFactory,
    createdClients,
    installations,
    channels,
    bindings,
    messages,
    deliveryLogs,
    setSecret,
  };
}

async function flushAsync(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe('FeishuWsManagerService', () => {
  it('onModuleInit auto-starts enabled long_connection installations and skips webhook/disabled ones', async () => {
    const h = createHarness();
    h.installations.set(
      'inst-ws',
      makeInstallation('inst-ws', {
        enabled: true,
        configJson: JSON.stringify({ appId: 'cli_ws_1', connectionMode: 'long_connection' }),
        transportMode: 'feishu_ws',
      }),
    );
    h.installations.set(
      'inst-webhook',
      makeInstallation('inst-webhook', {
        enabled: true,
        configJson: JSON.stringify({ appId: 'cli_wh_1', connectionMode: 'webhook' }),
        transportMode: 'webhook',
      }),
    );
    h.installations.set(
      'inst-disabled',
      makeInstallation('inst-disabled', {
        enabled: false,
        configJson: JSON.stringify({ appId: 'cli_dis_1', connectionMode: 'long_connection' }),
        transportMode: 'feishu_ws',
      }),
    );
    h.setSecret('inst-ws', 'appSecret', 'sec_ws_1');
    h.setSecret('inst-webhook', 'appSecret', 'sec_wh_1');
    h.setSecret('inst-disabled', 'appSecret', 'sec_dis_1');

    await h.manager.onModuleInit();
    await flushAsync();

    expect(h.clientFactory).toHaveBeenCalledTimes(1);
    expect(h.createdClients[0].params.installationId).toBe('inst-ws');
    expect(h.createdClients[0].params.appId).toBe('cli_ws_1');
    expect(h.createdClients[0].startMock).toHaveBeenCalledTimes(1);
    expect(h.manager.getConnectionStatus('inst-ws')?.state).toBe('connected');
    expect(h.manager.getConnectionStatus('inst-webhook')).toBeNull();
    expect(h.manager.getConnectionStatus('inst-disabled')).toBeNull();
  });

  it('fast-ACKs inbound im.message.receive_v1 for DM, group @bot, and ignores bot messages', async () => {
    const h = createHarness();
    h.installations.set(
      'inst-ws',
      makeInstallation('inst-ws', {
        configJson: JSON.stringify({ appId: 'cli_ws_1', connectionMode: 'long_connection' }),
      }),
    );
    h.setSecret('inst-ws', 'appSecret', 'sec_ws_1');

    // Mock Feishu Open API calls for tenant_access_token & bot/v3/info (no network)
    h.feishuAdapter.setFetchForTest(
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/tenant_access_token/internal')) {
          return new Response(
            JSON.stringify({ code: 0, tenant_access_token: 't-token', expire: 7200 }),
            { status: 200 },
          );
        }
        if (url.includes('/bot/v3/info')) {
          return new Response(
            JSON.stringify({ code: 0, bot: { open_id: 'ou_bot_self' } }),
            { status: 200 },
          );
        }
        throw new Error(`Unexpected URL: ${url}`);
      }) as unknown as typeof fetch,
    );

    let releaseIngest!: () => void;
    const ingestGate = new Promise<void>((resolve) => {
      releaseIngest = resolve;
    });
    const ingestSpy = vi.spyOn(h.bridge, 'ingestMessage').mockImplementation(async (orgId, actor, dto) => {
      await ingestGate;
      return { ok: true, duplicate: false, channelId: 'ch-1', messageId: `m-${dto.externalMessageId}` };
    });

    await h.manager.syncInstallation('inst-ws');
    await flushAsync();

    const dispatcher = h.createdClients[0].eventDispatcher!;
    expect(dispatcher).toBeTruthy();

    // 1) DM message — must ACK immediately before ingestGate resolves
    let ackedBeforeIngest = false;
    await dispatcher.invoke({
      schema: '2.0',
      header: { event_type: 'im.message.receive_v1', app_id: 'cli_ws_1' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_user_1' } },
        message: {
          message_id: 'om_dm_1',
          chat_id: 'oc_dm_1',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: 'hello dm' }),
        },
      },
    });
    ackedBeforeIngest = true;
    expect(ackedBeforeIngest).toBe(true);
    expect(h.manager.getConnectionStatus('inst-ws')?.lastEventAt).toBeTruthy();

    // 2) Group @bot message
    await dispatcher.invoke({
      schema: '2.0',
      header: { event_type: 'im.message.receive_v1', app_id: 'cli_ws_1' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_user_2' } },
        message: {
          message_id: 'om_grp_1',
          chat_id: 'oc_grp_1',
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: '@_user_1 check status' }),
          mentions: [{ key: '@_user_1', name: 'Bub', id: { open_id: 'ou_bot_self' } }],
        },
      },
    });

    // 3) Bot self message — should be ignored
    await dispatcher.invoke({
      schema: '2.0',
      header: { event_type: 'im.message.receive_v1', app_id: 'cli_ws_1' },
      event: {
        sender: { sender_type: 'app', sender_id: { open_id: 'ou_bot_self' } },
        message: {
          message_id: 'om_bot_1',
          chat_id: 'oc_grp_1',
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: 'bot echo' }),
        },
      },
    });

    releaseIngest();
    await flushAsync();

    expect(ingestSpy).toHaveBeenCalledTimes(2);
    expect(ingestSpy).toHaveBeenNthCalledWith(
      1,
      'org-1',
      'u-1',
      expect.objectContaining({
        installationId: 'inst-ws',
        provider: 'feishu',
        externalChatId: 'oc_dm_1',
        externalMessageId: 'om_dm_1',
        content: 'hello dm',
        chatType: 'dm',
        mentionedBot: false,
      }),
    );
    expect(ingestSpy).toHaveBeenNthCalledWith(
      2,
      'org-1',
      'u-1',
      expect.objectContaining({
        installationId: 'inst-ws',
        provider: 'feishu',
        externalChatId: 'oc_grp_1',
        externalMessageId: 'om_grp_1',
        content: 'check status',
        chatType: 'group',
        mentionedBot: true,
      }),
    );
  });

  it('auto starts, restarts on credential change, stops on mode switch and deletion via WorkshopService', async () => {
    const h = createHarness();

    // Create installation in long_connection mode
    const created = await h.workshopService.createInstallation('org-1', 'u-1', {
      pluginId: 'bub.feishu-bridge',
      name: 'Feishu WS',
      config: {
        appId: 'cli_initial',
        appSecret: 'sec_initial',
        connectionMode: 'long_connection',
      },
    } as never);
    await flushAsync();

    const id = created.installation.id;
    expect(created.installation.transportMode).toBe('feishu_ws');
    expect(h.createdClients).toHaveLength(1);
    expect(h.createdClients[0].params.appId).toBe('cli_initial');
    expect(h.manager.getConnectionStatus(id)?.state).toBe('connected');

    // Non-credential config update keeps existing WS connection alive without restart
    await h.workshopService.updateInstallation('org-1', id, {
      config: {
        appId: 'cli_initial',
        connectionMode: 'long_connection',
        groupTrigger: 'all',
      },
    });
    await flushAsync();
    expect(h.createdClients).toHaveLength(1);
    expect(h.createdClients[0].closeMock).not.toHaveBeenCalled();

    // Credential change restarts WS client with new appId
    await h.workshopService.updateInstallation('org-1', id, {
      config: {
        appId: 'cli_updated',
        connectionMode: 'long_connection',
      },
    });
    await flushAsync();
    expect(h.createdClients).toHaveLength(2);
    expect(h.createdClients[0].closeMock).toHaveBeenCalledWith({ force: true });
    expect(h.createdClients[1].params.appId).toBe('cli_updated');
    expect(h.manager.getConnectionStatus(id)?.state).toBe('connected');

    // Mode switch to webhook stops WS client and updates transportMode
    const switchedToWebhook = await h.workshopService.updateInstallation('org-1', id, {
      config: {
        appId: 'cli_updated',
        connectionMode: 'webhook',
      },
    });
    await flushAsync();
    expect(switchedToWebhook.installation.transportMode).toBe('webhook');
    expect(h.createdClients[1].closeMock).toHaveBeenCalledWith({ force: true });
    expect(h.manager.getConnectionStatus(id)).toBeNull();

    // Mode switch back to long_connection starts a new WS client
    const switchedBack = await h.workshopService.updateInstallation('org-1', id, {
      config: {
        appId: 'cli_updated',
        connectionMode: 'long_connection',
      },
    });
    await flushAsync();
    expect(switchedBack.installation.transportMode).toBe('feishu_ws');
    expect(h.createdClients).toHaveLength(3);
    expect(h.manager.getConnectionStatus(id)?.state).toBe('connected');

    // Delete installation stops WS client before deleting DB row
    await h.workshopService.deleteInstallation('org-1', id);
    expect(h.createdClients[2].closeMock).toHaveBeenCalledWith({ force: true });
    expect(h.manager.getConnectionStatus(id)).toBeNull();
    expect(h.installations.has(id)).toBe(false);
  });

  it('binds inbound WS messages to existing channel when targetChannelId is configured', async () => {
    const h = createHarness();
    h.channels.set('ch-existing-42', {
      id: 'ch-existing-42',
      name: 'ops-room',
      organizationId: 'org-1',
      archived: false,
    });
    h.installations.set(
      'inst-bound',
      makeInstallation('inst-bound', {
        configJson: JSON.stringify({
          appId: 'cli_bound_1',
          connectionMode: 'long_connection',
          targetChannelId: 'ch-existing-42',
        }),
      }),
    );
    h.setSecret('inst-bound', 'appSecret', 'sec_bound_1');

    await h.manager.syncInstallation('inst-bound');
    await flushAsync();

    const dispatcher = h.createdClients[0].eventDispatcher!;
    await dispatcher.invoke({
      schema: '2.0',
      header: { event_type: 'im.message.receive_v1', app_id: 'cli_bound_1' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_ops_1' } },
        message: {
          message_id: 'om_target_1',
          chat_id: 'oc_feishu_99',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: 'route to existing channel' }),
        },
      },
    });
    await flushAsync();

    expect(h.prisma.channel.create).not.toHaveBeenCalled();
    expect(h.prisma.externalChannelBinding.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          installationId: 'inst-bound',
          externalChatId: 'oc_feishu_99',
          bubChannelId: 'ch-existing-42',
        }),
      }),
    );
    expect(h.messages).toHaveLength(2);
    expect(h.messages[0]).toMatchObject({
      channelId: 'ch-existing-42',
      threadId: null,
      adapterMeta: {
        bridge: expect.objectContaining({
          isolatedThread: true,
          isThreadAnchor: true,
        }),
      },
    });
    expect(h.messages[1]).toMatchObject({
      channelId: 'ch-existing-42',
      threadId: h.messages[0].id,
      content: 'route to existing channel',
    });
  });

  it('onModuleDestroy closes all active WS clients and prevents subsequent syncs', async () => {
    const h = createHarness();
    h.installations.set(
      'inst-1',
      makeInstallation('inst-1', {
        configJson: JSON.stringify({ appId: 'cli_1', connectionMode: 'long_connection' }),
      }),
    );
    h.installations.set(
      'inst-2',
      makeInstallation('inst-2', {
        configJson: JSON.stringify({ appId: 'cli_2', connectionMode: 'long_connection' }),
      }),
    );
    h.setSecret('inst-1', 'appSecret', 'sec_1');
    h.setSecret('inst-2', 'appSecret', 'sec_2');

    await h.manager.syncInstallation('inst-1');
    await h.manager.syncInstallation('inst-2');
    await flushAsync();
    expect(h.createdClients).toHaveLength(2);

    await h.manager.onModuleDestroy();

    expect(h.createdClients[0].closeMock).toHaveBeenCalledWith({ force: true });
    expect(h.createdClients[1].closeMock).toHaveBeenCalledWith({ force: true });
    expect(h.manager.getConnectionStatus('inst-1')).toBeNull();
    expect(h.manager.getConnectionStatus('inst-2')).toBeNull();

    const afterDestroy = await h.manager.syncInstallation('inst-1');
    expect(afterDestroy).toBeNull();
    expect(h.createdClients).toHaveLength(2);
  });

  it('testAndReconnect returns 2 diagnostic checks for pass, WS error, and auth failure', async () => {
    // 1) Both Open API credentials and WebSocket handshake succeed
    const hOk = createHarness();
    hOk.installations.set('inst-ok', makeInstallation('inst-ok'));
    hOk.setSecret('inst-ok', 'appSecret', 'sec_ok');
    hOk.feishuAdapter.setFetchForTest(
      vi.fn(async () =>
        new Response(
          JSON.stringify({ code: 0, tenant_access_token: 't-ok', expire: 7200 }),
          { status: 200 },
        ),
      ) as unknown as typeof fetch,
    );

    const okResult = await hOk.workshopService.testInstallation('org-1', 'inst-ok');
    expect(okResult.ok).toBe(true);
    expect(okResult.checks).toHaveLength(2);
    expect(okResult.checks[0]).toMatchObject({
      name: 'Feishu Open API Credentials',
      status: 'pass',
    });
    expect(okResult.checks[1]).toMatchObject({
      name: 'Feishu WebSocket Long Connection',
      status: 'pass',
    });
    expect(hOk.installations.get('inst-ok')?.status).toBe('active');
    expect(hOk.installations.get('inst-ok')?.lastError).toBeNull();
    expect(hOk.installations.get('inst-ok')?.lastTestedAt).toBeInstanceOf(Date);

    // 2) Open API passes, WS handshake fails -> 2 checks (pass + fail), status degraded
    const hWsErr = createHarness({
      autoReady: false,
      onStart: (record) => {
        queueMicrotask(() => record.params.onError(new Error('WS handshake rejected')));
      },
    });
    hWsErr.installations.set('inst-ws-err', makeInstallation('inst-ws-err'));
    hWsErr.setSecret('inst-ws-err', 'appSecret', 'sec_ws_err');
    hWsErr.feishuAdapter.setFetchForTest(
      vi.fn(async () =>
        new Response(
          JSON.stringify({ code: 0, tenant_access_token: 't-ok', expire: 7200 }),
          { status: 200 },
        ),
      ) as unknown as typeof fetch,
    );

    const wsErrResult = await hWsErr.workshopService.testInstallation('org-1', 'inst-ws-err');
    expect(wsErrResult.ok).toBe(false);
    expect(wsErrResult.checks).toHaveLength(2);
    expect(wsErrResult.checks[0].status).toBe('pass');
    expect(wsErrResult.checks[1]).toMatchObject({
      name: 'Feishu WebSocket Long Connection',
      status: 'fail',
      detail: 'WS handshake rejected',
    });
    expect(hWsErr.installations.get('inst-ws-err')?.status).toBe('degraded');
    expect(hWsErr.installations.get('inst-ws-err')?.lastError).toBe('WS handshake rejected');

    // 3) Open API credentials fail -> 2 checks (both fail), no WS client started
    const hAuthFail = createHarness();
    hAuthFail.installations.set('inst-auth-fail', makeInstallation('inst-auth-fail'));
    hAuthFail.setSecret('inst-auth-fail', 'appSecret', 'bad_secret');
    hAuthFail.feishuAdapter.setFetchForTest(
      vi.fn(async () =>
        new Response(JSON.stringify({ code: 10003, msg: 'invalid app_secret' }), { status: 400 }),
      ) as unknown as typeof fetch,
    );

    const authFailResult = await hAuthFail.manager.testAndReconnect('inst-auth-fail');
    expect(authFailResult.ok).toBe(false);
    expect(authFailResult.checks).toHaveLength(2);
    expect(authFailResult.checks[0].status).toBe('fail');
    expect(authFailResult.checks[1].status).toBe('fail');
    expect(hAuthFail.clientFactory).not.toHaveBeenCalled();
  });

  it('zero-race batches back-to-back merge_forward + comment into one ingest, preserves DM thread anchor, and sets followup externalMessageId', async () => {
    const h = createHarness({ withContextService: true });
    h.manager.setForwardFollowupWaitMsForTest(50);
    h.channels.set('ch-dm-target', {
      id: 'ch-dm-target',
      name: 'dm-target',
      organizationId: 'org-1',
      archived: false,
    });
    h.installations.set(
      'inst-batch',
      makeInstallation('inst-batch', {
        configJson: JSON.stringify({
          appId: 'cli_batch_1',
          connectionMode: 'long_connection',
          targetChannelId: 'ch-dm-target',
        }),
      }),
    );
    h.setSecret('inst-batch', 'appSecret', 'sec_batch_1');

    const requestedUrls: string[] = [];
    const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    h.feishuAdapter.setFetchForTest(
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.includes('/tenant_access_token/internal')) {
          return new Response(
            JSON.stringify({ code: 0, tenant_access_token: 't-tok', expire: 7200 }),
            { status: 200 },
          );
        }
        if (url.includes('/open-apis/im/v1/messages/om_mf_seed_1?')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                items: [
                  {
                    message_id: 'om_mf_seed_1',
                    msg_type: 'merge_forward',
                    body: { content: 'Merged and Forwarded Message' },
                    sender: { id: 'ou_user_1', sender_type: 'user', sender_name: 'Alice' },
                  },
                  {
                    message_id: 'om_mf_child_1',
                    upper_message_id: 'om_mf_seed_1',
                    msg_type: 'text',
                    body: { content: JSON.stringify({ text: '服务报错 502' }) },
                    sender: { id: 'ou_colleague', sender_type: 'user', sender_name: 'Bob' },
                  },
                  {
                    message_id: 'om_mf_child_img',
                    upper_message_id: 'om_mf_seed_1',
                    msg_type: 'image',
                    body: { content: JSON.stringify({ image_key: 'img_mf_1' }) },
                    sender: { id: 'ou_colleague', sender_type: 'user', sender_name: 'Bob' },
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        if (url.includes('/open-apis/im/v1/messages/om_mf_seed_1/resources/img_mf_1')) {
          return new Response(new Uint8Array(PNG_BYTES), {
            status: 200,
            headers: { 'content-type': 'image/png', 'content-length': String(PNG_BYTES.length) },
          });
        }
        if (url.includes('/open-apis/contact/v3/users/ou_user_1')) {
          return new Response(JSON.stringify({ code: 0, data: { user: { name: 'Alice' } } }), { status: 200 });
        }
        return new Response(JSON.stringify({ code: 404, msg: `unexpected ${url}` }), { status: 404 });
      }) as unknown as typeof fetch,
    );

    const ingestSpy = vi.spyOn(h.bridge, 'ingestMessage');
    await h.manager.syncInstallation('inst-batch');
    await flushAsync();
    const dispatcher = h.createdClients[0].eventDispatcher!;

    // First send an ordinary DM message so the DM thread anchor is established
    await dispatcher.invoke({
      schema: '2.0',
      header: { event_type: 'im.message.receive_v1', app_id: 'cli_batch_1' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_user_1' } },
        message: {
          message_id: 'om_dm_initial',
          chat_id: 'oc_dm_batch',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: '先打个招呼' }),
        },
      },
    });
    await flushAsync(10);
    const dmAnchor = h.messages.find(
      (m) => (m.adapterMeta as { bridge?: { isThreadAnchor?: boolean } } | undefined)?.bridge?.isThreadAnchor,
    );
    expect(dmAnchor).toBeDefined();

    // Now emit merge_forward + followup comment back-to-back with ZERO delay
    const p1 = dispatcher.invoke({
      schema: '2.0',
      header: { event_type: 'im.message.receive_v1', app_id: 'cli_batch_1' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_user_1' } },
        message: {
          message_id: 'om_mf_seed_1',
          chat_id: 'oc_dm_batch',
          chat_type: 'p2p',
          message_type: 'merge_forward',
          content: 'Merged and Forwarded Message',
        },
      },
    });
    const p2 = dispatcher.invoke({
      schema: '2.0',
      header: { event_type: 'im.message.receive_v1', app_id: 'cli_batch_1' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_user_1' } },
        message: {
          message_id: 'om_followup_comment_1',
          root_id: 'om_mf_seed_1',
          parent_id: 'om_mf_seed_1',
          chat_id: 'oc_dm_batch',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: '帮我分析这个 502 报错' }),
        },
      },
    });
    await Promise.all([p1, p2]);
    await flushAsync(12);

    // Wait past forwardFollowupWaitMs to prove timer was cancelled and seed doesn't flush twice
    await new Promise((r) => setTimeout(r, 80));
    await flushAsync(6);

    // Total ingests: 1 (initial DM) + 1 (batched forward+comment) = 2 (NOT 3!)
    expect(ingestSpy).toHaveBeenCalledTimes(2);
    const batchedDto = ingestSpy.mock.calls[1]?.[2];
    expect(batchedDto).toMatchObject({
      externalChatId: 'oc_dm_batch',
      externalMessageId: 'om_followup_comment_1',
      chatType: 'dm',
    });
    expect(batchedDto?.externalRootId).toBeUndefined();
    expect(batchedDto?.externalParentId).toBeUndefined();
    expect(batchedDto?.externalThreadId).toBeUndefined();
    expect(batchedDto?.content).toContain('<forwarded_context>');
    expect(batchedDto?.content).toContain('<forwarded_messages>');
    expect(batchedDto?.content).toContain('服务报错 502');
    expect(batchedDto?.content).toContain('<user_request>\n帮我分析这个 502 报错\n</user_request>');
    expect(batchedDto?.attachments).toHaveLength(1);
    expect(batchedDto?.contextMessages).toBeUndefined();

    // Critical: batched message lands in the SAME DM thread anchor (no stray isolated thread created!)
    const allAnchors = h.messages.filter(
      (m) => (m.adapterMeta as { bridge?: { isThreadAnchor?: boolean } } | undefined)?.bridge?.isThreadAnchor,
    );
    expect(allAnchors).toHaveLength(1);
    const storedBatched = h.messages.find(
      (m) =>
        (m.adapterMeta as { bridge?: { externalMessageId?: string } } | undefined)?.bridge
          ?.externalMessageId === 'om_followup_comment_1',
    );
    expect(storedBatched?.threadId).toBe(dmAnchor?.id);
    // seed detail fetched only once (followup skipped re-fetching seed parent via skipParentId)
    expect(requestedUrls.filter((u) => u.includes('/open-apis/im/v1/messages/om_mf_seed_1?'))).toHaveLength(1);
  });

  it('flushes standalone merge_forward independently on timeout and cancels pending timers on stopInstallation', async () => {
    const h = createHarness();
    h.manager.setForwardFollowupWaitMsForTest(30);
    h.installations.set('inst-timeout', makeInstallation('inst-timeout', {
      configJson: JSON.stringify({ appId: 'cli_to_1', connectionMode: 'long_connection' }),
    }));
    h.setSecret('inst-timeout', 'appSecret', 'sec_to_1');

    const ingestSpy = vi.spyOn(h.bridge, 'ingestMessage').mockResolvedValue({
      ok: true,
      duplicate: false,
      channelId: 'ch-1',
      messageId: 'm-1',
    });

    await h.manager.syncInstallation('inst-timeout');
    await flushAsync();
    const dispatcher = h.createdClients[0].eventDispatcher!;

    // 1) Standalone merge_forward flushes after waitMs
    await dispatcher.invoke({
      schema: '2.0',
      header: { event_type: 'im.message.receive_v1', app_id: 'cli_to_1' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_u1' } },
        message: {
          message_id: 'om_alone_1',
          chat_id: 'oc_alone',
          chat_type: 'p2p',
          message_type: 'merge_forward',
          content: 'Merged and Forwarded Message',
        },
      },
    });
    await flushAsync();
    expect(ingestSpy).toHaveBeenCalledTimes(0);

    await new Promise((r) => setTimeout(r, 60));
    await flushAsync();
    expect(ingestSpy).toHaveBeenCalledTimes(1);
    expect(ingestSpy).toHaveBeenLastCalledWith(
      'org-1',
      'u-1',
      expect.objectContaining({
        externalMessageId: 'om_alone_1',
        content: '[合并转发消息]',
      }),
    );

    // 2) Pending timer is cancelled on stopInstallation
    await dispatcher.invoke({
      schema: '2.0',
      header: { event_type: 'im.message.receive_v1', app_id: 'cli_to_1' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_u1' } },
        message: {
          message_id: 'om_cancelled_1',
          chat_id: 'oc_alone',
          chat_type: 'p2p',
          message_type: 'interactive',
          content: JSON.stringify({ header: { title: { content: '卡片' } }, elements: [] }),
        },
      },
    });
    await h.manager.stopInstallation('inst-timeout');
    await new Promise((r) => setTimeout(r, 60));
    await flushAsync();
    expect(ingestSpy).toHaveBeenCalledTimes(1);
  });

  it('merges mentionedBot in group forward+comment, filters duplicate seed from contextMessages, and isolates different senders', async () => {
    const h = createHarness();
    h.manager.setForwardFollowupWaitMsForTest(40);
    h.installations.set('inst-grp-batch', makeInstallation('inst-grp-batch', {
      configJson: JSON.stringify({ appId: 'cli_grp_b', connectionMode: 'long_connection' }),
    }));
    h.setSecret('inst-grp-batch', 'appSecret', 'sec_grp_b');

    const parseSpy = vi.spyOn(h.feishuAdapter, 'parseMessageReceiveEvent').mockImplementation(
      async (_inst, rawEvent, opts) => {
        const msg = ((rawEvent.event as Record<string, unknown>)?.message ?? rawEvent.message) as {
          message_id: string;
          chat_id: string;
          content: string;
        };
        const sender = ((rawEvent.event as Record<string, unknown>)?.sender ?? rawEvent.sender) as {
          sender_id?: { open_id?: string };
        };
        if (msg.message_id === 'om_grp_seed') {
          return {
            kind: 'message',
            message: {
              externalChatId: msg.chat_id,
              externalMessageId: 'om_grp_seed',
              senderExternalId: sender.sender_id?.open_id,
              content: '<forwarded_messages><msg from="A">群内转发</msg></forwarded_messages>',
              chatType: 'group',
              mentionedBot: false,
              contextMessages: [
                { externalMessageId: 'om_prev_1', content: '前面一条消息', createdAtMs: 1000 },
              ],
            },
          };
        }
        if (msg.message_id === 'om_grp_comment') {
          expect(opts?.skipParentId).toBe('om_grp_seed');
          return {
            kind: 'message',
            message: {
              externalChatId: msg.chat_id,
              externalMessageId: 'om_grp_comment',
              externalRootId: 'om_grp_seed',
              externalParentId: 'om_grp_seed',
              senderExternalId: sender.sender_id?.open_id,
              content: '请总结重点',
              chatType: 'group',
              mentionedBot: true,
              contextMessages: [
                { externalMessageId: 'om_prev_1', content: '前面一条消息', createdAtMs: 1000 },
                { externalMessageId: 'om_grp_seed', content: '不应重复出现的seed', createdAtMs: 2000 },
              ],
            },
          };
        }
        return {
          kind: 'message',
          message: {
            externalChatId: msg.chat_id,
            externalMessageId: msg.message_id,
            senderExternalId: sender.sender_id?.open_id,
            content: '路人回复',
            chatType: 'group',
            mentionedBot: false,
          },
        };
      },
    );

    const ingestSpy = vi.spyOn(h.bridge, 'ingestMessage').mockResolvedValue({
      ok: true,
      duplicate: false,
      channelId: 'ch-grp',
      messageId: 'm-grp',
    });

    await h.manager.syncInstallation('inst-grp-batch');
    await flushAsync();
    const dispatcher = h.createdClients[0].eventDispatcher!;

    // User A sends merge_forward
    await dispatcher.invoke({
      schema: '2.0',
      header: { event_type: 'im.message.receive_v1', app_id: 'cli_grp_b' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_alice' } },
        message: {
          message_id: 'om_grp_seed',
          chat_id: 'oc_grp_b',
          chat_type: 'group',
          message_type: 'merge_forward',
          content: 'Merged and Forwarded Message',
        },
      },
    });
    // User B replies to om_grp_seed -> must NOT steal User A's held seed
    await dispatcher.invoke({
      schema: '2.0',
      header: { event_type: 'im.message.receive_v1', app_id: 'cli_grp_b' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_bob' } },
        message: {
          message_id: 'om_bob_reply',
          root_id: 'om_grp_seed',
          parent_id: 'om_grp_seed',
          chat_id: 'oc_grp_b',
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: '路人回复' }),
        },
      },
    });
    // User A sends followup comment mentioning bot -> matches User A's seed!
    await dispatcher.invoke({
      schema: '2.0',
      header: { event_type: 'im.message.receive_v1', app_id: 'cli_grp_b' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_alice' } },
        message: {
          message_id: 'om_grp_comment',
          root_id: 'om_grp_seed',
          parent_id: 'om_grp_seed',
          chat_id: 'oc_grp_b',
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: '@_user_1 请总结重点' }),
        },
      },
    });
    await flushAsync(10);

    expect(parseSpy).toHaveBeenCalled();
    expect(ingestSpy).toHaveBeenCalledTimes(2);
    const mergedCall = ingestSpy.mock.calls.find((c) => c[2].externalMessageId === 'om_grp_comment')?.[2];
    expect(mergedCall).toBeDefined();
    expect(mergedCall?.mentionedBot).toBe(true);
    expect(mergedCall?.externalRootId).toBeUndefined();
    expect(mergedCall?.externalParentId).toBeUndefined();
    expect(mergedCall?.contextMessages?.map((m) => m.externalMessageId)).toEqual(['om_prev_1']);
  });
});
