import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AUTH_DDL } from '@bubai/auth';
import { openChatDatabase } from '@bubai/db';
import { REMOTE_DELEGATE_CAPABILITY } from '@bubx/bot-adapters/runtimes/cli/schema';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { BotAuthResult } from '../../../auth/auth.service.js';
import { WorkspaceAccessPolicy } from '../../../auth/workspace-access.policy.js';
import type { AppConfigService } from '../../../config/app-config.service.js';
import type { BotWsGateway } from '../../../realtime/gateways/bot-ws.gateway.js';
import type {
  BotGatewayWsData,
  GatewaySocket,
} from '../../../realtime/interfaces/gateway-socket.interface.js';
import { LocalUploadStorage } from '../../../storage/local-upload.storage.js';
import { MediaProbeService } from '../../../storage/media-probe.service.js';
import { RangeParserService } from '../../../storage/range-parser.service.js';
import { UploadPathService } from '../../../storage/upload-path.service.js';
import { AgentDispatcherService } from '../../agents/adapters/agent-dispatcher.service.js';
import { BotGatewayDelegationTracker } from '../../agents/adapters/bot-gateway-delegation.adapter.js';
import { BotGatewayRuntimeTracker } from '../../agents/adapters/bot-gateway-runtime.adapter.js';
import { BotGatewayStaticServeTracker } from '../../agents/adapters/bot-gateway-static-serve.adapter.js';
import { BotGatewayThreadExportTracker } from '../../agents/adapters/bot-gateway-thread-export.adapter.js';
import { BotGatewayAdapter } from '../../agents/adapters/bot-gateway.adapter.js';
import type { BotmuxAgentAdapter } from '../../agents/adapters/botmux-agent.adapter.js';
import { WebhookAgentAdapter } from '../../agents/adapters/webhook-agent.adapter.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import { UploadAccessPolicy } from '../../uploads/policies/upload-access.policy.js';
import { UploadsService } from '../../uploads/services/uploads.service.js';
import { BotDelegationService } from './bot-delegation.service.js';

function createMockSocket(connectionId: string, botUserId: string) {
  const sent: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const socket = {
    readyState: WebSocket.OPEN,
    data: {
      connectionId,
      botUserId,
      isServerKey: false,
      boundAgentIds: new Set<string>(),
    } satisfies BotGatewayWsData,
    sent,
    send(raw: string) {
      sent.push(JSON.parse(raw) as { type: string; payload: Record<string, unknown> });
    },
    close: vi.fn(),
  };
  return socket as unknown as GatewaySocket<BotGatewayWsData> & {
    sent: Array<{ type: string; payload: Record<string, unknown> }>;
  };
}

function botKeyAuth(botUserId: string): BotAuthResult {
  return { ok: true, method: 'bot-key', botUserId };
}

async function readStreamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

