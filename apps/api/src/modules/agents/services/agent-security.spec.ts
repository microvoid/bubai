import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { describe, expect, it, vi } from 'vitest';
import type { ChatPrismaClient } from '@bubai/db';
import type { WorkspaceAccessPolicy } from '../../../auth/workspace-access.policy.js';
import type { AppConfigService } from '../../../config/app-config.service.js';
import { BotRegisterAgentsSchema } from '../../bot-api/dto/bot-api.dto.js';
import { BotControlService } from '../../bot-api/services/bot-control.service.js';
import { ChannelsService } from '../../channels/services/channels.service.js';
import { UploadsController } from '../../uploads/uploads.controller.js';
import { AgentDispatcherService } from '../adapters/agent-dispatcher.service.js';
import { WebhookAgentAdapter } from '../adapters/webhook-agent.adapter.js';
import { AgentRuntimePolicy } from '../policies/agent-runtime.policy.js';
import { AgentProvisionService } from './agent-provision.service.js';
import { AgentSchedulesService } from './agent-schedules.service.js';
import { AgentsService } from './agents.service.js';

describe('Agent & Workspace Service-Layer Defense in Depth', () => {
  it('AgentDispatcherService.listAgents returns [] without findMany when authRequired && !organizationId', async () => {
    const findMany = vi.fn(async () => [{ agentId: 'should-not-leak' }]);
    const dispatcher = new AgentDispatcherService(
      { agentProfile: { findMany } } as never,
      { getAgentPresence: () => null } as never,
      { getAgentPresence: () => null } as never,
      new WebhookAgentAdapter({ allowLocalWebhooks: false } as never),
      { authRequired: true } as AppConfigService,
    );

    expect(await dispatcher.listAgents(null)).toEqual([]);
    expect(await dispatcher.listAgents(undefined)).toEqual([]);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('AgentSchedulesService.listAgentSchedules returns [] without orgId when authRequired and filters unreadable private channels', async () => {
    const now = new Date();
    const prisma = {
      agentSchedule: {
        findMany: vi.fn(async () => [
          {
            id: 's-pub', organizationId: 'org-1', channelId: 'ch-pub', threadId: null,
            botId: 'bot-1', createdByUserId: 'u-1', title: 'Public', prompt: 'hi',
            scheduleKind: 'interval', intervalSec: 600, cronExpr: null, timezone: 'UTC',
            runAt: null, expiresAt: null, silent: false, enabled: true, nextRunAt: now,
            lastRunAt: null, lastRunStatus: null, lastTurnId: null, consecutiveFailures: 0,
            runCount: 0, maxRuns: null, createdAt: now, updatedAt: now,
          },
          {
            id: 's-priv', organizationId: 'org-1', channelId: 'ch-priv', threadId: null,
            botId: 'bot-1', createdByUserId: 'u-1', title: 'Private', prompt: 'secret',
            scheduleKind: 'interval', intervalSec: 600, cronExpr: null, timezone: 'UTC',
            runAt: null, expiresAt: null, silent: false, enabled: true, nextRunAt: now,
            lastRunAt: null, lastRunStatus: null, lastTurnId: null, consecutiveFailures: 0,
            runCount: 0, maxRuns: null, createdAt: now, updatedAt: now,
          },
        ]),
      },
      channel: {
        findMany: vi.fn(async () => [
          { id: 'ch-pub', organizationId: 'org-1', kind: 'channel', visibility: 'public' },
          { id: 'ch-priv', organizationId: 'org-1', kind: 'channel', visibility: 'private' },
        ]),
      },
    };
    const service = new AgentSchedulesService(
      prisma as unknown as ChatPrismaClient,
      { authRequired: true, scheduleMinIntervalSec: 60, defaultScheduleTimeZone: 'UTC' } as AppConfigService,
      {
        channelBelongsToOrg: vi.fn(() => true),
        canReadChannel: vi.fn(async (ch: { id: string }) => ch.id === 'ch-pub'),
      } as never,
      {} as never,
      {} as never,
    );

    expect(await service.listAgentSchedules('bot-1', null, 'u-guest')).toEqual([]);
    const visible = await service.listAgentSchedules('bot-1', 'org-1', 'u-guest');
    expect(visible.map((s) => s.id)).toEqual(['s-pub']);
  });

  it('AgentsService.updateAgent checks hasWorkspaceAccess and blocks regular members from managing unowned agents', async () => {
    const prisma = {
      agentProfile: {
        findUnique: vi.fn(async () => ({
          agentId: 'bot-unowned',
          organizationId: 'org-1',
          ownerUserId: null,
        })),
      },
      user: { findUnique: vi.fn(async () => ({ role: 'user' })) },
      member: { findFirst: vi.fn(async () => null) },
      $queryRaw: vi.fn(),
    };
    const config = { authRequired: true } as AppConfigService;
    const runtimePolicy = new AgentRuntimePolicy(prisma as never, config);
    const hasWorkspaceAccess = vi.fn(async () => false);

    const service = new AgentsService(
      prisma as never,
      {} as never,
      { hasWorkspaceAccess, isOrgMember: vi.fn(async () => true) } as unknown as WorkspaceAccessPolicy,
      {} as never,
      {} as never,
      {} as never,
      { webhook: new WebhookAgentAdapter({ allowLocalWebhooks: false } as never) } as never,
      {} as never,
      {} as never,
      new EventEmitter2(),
      runtimePolicy,
      config,
    );

    await expect(
      service.updateAgent('bot-unowned', 'u-outsider', 'u-outsider', 'org-1', { displayName: 'Hack' }),
    ).rejects.toThrow(ForbiddenException);

    hasWorkspaceAccess.mockResolvedValueOnce(true);
    await expect(
      service.updateAgent('bot-unowned', 'u-member', 'u-member', 'org-1', { displayName: 'Hijack' }),
    ).rejects.toThrow(ForbiddenException);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('AgentProvisionService blocks cross-org agentId reuse and unowned agent takeover by non-admins', async () => {
    const makeProvisionService = (existingRow: Record<string, unknown>, isOrgAdmin = false) => {
      const prisma = {
        user: { findUnique: vi.fn(async () => ({ role: 'user' })) },
        member: {
          findFirst: vi.fn(async () => (isOrgAdmin ? { id: 'm-1' } : null)),
          findMany: vi.fn(async () => []),
        },
        agentProfile: {
          findMany: vi.fn(async () => [existingRow]),
        },
      };
      const config = { authRequired: true } as AppConfigService;
      const runtimePolicy = new AgentRuntimePolicy(prisma as never, config);
      const dispatcher = { upsertAgents: vi.fn() };
      const service = new AgentProvisionService(
        prisma as never,
        {} as never,
        { isOrgMember: vi.fn(async () => true) } as unknown as WorkspaceAccessPolicy,
        {} as never,
        {} as never,
        dispatcher as never,
        new WebhookAgentAdapter({ allowLocalWebhooks: false } as never),
        {} as never,
        new EventEmitter2(),
        runtimePolicy,
        config,
      );
      return { service, dispatcher };
    };

    const crossOrg = makeProvisionService({
      agentId: 'bot-victim',
      organizationId: 'org-other',
      ownerUserId: 'u-other',
    });
    await expect(
      crossOrg.service.provisionAgent({
        userId: 'u-attacker',
        authUserId: 'u-attacker',
        sessionOrgId: 'org-1',
        body: { name: 'Stolen', agentId: 'bot-victim', issueKey: true } as never,
      }),
    ).rejects.toThrow('different workspace');
    expect(crossOrg.dispatcher.upsertAgents).not.toHaveBeenCalled();

    const unowned = makeProvisionService(
      { agentId: 'bot-shared', organizationId: 'org-1', ownerUserId: null },
      false,
    );
    await expect(
      unowned.service.provisionAgent({
        userId: 'u-member',
        authUserId: 'u-member',
        sessionOrgId: 'org-1',
        body: { name: 'Takeover', agentId: 'bot-shared', issueKey: true } as never,
      }),
    ).rejects.toThrow(ForbiddenException);
    expect(unowned.dispatcher.upsertAgents).not.toHaveBeenCalled();
  });

  it('BotRegisterAgentsSchema strictly whitelists fields and BotControlService blocks bot-key escalation & SSRF webhooks', async () => {
    expect(
      BotRegisterAgentsSchema.safeParse({
        agentId: 'bot-1',
        evilInjectedField: true,
      }).success,
    ).toBe(false);

    expect(
      BotRegisterAgentsSchema.safeParse({
        agentId: 'bot-1',
        defaultName: 'Safe Bot',
        webhookUrl: 'https://hooks.example.com/bot',
      }).success,
    ).toBe(true);

    const upsertAgents = vi.fn();
    const control = new BotControlService(
      {} as never,
      {} as never,
      {
        upsertAgents,
        webhook: new WebhookAgentAdapter({ allowLocalWebhooks: false } as never),
      } as never,
      {} as never,
      {} as never,
      new EventEmitter2(),
    );

    await expect(
      control.registerAgents(
        { ok: true, method: 'bot-key', botUserId: 'bot-1' },
        { agentId: 'bot-1', organizationId: 'org-victim' },
      ),
    ).rejects.toThrow(ForbiddenException);

    await expect(
      control.registerAgents(
        { ok: true, method: 'bot-key', botUserId: 'bot-1' },
        { agentId: 'bot-1', ownerUserId: 'u-victim' },
      ),
    ).rejects.toThrow(ForbiddenException);

    await expect(
      control.registerAgents(
        { ok: true, method: 'bot-key', botUserId: 'bot-1' },
        { agentId: 'bot-2' },
      ),
    ).rejects.toThrow(ForbiddenException);

    await expect(
      control.registerAgents(
        { ok: true, method: 'bot-key', botUserId: 'bot-1' },
        { agentId: 'bot-1', webhookUrl: 'http://169.254.169.254/latest/meta-data/' },
      ),
    ).rejects.toThrow(BadRequestException);

    expect(upsertAgents).not.toHaveBeenCalled();
  });

  it('ChannelsService.createChannel checks workspaceAccess for public channels as well as private channels', async () => {
    const service = new ChannelsService(
      {} as never,
      {} as never,
      {} as never,
      { hasWorkspaceAccess: vi.fn(async () => false) } as unknown as WorkspaceAccessPolicy,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      new EventEmitter2(),
    );

    await expect(
      service.createChannel('u-no-org', null, { name: 'general', visibility: 'public' } as never),
    ).rejects.toThrow(ForbiddenException);
  });

  it('UploadsController unlinks diskStorage temp file in finally even when uploadFile fails', async () => {
    const tempFile = path.join(os.tmpdir(), `bubai-test-cleanup-${Date.now()}.bin`);
    await fsp.writeFile(tempFile, Buffer.from('hello'));

    const controller = new UploadsController({
      uploadFile: vi.fn(async () => {
        throw new ForbiddenException('Forbidden');
      }),
    } as never);

    await expect(
      controller.upload(
        { originalname: 'a.bin', mimetype: 'application/octet-stream', size: 5, path: tempFile },
        'u-1',
        'u-1',
        null,
        null,
        {},
      ),
    ).rejects.toThrow(ForbiddenException);

    expect(fs.existsSync(tempFile)).toBe(false);
  });

  it('Dockerfiles enforce non-root USER node and docker-compose binds loopback 127.0.0.1', async () => {
    const rootDir = path.resolve(import.meta.dirname, '../../../../../..');
    const bubaiDockerfile = await fsp.readFile(
      path.join(rootDir, 'apps/deploy-docker/bubai/Dockerfile'),
      'utf8',
    );
    const telemetryDockerfile = await fsp.readFile(
      path.join(rootDir, 'apps/deploy-docker/telemetry/Dockerfile'),
      'utf8',
    );
    const compose = await fsp.readFile(
      path.join(rootDir, 'apps/deploy-docker/bubai/docker-compose.yml'),
      'utf8',
    );

    expect(bubaiDockerfile).toMatch(/USER node\s+CMD/);
    expect(telemetryDockerfile).toMatch(/USER node\s+CMD/);
    expect(compose).toContain('127.0.0.1:${HOST_PORT:-4000}:${PORT:-4000}');
  });
});
