import { EventEmitter2 } from '@nestjs/event-emitter';
import { describe, expect, it, vi } from 'vitest';
import { WebhookAgentAdapter } from '../agents/adapters/webhook-agent.adapter.js';
import { ImBridgeDispatcherService } from './im-bridge-dispatcher.service.js';
import { FeishuBridgeAdapter } from './feishu-bridge.adapter.js';
import { SafeOutboundHttpService } from './safe-http.service.js';
import { SecretVaultService } from './secret-vault.service.js';
import { WorkshopAgentSyncService } from './workshop-agent-sync.service.js';
import { WorkshopCatalogService } from './workshop-catalog.service.js';
import { WorkshopService } from './workshop.service.js';

describe('WorkshopService remote-bot User & AgentProfile registration', () => {
  it('provisions BOT User, org Member, AgentProfile, and WebhookAgentAdapter presence for remote-bot', async () => {
    const users = new Map<string, Record<string, unknown>>([
      ['u-creator', { id: 'u-creator', kind: 'HUMAN' }],
    ]);
    const members: Array<Record<string, unknown>> = [];
    const profiles = new Map<string, Record<string, unknown>>();
    const installations = new Map<string, Record<string, unknown>>();

    const prisma = {
      workshopPlugin: { findMany: vi.fn(async () => []), findFirst: vi.fn(async () => null) },
      workshopInstallation: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          const row = {
            id: '99999999-9999-4999-8999-999999999999',
            consecutiveFailures: 0,
            lastError: null,
            lastTestedAt: null,
            createdAt: new Date(),
            updatedAt: new Date(),
            ...data,
          };
          installations.set(row.id, row);
          return row;
        }),
        findFirst: vi.fn(async ({ where }: { where: { id: string } }) => installations.get(where.id) ?? null),
        update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const next = { ...installations.get(where.id), ...data };
          installations.set(where.id, next);
          return next;
        }),
        delete: vi.fn(async ({ where }: { where: { id: string } }) => {
          installations.delete(where.id);
        }),
        count: vi.fn(async () => 0),
      },
      workshopDeliveryLog: { count: vi.fn(async () => 0) },
      user: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => users.get(where.id) ?? null),
        upsert: vi.fn(
          async ({
            where,
            create,
            update,
          }: {
            where: { id: string };
            create: Record<string, unknown>;
            update: Record<string, unknown>;
          }) => {
            const next = users.has(where.id) ? { ...users.get(where.id), ...update } : create;
            users.set(where.id, next);
            return next;
          },
        ),
      },
      member: {
        findFirst: vi.fn(
          async ({ where }: { where: { organizationId: string; userId: string } }) =>
            members.find(
              (m) => m.organizationId === where.organizationId && m.userId === where.userId,
            ) ?? null,
        ),
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          members.push(data);
          return data;
        }),
      },
      agentProfile: {
        findUnique: vi.fn(
          async ({ where }: { where: { agentId: string } }) => profiles.get(where.agentId) ?? null,
        ),
        upsert: vi.fn(
          async ({
            where,
            create,
            update,
          }: {
            where: { agentId: string };
            create: Record<string, unknown>;
            update: Record<string, unknown>;
          }) => {
            const next = profiles.has(where.agentId)
              ? { ...profiles.get(where.agentId), ...update }
              : create;
            profiles.set(where.agentId, next);
            return next;
          },
        ),
        updateMany: vi.fn(
          async ({ where, data }: { where: { agentId: string }; data: Record<string, unknown> }) => {
            const cur = profiles.get(where.agentId);
            if (cur) profiles.set(where.agentId, { ...cur, ...data });
            return { count: cur ? 1 : 0 };
          },
        ),
      },
    };

    const config = {
      workshopVaultMasterKey: 'workshop-test-master-key-32-chars!!',
      workshopVaultKeyVersion: 1,
      workshopAllowPrivateWebhooks: true,
      allowLocalWebhooks: true,
    };
    const vault = new SecretVaultService(prisma as never, config as never);
    vi.spyOn(vault, 'putSecret').mockResolvedValue({} as never);
    vi.spyOn(vault, 'listMaskedSecrets').mockResolvedValue([]);
    vi.spyOn(vault, 'rotateSigningSecret').mockResolvedValue({
      plaintext: 'whsec_rotated_secret_999',
      summary: { secretKey: 'signingSecret', maskedValue: '****_999', rotatedAt: new Date() },
    } as never);

    const safeHttp = new SafeOutboundHttpService(config as never);
    const catalog = new WorkshopCatalogService(prisma as never);
    const webhookAdapter = new WebhookAgentAdapter(config as never);
    const agentSync = new WorkshopAgentSyncService(
      prisma as never,
      undefined,
      webhookAdapter,
      new EventEmitter2(),
    );
    const imBridge = new ImBridgeDispatcherService(
      prisma as never,
      {} as never,
      new FeishuBridgeAdapter(vault),
    );
    const service = new WorkshopService(
      prisma as never,
      catalog,
      vault,
      safeHttp,
      {} as never,
      imBridge,
      agentSync,
    );

    const created = await service.createInstallation('org-1', 'u-creator', {
      pluginId: 'bub.remote-cf-worker',
      name: 'My Worker Bot',
      endpointUrl: 'http://127.0.0.1:8788/bub/webhook',
      config: { description: 'Serverless bot' },
    } as never);

    const botId = created.installation.botId!;
    expect(botId).toMatch(/^workshop-bub-remote-cf-worker-/);
    expect(users.get(botId)).toMatchObject({
      id: botId,
      name: 'My Worker Bot',
      kind: 'BOT',
      botCreatedByUserId: 'u-creator',
    });
    expect(members).toContainEqual(
      expect.objectContaining({ organizationId: 'org-1', userId: botId, role: 'member' }),
    );
    expect(profiles.get(botId)).toMatchObject({
      agentId: botId,
      organizationId: 'org-1',
      adapterType: 'webhook',
      webhookUrl: 'http://127.0.0.1:8788/bub/webhook',
      webhookSecret: created.issuedCredentials.signingSecret,
      archived: false,
    });
    expect(webhookAdapter.isAgentOnline(botId)).toBe(true);

    // Secret rotation keeps AgentProfile.webhookSecret in sync
    await service.rotateSecret('org-1', created.installation.id);
    expect(profiles.get(botId)?.webhookSecret).toBe('whsec_rotated_secret_999');

    // Disabling installation clears online webhook presence
    await service.updateInstallation('org-1', created.installation.id, { enabled: false });
    expect(webhookAdapter.isAgentOnline(botId)).toBe(false);

    // Re-enable then delete installation -> archives auto-provisioned bot & unregisters presence
    await service.updateInstallation('org-1', created.installation.id, { enabled: true });
    expect(webhookAdapter.isAgentOnline(botId)).toBe(true);
    await service.deleteInstallation('org-1', created.installation.id);
    expect(webhookAdapter.isAgentOnline(botId)).toBe(false);
    expect(profiles.get(botId)?.archived).toBe(true);

    // IM bridge binding to an existing local bot does NOT overwrite existing bot profile
    profiles.set('existing-local-bot', {
      agentId: 'existing-local-bot',
      organizationId: 'org-1',
      adapterType: 'gateway',
      webhookUrl: null,
    });
    await service.createInstallation('org-1', 'u-creator', {
      pluginId: 'bub.feishu-bridge',
      name: 'Feishu Bridge',
      botId: 'existing-local-bot',
      config: { appId: 'cli_123', appSecret: 'sec_123' },
    } as never);
    expect(profiles.get('existing-local-bot')).toMatchObject({
      agentId: 'existing-local-bot',
      adapterType: 'gateway',
      webhookUrl: null,
    });
  });
});