describe('BotDelegationService real PGlite + LocalUploadStorage + BotGatewayAdapter integration', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function createHarness() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-delegation-db-'));
    const uploadDir = path.join(tmpDir, 'uploads');
    fs.mkdirSync(uploadDir, { recursive: true });

    const db = await openChatDatabase({
      dataDir: path.join(tmpDir, 'pgdata'),
      databaseUrl: '',
      beforeDdl: AUTH_DDL,
    });

    const config = {
      isProduction: false,
      authRequired: true,
      uploadDir,
      allowLocalWebhooks: true,
      publicUrl: 'http://127.0.0.1:4000',
    } as unknown as AppConfigService;

    const events = new EventEmitter2();
    const webhook = new WebhookAgentAdapter(config);
    const delegationTracker = new BotGatewayDelegationTracker();
    const gatewayAdapter = new BotGatewayAdapter(
      { registerHandler: vi.fn() } as unknown as BotWsGateway,
      webhook,
      events,
      new BotGatewayRuntimeTracker(),
      new BotGatewayThreadExportTracker(),
      new BotGatewayStaticServeTracker(),
      delegationTracker,
    );
    gatewayAdapter.registerHooks({
      onAgentsRegistered: async () => {},
      onTurnProgress: async () => {},
      onTurnComplete: async () => {},
    });

    const botmux = {
      isEnabled: () => false,
      getAgentPresence: () => null,
      listAgents: async () => [],
      syncBots: async () => ({ owner: null, registrations: [] }),
    } as unknown as BotmuxAgentAdapter;

    const dispatcher = new AgentDispatcherService(db.prisma, botmux, gatewayAdapter, webhook, config);
    const workspaceAccess = new WorkspaceAccessPolicy(db.prisma, config);
    const channelAccess = new ChannelAccessPolicy(db.prisma, config, workspaceAccess);
    const storage = new LocalUploadStorage(config, new RangeParserService());
    const uploadPath = new UploadPathService();
    const mediaProbe = new MediaProbeService();
    const uploadAccess = new UploadAccessPolicy(db.prisma, config, workspaceAccess, channelAccess);
    const uploadsService = new UploadsService(
      db.prisma,
      storage,
      uploadPath,
      mediaProbe,
      config,
      workspaceAccess,
      channelAccess,
      uploadAccess,
    );

    const service = new BotDelegationService(
      db.prisma,
      dispatcher,
      gatewayAdapter,
      channelAccess,
      uploadsService,
      storage,
      config,
    );

    const orgA = 'org-alpha';
    const orgB = 'org-beta';
    const alice = 'user-alice';
    const bob = 'user-bob';
    const macLeader = 'bot-mac-leader';
    const winTool = 'bot-win-astra';
    const bobChanBot = 'bot-bob-channel';
    const bobPrivateBot = 'bot-bob-private';
    const oldCliBot = 'bot-win-legacy';
    const offlineBot = 'bot-win-offline';
    const orgBBot = 'bot-org-b';

    const now = new Date();
    await db.prisma.$executeRawUnsafe(
      `INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES
        ('${alice}', 'Alice', 'alice@example.com', true, NOW(), NOW()),
        ('${bob}', 'Bob', 'bob@example.com', true, NOW(), NOW()),
        ('${macLeader}', 'Mac Leader', 'mac@bot.local', true, NOW(), NOW()),
        ('${winTool}', 'Astra 6.3 中 win', 'win@bot.local', true, NOW(), NOW()),
        ('${bobChanBot}', 'Bob Channel Bot', 'bob-ch@bot.local', true, NOW(), NOW()),
        ('${bobPrivateBot}', 'Bob Private Bot', 'bob-priv@bot.local', true, NOW(), NOW()),
        ('${oldCliBot}', 'Legacy Win Bot', 'old@bot.local', true, NOW(), NOW()),
        ('${offlineBot}', 'Offline Win Bot', 'off@bot.local', true, NOW(), NOW()),
        ('${orgBBot}', 'OrgB Bot', 'orgb@bot.local', true, NOW(), NOW())`,
    );
    await db.prisma.$executeRawUnsafe(
      `INSERT INTO "organization" (id, name, slug, created_at) VALUES
        ('${orgA}', 'Org A', 'org-a', NOW()),
        ('${orgB}', 'Org B', 'org-b', NOW())`,
    );
    await db.prisma.$executeRawUnsafe(
      `INSERT INTO "member" (id, organization_id, user_id, role, created_at) VALUES
        ('m1', '${orgA}', '${alice}', 'owner', NOW()),
        ('m2', '${orgA}', '${bob}', 'member', NOW()),
        ('m3', '${orgA}', '${macLeader}', 'member', NOW()),
        ('m4', '${orgA}', '${winTool}', 'member', NOW()),
        ('m5', '${orgA}', '${bobChanBot}', 'member', NOW()),
        ('m6', '${orgA}', '${bobPrivateBot}', 'member', NOW()),
        ('m7', '${orgA}', '${oldCliBot}', 'member', NOW()),
        ('m8', '${orgA}', '${offlineBot}', 'member', NOW()),
        ('m9', '${orgB}', '${alice}', 'owner', NOW()),
        ('m10', '${orgB}', '${orgBBot}', 'member', NOW())`,
    );

    await db.prisma.agentProfile.createMany({
      data: [
        {
          agentId: macLeader,
          organizationId: orgA,
          ownerUserId: alice,
          adapterType: 'gateway',
          externalId: 'mac-leader-ext',
          defaultName: 'Mac Leader',
          displayName: 'Mac Leader',
          cliId: 'antigravity',
          workingDir: '/Users/alice/repo',
          capabilities: ['progress_steps', REMOTE_DELEGATE_CAPABILITY],
          createdAt: now,
          updatedAt: now,
        },
        {
          agentId: winTool,
          organizationId: orgA,
          ownerUserId: alice,
          adapterType: 'gateway',
          externalId: 'win-astra-ext',
          defaultName: 'Astra 6.3 中 win',
          displayName: 'Astra 6.3 中 win',
          cliId: 'codex-app',
          workingDir: 'C:\\Users\\alice\\astra',
          capabilities: ['progress_steps', REMOTE_DELEGATE_CAPABILITY],
          createdAt: now,
          updatedAt: now,
        },
        {
          agentId: bobChanBot,
          organizationId: orgA,
          ownerUserId: bob,
          adapterType: 'gateway',
          externalId: 'bob-chan-ext',
          defaultName: 'Bob Channel Bot',
          displayName: 'Bob Channel Bot',
          cliId: 'claude',
          capabilities: ['progress_steps', REMOTE_DELEGATE_CAPABILITY],
          createdAt: now,
          updatedAt: now,
        },
        {
          agentId: bobPrivateBot,
          organizationId: orgA,
          ownerUserId: bob,
          adapterType: 'gateway',
          externalId: 'bob-priv-ext',
          defaultName: 'Bob Private Bot',
          displayName: 'Bob Private Bot',
          cliId: 'claude',
          capabilities: ['progress_steps', REMOTE_DELEGATE_CAPABILITY],
          createdAt: now,
          updatedAt: now,
        },
        {
          agentId: oldCliBot,
          organizationId: orgA,
          ownerUserId: alice,
          adapterType: 'gateway',
          externalId: 'old-win-ext',
          defaultName: 'Legacy Win Bot',
          displayName: 'Legacy Win Bot',
          cliId: 'codex-app',
          capabilities: ['progress_steps'],
          createdAt: now,
          updatedAt: now,
        },
        {
          agentId: offlineBot,
          organizationId: orgA,
          ownerUserId: alice,
          adapterType: 'gateway',
          externalId: 'off-win-ext',
          defaultName: 'Offline Win Bot',
          displayName: 'Offline Win Bot',
          cliId: 'codex-app',
          capabilities: ['progress_steps', REMOTE_DELEGATE_CAPABILITY],
          createdAt: now,
          updatedAt: now,
        },
        {
          agentId: orgBBot,
          organizationId: orgB,
          ownerUserId: alice,
          adapterType: 'gateway',
          externalId: 'orgb-ext',
          defaultName: 'OrgB Bot',
          displayName: 'OrgB Bot',
          cliId: 'codex-app',
          capabilities: ['progress_steps', REMOTE_DELEGATE_CAPABILITY],
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    const channelX = await db.prisma.channel.create({
      data: {
        name: 'cross-os-collab',
        organizationId: orgA,
        createdByUserId: alice,
        kind: 'channel',
        visibility: 'private',
      },
    });
    await db.prisma.channelMember.createMany({
      data: [
        { channelId: channelX.id, userId: alice },
        { channelId: channelX.id, agentId: macLeader },
        { channelId: channelX.id, agentId: bobChanBot },
      ],
    });

    const connectBot = async (
      connId: string,
      agentId: string,
      name: string,
      capabilities: string[],
    ) => {
      const ws = createMockSocket(connId, agentId);
      gatewayAdapter.handleOpen(ws);
      await gatewayAdapter.handleMessage(
        ws,
        JSON.stringify({
          type: 'bot.hello',
          payload: {
            agents: [{ id: agentId, name, cliId: 'codex-app', capabilities }],
          },
        }),
      );
      return ws;
    };

    const macWs = await connectBot('conn-mac', macLeader, 'Mac Leader', [
      'progress_steps',
      REMOTE_DELEGATE_CAPABILITY,
    ]);
    const winWs = await connectBot('conn-win', winTool, 'Astra 6.3 中 win', [
      'progress_steps',
      REMOTE_DELEGATE_CAPABILITY,
    ]);
    const bobChanWs = await connectBot('conn-bob-ch', bobChanBot, 'Bob Channel Bot', [
      'progress_steps',
      REMOTE_DELEGATE_CAPABILITY,
    ]);
    const bobPrivWs = await connectBot('conn-bob-priv', bobPrivateBot, 'Bob Private Bot', [
      'progress_steps',
      REMOTE_DELEGATE_CAPABILITY,
    ]);
    const oldCliWs = await connectBot('conn-old-win', oldCliBot, 'Legacy Win Bot', [
      'progress_steps',
    ]);
    const orgBWs = await connectBot('conn-orgb', orgBBot, 'OrgB Bot', [
      'progress_steps',
      REMOTE_DELEGATE_CAPABILITY,
    ]);

    cleanups.push(async () => {
      await db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    return {
      service,
      gatewayAdapter,
      channelX,
      ids: { macLeader, winTool, bobChanBot, bobPrivateBot, oldCliBot, offlineBot, orgBBot },
      sockets: { macWs, winWs, bobChanWs, bobPrivWs, oldCliWs, orgBWs },
    };
  }

  it('enforces org isolation, channel+same-owner scope, self/depth guards, offline/upgrade fail-fast, artifact roundtrip, and disconnect/cancel safety', async () => {
    const h = await createHarness();
    const { service, gatewayAdapter, channelX, ids, sockets } = h;

    // 1. Discovery lists same-owner cross-channel bot (Astra 6.3 中 win) + same-channel bot (Bob Channel Bot),
    //    while hiding other-org bot (OrgB Bot) and Bob's private bot outside the channel.
    const listed = await service.listDelegatableAgents(botKeyAuth(ids.macLeader), {
      channelId: channelX.id,
    });
    const listedIds = listed.agents.map((a) => a.agentId);
    expect(listedIds).toContain(ids.winTool);
    expect(listedIds).toContain(ids.bobChanBot);
    expect(listedIds).toContain(ids.oldCliBot);
    expect(listedIds).toContain(ids.offlineBot);
    expect(listedIds).not.toContain(ids.macLeader);
    expect(listedIds).not.toContain(ids.bobPrivateBot);
    expect(listedIds).not.toContain(ids.orgBBot);
    expect(listed.agents.find((a) => a.agentId === ids.winTool)?.supportsRemoteDelegate).toBe(true);
    expect(listed.agents.find((a) => a.agentId === ids.oldCliBot)?.supportsRemoteDelegate).toBe(false);

    // 2. Counterexamples: cross-org, Bob's private bot, self-delegation, depth>=3, old CLI, offline bot
    await expect(
      service.createDelegation(botKeyAuth(ids.macLeader), {
        targetAgentRef: 'OrgB Bot',
        channelId: channelX.id,
        prompt: 'steal org B info',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);

    await expect(
      service.createDelegation(botKeyAuth(ids.macLeader), {
        targetAgentRef: 'Bob Private Bot',
        channelId: channelX.id,
        prompt: 'hijack private bot',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);

    await expect(
      service.createDelegation(botKeyAuth(ids.macLeader), {
        targetAgentRef: 'Mac Leader',
        channelId: channelX.id,
        prompt: 'self loop',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      service.createDelegation(botKeyAuth(ids.macLeader), {
        targetAgentRef: 'Astra 6.3 中 win',
        channelId: channelX.id,
        prompt: 'too deep',
        depth: 3,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      service.createDelegation(botKeyAuth(ids.macLeader), {
        targetAgentRef: 'Legacy Win Bot',
        channelId: channelX.id,
        prompt: 'old cli check',
      }),
    ).rejects.toThrow(/upgrade bub CLI/i);

    await expect(
      service.createDelegation(botKeyAuth(ids.macLeader), {
        targetAgentRef: 'Offline Win Bot',
        channelId: channelX.id,
        prompt: 'offline check',
      }),
    ).rejects.toBeInstanceOf(ConflictException);

    // 3. Full happy path across Mac -> Server -> Win (with live progress, artifact upload/download, and spoofed attachment stripping)
    const created = await service.createDelegation(botKeyAuth(ids.macLeader), {
      targetAgentRef: 'Astra 6.3 中 win',
      channelId: channelX.id,
      prompt: '检查 Windows 游戏版本并生成取证报告',
      title: 'Windows 版本取证',
      depth: 0,
      visibility: 'progress-only',
    });
    const delId = created.delegation.delegationId;
    expect(created.delegation.status).toBe('running');
    expect(sockets.winWs.sent.some((m) => m.type === 'bot.delegate.request' && m.payload.delegationId === delId)).toBe(true);

    // Win streams progress (with a skewed future client clock that server must clamp to server clock)
    const skewedFutureMs = Date.now() + 120_000;
    await gatewayAdapter.handleMessage(
      sockets.winWs,
      JSON.stringify({
        type: 'bot.delegate.progress',
        payload: {
          delegationId: delId,
          agentId: ids.winTool,
          milestoneLabel: 'Windows 版本取证',
          snapshot: {
            activeLabel: '正在读取注册表版本',
            toolCount: 1,
            steps: [{ id: 's1', kind: 'shell', label: '读取游戏目录', status: 'running' }],
            updatedAt: skewedFutureMs,
          },
        },
      }),
    );
    const relayedProg = sockets.macWs.sent.find(
      (m) => m.type === 'bot.delegate.progress' && m.payload.delegationId === delId,
    );
    expect(relayedProg).toBeDefined();
    expect((relayedProg!.payload.snapshot as { updatedAt: number }).updatedAt).toBeLessThan(skewedFutureMs);

    // Win uploads a real artifact to LocalUploadStorage; wrong bots are denied
    const evidenceBytes = Buffer.from('Astra-Win-Evidence-v6.3.1\n', 'utf8');
    await expect(
      service.uploadArtifact(botKeyAuth(ids.macLeader), delId, {
        originalname: 'forged.txt',
        mimetype: 'text/plain',
        size: 5,
        buffer: Buffer.from('nope!'),
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);

    const uploaded = await service.uploadArtifact(botKeyAuth(ids.winTool), delId, {
      originalname: 'win-evidence.txt',
      mimetype: 'text/plain',
      size: evidenceBytes.length,
      buffer: evidenceBytes,
    });
    expect(uploaded.name).toBe('win-evidence.txt');

    // Cross-bot download denied
    await expect(
      service.downloadArtifact(botKeyAuth(ids.bobChanBot), delId, uploaded.id),
    ).rejects.toBeInstanceOf(ForbiddenException);

    // Win completes with real attachment + an unregistered spoofed attachment (must be stripped)
    await gatewayAdapter.handleMessage(
      sockets.winWs,
      JSON.stringify({
        type: 'bot.delegate.complete',
        payload: {
          delegationId: delId,
          agentId: ids.winTool,
          status: 'completed',
          content: '已核对：Astra 6.3 Win 版本为 6.3.1204',
          attachments: [
            uploaded,
            { id: 'spoofed-id', name: 'evil.txt', url: '/api/uploads/other-org/secret.txt', mimeType: 'text/plain', size: 99 },
          ],
          durationMs: 1450,
        },
      }),
    );
    const relayedComplete = sockets.macWs.sent.find(
      (m) => m.type === 'bot.delegate.complete' && m.payload.delegationId === delId,
    );
    expect(relayedComplete).toBeDefined();
    expect(relayedComplete!.payload.status).toBe('completed');
    expect(relayedComplete!.payload.attachments).toHaveLength(1);
    expect((relayedComplete!.payload.attachments as Array<{ id: string }>)[0]!.id).toBe(uploaded.id);

    // Mac downloads verified artifact byte-for-byte
    const downloaded = await service.downloadArtifact(botKeyAuth(ids.macLeader), delId, uploaded.id);
    const downloadedBytes = await readStreamToBuffer(downloaded.stream!);
    expect(downloadedBytes.equals(evidenceBytes)).toBe(true);

    // 4. Counterexample: Caller cancel forwards bot.delegate.cancel to target WS
    const toCancel = await service.createDelegation(botKeyAuth(ids.macLeader), {
      targetAgentRef: 'Bob Channel Bot',
      channelId: channelX.id,
      prompt: 'long running task to cancel',
    });
    const cancelRes = service.cancelDelegation(
      botKeyAuth(ids.macLeader),
      toCancel.delegation.delegationId,
      { reason: 'user aborted' },
    );
    expect(cancelRes.status).toBe('cancelled');
    expect(
      sockets.bobChanWs.sent.some(
        (m) =>
          m.type === 'bot.delegate.cancel' &&
          m.payload.delegationId === toCancel.delegation.delegationId,
      ),
    ).toBe(true);

    // 5. Counterexample: Target disconnects mid-delegation -> caller notified immediately
    const midFlight = await service.createDelegation(botKeyAuth(ids.macLeader), {
      targetAgentRef: 'Astra 6.3 中 win',
      channelId: channelX.id,
      prompt: 'disconnect mid flight',
    });
    await gatewayAdapter.handleClose(sockets.winWs);
    const disconnectComplete = sockets.macWs.sent.find(
      (m) =>
        m.type === 'bot.delegate.complete' &&
        m.payload.delegationId === midFlight.delegation.delegationId,
    );
    expect(disconnectComplete).toBeDefined();
    expect(disconnectComplete!.payload.status).toBe('failed');
    expect(String(disconnectComplete!.payload.error)).toContain('disconnected');
  });
});
