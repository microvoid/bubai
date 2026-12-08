import type { EventDispatcher } from '@larksuiteoapi/node-sdk';
import { describe, expect, it, vi } from 'vitest';
import { FeishuBridgeAdapter } from './feishu-bridge.adapter.js';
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
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const rec = { id: `msg-${idSeq++}`, ...data };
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

  const feishuAdapter = new FeishuBridgeAdapter(vault);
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
});
