import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { AUTH_DDL } from '@bubai/auth';
import { openChatDatabase } from '@bubai/db';
import {
  LocalStaticServeHandler,
  STATIC_SERVE_CAPABILITY,
} from '@bubx/bot-adapters/transports/gateway';
import { EventEmitter2 } from '@nestjs/event-emitter';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { WorkspaceAccessPolicy } from '../../auth/workspace-access.policy.js';
import { BotGatewayAgentsConnectedEvent } from '../../common/events/domain-events.js';
import { EventNames } from '../../common/events/event-names.js';
import { AppConfigService } from '../../config/app-config.service.js';
import { BotWsGateway } from '../../realtime/gateways/bot-ws.gateway.js';
import { WsSocketAdapter, type BotGatewayWsData } from '../../realtime/interfaces/gateway-socket.interface.js';
import { LocalUploadStorage } from '../../storage/local-upload.storage.js';
import { MediaProbeService } from '../../storage/media-probe.service.js';
import { RangeParserService } from '../../storage/range-parser.service.js';
import { UploadPathService } from '../../storage/upload-path.service.js';
import { BotGatewayProtocol } from '../agents/adapters/bot-gateway-protocol.interface.js';
import { BotGatewayRuntimeTracker } from '../agents/adapters/bot-gateway-runtime.adapter.js';
import { BotGatewayStaticServeTracker } from '../agents/adapters/bot-gateway-static-serve.adapter.js';
import { BotGatewayThreadExportTracker } from '../agents/adapters/bot-gateway-thread-export.adapter.js';
import { BotGatewayAdapter } from '../agents/adapters/bot-gateway.adapter.js';
import { WebhookAgentAdapter } from '../agents/adapters/webhook-agent.adapter.js';
import { AgentCapabilitiesService } from '../agents/services/agent-capabilities.service.js';
import { TurnContextBuilderService } from '../agents/services/turn-context-builder.service.js';
import type { AuthService } from '../../auth/auth.service.js';
import { ChannelAccessPolicy } from '../channels/policies/channel-access.policy.js';
import { QuotaPlansPolicy } from '../quotas/quota-plans.policy.js';
import { WorkspaceQuotaRepository } from '../quotas/workspace-quota.repository.js';
import { WorkspaceQuotaService } from '../quotas/workspace-quota.service.js';
import { UploadAccessPolicy } from '../uploads/policies/upload-access.policy.js';
import { UploadsService } from '../uploads/services/uploads.service.js';
import type { ImBridgeDispatcherService } from '../workshop/im-bridge-dispatcher.service.js';
import { SafeOutboundHttpService } from '../workshop/safe-http.service.js';
import { SecretVaultService } from '../workshop/secret-vault.service.js';
import type { WebhookDispatcherService } from '../workshop/webhook-dispatcher.service.js';
import { WorkshopAgentSyncService } from '../workshop/workshop-agent-sync.service.js';
import { WorkshopCatalogService } from '../workshop/workshop-catalog.service.js';
import { WorkshopStaticServeService } from '../workshop/workshop-static-serve.service.js';
import { WorkshopService } from '../workshop/workshop.service.js';
import { StaticBundleArchiveService } from './static-bundle-archive.service.js';
import { StaticBundleService } from './static-bundle.service.js';
import { StaticGatewayService } from './static-gateway.service.js';
import { StaticOriginServerService } from './static-origin-server.service.js';
import { StaticTicketPolicy } from './static-ticket.policy.js';
import { StaticUpstreamService } from './static-upstream.service.js';

