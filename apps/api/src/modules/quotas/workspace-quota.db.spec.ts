import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ForbiddenException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { AUTH_DDL } from '@bubai/auth';
import { openChatDatabase, Prisma } from '@bubai/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuthService } from '../../auth/auth.service.js';
import { WorkspaceAccessPolicy } from '../../auth/workspace-access.policy.js';
import type { AppConfigService } from '../../config/app-config.service.js';
import type { ServerLoggerService } from '../../logging/server-logger.service.js';
import { BroadcastService } from '../../realtime/broadcast.service.js';
import { MediaProbeService } from '../../storage/media-probe.service.js';
import type { UploadPathService } from '../../storage/upload-path.service.js';
import type { UploadStorage } from '../../storage/upload-storage.interface.js';
import { AgentDispatcherService } from '../agents/adapters/agent-dispatcher.service.js';
import type { BotWsGateway } from '../../realtime/gateways/bot-ws.gateway.js';
import { BotGatewayAdapter } from '../agents/adapters/bot-gateway.adapter.js';
import { BotmuxAgentAdapter } from '../agents/adapters/botmux-agent.adapter.js';
import { WebhookAgentAdapter } from '../agents/adapters/webhook-agent.adapter.js';
import { AgentMapper } from '../agents/mappers/agent.mapper.js';
import { AgentRuntimePolicy } from '../agents/policies/agent-runtime.policy.js';
import { AgentProvisionService } from '../agents/services/agent-provision.service.js';
import type { AgentScheduleRunnerService } from '../agents/services/agent-schedule-runner.service.js';
import { AgentSchedulesService } from '../agents/services/agent-schedules.service.js';
import type { AgentSeedService } from '../agents/services/agent-seed.service.js';
import { AgentsService } from '../agents/services/agents.service.js';
import type { ToolPermissionTurnsService } from '../agents/services/tool-permission-turns.service.js';
import { BotControlService } from '../bot-api/services/bot-control.service.js';
import { ChannelMapper } from '../channels/mappers/channel.mapper.js';
import { ChannelAccessPolicy } from '../channels/policies/channel-access.policy.js';
import { PrismaChannelReadRepository } from '../channels/repositories/prisma-channel-read.repository.js';
import { PrismaVisibleReadsRepository } from '../channels/repositories/prisma-visible-reads.repository.js';
import type { ChannelMembersService } from '../channels/services/channel-members.service.js';
import { ChannelsService } from '../channels/services/channels.service.js';
import { VisibleReadsService } from '../channels/services/visible-reads.service.js';
import { MessageMapper } from '../messages/mappers/message.mapper.js';
import type { UploadAccessPolicy } from '../uploads/policies/upload-access.policy.js';
import { UploadsService } from '../uploads/services/uploads.service.js';
import type { ImBridgeDispatcherService } from '../workshop/im-bridge-dispatcher.service.js';
import type { SafeOutboundHttpService } from '../workshop/safe-http.service.js';
import { SecretVaultService } from '../workshop/secret-vault.service.js';
import type { WebhookDispatcherService } from '../workshop/webhook-dispatcher.service.js';
import { WorkshopAgentSyncService } from '../workshop/workshop-agent-sync.service.js';
import { WorkshopBridgeService } from '../workshop/workshop-bridge.service.js';
import { WorkshopCatalogService } from '../workshop/workshop-catalog.service.js';
import { WorkshopService } from '../workshop/workshop.service.js';
import { BetterAuthQuotaService } from './better-auth-quota.service.js';
import { QuotaPlansPolicy, type WorkspaceQuotaMode } from './quota-plans.policy.js';
import { WorkspaceQuotaException } from './workspace-quota.exception.js';
import { WorkspaceQuotaRepository } from './workspace-quota.repository.js';
import { WorkspaceQuotaService } from './workspace-quota.service.js';

