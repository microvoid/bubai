import { randomUUID } from 'node:crypto';
import type { WorkshopPluginManifest } from '@bubx/bot-adapters/workshop';
import type { ChatPrismaClient } from '@bubai/db';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import { PresenceChangedEvent } from '../../common/events/domain-events.js';
import { EventNames } from '../../common/events/event-names.js';
import { AgentDispatcherService } from '../agents/adapters/agent-dispatcher.service.js';
import { WebhookAgentAdapter } from '../agents/adapters/webhook-agent.adapter.js';
import { WorkspaceQuotaService } from '../quotas/workspace-quota.service.js';

export interface SyncWorkshopRemoteBotInput {
  plugin: WorkshopPluginManifest | null;
  organizationId: string | null;
  actorUserId?: string | null;
  botId: string | null;
  explicitExistingBot?: boolean;
  displayName: string;
  config?: Record<string, unknown>;
  endpointUrl: string | null;
  transportMode: string | null;
  signingSecret?: string;
  enabled: boolean;
}

@Injectable()
export class WorkshopAgentSyncService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    @Optional() private readonly agentDispatcher?: AgentDispatcherService,
    @Optional() private readonly webhookAdapter?: WebhookAgentAdapter,
    @Optional() private readonly events?: EventEmitter2,
    @Optional() private readonly workspaceQuota?: WorkspaceQuotaService,
  ) {}

  private isBridgePlugin(plugin: WorkshopPluginManifest | null): boolean {
    if (!plugin) return false;
    return plugin.category === 'im-bridge' || Boolean(plugin.spec?.bridgePlatform);
  }

  /**
   * Returns true iff `syncRemoteBot` will create a new active AgentProfile or reactivate
   * an archived AgentProfile. Binding an existing active profile or a bridge plugin with
   * an existing profile returns false (IM bridges themselves are unlimited).
   */
  async willActivateAgentProfile(
    input: Pick<SyncWorkshopRemoteBotInput, 'plugin' | 'botId' | 'explicitExistingBot' | 'enabled'>,
  ): Promise<boolean> {
    const { plugin, botId, explicitExistingBot, enabled } = input;
    if (!enabled || !botId || !plugin || plugin.kind !== 'remote-bot') return false;
    const isBridge = this.isBridgePlugin(plugin);
    if (isBridge && explicitExistingBot) return false;

    const existingProfile = await this.prisma.agentProfile?.findUnique?.({
      where: { agentId: botId },
      select: { archived: true },
    });
    if (isBridge && existingProfile) return false;
    if (existingProfile && !existingProfile.archived) return false;
    return true;
  }

  async assertCanSyncRemoteBot(
    input: Pick<
      SyncWorkshopRemoteBotInput,
      'plugin' | 'organizationId' | 'botId' | 'explicitExistingBot' | 'enabled'
    >,
    quotaOverride?: WorkspaceQuotaService,
  ): Promise<void> {
    const quota = quotaOverride ?? this.workspaceQuota;
    if (!quota || !input.organizationId) return;
    if (await this.willActivateAgentProfile(input)) {
      await quota.assertCanAddMember(input.organizationId, {
        includePendingInvitations: true,
      });
    }
  }

  async syncRemoteBot(input: SyncWorkshopRemoteBotInput): Promise<void> {
    const { plugin, organizationId, actorUserId, botId, displayName } = input;
    if (!botId || !plugin || plugin.kind !== 'remote-bot') return;
    if (this.isBridgePlugin(plugin) && input.explicitExistingBot) return;

    const existingProfile = await this.prisma.agentProfile?.findUnique?.({
      where: { agentId: botId },
    });
    if (this.isBridgePlugin(plugin) && existingProfile) return;

    const creator =
      actorUserId && this.prisma.user?.findUnique
        ? await this.prisma.user.findUnique({ where: { id: actorUserId }, select: { id: true } })
        : null;
    const validCreatorId = creator?.id ?? null;
    const botEmail = `${botId.replace(/[^a-zA-Z0-9._-]+/g, '_').toLowerCase()}@bot.bubai.local`;
    const now = new Date();

    if (this.prisma.user?.upsert) {
      await this.prisma.user.upsert({
        where: { id: botId },
        create: {
          id: botId,
          name: displayName,
          email: botEmail,
          emailVerified: true,
          kind: 'BOT',
          botCreatedByUserId: validCreatorId,
          createdAt: now,
          updatedAt: now,
        },
        update: {
          name: displayName,
          updatedAt: now,
        },
      });
    }

    if (organizationId && this.prisma.member?.findFirst && this.prisma.member?.create) {
      const existingMember = await this.prisma.member.findFirst({
        where: { organizationId, userId: botId },
        select: { id: true },
      });
      if (!existingMember) {
        try {
          await this.prisma.member.create({
            data: {
              id: randomUUID(),
              organizationId,
              userId: botId,
              role: 'member',
              createdAt: now,
            },
          });
        } catch {
          // Ignore duplicate race or missing organization row in isolated mocks
        }
      }
    }

    const rawDesc =
      typeof input.config?.description === 'string' && input.config.description.trim()
        ? input.config.description.trim()
        : plugin.tagline || plugin.description || '';
    const description = rawDesc ? rawDesc.slice(0, 280) : null;
    const isWebhook = input.transportMode === 'webhook' && Boolean(input.endpointUrl);
    const activeWebhookUrl = input.enabled && isWebhook ? input.endpointUrl : null;
    const adapterType = isWebhook ? 'webhook' : 'gateway';
    const webhookSecret = input.signingSecret ?? existingProfile?.webhookSecret ?? null;
    const capabilities = ['progress_steps', 'async_push'];
    const archived = !input.enabled;

    if (this.agentDispatcher) {
      await this.agentDispatcher.upsertAgents([
        {
          agentId: botId,
          organizationId,
          ownerUserId: existingProfile?.ownerUserId ?? validCreatorId ?? actorUserId ?? null,
          adapterType,
          externalId: botId,
          defaultName: displayName,
          displayName,
          description,
          capabilities,
          webhookUrl: activeWebhookUrl,
          webhookSecret,
          touchLastSeen: Boolean(activeWebhookUrl),
        },
      ]);
      if (existingProfile?.archived !== archived && this.prisma.agentProfile?.updateMany) {
        await this.prisma.agentProfile.updateMany({
          where: { agentId: botId },
          data: { archived, updatedAt: now },
        });
      }
    } else if (this.prisma.agentProfile?.upsert) {
      await this.prisma.agentProfile.upsert({
        where: { agentId: botId },
        create: {
          agentId: botId,
          organizationId,
          ownerUserId: validCreatorId ?? actorUserId ?? null,
          adapterType,
          externalId: botId,
          defaultName: displayName,
          displayName,
          description,
          capabilities,
          webhookUrl: activeWebhookUrl,
          webhookSecret,
          archived,
          lastSeenAt: activeWebhookUrl ? now : null,
          createdAt: now,
          updatedAt: now,
        },
        update: {
          adapterType,
          defaultName: displayName,
          displayName,
          description,
          webhookUrl: activeWebhookUrl,
          ...(input.signingSecret !== undefined ? { webhookSecret } : {}),
          archived,
          updatedAt: now,
        },
      });
    }

    const webhook = this.webhookAdapter ?? this.agentDispatcher?.webhook;
    if (activeWebhookUrl && !archived) {
      webhook?.registerWebhookAgent(botId, activeWebhookUrl, capabilities);
    } else {
      webhook?.unregisterWebhookAgent(botId);
    }

    this.events?.emit(EventNames.PresenceChanged, new PresenceChangedEvent(organizationId));
  }

  async syncRotatedSecret(
    organizationId: string | null,
    plugin: WorkshopPluginManifest | null,
    botId: string | null,
    signingSecret: string,
  ): Promise<void> {
    if (!botId || !plugin || plugin.kind !== 'remote-bot' || this.isBridgePlugin(plugin)) return;
    await this.prisma.agentProfile?.updateMany?.({
      where: { agentId: botId },
      data: { webhookSecret: signingSecret, updatedAt: new Date() },
    });
    this.events?.emit(EventNames.PresenceChanged, new PresenceChangedEvent(organizationId));
  }

  async teardownRemoteBot(
    organizationId: string | null,
    plugin: WorkshopPluginManifest | null,
    botId: string | null,
  ): Promise<void> {
    if (!botId || !plugin || plugin.kind !== 'remote-bot' || this.isBridgePlugin(plugin)) return;
    const otherActive = await this.prisma.workshopInstallation?.count?.({
      where: { botId, enabled: true },
    });
    if (otherActive && otherActive > 0) return;

    if (botId.startsWith('workshop-') && this.prisma.agentProfile?.updateMany) {
      await this.prisma.agentProfile.updateMany({
        where: { agentId: botId },
        data: { archived: true, webhookUrl: null, updatedAt: new Date() },
      });
    }
    (this.webhookAdapter ?? this.agentDispatcher?.webhook)?.unregisterWebhookAgent(botId);
    this.events?.emit(EventNames.PresenceChanged, new PresenceChangedEvent(organizationId));
  }
}