describe('StaticServe end-to-end real PGlite + dual-port HTTP + real /ws/bot integration', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function createRealHarness() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-static-db-'));
    const uploadDir = path.join(tmpDir, 'uploads');
    const botStateDir = path.join(tmpDir, 'bot-state');
    const botWorkDir = path.join(tmpDir, 'bot-workspace');
    fs.mkdirSync(uploadDir, { recursive: true });
    fs.mkdirSync(botStateDir, { recursive: true });
    fs.mkdirSync(botWorkDir, { recursive: true });

    const db = await openChatDatabase({
      dataDir: path.join(tmpDir, 'pgdata'),
      databaseUrl: '',
      beforeDdl: AUTH_DDL,
    });

    let mainPort = 0;
    let staticPort = 0;

    const config = {
      isProduction: false,
      authRequired: true,
      allowLocalWebhooks: true,
      workshopAllowPrivateWebhooks: true,
      betterAuthSecret: 'test-static-serve-secret-0123456789abcdef',
      workshopVaultMasterKey: 'test-vault-master-key-0123456789abcdef',
      workshopVaultKeyVersion: 1,
      uploadDir,
      quotaMode: 'enforce' as const,
      get port() {
        return mainPort;
      },
      get betterAuthBaseUrl() {
        return `http://127.0.0.1:${mainPort}`;
      },
      get publicUrl() {
        return `http://127.0.0.1:${mainPort}`;
      },
      get staticPort() {
        return staticPort || undefined;
      },
      get staticOrigin() {
        return staticPort ? `http://127.0.0.1:${staticPort}` : undefined;
      },
      get trustedAttachmentOrigins() {
        return [
          `http://127.0.0.1:${mainPort}`,
          ...(staticPort ? [`http://127.0.0.1:${staticPort}`] : []),
        ];
      },
    } as unknown as AppConfigService;

    const events = new EventEmitter2();
    const workspaceAccess = new WorkspaceAccessPolicy(db.prisma, config);
    const channelAccess = new ChannelAccessPolicy(db.prisma, config, workspaceAccess);

    const quotaPolicy = new QuotaPlansPolicy();
    const quotaRepo = new WorkspaceQuotaRepository(db.prisma, quotaPolicy);
    const quotaService = new WorkspaceQuotaService(db.prisma, config, quotaPolicy, undefined, quotaRepo);

    const rangeParser = new RangeParserService();
    const uploadStorage = new LocalUploadStorage(config, rangeParser);
    const uploadPath = new UploadPathService();
    const mediaProbe = new MediaProbeService();
    const uploadAccess = new UploadAccessPolicy(db.prisma, uploadStorage, config);
    const uploadsService = new UploadsService(
      db.prisma,
      uploadStorage,
      uploadPath,
      mediaProbe,
      config,
      workspaceAccess,
      channelAccess,
      uploadAccess,
      quotaService,
    );

    const authStub = {
      verifyBotRequest: vi.fn(async (_headers: unknown, token?: string | null) =>
        token === 'test-server-bot-token'
          ? { ok: true, method: 'env-token' as const, botUserId: undefined }
          : { ok: false },
      ),
    };
    const botWsGateway = new BotWsGateway(authStub as never);
    const webhookAdapter = new WebhookAgentAdapter(config);
    const runtimeTracker = new BotGatewayRuntimeTracker();
    const threadExportTracker = new BotGatewayThreadExportTracker();
    const staticServeTracker = new BotGatewayStaticServeTracker();
    const botGateway = new BotGatewayAdapter(
      botWsGateway,
      webhookAdapter,
      events,
      runtimeTracker,
      threadExportTracker,
      staticServeTracker,
    );
    botGateway.onModuleInit();

    const agentCapabilities = new AgentCapabilitiesService(
      db.prisma,
      config,
      workspaceAccess,
      botGateway,
      staticServeTracker,
    );

    const vault = new SecretVaultService(db.prisma, config);
    const safeHttp = new SafeOutboundHttpService(config);
    const catalog = new WorkshopCatalogService(db.prisma);
    const agentSync = new WorkshopAgentSyncService(db.prisma, undefined, webhookAdapter, events, quotaService);
    const workshopStaticServe = new WorkshopStaticServeService(
      db.prisma,
      config,
      botGateway,
      staticServeTracker,
      safeHttp,
    );
    events.on(EventNames.BotGatewayAgentsConnected, (evt: BotGatewayAgentsConnectedEvent) => {
      void workshopStaticServe.handleBotGatewayAgentsConnected(evt);
    });

    const workshopService = new WorkshopService(
      db.prisma,
      catalog,
      vault,
      safeHttp,
      {} as unknown as WebhookDispatcherService,
      { hasAdapter: () => false } as unknown as ImBridgeDispatcherService,
      agentSync,
      undefined,
      config,
      channelAccess,
      quotaService,
      workshopStaticServe,
    );

    const ticketPolicy = new StaticTicketPolicy(config);
    const upstreamService = new StaticUpstreamService(config, safeHttp, vault);
    const staticGateway = new StaticGatewayService(
      db.prisma,
      uploadStorage,
      config,
      workspaceAccess,
      channelAccess,
      uploadsService,
      botGateway,
      staticServeTracker,
      ticketPolicy,
      upstreamService,
    );
    const staticBundle = new StaticBundleService(
      db.prisma,
      uploadStorage,
      config,
      workspaceAccess,
      channelAccess,
      ticketPolicy,
      quotaService,
    );
    const staticBundleArchive = new StaticBundleArchiveService(uploadStorage, staticBundle);
    const staticOriginServer = new StaticOriginServerService(config, staticGateway, staticBundle);

    // 1. Start REAL second-port isolated static origin server (port 0 = ephemeral OS port)
    const startedStatic = await staticOriginServer.startDedicatedServer(0, '127.0.0.1');
    staticPort = startedStatic.port;

    // 2. Start REAL main HTTP + WS /ws/bot server
    const mainApp = express();
    staticOriginServer.attachMainAppMiddleware(mainApp);
    mainApp.use(express.json());

    // Thin real HTTP routes simulating authenticated NestJS controllers using header x-test-user / x-test-org
    const readTestAuth = (req: express.Request) => ({
      userId: (req.headers['x-test-user'] as string) || null,
      orgId: (req.headers['x-test-org'] as string) || null,
    });

    mainApp.get('/api/static/open/:installationId/:mount/*path', async (req, res) => {
      try {
        const { userId, orgId } = readTestAuth(req);
        const rawPath = (req.params as Record<string, string | string[]>).path;
        const result = await staticGateway.openSiteResource({
          installationId: String(req.params.installationId),
          mount: String(req.params.mount),
          rawRelPath: Array.isArray(rawPath) ? rawPath.join('/') : rawPath || '',
          authUserId: userId,
          viewerUserId: userId || '',
          orgId,
          channelId: typeof req.query.channelId === 'string' ? req.query.channelId : undefined,
          embed: req.query.embed === '1' || req.query.embed === 'true',
        });
        if (req.query.format === 'json') res.status(200).json(result);
        else res.redirect(302, result.url);
      } catch (err: any) {
        res.status(err?.getStatus?.() ?? 500).json({ error: err?.message ?? 'Error' });
      }
    });

    mainApp.get('/api/static/open/:installationId/:mount', async (req, res) => {
      try {
        const { userId, orgId } = readTestAuth(req);
        const result = await staticGateway.openSiteResource({
          installationId: String(req.params.installationId),
          mount: String(req.params.mount),
          rawRelPath: '',
          authUserId: userId,
          viewerUserId: userId || '',
          orgId,
          channelId: typeof req.query.channelId === 'string' ? req.query.channelId : undefined,
          embed: req.query.embed === '1' || req.query.embed === 'true',
        });
        if (req.query.format === 'json') res.status(200).json(result);
        else res.redirect(302, result.url);
      } catch (err: any) {
        res.status(err?.getStatus?.() ?? 500).json({ error: err?.message ?? 'Error' });
      }
    });

    mainApp.get('/api/static/upload/:storedName', async (req, res) => {
      try {
        const { userId, orgId } = readTestAuth(req);
        const result = await staticGateway.openUploadPreview({
          rawStoredName: String(req.params.storedName),
          authUserId: userId,
          viewerUserId: userId || '',
          authOrgId: orgId,
          turnChannelId: null,
          embed: req.query.embed === '1' || req.query.embed === 'true',
        });
        if (req.query.format === 'json') res.status(200).json(result);
        else res.redirect(302, result.url);
      } catch (err: any) {
        res.status(err?.getStatus?.() ?? 500).json({ error: err?.message ?? 'Error' });
      }
    });

    mainApp.get('/api/static/bundle/:bundleId', async (req, res) => {
      try {
        const { userId, orgId } = readTestAuth(req);
        if (req.query.format === 'download') {
          await staticBundleArchive.serveBundleDownload(res, {
            bundleId: String(req.params.bundleId),
            authUserId: userId,
            viewerUserId: userId || '',
            orgId,
          });
          return;
        }
        if (req.query.format === 'text') {
          await staticBundle.serveBundleTextPreview(res, {
            bundleId: String(req.params.bundleId),
            rawRelPath: '',
            authUserId: userId,
            viewerUserId: userId || '',
            orgId,
          });
          return;
        }
        const result = await staticBundle.openBundleResource({
          bundleId: String(req.params.bundleId),
          rawRelPath: '',
          authUserId: userId,
          viewerUserId: userId || '',
          orgId,
          embed: req.query.embed === '1' || req.query.embed === 'true',
        });
        if (req.query.format === 'json') res.status(200).json(result);
        else res.redirect(302, result.url);
      } catch (err: any) {
        res.status(err?.getStatus?.() ?? 500).json({ error: err?.message ?? 'Error' });
      }
    });

    mainApp.get('/api/static/bundle/:bundleId/*path', async (req, res) => {
      try {
        const { userId, orgId } = readTestAuth(req);
        const rawPath = (req.params as Record<string, string | string[]>).path;
        const rawRelPath = Array.isArray(rawPath) ? rawPath.join('/') : rawPath || '';
        if (req.query.format === 'text') {
          await staticBundle.serveBundleTextPreview(res, {
            bundleId: String(req.params.bundleId),
            rawRelPath,
            authUserId: userId,
            viewerUserId: userId || '',
            orgId,
          });
          return;
        }
        const result = await staticBundle.openBundleResource({
          bundleId: String(req.params.bundleId),
          rawRelPath,
          authUserId: userId,
          viewerUserId: userId || '',
          orgId,
          embed: req.query.embed === '1' || req.query.embed === 'true',
        });
        if (req.query.format === 'json') res.status(200).json(result);
        else res.redirect(302, result.url);
      } catch (err: any) {
        res.status(err?.getStatus?.() ?? 500).json({ error: err?.message ?? 'Error' });
      }
    });

    mainApp.get('/api/agents/:agentId/capabilities', async (req, res) => {
      try {
        const { userId, orgId } = readTestAuth(req);
        const data = await agentCapabilities.getAgentCapabilities(
          String(req.params.agentId),
          userId || '',
          orgId,
        );
        res.status(200).json(data);
      } catch (err: any) {
        res.status(err?.getStatus?.() ?? 500).json({ error: err?.message ?? 'Error' });
      }
    });

    mainApp.post('/api/workshop/installations/:id/test', async (req, res) => {
      try {
        const { orgId } = readTestAuth(req);
        const data = await workshopService.testInstallation(orgId, String(req.params.id));
        res.status(200).json(data);
      } catch (err: any) {
        res.status(err?.getStatus?.() ?? 500).json({ error: err?.message ?? 'Error' });
      }
    });

    const mainServer = http.createServer(mainApp);
    const wss = new WebSocketServer({ noServer: true });
    mainServer.on('upgrade', (req, socket, head) => {
      void (async () => {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        if (url.pathname !== '/ws/bot') {
          socket.destroy();
          return;
        }
        const data = await botWsGateway.authenticateUpgrade(req, url);
        if (!data) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, (rawWs) => {
          const adapter = new WsSocketAdapter<BotGatewayWsData>(rawWs, data);
          botWsGateway.handleOpen(adapter);
          rawWs.on('message', (raw) => {
            const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw));
            void botWsGateway.handleMessage(adapter, buf);
          });
          rawWs.on('close', () => {
            void botWsGateway.handleClose(adapter);
          });
        });
      })();
    });

    await new Promise<void>((resolve) => mainServer.listen(0, '127.0.0.1', resolve));
    mainPort = (mainServer.address() as AddressInfo).port;

    // Seed two workspaces (orgA at Free 10/10 full seat cap, orgB for cross-tenant isolation)
    const now = new Date();
    const orgA = 'org-static-a';
    const orgB = 'org-static-b';
    const ownerA = 'user-owner-a';
    const memberA2 = 'user-member-a2';
    const outsiderB = 'user-outsider-b';
    const botA = 'bot-static-a';
    const botB = 'bot-static-b';
    const fillerUserIds = Array.from({ length: 7 }, (_, i) => `user-filler-a${i + 3}`);

    await db.prisma.organization.createMany({
      data: [
        { id: orgA, name: 'Org A', slug: 'org-static-a', createdAt: now },
        { id: orgB, name: 'Org B', slug: 'org-static-b', createdAt: now },
      ],
    });
    await db.prisma.user.createMany({
      data: [
        { id: ownerA, name: 'Owner A', email: 'owner-a@test.local', emailVerified: true, kind: 'HUMAN', createdAt: now, updatedAt: now },
        { id: memberA2, name: 'Member A2', email: 'member-a2@test.local', emailVerified: true, kind: 'HUMAN', createdAt: now, updatedAt: now },
        ...fillerUserIds.map((id, i) => ({
          id,
          name: `Filler A${i + 3}`,
          email: `filler-a${i + 3}@test.local`,
          emailVerified: true,
          kind: 'HUMAN' as const,
          createdAt: now,
          updatedAt: now,
        })),
        { id: outsiderB, name: 'Outsider B', email: 'outsider-b@test.local', emailVerified: true, kind: 'HUMAN', createdAt: now, updatedAt: now },
        { id: botA, name: 'Bot A', email: 'bot-a@bot.bubai.local', emailVerified: true, kind: 'BOT', createdAt: now, updatedAt: now },
        { id: botB, name: 'Bot B', email: 'bot-b@bot.bubai.local', emailVerified: true, kind: 'BOT', createdAt: now, updatedAt: now },
      ],
    });
    // Org A has 10 members (ownerA + memberA2 + 7 fillers + botA) -> Free plan 10-seat limit is FULL!
    await db.prisma.member.createMany({
      data: [
        { id: 'mem-a1', organizationId: orgA, userId: ownerA, role: 'owner', createdAt: now },
        { id: 'mem-a2', organizationId: orgA, userId: memberA2, role: 'member', createdAt: now },
        ...fillerUserIds.map((userId, i) => ({
          id: `mem-a-fill-${i + 3}`,
          organizationId: orgA,
          userId,
          role: 'member',
          createdAt: now,
        })),
        { id: 'mem-a3', organizationId: orgA, userId: botA, role: 'member', createdAt: now },
        { id: 'mem-b1', organizationId: orgB, userId: outsiderB, role: 'owner', createdAt: now },
        { id: 'mem-b2', organizationId: orgB, userId: botB, role: 'member', createdAt: now },
      ],
    });
    await db.prisma.agentProfile.createMany({
      data: [
        { agentId: botA, organizationId: orgA, ownerUserId: ownerA, adapterType: 'gateway', externalId: botA, defaultName: 'Bot A', displayName: 'Bot A', workingDir: botWorkDir, capabilities: ['progress_steps', STATIC_SERVE_CAPABILITY], createdAt: now, updatedAt: now },
        { agentId: botB, organizationId: orgB, ownerUserId: outsiderB, adapterType: 'gateway', externalId: botB, defaultName: 'Bot B', displayName: 'Bot B', capabilities: ['progress_steps', STATIC_SERVE_CAPABILITY], createdAt: now, updatedAt: now },
      ],
    });

    const privateChannel = await db.prisma.channel.create({
      data: {
        name: 'secret-room',
        topic: 'private',
        kind: 'channel',
        visibility: 'private',
        organizationId: orgA,
        createdByUserId: ownerA,
      },
    });
    await db.prisma.channelMember.create({
      data: { channelId: privateChannel.id, userId: ownerA, autoReply: false },
    });

    cleanups.push(async () => {
      wss.close();
      await new Promise<void>((resolve) => mainServer.close(() => resolve()));
      await staticOriginServer.closeDedicatedServer();
      await db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    return {
      db,
      mainOrigin: `http://127.0.0.1:${mainPort}`,
      staticOrigin: `http://127.0.0.1:${staticPort}`,
      mainPort,
      staticPort,
      botStateDir,
      botWorkDir,
      orgA,
      orgB,
      ownerA,
      memberA2,
      outsiderB,
      botA,
      botB,
      privateChannelId: privateChannel.id,
      workshopService,
      workshopStaticServe,
      config,
      uploadsService,
      ticketPolicy,
      agentCapabilities,
      staticServeTracker,
      staticBundle,
      quotaService,
    };
  }

  function connectRealBotWs(params: {
    mainPort: number;
    botId: string;
    handler: LocalStaticServeHandler;
    onAbort?: (requestId: string, reason: string) => void;
  }) {
    const ws = new WebSocket(`ws://127.0.0.1:${params.mainPort}/ws/bot?token=test-server-bot-token`);
    let resolveSynced!: () => void;
    const synced = new Promise<void>((resolve) => {
      resolveSynced = resolve;
    });

    ws.on('open', () => {
      ws.send(
        JSON.stringify({
          type: 'bot.hello',
          payload: {
            adapterType: 'gateway',
            agents: [
              {
                id: params.botId,
                externalId: params.botId,
                name: 'Bot A',
                cliId: 'codex',
                workingDir: params.handler.getAllowedRoots().find((r) => r.id === 'workspace')?.dir,
                capabilities: ['progress_steps', 'interactive_ask', STATIC_SERVE_CAPABILITY],
                staticServe: params.handler.getHelloDescriptor(),
              },
            ],
          },
        }),
      );
    });

    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as { type?: string; payload?: any };
      if (msg.type === 'bot.static.config.sync' && msg.payload) {
        const ack = params.handler.applySyncedConfig({ type: 'bot.static.config.sync', ...msg.payload });
        ws.send(JSON.stringify({ type: 'bot.static.config.ack', payload: ack }));
        resolveSynced();
      } else if (msg.type === 'bot.static.request' && msg.payload) {
        void params.handler.handleRequest(
          { type: 'bot.static.request', ...msg.payload },
          {
            sendHead: (payload) => {
              if (ws.readyState !== WebSocket.OPEN) return false;
              ws.send(JSON.stringify({ type: 'bot.static.head', payload }));
              return true;
            },
            sendChunk: (payload) => {
              if (ws.readyState !== WebSocket.OPEN) return false;
              ws.send(JSON.stringify({ type: 'bot.static.chunk', payload }));
              return true;
            },
            sendEnd: (payload) => {
              if (ws.readyState !== WebSocket.OPEN) return false;
              ws.send(JSON.stringify({ type: 'bot.static.end', payload }));
              return true;
            },
          },
        );
      } else if (msg.type === 'bot.static.abort' && msg.payload) {
        params.handler.abortRequest(msg.payload.requestId, msg.payload.reason);
        params.onAbort?.(msg.payload.requestId, msg.payload.reason);
      }
    });

    return { ws, synced };
  }

  it('covers 0-seat installation, dual-port cross-origin site streaming, Path Cookie isolation, upload sandbox CSP, RBAC/expired ticket rejection, bot offline 503, and 5-item diagnostics', async () => {
    const h = await createRealHarness();

    // 1. Free workspace is at 10/10 members — verify installing bub.static-serve consumes 0 member seats & creates no AgentProfile
    const quotaBefore = await h.quotaService.getQuotaSnapshot(h.orgA);
    expect(quotaBefore.usage.members).toBe(10);
    expect(quotaBefore.limits.maxMembers).toBe(10);

    const createdA = await h.workshopService.createInstallation(h.orgA, h.ownerA, {
      pluginId: 'bub.static-serve',
      name: 'Bot A Static Server',
      config: {
        botId: h.botA,
        mode: 'gateway_tunnel',
        enableOutMount: true,
        enableWorkspaceMount: true,
        accessScope: 'workspace',
        autoPreviewAttachments: true,
      },
    });
    const instAId = createdA.installation.id;
    expect(createdA.installation.kind).toBe('bot-capability');
    expect(createdA.installation.botId).toBe(h.botA);

    const quotaAfter = await h.quotaService.getQuotaSnapshot(h.orgA);
    expect(quotaAfter.usage.members).toBe(10); // 0 seats consumed!
    expect(await h.db.prisma.agentProfile.count({ where: { organizationId: h.orgA } })).toBe(1);

    // Cross-workspace bot binding must be rejected
    await expect(
      h.workshopService.createInstallation(h.orgA, h.ownerA, {
        pluginId: 'bub.static-serve',
        config: { botId: h.botB, mode: 'gateway_tunnel' },
      }),
    ).rejects.toThrow(/does not belong/i);

    // Create second installation instB in Org A (to test single-subdomain Path Cookie isolation)
    const createdB = await h.workshopService.createInstallation(h.orgA, h.ownerA, {
      pluginId: 'bub.static-serve',
      name: 'Bot A Static B (Channel Scoped)',
      config: {
        botId: h.botA,
        mode: 'gateway_tunnel',
        enableOutMount: true,
        enableWorkspaceMount: false,
        accessScope: 'channel',
      },
    });
    const instBId = createdB.installation.id;

    // 2. Prepare real files in Bot A's /out and /workspace
    const localHandler = new LocalStaticServeHandler({
      stateDir: h.botStateDir,
      externalId: h.botA,
      workingDir: h.botWorkDir,
      ensureStaticDir: true,
    });
    const outDir = localHandler.getAllowedRoots().find((r) => r.id === 'bot_static_dir')!.dir;
    fs.mkdirSync(path.join(outDir, 'report'), { recursive: true });
    fs.writeFileSync(
      path.join(outDir, 'report', 'index.html'),
      '<!doctype html><html><head><link rel="stylesheet" href="./style.css"></head><body><h1>Live Report</h1><script src="./app.js"></script></body></html>',
    );
    fs.writeFileSync(path.join(outDir, 'report', 'app.js'), 'window.__REPORT_OK__ = true;');
    fs.writeFileSync(path.join(outDir, 'report', 'style.css'), 'body { color: #111; }');
    fs.writeFileSync(path.join(h.botWorkDir, 'readme.md'), '# Workspace Doc');
    fs.writeFileSync(path.join(h.botWorkDir, '.env'), 'SECRET_KEY=never-leak');

    // 3. Connect real Bot WS client -> automatic config sync over /ws/bot
    const botConn = connectRealBotWs({ mainPort: h.mainPort, botId: h.botA, handler: localHandler });
    cleanups.push(() => {
      botConn.ws.close();
    });
    await botConn.synced;

    // 4. Verify GET /api/agents/:id/capabilities and POST /api/workshop/installations/:id/test (all 5 checks green!)
    const capRes = await fetch(`${h.mainOrigin}/api/agents/${h.botA}/capabilities`, {
      headers: { 'x-test-user': h.ownerA, 'x-test-org': h.orgA },
    });
    expect(capRes.status).toBe(200);
    const capBody = (await capRes.json()) as any;
    expect(capBody.botOnline).toBe(true);
    expect(capBody.protocolSupported).toBe(true);
    const capA = capBody.capabilities.find((c: any) => c.installationId === instAId);
    expect(capA).toBeDefined();
    expect(capA.openBaseUrl).toBe(`${h.mainOrigin}/api/static/open/${instAId}`);
    expect(capA.appliedMounts.map((m: any) => m.prefix).sort()).toEqual(['out', 'workspace']);

    const testRes = await fetch(`${h.mainOrigin}/api/workshop/installations/${instAId}/test`, {
      method: 'POST',
      headers: { 'x-test-user': h.ownerA, 'x-test-org': h.orgA },
    });
    expect(testRes.status).toBe(200);
    const testBody = (await testRes.json()) as { ok: boolean; checks: Array<{ name: string; status: string }> };
    expect(testBody.ok).toBe(true);
    expect(testBody.checks).toHaveLength(5);
    expect(testBody.checks.every((c) => c.status === 'pass')).toBe(true);
    expect(testBody.checks.map((c) => c.name)).toEqual([
      'Bot online',
      'Protocol v1 (static_serve)',
      'Mount /out readable',
      'Mount /workspace readable',
      'Isolated static origin',
    ]);

    // 5. TurnDispatch staticServe context is populated when enabled
    const turnStaticCtx = await h.agentCapabilities.resolveTurnStaticServeContext(h.botA, h.orgA, h.mainOrigin);
    expect(turnStaticCtx?.enabled).toBe(true);
    expect(turnStaticCtx?.openBaseUrl).toContain('/api/static/open/');

    // 6. Exchange authenticated session -> one-time ticket -> Path-scoped Cookie on SECOND PORT -> stream HTML + JS + CSS
    const openRes = await fetch(
      `${h.mainOrigin}/api/static/open/${instAId}/out/report/index.html?format=json`,
      { headers: { 'x-test-user': h.ownerA, 'x-test-org': h.orgA } },
    );
    expect(openRes.status).toBe(200);
    const openJson = (await openRes.json()) as { ok: boolean; url: string; isolated: boolean };
    expect(openJson.ok).toBe(true);
    expect(openJson.isolated).toBe(true);
    expect(openJson.url.startsWith(`${h.staticOrigin}/s/${instAId}/out/report/index.html?_bt=`)).toBe(true);
    expect(new URL(openJson.url).origin).not.toBe(h.mainOrigin);

    // Redeem ticket on isolated second port
    const redeemRes = await fetch(openJson.url, { redirect: 'manual' });
    expect(redeemRes.status).toBe(302);
    const setCookie = redeemRes.headers.get('set-cookie') || '';
    expect(setCookie).toContain('__bub_static_sess=');
    expect(setCookie).toContain(`Path=/s/${instAId}/`);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    const cleanLocation = redeemRes.headers.get('location')!;
    expect(cleanLocation).toBe(`/s/${instAId}/out/report/index.html`);

    // Replaying one-time ticket MUST be rejected (403)
    const replayRes = await fetch(openJson.url, { redirect: 'manual' });
    expect(replayRes.status).toBe(403);

    // Fetch HTML + relative JS + CSS with Path Cookie
    const cookieHeader = setCookie.split(';')[0]!;
    const htmlRes = await fetch(`${h.staticOrigin}${cleanLocation}`, {
      headers: { Cookie: cookieHeader },
    });
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('content-type')).toContain('text/html');
    expect(htmlRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(htmlRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(htmlRes.headers.get('cross-origin-resource-policy')).toBe('same-origin');
    expect(htmlRes.headers.get('content-security-policy')).toContain(`frame-ancestors 'self' ${h.mainOrigin}`);
    expect(await htmlRes.text()).toContain('<h1>Live Report</h1>');

    const jsRes = await fetch(`${h.staticOrigin}/s/${instAId}/out/report/app.js`, {
      headers: { Cookie: cookieHeader },
    });
    expect(jsRes.status).toBe(200);
    expect(await jsRes.text()).toBe('window.__REPORT_OK__ = true;');

    const cssRes = await fetch(`${h.staticOrigin}/s/${instAId}/out/report/style.css`, {
      headers: { Cookie: cookieHeader },
    });
    expect(cssRes.status).toBe(200);
    expect(await cssRes.text()).toBe('body { color: #111; }');

    // Workspace safe doc -> 200; workspace .env -> 403 over real WS tunnel!
    const wsDocRes = await fetch(`${h.staticOrigin}/s/${instAId}/workspace/readme.md`, {
      headers: { Cookie: cookieHeader },
    });
    expect(wsDocRes.status).toBe(200);
    expect(await wsDocRes.text()).toBe('# Workspace Doc');

    const wsEnvRes = await fetch(`${h.staticOrigin}/s/${instAId}/workspace/.env`, {
      headers: { Cookie: cookieHeader },
    });
    expect(wsEnvRes.status).toBe(403);

    // 7. Single-subdomain Path Cookie isolation: instA Cookie accessing /s/<instB>/... MUST return 403, missing cookie -> 401
    const crossInstRes = await fetch(`${h.staticOrigin}/s/${instBId}/out/report/index.html`, {
      headers: { Cookie: cookieHeader },
    });
    expect(crossInstRes.status).toBe(403);

    const noCookieRes = await fetch(`${h.staticOrigin}/s/${instBId}/out/report/index.html`);
    expect(noCookieRes.status).toBe(401);

    // 8. Cross-workspace, private channel RBAC, and expired ticket negative cases
    const crossOrgOpen = await fetch(
      `${h.mainOrigin}/api/static/open/${instAId}/out/report/index.html?format=json`,
      { headers: { 'x-test-user': h.outsiderB, 'x-test-org': h.orgB } },
    );
    expect(crossOrgOpen.status).toBe(403);

    // Private channel non-member (memberA2 is in orgA, NOT in privateChannel) -> 403
    const privDenied = await fetch(
      `${h.mainOrigin}/api/static/open/${instBId}/out/report/index.html?format=json&channelId=${h.privateChannelId}`,
      { headers: { 'x-test-user': h.memberA2, 'x-test-org': h.orgA } },
    );
    expect(privDenied.status).toBe(403);

    // Private channel member (ownerA) -> 200
    const privAllowed = await fetch(
      `${h.mainOrigin}/api/static/open/${instBId}/out/report/index.html?format=json&channelId=${h.privateChannelId}`,
      { headers: { 'x-test-user': h.ownerA, 'x-test-org': h.orgA } },
    );
    expect(privAllowed.status).toBe(200);

    // Expired ticket -> 403
    const expiredTicket = h.ticketPolicy.issueSiteTicket({
      orgId: h.orgA,
      installationId: instAId,
      userId: h.ownerA,
      scope: 'workspace',
      ttlSec: 1,
      nowMs: Date.now() - 120_000,
    });
    const expiredRes = await fetch(
      `${h.staticOrigin}/s/${instAId}/out/report/index.html?_bt=${encodeURIComponent(expiredTicket)}`,
      { redirect: 'manual' },
    );
    expect(expiredRes.status).toBe(403);

    // 9. Single uploaded HTML preview -> opaque sandbox CSP on isolated second port
    const uploadedHtml = await h.uploadsService.uploadFile({
      file: {
        originalname: 'malicious.html',
        mimetype: 'text/html',
        size: 64,
        buffer: Buffer.from('<!doctype html><script>document.cookie</script><h1>Hi</h1>', 'utf8'),
      },
      authUserId: h.ownerA,
      viewerUserId: h.ownerA,
      authOrgId: h.orgA,
      turnChannelId: null,
    });
    const storedName = path.basename(uploadedHtml.attachment.url);

    // Outsider in Org B cannot open upload preview
    const uploadForbidden = await fetch(
      `${h.mainOrigin}/api/static/upload/${encodeURIComponent(storedName)}?format=json`,
      { headers: { 'x-test-user': h.outsiderB, 'x-test-org': h.orgB } },
    );
    expect(uploadForbidden.status).toBe(403);

    // Authorized member gets 10-minute isolated preview URL
    const uploadOpen = await fetch(
      `${h.mainOrigin}/api/static/upload/${encodeURIComponent(storedName)}?format=json`,
      { headers: { 'x-test-user': h.ownerA, 'x-test-org': h.orgA } },
    );
    expect(uploadOpen.status).toBe(200);
    const uploadOpenJson = (await uploadOpen.json()) as { url: string; isolated: boolean };
    expect(uploadOpenJson.isolated).toBe(true);
    expect(uploadOpenJson.url.startsWith(`${h.staticOrigin}/u/`)).toBe(true);

    const previewRes = await fetch(uploadOpenJson.url);
    expect(previewRes.status).toBe(200);
    expect(previewRes.headers.get('content-type')).toContain('text/html');
    expect(previewRes.headers.get('content-disposition')).toBe('inline');
    expect(previewRes.headers.get('content-security-policy')).toContain(
      'sandbox allow-scripts allow-forms allow-popups',
    );
    expect(previewRes.headers.get('content-security-policy')).toContain("frame-ancestors 'self'");
    expect(previewRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(previewRes.headers.get('referrer-policy')).toBe('no-referrer');
    const plainUploadHtml = await previewRes.text();
    expect(plainUploadHtml).toContain('<h1>Hi</h1>');
    expect(plainUploadHtml).not.toContain('bubai:preview-escape');

    // 9b. embed=1 injects single-line Escape postMessage bridge ONLY on GET 200 non-Range text/html
    const openUploadEmbedRes = await fetch(
      `${h.mainOrigin}/api/static/upload/${encodeURIComponent(storedName)}?format=json&embed=1`,
      { headers: { 'x-test-user': h.ownerA, 'x-test-org': h.orgA } },
    );
    expect(openUploadEmbedRes.status).toBe(200);
    const openUploadEmbedJson = (await openUploadEmbedRes.json()) as { url: string };
    expect(openUploadEmbedJson.url).toContain('?embed=1');
    const embedUploadRes = await fetch(openUploadEmbedJson.url);
    expect(embedUploadRes.status).toBe(200);
    expect(embedUploadRes.headers.get('content-security-policy')).toContain(
      'sandbox allow-scripts allow-forms allow-popups',
    );
    expect(embedUploadRes.headers.get('content-security-policy')).toContain("frame-ancestors 'self'");
    const embedUploadHtml = await embedUploadRes.text();
    expect(embedUploadHtml).toContain('<h1>Hi</h1>');
    expect(embedUploadHtml).toContain('bubai:preview-escape');
    expect(Number(embedUploadRes.headers.get('content-length'))).toBe(
      Buffer.byteLength(embedUploadHtml, 'utf8'),
    );

    // Site embed=1 vs non-embed, HEAD, Range, and non-HTML (.js)
    const plainSiteRes = await fetch(`${h.staticOrigin}/s/${instAId}/out/report/index.html`, {
      headers: { Cookie: cookieHeader },
    });
    const plainSiteHtml = await plainSiteRes.text();
    const plainSiteEtag = plainSiteRes.headers.get('etag') || '';
    expect(plainSiteHtml).not.toContain('bubai:preview-escape');

    const embedSiteRes = await fetch(`${h.staticOrigin}/s/${instAId}/out/report/index.html?embed=1`, {
      headers: { Cookie: cookieHeader },
    });
    expect(embedSiteRes.status).toBe(200);
    const embedSiteHtml = await embedSiteRes.text();
    expect(embedSiteHtml).toContain('bubai:preview-escape');
    expect(Number(embedSiteRes.headers.get('content-length'))).toBe(
      Buffer.byteLength(embedSiteHtml, 'utf8'),
    );
    if (plainSiteEtag) {
      expect(embedSiteRes.headers.get('etag')).not.toBe(plainSiteEtag);
      expect(embedSiteRes.headers.get('etag')).toContain('-embed');
    }

    const headEmbedRes = await fetch(`${h.staticOrigin}/s/${instAId}/out/report/index.html?embed=1`, {
      method: 'HEAD',
      headers: { Cookie: cookieHeader },
    });
    expect(headEmbedRes.status).toBe(200);
    expect(Number(headEmbedRes.headers.get('content-length'))).toBe(
      Buffer.byteLength(plainSiteHtml, 'utf8'),
    );

    const rangeEmbedRes = await fetch(`${h.staticOrigin}/s/${instAId}/out/report/index.html?embed=1`, {
      headers: { Cookie: cookieHeader, Range: 'bytes=0-15' },
    });
    expect(rangeEmbedRes.status).toBe(206);
    expect(await rangeEmbedRes.text()).not.toContain('bubai:preview-escape');

    const jsEmbedRes = await fetch(`${h.staticOrigin}/s/${instAId}/out/report/app.js?embed=1`, {
      headers: { Cookie: cookieHeader },
    });
    expect(jsEmbedRes.status).toBe(200);
    expect(await jsEmbedRes.text()).not.toContain('bubai:preview-escape');

    // 10. Bot offline -> 503 + audit logs recorded
    botConn.ws.close();
    await new Promise((resolve) => setTimeout(resolve, 60));

    const offlineRes = await fetch(`${h.staticOrigin}/s/${instAId}/out/report/index.html`, {
      headers: { Cookie: cookieHeader },
    });
    expect(offlineRes.status).toBe(503);
    const offlineJson = (await offlineRes.json()) as { code?: string };
    expect(offlineJson.code).toBe('BOT_OFFLINE');

    const logs = h.staticServeTracker.getRecentAuditLogs(instAId);
    expect(logs.length).toBeGreaterThanOrEqual(4);
    expect(logs.some((l) => l.status === 503 && l.code === 'BOT_OFFLINE')).toBe(true);
    expect(logs.some((l) => l.status === 200)).toBe(true);
    expect(logs.some((l) => l.status === 403)).toBe(true);
  });

  it('sends bot.static.abort over /ws/bot when HTTP client disconnects mid-stream and validates attachment previewUrl protocol', async () => {
    // 1. BotGatewayProtocol.parseTurnAttachments validation
    const valid = BotGatewayProtocol.parseTurnAttachments([
      {
        id: 'att-1',
        name: 'index.html',
        mimeType: 'text/html',
        size: 128,
        url: '/api/uploads/att-1-index.html',
        previewUrl: '/api/static/upload/att-1-index.html',
        previewKind: 'static-file',
        staticMeta: { installationId: 'inst-1', botId: 'bot-1', mount: 'out', relPath: 'demo/index.html', mode: 'gateway_tunnel' },
      },
    ]);
    expect(valid).toHaveLength(1);
    expect(valid?.[0]?.previewUrl).toBe('/api/static/upload/att-1-index.html');

    expect(
      BotGatewayProtocol.parseTurnAttachments([
        { id: 'a1', name: 'x.html', mimeType: 'text/html', size: 1, url: '/api/uploads/x.html', previewUrl: 'javascript:alert(1)' },
      ]),
    ).toBeNull();
    expect(
      BotGatewayProtocol.parseTurnAttachments([
        { id: 'a2', name: 'x.html', mimeType: 'text/html', size: 1, url: '/api/uploads/x.html', previewUrl: 'file:///etc/passwd' },
      ]),
    ).toBeNull();

    // 2. Real HTTP client disconnect mid-stream triggers bot.static.abort
    const h = await createRealHarness();
    const created = await h.workshopService.createInstallation(h.orgA, h.ownerA, {
      pluginId: 'bub.static-serve',
      config: { botId: h.botA, mode: 'gateway_tunnel', enableOutMount: true },
    });
    const instId = created.installation.id;

    let resolveAborted!: (reason: string) => void;
    const abortReceived = new Promise<string>((resolve) => {
      resolveAborted = resolve;
    });

    const ws = new WebSocket(`ws://127.0.0.1:${h.mainPort}/ws/bot?token=test-server-bot-token`);
    cleanups.push(() => ws.close());
    let resolveSynced!: () => void;
    const synced = new Promise<void>((resolve) => {
      resolveSynced = resolve;
    });

    ws.on('open', () => {
      ws.send(
        JSON.stringify({
          type: 'bot.hello',
          payload: {
            adapterType: 'gateway',
            agents: [
              {
                id: h.botA,
                externalId: h.botA,
                name: 'Bot A',
                capabilities: [STATIC_SERVE_CAPABILITY],
                staticServe: { protocolVersion: 1, supportedModes: ['gateway_tunnel'], allowedRoots: [{ id: 'bot_static_dir', writable: true, exists: true }] },
              },
            ],
          },
        }),
      );
    });
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as { type?: string; payload?: any };
      if (msg.type === 'bot.static.config.sync' && msg.payload) {
        ws.send(
          JSON.stringify({
            type: 'bot.static.config.ack',
            payload: { requestId: msg.payload.requestId, agentId: h.botA, installationId: instId, ok: true, appliedMounts: [{ prefix: 'out', rootId: 'bot_static_dir', readOnly: false }] },
          }),
        );
        resolveSynced();
      } else if (msg.type === 'bot.static.request' && msg.payload) {
        // Send head + 1 chunk, then stall waiting for client disconnect
        ws.send(JSON.stringify({ type: 'bot.static.head', payload: { requestId: msg.payload.requestId, agentId: h.botA, status: 200, contentType: 'application/octet-stream', contentLength: 1_000_000 } }));
        ws.send(JSON.stringify({ type: 'bot.static.chunk', payload: { requestId: msg.payload.requestId, agentId: h.botA, seq: 0, data: Buffer.alloc(1024, 0x42).toString('base64') } }));
      } else if (msg.type === 'bot.static.abort' && msg.payload) {
        resolveAborted(String(msg.payload.reason));
      }
    });
    await synced;

    const cookieVal = h.ticketPolicy.issueSiteCookieValue({ orgId: h.orgA, installationId: instId, userId: h.ownerA, scope: 'workspace' });

    await new Promise<void>((resolve, reject) => {
      const req = http.get(
        `${h.staticOrigin}/s/${instId}/out/slow.bin`,
        { headers: { Cookie: `__bub_static_sess=${cookieVal}` } },
        (res) => {
          res.once('data', () => {
            req.destroy();
            resolve();
          });
        },
      );
      req.on('error', () => resolve());
      setTimeout(() => reject(new Error('Did not receive first chunk')), 5_000);
    });

    const reason = await Promise.race([
      abortReceived,
      new Promise<string>((_, reject) => setTimeout(() => reject(new Error('Abort not received')), 5_000)),
    ]);
    expect(reason).toBe('client_closed');
  });

  it('proxies upstream_http mode with HMAC signing headers and blocks 3xx redirects', async () => {
    const h = await createRealHarness();
    let seenHeaders: http.IncomingHttpHeaders = {};
    const upstreamServer = http.createServer((req, res) => {
      seenHeaders = req.headers;
      if (req.url?.includes('/redir')) {
        res.statusCode = 302;
        res.setHeader('Location', 'http://169.254.169.254/latest/meta-data/');
        res.end();
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end('<h1>Upstream OK</h1>');
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => upstreamServer.close(() => resolve())));

    const created = await h.workshopService.createInstallation(h.orgA, h.ownerA, {
      pluginId: 'bub.static-serve',
      name: 'Upstream Site',
      config: {
        botId: h.botA,
        mode: 'upstream_http',
        upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}/files`,
        upstreamAuthType: 'hmac',
      },
      secrets: {
        upstreamSigningSecret: 'super-secret-hmac-key',
      },
    });
    const instId = created.installation.id;
    const cookieVal = h.ticketPolicy.issueSiteCookieValue({
      orgId: h.orgA,
      installationId: instId,
      userId: h.ownerA,
      scope: 'workspace',
    });

    const okRes = await fetch(`${h.staticOrigin}/s/${instId}/out/index.html`, {
      headers: { Cookie: `__bub_static_sess=${cookieVal}` },
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.text()).toBe('<h1>Upstream OK</h1>');
    expect(seenHeaders['x-bub-timestamp']).toMatch(/^\d+$/);
    expect(String(seenHeaders['x-bub-signature-256'] ?? '')).toMatch(/^sha256=[a-f0-9]{64}$/);

    // 3xx redirect from upstream MUST be blocked (502 UPSTREAM_REDIRECT_FORBIDDEN)
    const redirRes = await fetch(`${h.staticOrigin}/s/${instId}/out/redir`, {
      headers: { Cookie: `__bub_static_sess=${cookieVal}` },
    });
    expect(redirRes.status).toBe(502);
    const redirJson = (await redirRes.json()) as { code?: string };
    expect(redirJson.code).toBe('UPSTREAM_REDIRECT_FORBIDDEN');
  });

  it('auto-heals degraded static-serve installation after bot upgrades to static_serve and preserves degraded when isolated origin is missing', async () => {
    const h = await createRealHarness();
    const created = await h.workshopService.createInstallation(h.orgA, h.ownerA, {
      pluginId: 'bub.static-serve',
      name: 'Upgrade Recovery Server',
      config: { botId: h.botA, mode: 'gateway_tunnel', enableOutMount: true, enableWorkspaceMount: true },
    });
    const instId = created.installation.id;

    // 1. Legacy CLI connects WITHOUT static_serve capability -> test marks installation degraded
    const legacyWs = new WebSocket(`ws://127.0.0.1:${h.mainPort}/ws/bot?token=test-server-bot-token`);
    cleanups.push(() => legacyWs.close());
    await new Promise<void>((resolve, reject) => {
      legacyWs.once('error', reject);
      legacyWs.on('open', () => {
        legacyWs.send(
          JSON.stringify({
            type: 'bot.hello',
            payload: {
              adapterType: 'gateway',
              agents: [{ id: h.botA, externalId: h.botA, name: 'Legacy Bot', capabilities: ['progress_steps'] }],
            },
          }),
        );
      });
      legacyWs.on('message', (raw) => {
        if (JSON.parse(String(raw)).type === 'bot.welcome') resolve();
      });
    });

    const failedTest = await h.workshopService.testInstallation(h.orgA, instId);
    expect(failedTest.ok).toBe(false);
    const afterLegacy = await h.db.prisma.workshopInstallation.findUnique({ where: { id: instId } });
    expect(afterLegacy?.status).toBe('degraded');
    expect(afterLegacy?.lastError).toContain('static_serve');

    // 2. Upgraded CLI reconnects WITH static_serve capability -> automatic sync heals DB status back to active!
    legacyWs.close();
    await new Promise((r) => setTimeout(r, 80));

    const localHandler = new LocalStaticServeHandler({
      stateDir: h.botStateDir,
      externalId: h.botA,
      workingDir: h.botWorkDir,
      ensureStaticDir: true,
    });
    const upgradedConn = connectRealBotWs({ mainPort: h.mainPort, botId: h.botA, handler: localHandler });
    cleanups.push(() => upgradedConn.ws.close());
    await upgradedConn.synced;
    await new Promise((r) => setTimeout(r, 80));

    const healed = await h.db.prisma.workshopInstallation.findUnique({ where: { id: instId } });
    expect(healed?.status).toBe('active');
    expect(healed?.lastError).toBeNull();

    // 3. Counter-example: when isolated static origin is NOT configured, sync MUST NOT clear degraded status,
    //    and stale CLI error is replaced with the isolated-origin error.
    const savedOriginDesc = Object.getOwnPropertyDescriptor(h.config, 'staticOrigin');
    Object.defineProperty(h.config, 'staticOrigin', { configurable: true, get: () => undefined });
    try {
      await h.db.prisma.workshopInstallation.update({
        where: { id: instId },
        data: {
          status: 'degraded',
          lastError: 'Connected bot does not advertise static_serve capability; please upgrade bub CLI',
        },
      });
      await h.workshopStaticServe.syncInstallation(instId);
      const unisolated = await h.db.prisma.workshopInstallation.findUnique({ where: { id: instId } });
      expect(unisolated?.status).toBe('degraded');
      expect(unisolated?.lastError).toContain('BUBAI_STATIC_ORIGIN');
    } finally {
      if (savedOriginDesc) Object.defineProperty(h.config, 'staticOrigin', savedOriginDesc);
    }
  });

  it('derives LAN HTTP staticOrigin from PUBLIC_URL when BUBAI_STATIC_PORT is set without BUBAI_STATIC_ORIGIN', () => {
    const prevEnv = {
      PUBLIC_URL: process.env.PUBLIC_URL,
      BETTER_AUTH_URL: process.env.BETTER_AUTH_URL,
      BUBAI_STATIC_ORIGIN: process.env.BUBAI_STATIC_ORIGIN,
      BUBAI_STATIC_PORT: process.env.BUBAI_STATIC_PORT,
    };
    try {
      delete process.env.BETTER_AUTH_URL;
      delete process.env.BUBAI_STATIC_ORIGIN;
      process.env.PUBLIC_URL = 'http://10.37.112.91:4000';
      process.env.BUBAI_STATIC_PORT = '4001';
      expect(new AppConfigService().staticOrigin).toBe('http://10.37.112.91:4001');

      // Counter-example: HTTPS PUBLIC_URL must NOT derive plaintext https://host:4001
      process.env.PUBLIC_URL = 'https://bubai.app';
      expect(new AppConfigService().staticOrigin).toBe('http://127.0.0.1:4001');

      // Explicit BUBAI_STATIC_ORIGIN always wins
      process.env.BUBAI_STATIC_ORIGIN = 'https://static.bubai.app';
      expect(new AppConfigService().staticOrigin).toBe('https://static.bubai.app');
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('infers preview Content-Type from filename when uploaded as application/octet-stream (both isolated and /__static fallback) while preserving explicit non-generic MIME', async () => {
    const h = await createRealHarness();

    // 1. HTML uploaded with generic application/octet-stream (exact CLI/Windows failure mode)
    const htmlBody = '<!doctype html><html lang="zh"><title>拍点 · 夜航</title><h1>OK</h1></html>';
    const octetHtml = await h.uploadsService.uploadFile({
      file: {
        originalname: '拍点·夜航.html',
        mimetype: 'application/octet-stream',
        size: Buffer.byteLength(htmlBody, 'utf8'),
        buffer: Buffer.from(htmlBody, 'utf8'),
      },
      authUserId: h.ownerA,
      viewerUserId: h.ownerA,
      authOrgId: h.orgA,
      turnChannelId: null,
    });
    const htmlStoredName = decodeURIComponent(path.basename(octetHtml.attachment.url));

    // 1a. Isolated static origin (/u/...) + embed=1
    const openIsolated = await fetch(
      `${h.mainOrigin}/api/static/upload/${encodeURIComponent(htmlStoredName)}?format=json&embed=1`,
      { headers: { 'x-test-user': h.ownerA, 'x-test-org': h.orgA } },
    );
    expect(openIsolated.status).toBe(200);
    const openIsolatedJson = (await openIsolated.json()) as { url: string; isolated: boolean };
    expect(openIsolatedJson.isolated).toBe(true);
    const isolatedRes = await fetch(openIsolatedJson.url);
    expect(isolatedRes.status).toBe(200);
    expect(isolatedRes.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(isolatedRes.headers.get('content-disposition')).toBe('inline');
    expect(isolatedRes.headers.get('content-security-policy')).toContain(
      'sandbox allow-scripts allow-forms allow-popups',
    );
    expect(isolatedRes.headers.get('content-security-policy')).toContain("frame-ancestors 'self'");
    expect(isolatedRes.headers.get('x-content-type-options')).toBe('nosniff');
    const isolatedText = await isolatedRes.text();
    expect(isolatedText).toContain('拍点 · 夜航');
    expect(isolatedText).toContain('bubai:preview-escape');
    expect(Number(isolatedRes.headers.get('content-length'))).toBe(
      Buffer.byteLength(isolatedText, 'utf8'),
    );

    // 1b. Same-origin /__static/u/... fallback mode (when BUBAI_STATIC_ORIGIN is unset)
    const savedOriginDesc = Object.getOwnPropertyDescriptor(h.config, 'staticOrigin');
    Object.defineProperty(h.config, 'staticOrigin', { configurable: true, get: () => undefined });
    try {
      const openFallback = await fetch(
        `${h.mainOrigin}/api/static/upload/${encodeURIComponent(htmlStoredName)}?format=json&embed=1`,
        { headers: { 'x-test-user': h.ownerA, 'x-test-org': h.orgA } },
      );
      expect(openFallback.status).toBe(200);
      const openFallbackJson = (await openFallback.json()) as { url: string; isolated: boolean };
      expect(openFallbackJson.isolated).toBe(false);
      expect(openFallbackJson.url.startsWith('/__static/u/')).toBe(true);

      const fallbackRes = await fetch(`${h.mainOrigin}${openFallbackJson.url}`);
      expect(fallbackRes.status).toBe(200);
      expect(fallbackRes.headers.get('content-type')).toBe('text/html; charset=utf-8');
      expect(fallbackRes.headers.get('content-security-policy')).toContain(
        'sandbox allow-scripts allow-forms allow-popups',
      );
      expect(fallbackRes.headers.get('content-security-policy')).toContain("frame-ancestors 'self'");
      const fallbackText = await fallbackRes.text();
      expect(fallbackText).toContain('拍点 · 夜航');
      expect(fallbackText).toContain('bubai:preview-escape');
    } finally {
      if (savedOriginDesc) Object.defineProperty(h.config, 'staticOrigin', savedOriginDesc);
    }

    // 2. SVG uploaded as application/octet-stream -> image/svg+xml + opaque sandbox CSP
    const svgBody = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="10"/></svg>';
    const octetSvg = await h.uploadsService.uploadFile({
      file: {
        originalname: 'chart.svg',
        mimetype: 'application/octet-stream',
        size: Buffer.byteLength(svgBody, 'utf8'),
        buffer: Buffer.from(svgBody, 'utf8'),
      },
      authUserId: h.ownerA,
      viewerUserId: h.ownerA,
      authOrgId: h.orgA,
      turnChannelId: null,
    });
    const svgOpen = (await (
      await fetch(
        `${h.mainOrigin}/api/static/upload/${encodeURIComponent(path.basename(octetSvg.attachment.url))}?format=json`,
        { headers: { 'x-test-user': h.ownerA, 'x-test-org': h.orgA } },
      )
    ).json()) as { url: string };
    const svgRes = await fetch(svgOpen.url);
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get('content-type')).toBe('image/svg+xml');
    expect(svgRes.headers.get('content-security-policy')).toContain(
      'sandbox allow-scripts allow-forms allow-popups',
    );
    expect(svgRes.headers.get('content-security-policy')).toContain("frame-ancestors 'self'");

    // 3. Counterexample 1: explicit non-generic text/plain on a .html filename MUST NOT be escalated to text/html
    const plainHtml = await h.uploadsService.uploadFile({
      file: {
        originalname: 'notes.html',
        mimetype: 'text/plain',
        size: 20,
        buffer: Buffer.from('<script>nope</script>', 'utf8'),
      },
      authUserId: h.ownerA,
      viewerUserId: h.ownerA,
      authOrgId: h.orgA,
      turnChannelId: null,
    });
    const plainOpen = (await (
      await fetch(
        `${h.mainOrigin}/api/static/upload/${encodeURIComponent(path.basename(plainHtml.attachment.url))}?format=json&embed=1`,
        { headers: { 'x-test-user': h.ownerA, 'x-test-org': h.orgA } },
      )
    ).json()) as { url: string };
    const plainRes = await fetch(plainOpen.url);
    expect(plainRes.status).toBe(200);
    expect(plainRes.headers.get('content-type')).toContain('text/plain');
    expect(plainRes.headers.get('content-type')).not.toContain('text/html');
    expect(plainRes.headers.get('content-security-policy')).toContain(
      'sandbox allow-scripts allow-forms allow-popups',
    );
    expect(plainRes.headers.get('content-security-policy')).toContain("frame-ancestors 'self'");
    expect(await plainRes.text()).not.toContain('bubai:preview-escape');

    // 4. Counterexample 2: unknown binary stays application/octet-stream
    const binUpload = await h.uploadsService.uploadFile({
      file: {
        originalname: 'payload.bin',
        mimetype: 'application/octet-stream',
        size: 4,
        buffer: Buffer.from([0x00, 0x01, 0x02, 0x03]),
      },
      authUserId: h.ownerA,
      viewerUserId: h.ownerA,
      authOrgId: h.orgA,
      turnChannelId: null,
    });
    const binOpen = (await (
      await fetch(
        `${h.mainOrigin}/api/static/upload/${encodeURIComponent(path.basename(binUpload.attachment.url))}?format=json`,
        { headers: { 'x-test-user': h.ownerA, 'x-test-org': h.orgA } },
      )
    ).json()) as { url: string };
    const binRes = await fetch(binOpen.url);
    expect(binRes.status).toBe(200);
    expect(binRes.headers.get('content-type')).toBe('application/octet-stream');
  });

  it('auto-provisions default bub.static-serve on bot connect (0 seats, idempotent) and strictly respects explicit disable on reconnect', async () => {
    const h = await createRealHarness();
    const localHandler = new LocalStaticServeHandler({
      stateDir: h.botStateDir,
      externalId: h.botA,
      workingDir: h.botWorkDir,
      ensureStaticDir: true,
    });

    // No manual Workshop installation yet
    expect(
      await h.db.prisma.workshopInstallation.count({
        where: { botId: h.botA, pluginId: 'bub.static-serve' },
      }),
    ).toBe(0);

    // Connect bot over /ws/bot -> automatically creates and syncs default bub.static-serve (0 Free seats consumed!)
    const conn1 = connectRealBotWs({ mainPort: h.mainPort, botId: h.botA, handler: localHandler });
    cleanups.push(() => conn1.ws.close());
    await conn1.synced;

    const autoRows = await h.db.prisma.workshopInstallation.findMany({
      where: { botId: h.botA, pluginId: 'bub.static-serve' },
    });
    expect(autoRows).toHaveLength(1);
    expect(autoRows[0]!.enabled).toBe(true);
    expect(autoRows[0]!.organizationId).toBe(h.orgA);

    const quotaAfterAuto = await h.quotaService.getQuotaSnapshot(h.orgA);
    expect(quotaAfterAuto.usage.members).toBe(10);

    const turnCtx = await h.agentCapabilities.resolveTurnStaticServeContext(h.botA, h.orgA, h.mainOrigin);
    expect(turnCtx?.enabled).toBe(true);
    expect(turnCtx?.installationId).toBe(autoRows[0]!.id);

    // Reconnecting does not duplicate installations
    conn1.ws.close();
    await new Promise((r) => setTimeout(r, 120));
    const conn2 = connectRealBotWs({ mainPort: h.mainPort, botId: h.botA, handler: localHandler });
    cleanups.push(() => conn2.ws.close());
    await conn2.synced;
    expect(
      await h.db.prisma.workshopInstallation.count({
        where: { botId: h.botA, pluginId: 'bub.static-serve' },
      }),
    ).toBe(1);

    // Counterexample: admin disables the installation -> reconnect MUST NOT re-enable or create a duplicate
    await h.workshopService.updateInstallation(h.orgA, autoRows[0]!.id, { enabled: false }, h.ownerA);
    conn2.ws.close();
    await new Promise((r) => setTimeout(r, 120));
    const conn3 = connectRealBotWs({ mainPort: h.mainPort, botId: h.botA, handler: localHandler });
    cleanups.push(() => conn3.ws.close());
    await new Promise((r) => setTimeout(r, 250));

    const rowsAfterDisable = await h.db.prisma.workshopInstallation.findMany({
      where: { botId: h.botA, pluginId: 'bub.static-serve' },
    });
    expect(rowsAfterDisable).toHaveLength(1);
    expect(rowsAfterDisable[0]!.enabled).toBe(false);
    expect(await h.agentCapabilities.resolveTurnStaticServeContext(h.botA, h.orgA, h.mainOrigin)).toBeUndefined();
  });

  it('serves persistent Hosted Snapshot multi-file bundles offline with Path Cookie isolation, quota tracking, private-channel/cross-tenant 403, secret/traversal blocking, and fallback sandbox CSP', async () => {
    const h = await createRealHarness();
    const quotaBefore = await h.quotaService.getQuotaSnapshot(h.orgA);

    // 1. Create a multi-file interactive bundle in Org A (no bot connection required!)
    const indexHtml = '<!doctype html><html><head><link rel="stylesheet" href="./css/style.css"></head><body><h1>拍点·夜航 Snapshot</h1><script src="./js/app.js"></script></body></html>';
    const appJs = 'window.__SNAPSHOT_GAME__ = "ready";';
    const styleCss = 'body { background: #101420; }';
    const iconSvg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="8"/></svg>';

    const bundleA = await h.staticBundle.createBundle({
      files: [
        { originalname: 'index.html', mimetype: 'application/octet-stream', size: Buffer.byteLength(indexHtml), buffer: Buffer.from(indexHtml) },
        { originalname: 'app.js', mimetype: 'application/octet-stream', size: Buffer.byteLength(appJs), buffer: Buffer.from(appJs) },
        { originalname: 'style.css', mimetype: 'application/octet-stream', size: Buffer.byteLength(styleCss), buffer: Buffer.from(styleCss) },
        { originalname: 'logo.svg', mimetype: 'application/octet-stream', size: Buffer.byteLength(iconSvg), buffer: Buffer.from(iconSvg) },
      ],
      pathsJson: JSON.stringify(['index.html', 'js/app.js', 'css/style.css', 'assets/logo.svg']),
      name: '拍点·夜航',
      kind: 'site',
      botId: h.botA,
      authUserId: h.ownerA,
      viewerUserId: h.ownerA,
      authOrgId: h.orgA,
      turnChannelId: null,
    });
    expect(bundleA.ok).toBe(true);
    expect(bundleA.fileCount).toBe(4);
    expect(bundleA.entryFile).toBe('index.html');
    expect(bundleA.attachment.kind).toBe('bundle');
    expect(bundleA.attachment.downloadUrl).toBe(`/api/static/bundle/${bundleA.bundleId}?format=download`);
    expect(bundleA.attachment.previewKind).toBe('static-site');
    expect(bundleA.attachment.staticMeta?.mode).toBe('hosted_snapshot');
    expect(bundleA.attachment.staticMeta?.bundleId).toBe(bundleA.bundleId);

    // Real HTTP ZIP archive download for authorized workspace member + 403 counterexample for cross-workspace
    const zipRes = await fetch(`${h.mainOrigin}${bundleA.attachment.downloadUrl}`, {
      headers: { 'x-test-user': h.ownerA, 'x-test-org': h.orgA },
    });
    expect(zipRes.status).toBe(200);
    expect(zipRes.headers.get('content-type')).toBe('application/zip');
    expect(zipRes.headers.get('content-disposition')).toContain('attachment;');
    expect(zipRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    const zipBuf = Buffer.from(await zipRes.arrayBuffer());
    // Valid PKZIP local file header (PK\x03\x04) & End of Central Directory (PK\x05\x06) containing all bundle entries
    expect(zipBuf.readUInt32LE(0)).toBe(0x04034b50);
    expect(zipBuf.includes(Buffer.from('index.html', 'utf8'))).toBe(true);
    expect(zipBuf.includes(Buffer.from('js/app.js', 'utf8'))).toBe(true);
    expect(zipBuf.includes(Buffer.from('window.__SNAPSHOT_GAME__ = "ready";', 'utf8'))).toBe(true);

    const crossOrgZipRes = await fetch(`${h.mainOrigin}${bundleA.attachment.downloadUrl}`, {
      headers: { 'x-test-user': h.outsiderB, 'x-test-org': h.orgB },
    });
    expect(crossOrgZipRes.status).toBe(403);
    expect(((await crossOrgZipRes.json()) as { error?: string }).error).toContain(
      'Bundle does not belong to active workspace',
    );

    // Quota tracks bundle storage bytes
    const quotaAfter = await h.quotaService.getQuotaSnapshot(h.orgA);
    expect(quotaAfter.usage.storageBytes).toBe(quotaBefore.usage.storageBytes + bundleA.totalBytes);

    // Create private-channel Bundle B in Org A (memberA2 is NOT a member of privateChannelId)
    const secretHtml = '<html><body>Private Beta Build</body></html>';
    const bundleB = await h.staticBundle.createBundle({
      files: [
        { originalname: 'index.html', mimetype: 'text/html', size: Buffer.byteLength(secretHtml), buffer: Buffer.from(secretHtml) },
      ],
      pathsJson: JSON.stringify(['index.html']),
      name: 'Private Build',
      kind: 'site',
      authUserId: h.ownerA,
      viewerUserId: h.ownerA,
      authOrgId: h.orgA,
      turnChannelId: null,
      formChannelId: h.privateChannelId,
    });

    // 2. Exchange ticket & follow 302 on isolated static origin (while Bot A is completely offline!)
    const openARes = await fetch(`${h.mainOrigin}${bundleA.openUrl}?format=json&embed=1`, {
      headers: { 'x-test-user': h.ownerA, 'x-test-org': h.orgA },
    });
    expect(openARes.status).toBe(200);
    const openAJson = (await openARes.json()) as { url: string; isolated: boolean };
    expect(openAJson.isolated).toBe(true);
    expect(openAJson.url.startsWith(`${h.staticOrigin}/b/${bundleA.bundleId}/index.html?_bt=`)).toBe(true);

    const ticketRedirect = await fetch(openAJson.url, { redirect: 'manual' });
    expect(ticketRedirect.status).toBe(302);
    const setCookie = ticketRedirect.headers.get('set-cookie') || '';
    expect(setCookie).toContain(`Path=/b/${bundleA.bundleId}/`);
    expect(setCookie).toContain('HttpOnly');
    const cookiePair = setCookie.split(';')[0]!;

    // Replay of consumed one-time ticket MUST be rejected with 403
    expect((await fetch(openAJson.url, { redirect: 'manual' })).status).toBe(403);

    const cleanLocation = ticketRedirect.headers.get('location')!;
    const htmlRes = await fetch(`${h.staticOrigin}${cleanLocation}`, { headers: { Cookie: cookiePair } });
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(htmlRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(htmlRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(htmlRes.headers.get('cross-origin-resource-policy')).toBe('same-origin');
    const htmlBody = await htmlRes.text();
    expect(htmlBody).toContain('拍点·夜航 Snapshot');
    expect(htmlBody).toContain('bubai:preview-escape');

    // Relative JS, CSS, SVG sub-assets all load with accurate MIME types under the same Path-scoped Cookie
    const jsRes = await fetch(`${h.staticOrigin}/b/${bundleA.bundleId}/js/app.js`, { headers: { Cookie: cookiePair } });
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get('content-type')).toContain('javascript');
    expect(await jsRes.text()).toContain('__SNAPSHOT_GAME__');

    const cssRes = await fetch(`${h.staticOrigin}/b/${bundleA.bundleId}/css/style.css`, { headers: { Cookie: cookiePair } });
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get('content-type')).toContain('text/css');

    const svgRes = await fetch(`${h.staticOrigin}/b/${bundleA.bundleId}/assets/logo.svg`, { headers: { Cookie: cookiePair } });
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get('content-type')).toBe('image/svg+xml');

    // 3. Counterexample 1: Bundle A's cookie MUST NOT authorize Bundle B (403 scope mismatch) & cookie-less returns 401
    expect(
      (await fetch(`${h.staticOrigin}/b/${bundleB.bundleId}/index.html`, { headers: { Cookie: cookiePair } })).status,
    ).toBe(403);
    expect((await fetch(`${h.staticOrigin}/b/${bundleB.bundleId}/index.html`)).status).toBe(401);

    // 4. Counterexample 2: Cross-tenant outsiderB & non-member memberA2 cannot open bundles
    expect(
      (await fetch(`${h.mainOrigin}${bundleA.openUrl}?format=json`, {
        headers: { 'x-test-user': h.outsiderB, 'x-test-org': h.orgB },
      })).status,
    ).toBe(403);
    expect(
      (await fetch(`${h.mainOrigin}${bundleB.openUrl}?format=json`, {
        headers: { 'x-test-user': h.memberA2, 'x-test-org': h.orgA },
      })).status,
    ).toBe(403);

    // 5. Counterexample 3: Raw /api/uploads/ cannot read static_bundle manifest row
    await expect(
      h.uploadsService.authorizeFileRead({
        rawFilename: `bundle-${bundleA.bundleId}-manifest.json`,
        authUserId: h.ownerA,
        viewerUserId: h.ownerA,
        authOrgId: h.orgA,
        turnChannelId: null,
      }),
    ).rejects.toThrow(/Forbidden/i);

    // 6. Counterexample 4: Path traversal and hard-blacklisted sensitive files rejected on upload
    await expect(
      h.staticBundle.createBundle({
        files: [{ originalname: 'x.txt', mimetype: 'text/plain', size: 4, buffer: Buffer.from('nope') }],
        pathsJson: JSON.stringify(['../escape.txt']),
        authUserId: h.ownerA,
        viewerUserId: h.ownerA,
        authOrgId: h.orgA,
        turnChannelId: null,
      }),
    ).rejects.toThrow(/traversal/i);

    for (const secretPath of ['.env', '.git/config', '.ssh/id_rsa', 'sub/private.key']) {
      await expect(
        h.staticBundle.createBundle({
          files: [{ originalname: 'secret', mimetype: 'text/plain', size: 6, buffer: Buffer.from('SECRET') }],
          pathsJson: JSON.stringify([secretPath]),
          authUserId: h.ownerA,
          viewerUserId: h.ownerA,
          authOrgId: h.orgA,
          turnChannelId: null,
        }),
      ).rejects.toThrow(/sensitive/i);
    }

    // 7. Counterexample 5: Unisolated fallback (BUBAI_STATIC_ORIGIN unset) enforces opaque sandbox CSP on /__static/b/...
    const savedOriginDesc = Object.getOwnPropertyDescriptor(h.config, 'staticOrigin');
    Object.defineProperty(h.config, 'staticOrigin', { configurable: true, get: () => undefined });
    try {
      const fbOpen = (await (
        await fetch(`${h.mainOrigin}${bundleA.openUrl}?format=json`, {
          headers: { 'x-test-user': h.ownerA, 'x-test-org': h.orgA },
        })
      ).json()) as { url: string; isolated: boolean };
      expect(fbOpen.isolated).toBe(false);
      expect(fbOpen.url.startsWith(`/__static/b/${bundleA.bundleId}/`)).toBe(true);

      const fbRedir = await fetch(`${h.mainOrigin}${fbOpen.url}`, { redirect: 'manual' });
      expect(fbRedir.status).toBe(302);
      const fbCookie = (fbRedir.headers.get('set-cookie') || '').split(';')[0]!;
      const fbHtml = await fetch(`${h.mainOrigin}${fbRedir.headers.get('location')}`, {
        headers: { Cookie: fbCookie },
      });
      expect(fbHtml.status).toBe(200);
      expect(fbHtml.headers.get('content-security-policy')).toContain('sandbox allow-scripts allow-forms allow-popups');
    } finally {
      if (savedOriginDesc) Object.defineProperty(h.config, 'staticOrigin', savedOriginDesc);
    }

    // 8. Real PGlite regression: thread rooted on a real uploaded image + real hosted_snapshot bundle
    //    must exclude the static bundle from triggerAttachments (no HTTP 403 on turn start) while keeping
    //    both the downloadable image (at true sourceIndex) and history preview metadata intact.
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
      0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde,
    ]);
    const uploadedShot = await h.uploadsService.uploadFile({
      file: { originalname: 'cover.png', mimetype: 'image/png', size: pngBytes.length, buffer: pngBytes },
      authUserId: h.ownerA,
      viewerUserId: h.ownerA,
      authOrgId: h.orgA,
      turnChannelId: null,
      formChannelId: h.privateChannelId,
    });
    const rootMsg = await h.db.prisma.message.create({
      data: {
        channelId: h.privateChannelId,
        senderAgentId: h.botA,
        content: '已完成打包，点击预览卡试玩',
        attachments: [uploadedShot.attachment, bundleA.attachment] as any,
        card: { title: 'Bot A', status: 'completed' } as any,
      },
    });
    const replyMsg = await h.db.prisma.message.create({
      data: {
        channelId: h.privateChannelId,
        threadId: rootMsg.id,
        senderUserId: h.ownerA,
        content: '@Bot A 打开白屏啊',
        attachments: [] as any,
      },
    });
    const authStub = {
      resolveDisplayName: (name: string | null, email: string | null) => name || email || 'User',
    } as unknown as AuthService;
    const contextConfig = Object.assign(Object.create(h.config), {
      contextHistoryLimit: 20,
      threadAncestorHistoryLimit: 10,
    }) as AppConfigService;
    const contextBuilder = new TurnContextBuilderService(h.db.prisma, contextConfig, authStub);
    const knownAgents = [{ id: h.botA, name: 'Bot A', defaultName: 'Bot A' }] as any;
    const built = await contextBuilder.buildContext({
      channelId: h.privateChannelId,
      threadId: rootMsg.id,
      saved: replyMsg as any,
      trimmed: '@Bot A 打开白屏啊',
      attachments: [],
      knownAgents,
      targets: knownAgents,
    });

    expect(built.triggerAttachments).toHaveLength(1);
    expect(built.triggerAttachments[0]?.id).toBe(uploadedShot.attachment.id);
    expect(built.triggerAttachments[0]?.sourceMessageId).toBe(rootMsg.id);
    expect(built.triggerAttachments[0]?.sourceIndex).toBe(0);
    expect(built.attachmentNote).not.toContain(bundleA.bundleId);

    const historyRoot = built.historyMessages.find((m) => m.id === rootMsg.id);
    expect(historyRoot?.attachments?.map((a) => a.id)).toEqual([
      uploadedShot.attachment.id,
      bundleA.attachment.id,
    ]);

    // Real upload authorization succeeds for the kept attachment while static_bundle manifest stays forbidden
    const storedShotName = path.basename(uploadedShot.attachment.url);
    const authorizedShot = await h.uploadsService.authorizeFileRead({
      rawFilename: storedShotName,
      authUserId: null,
      viewerUserId: '',
      authOrgId: h.orgA,
      turnChannelId: h.privateChannelId,
    });
    expect(authorizedShot.filename).toBe(storedShotName);
  });
});