describe('WorkspaceQuotaService real PGlite integration (unified members, unlimited channels, DST cron, uploads, 3 modes)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function createHarness(initialMode: WorkspaceQuotaMode = 'enforce') {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-quota-db-'));
    const db = await openChatDatabase({
      dataDir: tmpDir,
      databaseUrl: '',
      beforeDdl: AUTH_DDL,
    });
    cleanups.push(async () => {
      await db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    let mode: WorkspaceQuotaMode = initialMode;
    const config = {
      authRequired: true,
      scheduleMinIntervalSec: 60,
      defaultScheduleTimeZone: 'Asia/Shanghai',
      allowLocalWebhooks: false,
      botmuxDisabled: true,
      botmuxEndpoint: 'http://127.0.0.1:19999',
      workshopVaultMasterKey: 'test-workshop-master-key-0123456789abcdef',
      workshopVaultKeyVersion: 1,
      get quotaMode() {
        return mode;
      },
    } as unknown as AppConfigService;

    const shadowWarnings: Array<{ message: string; fields: Record<string, unknown> }> = [];
    const serverLogger = {
      info: vi.fn(),
      warn: vi.fn((message: string, fields?: Record<string, unknown>) => {
        shadowWarnings.push({ message, fields: fields ?? {} });
      }),
      error: vi.fn(),
    } as unknown as ServerLoggerService;

    const policy = new QuotaPlansPolicy();
    const repo = new WorkspaceQuotaRepository(db.prisma, policy);
    const quotaService = new WorkspaceQuotaService(db.prisma, config, policy, serverLogger, repo);
    const betterAuthQuota = new BetterAuthQuotaService(db.prisma, quotaService);

    const workspaceAccess = new WorkspaceAccessPolicy(db.prisma, config);
    const channelAccess = new ChannelAccessPolicy(db.prisma, config, workspaceAccess);
    const broadcast = new BroadcastService(db.prisma, workspaceAccess);
    const events = new EventEmitter2();
    const authService = {
      resolveDisplayName: (name?: string | null, email?: string | null) => name || email || 'User',
      auth: {
        api: {
          createBotUser: vi.fn(async ({ body }: { body: { id: string; name: string; email: string } }) => {
            await db.prisma.user.upsert({
              where: { id: body.id },
              create: { id: body.id, name: body.name, email: body.email, kind: 'BOT' },
              update: {},
            });
          }),
        },
      },
    } as unknown as AuthService;

    const channelsService = new ChannelsService(
      db.prisma,
      new PrismaChannelReadRepository(db.prisma),
      authService,
      workspaceAccess,
      channelAccess,
      new ChannelMapper(config),
      new VisibleReadsService(new PrismaVisibleReadsRepository(db.prisma)),
      broadcast,
      events,
    );

    const botmux = new BotmuxAgentAdapter(db.prisma, config);
    const webhook = new WebhookAgentAdapter(config);
    const gateway = new BotGatewayAdapter(
      { registerHandler: vi.fn() } as unknown as BotWsGateway,
      webhook,
      events,
    );
    const dispatcher = new AgentDispatcherService(db.prisma, botmux, gateway, webhook, config);
    const runtimePolicy = new AgentRuntimePolicy(db.prisma, config);
    const agentMapper = new AgentMapper();
    const agentProvision = new AgentProvisionService(
      db.prisma,
      authService,
      workspaceAccess,
      channelAccess,
      { broadcastChannelMembers: vi.fn(async () => {}) } as unknown as ChannelMembersService,
      dispatcher,
      webhook,
      agentMapper,
      events,
      runtimePolicy,
      config,
      quotaService,
    );
    const agentsService = new AgentsService(
      db.prisma,
      authService,
      workspaceAccess,
      channelAccess,
      broadcast,
      new MessageMapper({ getReactionsForMessages: vi.fn(async () => new Map()) } as never),
      dispatcher,
      agentMapper,
      { syncBotmuxAndSeedDefaults: vi.fn(async () => {}) } as unknown as AgentSeedService,
      events,
      runtimePolicy,
      config,
      quotaService,
    );
    const botControl = new BotControlService(
      workspaceAccess,
      channelAccess,
      dispatcher,
      gateway,
      {} as ToolPermissionTurnsService,
      events,
      quotaService,
    );

    const schedulesService = new AgentSchedulesService(
      db.prisma,
      config,
      channelAccess,
      broadcast,
      {} as AgentScheduleRunnerService,
      quotaService,
    );

    const storagePut = vi.fn(async (storedName: string) => ({
      url: `/api/uploads/${storedName}`,
      objectKey: `uploads/${storedName}`,
    }));
    const uploadsService = new UploadsService(
      db.prisma,
      {
        driver: 'local',
        detail: 'test',
        put: storagePut,
        get: vi.fn(),
      } as unknown as UploadStorage,
      { buildObjectPath: vi.fn(() => 'org/uploads/file') } as unknown as UploadPathService,
      new MediaProbeService(),
      config,
      workspaceAccess,
      channelAccess,
      { canReadMemberAvatar: vi.fn(), hasRasterSignature: vi.fn() } as unknown as UploadAccessPolicy,
      quotaService,
    );

    const workshopCatalog = new WorkshopCatalogService(db.prisma);
    const workshopVault = new SecretVaultService(db.prisma, config);
    const workshopAgentSync = new WorkshopAgentSyncService(db.prisma, dispatcher, webhook, events, quotaService);
    const workshopService = new WorkshopService(
      db.prisma,
      workshopCatalog,
      workshopVault,
      { validateUrl: vi.fn(async () => ({ ok: true })) } as unknown as SafeOutboundHttpService,
      { sendPing: vi.fn() } as unknown as WebhookDispatcherService,
      { hasAdapter: vi.fn(() => false) } as unknown as ImBridgeDispatcherService,
      workshopAgentSync,
      undefined,
      config,
      channelAccess,
      quotaService,
    );
    const workshopBridgeService = new WorkshopBridgeService(
      db.prisma,
      events,
      new MessageMapper({ getReactionsForMessages: vi.fn(async () => new Map()) } as never),
      uploadsService,
      undefined,
      config,
      channelAccess,
      workspaceAccess,
      broadcast,
    );

    await db.prisma.user.createMany({
      data: [
        { id: 'u-admin', name: 'Platform Admin', email: 'admin@example.test', role: 'admin', kind: 'HUMAN' },
        { id: 'u-owner', name: 'Org Owner', email: 'owner@example.test', role: 'user', kind: 'HUMAN' },
        { id: 'u-member2', name: 'Human Two', email: 'm2@example.test', role: 'user', kind: 'HUMAN' },
        { id: 'u-member3', name: 'Human Three', email: 'm3@example.test', role: 'user', kind: 'HUMAN' },
        { id: 'u-member4', name: 'Human Four', email: 'm4@example.test', role: 'user', kind: 'HUMAN' },
        { id: 'u-bot-direct', name: 'Standalone Bot User', email: 'standalone@bot.bubai.local', role: 'user', kind: 'BOT' },
        { id: 'u-orgb', name: 'Org B Owner', email: 'orgb@example.test', role: 'user', kind: 'HUMAN' },
      ],
    });
    await db.prisma.organization.createMany({
      data: [
        { id: 'org-a', name: 'Org A', slug: 'org-a', createdAt: new Date() },
        { id: 'org-b', name: 'Org B', slug: 'org-b', createdAt: new Date() },
      ],
    });
    await db.prisma.member.createMany({
      data: [
        { id: 'mem-a1', organizationId: 'org-a', userId: 'u-owner', role: 'owner', createdAt: new Date() },
        { id: 'mem-b1', organizationId: 'org-b', userId: 'u-orgb', role: 'owner', createdAt: new Date() },
      ],
    });

    return {
      tmpDir,
      db,
      quotaService,
      betterAuthQuota,
      channelsService,
      agentProvision,
      agentsService,
      botControl,
      schedulesService,
      uploadsService,
      workshopService,
      workshopBridgeService,
      storagePut,
      shadowWarnings,
      setMode: (next: WorkspaceQuotaMode) => {
        mode = next;
      },
    };
  }

  it('creates workspace_plans table and quota composite indexes on real PGlite', async () => {
    const { db } = await createHarness();
    const indexes = await db.prisma.$queryRaw<Array<{ indexname: string }>>(Prisma.sql`
      SELECT indexname FROM pg_indexes WHERE schemaname = 'public'
    `);
    const names = new Set(indexes.map((r) => r.indexname));
    expect(names.has('agent_profiles_org_archived_idx')).toBe(true);
    expect(names.has('agent_schedules_org_enabled_idx')).toBe(true);

    const tables = await db.prisma.$queryRaw<Array<{ tablename: string }>>(Prisma.sql`
      SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('workspace_plans', 'llm_usage_bucket')
    `);
    expect(tables).toHaveLength(2);
  });

  it('Counterexample 1: prevents privilege escalation via workspace owner/admin and ignores organization.metadata', async () => {
    const { db, quotaService } = await createHarness('enforce');
    await db.prisma.member.create({
      data: { id: 'mem-a2-admin', organizationId: 'org-a', userId: 'u-member2', role: 'admin', createdAt: new Date() },
    });

    // Workspace owner and workspace admin MUST get 403
    await expect(
      quotaService.setWorkspacePlan('u-owner', 'org-a', { plan: 'ultra' }),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      quotaService.setWorkspacePlan('u-member2', 'org-a', { plan: 'pro' }),
    ).rejects.toThrow(ForbiddenException);

    // Tampering with organization.metadata does NOT elevate plan
    await db.prisma.organization.update({
      where: { id: 'org-a' },
      data: { metadata: JSON.stringify({ plan: 'ultra', maxMembers: 999 }) },
    });
    const snap = await quotaService.getQuotaSnapshot('org-a');
    expect(snap.plan).toBe('free');
    expect(snap.limits.maxMembers).toBe(10);
    expect(snap.limits.maxLlmTokensPerHour).toBe(100_000);
    expect(snap.limits.maxLlmTokensPerMonth).toBe(2_000_000);
    expect(snap.officialLlmEnabled).toBe(false);

    // Platform admin succeeds
    const upgraded = await quotaService.setWorkspacePlan('u-admin', 'org-a', { plan: 'pro' });
    expect(upgraded.plan).toBe('pro');
    expect(upgraded.limits.maxMembers).toBe(50);
    expect(upgraded.limits.maxLlmTokensPerHour).toBe(500_000);
    expect(upgraded.limits.maxLlmTokensPerMonth).toBe(15_000_000);
  });

  it('Counterexample 2: unifies Humans + Active Agents + Pending Invites under maxMembers(10), frees seat on archive, avoids double-count on accept, and blocks Workshop/BotControl/add-member overflow', async () => {
    const {
      db,
      quotaService,
      betterAuthQuota,
      channelsService,
      agentProvision,
      agentsService,
      botControl,
      workshopService,
    } = await createHarness('enforce');

    const { channel: ch1 } = await channelsService.createChannel('u-owner', 'org-a', { name: 'general' });

    // Start: 1 human (u-owner) -> provision 8 active agents (ag_seat_1..8) -> 9/10 members
    const ag1 = await agentProvision.provisionAgent({
      userId: 'u-owner',
      authUserId: 'u-owner',
      sessionOrgId: 'org-a',
      body: { agentId: 'ag_seat_1', name: 'Seat Agent 1', channelId: ch1.id },
    });
    for (let i = 2; i <= 8; i += 1) {
      await agentProvision.provisionAgent({
        userId: 'u-owner',
        authUserId: 'u-owner',
        sessionOrgId: 'org-a',
        body: { agentId: `ag_seat_${i}`, name: `Seat Agent ${i}` },
      });
    }

    // Add 1 pending invitation -> 1 human + 8 active agents + 1 pending = 10/10 (Free maxMembers = 10)
    const inv = await db.prisma.invitation.create({
      data: {
        id: 'inv-seat-1',
        organizationId: 'org-a',
        email: 'm3@example.test',
        role: 'member',
        status: 'pending',
        expiresAt: new Date(Date.now() + 3_600_000),
        inviterId: 'u-owner',
      },
    });

    const snapAtCap = await quotaService.getQuotaSnapshot('org-a');
    expect(snapAtCap.usage).toMatchObject({
      members: 9,
      pendingInvitations: 1,
      schedules: 0,
      storageBytes: 0,
      llmHourly: { usedTokens: 0, reservedTokens: 0, limitTokens: 100_000, requestCount: 0 },
      llmMonthly: { usedTokens: 0, reservedTokens: 0, limitTokens: 2_000_000, requestCount: 0 },
    });
    expect(snapAtCap.limits.maxMembers).toBe(10);

    // 1. Next human invite blocked with 402 (resource: 'members')
    await expect(
      betterAuthQuota.checkOrgQuota({
        normalizedPath: '/api/auth/organization/invite-member',
        reqJson: { organizationId: 'org-a', email: 'm4@example.test' },
        session: { userId: 'u-owner', organizationId: 'org-a', user: { id: 'u-owner', email: 'owner@example.test' } },
      }),
    ).rejects.toMatchObject({ status: 402, code: 'WORKSPACE_QUOTA_EXCEEDED', resource: 'members', used: 10, limit: 10 });

    // Resending the existing pending invite MUST NOT be blocked
    await expect(
      betterAuthQuota.checkOrgQuota({
        normalizedPath: '/api/auth/organization/invite-member',
        reqJson: { organizationId: 'org-a', email: 'm3@example.test', resend: true },
        session: { userId: 'u-owner', organizationId: 'org-a', user: { id: 'u-owner', email: 'owner@example.test' } },
      }),
    ).resolves.toBeUndefined();

    // 2. Provisioning another agent blocked with 402 (resource: 'members')
    await expect(
      agentProvision.provisionAgent({
        userId: 'u-owner',
        authUserId: 'u-owner',
        sessionOrgId: 'org-a',
        body: { agentId: 'ag_seat_overflow', name: 'Seat Agent Overflow' },
      }),
    ).rejects.toMatchObject({ status: 402, code: 'WORKSPACE_QUOTA_EXCEEDED', resource: 'members', used: 10, limit: 10 });

    // 3. BotControlService registering a new agent blocked with 402 (resource: 'members')
    await expect(
      botControl.registerAgents(
        { ok: true, method: 'static-token' },
        { agentId: 'ag_bot_ctrl', organizationId: 'org-a', defaultName: 'Bot Control' },
      ),
    ).rejects.toMatchObject({ status: 402, code: 'WORKSPACE_QUOTA_EXCEEDED', resource: 'members', used: 10, limit: 10 });

    // 4. Workshop standalone remote-bot blocked with 402 (resource: 'members') AND leaves zero orphan rows
    const instCountBefore = await db.prisma.workshopInstallation.count({ where: { organizationId: 'org-a' } });
    await expect(
      workshopService.createInstallation('org-a', 'u-owner', {
        pluginId: 'bub.remote-vps',
        name: 'Overflow Remote Bot',
        config: {},
        transportMode: 'gateway_ws',
      }),
    ).rejects.toMatchObject({ status: 402, code: 'WORKSPACE_QUOTA_EXCEEDED', resource: 'members', used: 10, limit: 10 });
    expect(await db.prisma.workshopInstallation.count({ where: { organizationId: 'org-a' } })).toBe(instCountBefore);

    // Installing bub.feishu-bridge WITHOUT explicit existing botId -> 402 and zero orphans
    await expect(
      workshopService.createInstallation('org-a', 'u-owner', {
        pluginId: 'bub.feishu-bridge',
        name: 'Implicit Bot Bridge',
        config: { connectionMode: 'webhook' },
        transportMode: 'webhook',
      }),
    ).rejects.toMatchObject({ status: 402, resource: 'members', used: 10, limit: 10 });
    expect(await db.prisma.workshopInstallation.count({ where: { organizationId: 'org-a' } })).toBe(instCountBefore);

    // Installing bub.feishu-bridge WITH explicit existing botId -> allowed even at 10/10!
    const boundBridge = await workshopService.createInstallation('org-a', 'u-owner', {
      pluginId: 'bub.feishu-bridge',
      name: 'Bound Bridge',
      botId: ag1.body.agent.id,
      config: { targetChannelId: ch1.id, connectionMode: 'webhook' },
      transportMode: 'webhook',
    });
    expect(boundBridge.installation.id).toBeTruthy();

    // 5. Updating an ALREADY ACTIVE agent MUST succeed even at 10/10
    const updatedActive = await agentsService.updateAgent(ag1.body.agent.id, 'u-owner', 'u-owner', 'org-a', {
      displayName: 'Seat Agent 1 Renamed',
    });
    expect(updatedActive.agent?.name).toBe('Seat Agent 1 Renamed');

    // 6. Accepting the pending invitation MUST NOT self-lock via double counting (9 members + 1 = 10 <= 10)
    await expect(
      betterAuthQuota.checkOrgQuota({
        normalizedPath: '/api/auth/organization/accept-invitation',
        reqJson: { invitationId: inv.id },
        session: { userId: 'u-member3', organizationId: null, user: { id: 'u-member3', email: 'm3@example.test' } },
      }),
    ).resolves.toBeUndefined();

    // Simulate invite accepted -> now 2 humans (u-owner, u-member3) + 8 active agents = 10/10 members, 0 pending
    await db.prisma.invitation.update({ where: { id: inv.id }, data: { status: 'accepted' } });
    await db.prisma.member.create({
      data: { id: 'mem-a3', organizationId: 'org-a', userId: 'u-member3', role: 'member', createdAt: new Date() },
    });

    // 7. add-member at 10/10 blocks BOTH uncounted HUMAN and uncounted BOT
    await expect(
      betterAuthQuota.checkOrgQuota({
        normalizedPath: '/api/auth/organization/add-member',
        reqJson: { organizationId: 'org-a', userId: 'u-member4' },
        session: { userId: 'u-owner', organizationId: 'org-a', user: { id: 'u-owner', email: 'owner@example.test' } },
      }),
    ).rejects.toMatchObject({ status: 402, resource: 'members', used: 10, limit: 10 });

    await expect(
      betterAuthQuota.checkOrgQuota({
        normalizedPath: '/api/auth/organization/add-member',
        reqJson: { organizationId: 'org-a', userId: 'u-bot-direct' },
        session: { userId: 'u-owner', organizationId: 'org-a', user: { id: 'u-owner', email: 'owner@example.test' } },
      }),
    ).rejects.toMatchObject({ status: 402, resource: 'members', used: 10, limit: 10 });

    // 8. Archiving the active Agent immediately releases 1 seat -> new standalone Workshop remote-bot succeeds
    await agentsService.updateAgent(ag1.body.agent.id, 'u-owner', 'u-owner', 'org-a', { archived: true });
    expect((await quotaService.getQuotaSnapshot('org-a')).usage.members).toBe(9);

    const standaloneInst = await workshopService.createInstallation('org-a', 'u-owner', {
      pluginId: 'bub.remote-vps',
      name: 'Standalone Bot 10',
      config: {},
      transportMode: 'gateway_ws',
    });
    expect(standaloneInst.installation.id).toBeTruthy();
    expect((await quotaService.getQuotaSnapshot('org-a')).usage.members).toBe(10);

    // Unarchiving ag1 now that seats are back at 10/10 MUST fail with 402
    await expect(
      agentsService.updateAgent(ag1.body.agent.id, 'u-owner', 'u-owner', 'org-a', { archived: false }),
    ).rejects.toMatchObject({ status: 402, resource: 'members', used: 10, limit: 10 });

    // Disabling standalone remote-bot frees a seat, filling it with a new agent, then re-enabling standalone -> 402
    await workshopService.updateInstallation('org-a', standaloneInst.installation.id, { enabled: false }, 'u-owner');
    await agentProvision.provisionAgent({
      userId: 'u-owner',
      authUserId: 'u-owner',
      sessionOrgId: 'org-a',
      body: { agentId: 'ag_replacement', name: 'Replacement Agent' },
    });
    await expect(
      workshopService.updateInstallation('org-a', standaloneInst.installation.id, { enabled: true }, 'u-owner'),
    ).rejects.toMatchObject({ status: 402, resource: 'members', used: 10, limit: 10 });

    // 9. Free workspace cap (2 per owner): u-owner owns org-a + org-a2 -> 3rd free workspace blocked
    await db.prisma.organization.create({
      data: { id: 'org-a2', name: 'Org A2', slug: 'org-a2', createdAt: new Date() },
    });
    await db.prisma.member.create({
      data: { id: 'mem-a2-owner', organizationId: 'org-a2', userId: 'u-owner', role: 'owner', createdAt: new Date() },
    });
    await expect(
      betterAuthQuota.checkOrgQuota({
        normalizedPath: '/api/auth/organization/create',
        reqJson: { name: 'Third Free Org' },
        session: { userId: 'u-owner', organizationId: 'org-a', user: { id: 'u-owner', email: 'owner@example.test' } },
      }),
    ).rejects.toMatchObject({ status: 402, code: 'WORKSPACE_QUOTA_EXCEEDED', resource: 'free_workspaces', used: 2, limit: 2 });

    // Upgrading org-a2 to Pro frees a Free workspace slot -> creating another Free org succeeds
    await quotaService.setWorkspacePlan('u-admin', 'org-a2', { plan: 'pro' });
    await expect(
      betterAuthQuota.checkOrgQuota({
        normalizedPath: '/api/auth/organization/create',
        reqJson: { name: 'Allowed Free Org' },
        session: { userId: 'u-owner', organizationId: 'org-a', user: { id: 'u-owner', email: 'owner@example.test' } },
      }),
    ).resolves.toBeUndefined();
  });

  it('Counterexample 3: keeps Channels unlimited (create 7+, unarchive, Workshop shadow_channel) while enforcing schedules & DST Cron bypass protection', async () => {
    const {
      db,
      channelsService,
      agentProvision,
      schedulesService,
      workshopService,
      workshopBridgeService,
    } = await createHarness('enforce');

    // Channels are completely unlimited on Free: create 7 channels + archive & unarchive cleanly
    const createdChannels: string[] = [];
    for (let i = 1; i <= 7; i += 1) {
      const { channel } = await channelsService.createChannel('u-owner', 'org-a', { name: `unlimited-ch-${i}` });
      createdChannels.push(channel.id);
    }
    await channelsService.archiveChannel(createdChannels[0]!, 'u-owner', null, { archived: true });
    const unarchived = await channelsService.archiveChannel(createdChannels[0]!, 'u-owner', null, { archived: false });
    expect(unarchived.channel.archived).toBe(false);

    // Provision 1 agent and create a Feishu bridge WITHOUT targetChannelId -> shadow_channel succeeds freely!
    const ag1 = await agentProvision.provisionAgent({
      userId: 'u-owner',
      authUserId: 'u-owner',
      sessionOrgId: 'org-a',
      body: { agentId: 'ag_sched_1', name: 'Schedule Agent 1', channelId: createdChannels[0]! },
    });
    const shadowBridge = await workshopService.createInstallation('org-a', 'u-owner', {
      pluginId: 'bub.feishu-bridge',
      name: 'Feishu Shadow Unlimited',
      botId: ag1.body.agent.id,
      config: { connectionMode: 'webhook' },
      transportMode: 'webhook',
    });
    const shadowMsg = await workshopBridgeService.ingestMessage('org-a', 'u-owner', {
      installationId: shadowBridge.installation.id,
      provider: 'feishu',
      externalChatId: 'oc_shadow_unlimited_1',
      externalMessageId: 'om_shadow_unlimited_1',
      senderName: 'Bob',
      content: 'Shadow channel auto-creation works with unlimited channels',
      chatType: 'group',
    });
    expect(shadowMsg.ok).toBe(true);
    expect(shadowMsg.channelId).toBeTruthy();
    expect(await db.prisma.channel.count({ where: { organizationId: 'org-a', archived: false } })).toBe(8);

    // Schedules: Free allows max 2 enabled & minScheduleIntervalSec = 1800
    await expect(
      schedulesService.createSchedule({
        channelId: createdChannels[0]!,
        botId: ag1.body.agent.id,
        prompt: 'Too frequent cron',
        scheduleKind: 'cron',
        cronExpr: '*/10 * * * *',
      }),
    ).rejects.toMatchObject({ status: 402, code: 'WORKSPACE_QUOTA_EXCEEDED', resource: 'schedule_interval_sec', limit: 1800 });

    // DST Cron bypass checks (America/New_York spring-forward 15m & fall-back 10m MUST return 402)
    await expect(
      schedulesService.createSchedule({
        channelId: createdChannels[0]!,
        botId: ag1.body.agent.id,
        prompt: 'Spring DST 15m bypass',
        scheduleKind: 'cron',
        cronExpr: '0,45 1,3 * * *',
        timezone: 'America/New_York',
      }),
    ).rejects.toMatchObject({ status: 402, resource: 'schedule_interval_sec', used: 900, limit: 1800 });

    await expect(
      schedulesService.createSchedule({
        channelId: createdChannels[0]!,
        botId: ag1.body.agent.id,
        prompt: 'Fall-back DST 10m bypass',
        scheduleKind: 'cron',
        cronExpr: '0,50 1 * * *',
        timezone: 'America/New_York',
      }),
    ).rejects.toMatchObject({ status: 402, resource: 'schedule_interval_sec', used: 600, limit: 1800 });

    // Same 0,45 1,3 * * * in non-DST Asia/Shanghai is legitimately 45m (2700s >= 1800s) -> allowed
    const s1 = await schedulesService.createSchedule({
      channelId: createdChannels[0]!,
      botId: ag1.body.agent.id,
      prompt: 'Shanghai 45m',
      scheduleKind: 'cron',
      cronExpr: '0,45 1,3 * * *',
      timezone: 'Asia/Shanghai',
    });
    // `once` schedule counts toward total but does NOT check minScheduleIntervalSec
    const s2 = await schedulesService.createSchedule({
      channelId: createdChannels[0]!,
      botId: ag1.body.agent.id,
      prompt: 'One-shot soon',
      scheduleKind: 'once',
      delaySec: 90,
    });
    expect(s1.enabled).toBe(true);
    expect(s2.enabled).toBe(true);

    // Updating s1 timezone to America/New_York triggers DST check -> 402
    await expect(
      schedulesService.updateSchedule(s1.id, createdChannels[0]!, { timezone: 'America/New_York' }),
    ).rejects.toMatchObject({ status: 402, resource: 'schedule_interval_sec', used: 900, limit: 1800 });

    // 3rd schedule blocked with 402
    await expect(
      schedulesService.createSchedule({
        channelId: createdChannels[0]!,
        botId: ag1.body.agent.id,
        prompt: 'Third schedule',
        scheduleKind: 'interval',
        intervalSec: 3600,
      }),
    ).rejects.toMatchObject({ status: 402, code: 'WORKSPACE_QUOTA_EXCEEDED', resource: 'schedules', used: 2, limit: 2 });

    // Pausing s1 succeeds; creating s3 fills 2/2; re-enabling s1 MUST fail 402
    await schedulesService.updateSchedule(s1.id, createdChannels[0]!, { enabled: false });
    await schedulesService.createSchedule({
      channelId: createdChannels[0]!,
      botId: ag1.body.agent.id,
      prompt: 'Replacement schedule',
      scheduleKind: 'cron',
      cronExpr: '0 * * * *',
      timezone: 'America/New_York',
    });
    await expect(
      schedulesService.updateSchedule(s1.id, createdChannels[0]!, { enabled: true }),
    ).rejects.toMatchObject({ status: 402, code: 'WORKSPACE_QUOTA_EXCEEDED', resource: 'schedules', used: 2, limit: 2 });
  });

  it('Counterexample 4 & 5: blocks oversized/storage-cap uploads with zero artifacts, supports lossless downgrade, isolates tenants, and honors off/shadow modes', async () => {
    const {
      tmpDir,
      db,
      quotaService,
      channelsService,
      agentProvision,
      uploadsService,
      storagePut,
      shadowWarnings,
      setMode,
    } = await createHarness('enforce');

    const { channel: chA } = await channelsService.createChannel('u-owner', 'org-a', { name: 'uploads-room' });

    // Oversized single upload (> 10 MiB on Free) -> 402, zero storage.put, zero DB rows, temp file deleted
    const oversizedTemp = path.join(tmpDir, 'oversized.tmp');
    fs.writeFileSync(oversizedTemp, Buffer.from('placeholder'));
    await expect(
      uploadsService.uploadFile({
        file: {
          originalname: 'too-big.bin',
          mimetype: 'application/octet-stream',
          size: 11 * 1024 * 1024,
          tempPath: oversizedTemp,
        },
        authUserId: 'u-owner',
        viewerUserId: 'u-owner',
        authOrgId: 'org-a',
        turnChannelId: null,
        formChannelId: chA.id,
      }),
    ).rejects.toMatchObject({ status: 402, code: 'WORKSPACE_QUOTA_EXCEEDED', resource: 'upload_bytes' });
    expect(storagePut).not.toHaveBeenCalled();
    expect(fs.existsSync(oversizedTemp)).toBe(false);
    expect(await db.prisma.upload.count({ where: { organizationId: 'org-a' } })).toBe(0);

    // Storage cap check: seed 495 MiB in org-a, then 6 MiB upload -> 402 storage_bytes
    await db.prisma.upload.create({
      data: {
        storedName: 'seed-495mib.bin',
        organizationId: 'org-a',
        size: 495 * 1024 * 1024,
        mimeType: 'application/octet-stream',
      },
    });
    await expect(
      uploadsService.uploadFile({
        file: {
          originalname: 'over-cap.bin',
          mimetype: 'application/octet-stream',
          size: 6 * 1024 * 1024,
          buffer: Buffer.from('small-buf'),
        },
        authUserId: 'u-owner',
        viewerUserId: 'u-owner',
        authOrgId: 'org-a',
        turnChannelId: null,
        formChannelId: chA.id,
      }),
    ).rejects.toMatchObject({ status: 402, code: 'WORKSPACE_QUOTA_EXCEEDED', resource: 'storage_bytes' });
    expect(storagePut).not.toHaveBeenCalled();

    // Cross-tenant isolation: fill org-a to 10/10 members (1 human + 9 agents) -> org-b can add agents freely
    for (let i = 1; i <= 9; i += 1) {
      await agentProvision.provisionAgent({
        userId: 'u-owner',
        authUserId: 'u-owner',
        sessionOrgId: 'org-a',
        body: { agentId: `iso_ag_${i}`, name: `Iso Agent ${i}` },
      });
    }
    await expect(
      agentProvision.provisionAgent({
        userId: 'u-owner',
        authUserId: 'u-owner',
        sessionOrgId: 'org-a',
        body: { agentId: 'iso_ag_10', name: 'Iso Agent 10' },
      }),
    ).rejects.toBeInstanceOf(WorkspaceQuotaException);

    const orgBRes = await agentProvision.provisionAgent({
      userId: 'u-orgb',
      authUserId: 'u-orgb',
      sessionOrgId: 'org-b',
      body: { agentId: 'orgb_ag_1', name: 'Org B Agent 1' },
    });
    expect(orgBRes.body.agent.id).toBe('orgb_ag_1');

    // Lossless expiry downgrade: upgrade org-a to Pro, add 11th & 12th members, then expire plan
    await quotaService.setWorkspacePlan('u-admin', 'org-a', { plan: 'pro' });
    await agentProvision.provisionAgent({
      userId: 'u-owner',
      authUserId: 'u-owner',
      sessionOrgId: 'org-a',
      body: { agentId: 'pro_ag_11', name: 'Pro Agent 11' },
    });
    await agentProvision.provisionAgent({
      userId: 'u-owner',
      authUserId: 'u-owner',
      sessionOrgId: 'org-a',
      body: { agentId: 'pro_ag_12', name: 'Pro Agent 12' },
    });
    await quotaService.setWorkspacePlan('u-admin', 'org-a', {
      plan: 'pro',
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const downgradedSnap = await quotaService.getQuotaSnapshot('org-a');
    expect(downgradedSnap.plan).toBe('free');
    expect(downgradedSnap.status).toBe('expired');
    expect(downgradedSnap.usage.members).toBe(12); // 1 human + 11 agents, zero data deleted!
    await expect(
      agentProvision.provisionAgent({
        userId: 'u-owner',
        authUserId: 'u-owner',
        sessionOrgId: 'org-a',
        body: { agentId: 'after_downgrade_ag', name: 'Blocked Agent' },
      }),
    ).rejects.toMatchObject({ status: 402, resource: 'members', used: 12, limit: 10 });

    // Shadow mode: allows operation and logs structured `workspace_quota_shadow_exceeded`
    setMode('shadow');
    const shadowAg = await agentProvision.provisionAgent({
      userId: 'u-owner',
      authUserId: 'u-owner',
      sessionOrgId: 'org-a',
      body: { agentId: 'shadow_ag_6', name: 'Shadow Agent 6' },
    });
    expect(shadowAg.body.agent.id).toBe('shadow_ag_6');
    expect(
      shadowWarnings.some((w) => w.fields.event === 'workspace_quota_shadow_exceeded' && w.fields.resource === 'members'),
    ).toBe(true);

    // Off mode: allows operation and emits ZERO shadow logs
    const beforeOffCount = shadowWarnings.length;
    setMode('off');
    const offAg = await agentProvision.provisionAgent({
      userId: 'u-owner',
      authUserId: 'u-owner',
      sessionOrgId: 'org-a',
      body: { agentId: 'off_ag_7', name: 'Off Agent 7' },
    });
    expect(offAg.body.agent.id).toBe('off_ag_7');
    expect(shadowWarnings.length).toBe(beforeOffCount);
  });
});
