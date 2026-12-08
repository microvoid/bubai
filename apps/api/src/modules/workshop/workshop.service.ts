import { randomUUID } from 'node:crypto';
import type { ChatPrismaClient } from '@bubai/db';
import { BadRequestException, Inject, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import { FeishuProtocol } from './feishu-protocol.policy.js';
import { FeishuWsManagerService } from './feishu-ws-manager.service.js';
import { ImBridgeDispatcherService } from './im-bridge-dispatcher.service.js';
import { SafeOutboundHttpService } from './safe-http.service.js';
import { SecretVaultService } from './secret-vault.service.js';
import { WebhookDispatcherService } from './webhook-dispatcher.service.js';
import { WorkshopAgentSyncService } from './workshop-agent-sync.service.js';
import { WorkshopCatalogService } from './workshop-catalog.service.js';
import type {
  CreateWorkshopInstallationDto, ImportWorkshopPluginDto, UpdateWorkshopInstallationDto,
} from './workshop.dto.js';

function safeJsonParse<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

@Injectable()
export class WorkshopService {
  private readonly agentSync: WorkshopAgentSyncService;

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly catalog: WorkshopCatalogService,
    private readonly vault: SecretVaultService,
    private readonly safeHttp: SafeOutboundHttpService,
    private readonly dispatcher: WebhookDispatcherService,
    private readonly imBridge: ImBridgeDispatcherService,
    @Optional() agentSync?: WorkshopAgentSyncService,
    @Optional() private readonly feishuWs?: FeishuWsManagerService,
  ) {
    this.agentSync = agentSync ?? new WorkshopAgentSyncService(prisma);
  }

  private partitionSecrets(
    config: Record<string, unknown> | undefined,
    secrets: Record<string, string> | undefined,
    secretFields: readonly string[] | undefined,
  ) {
    const secretSet = new Set(secretFields ?? []);
    const cleanConfig: Record<string, unknown> = {};
    const extractedSecrets: Record<string, string> = { ...(secrets ?? {}) };
    for (const [key, value] of Object.entries(config ?? {})) {
      if (secretSet.has(key)) {
        if (typeof value === 'string' && value.trim()) extractedSecrets[key] = value.trim();
      } else {
        cleanConfig[key] = value;
      }
    }
    return { cleanConfig, extractedSecrets };
  }

  private async requireInstallation(organizationId: string | null, installationId: string) {
    const existing = await this.prisma.workshopInstallation.findFirst({
      where: { id: installationId, organizationId: organizationId ?? null },
    });
    if (!existing) throw new NotFoundException('Workshop installation not found');
    return existing;
  }

  private async persistSecrets(
    organizationId: string | null,
    installationId: string,
    secrets: Record<string, string>,
  ) {
    for (const [secretKey, plaintext] of Object.entries(secrets)) {
      if (plaintext.trim()) {
        await this.vault.putSecret({ organizationId, installationId, secretKey, plaintext: plaintext.trim() });
      }
    }
  }

  listCatalog(organizationId: string | null) {
    return this.catalog.listCatalog(organizationId);
  }

  resolvePlugin(organizationId: string | null, pluginId: string) {
    return this.catalog.resolvePlugin(organizationId, pluginId);
  }

  importPlugin(organizationId: string | null, userId: string, dto: ImportWorkshopPluginDto) {
    return this.catalog.importPlugin(organizationId, userId, dto);
  }

  private async formatInstallation(
    row: NonNullable<Awaited<ReturnType<ChatPrismaClient['workshopInstallation']['findUnique']>>>,
  ) {
    const [secrets, deliveryCount] = await Promise.all([
      this.vault.listMaskedSecrets(row.id),
      this.prisma.workshopDeliveryLog.count({ where: { installationId: row.id } }),
    ]);
    return {
      id: row.id, pluginId: row.pluginId, version: row.version, kind: row.kind,
      name: row.name, enabled: row.enabled,
      config: safeJsonParse<Record<string, unknown>>(row.configJson, {}),
      botId: row.botId, endpointUrl: row.endpointUrl, transportMode: row.transportMode,
      status: row.status, consecutiveFailures: row.consecutiveFailures,
      lastError: row.lastError, lastTestedAt: row.lastTestedAt,
      deliveryCount, createdAt: row.createdAt, updatedAt: row.updatedAt, secrets,
      runtimeConnection: this.feishuWs?.getConnectionStatus(row.id) ?? null,
    };
  }

  async listInstallations(organizationId: string | null) {
    const rows = await this.prisma.workshopInstallation.findMany({
      where: organizationId ? { organizationId } : { organizationId: null },
      orderBy: { createdAt: 'desc' },
    });
    return { installations: await Promise.all(rows.map((row) => this.formatInstallation(row))) };
  }

  async createInstallation(
    organizationId: string | null,
    userId: string,
    dto: CreateWorkshopInstallationDto,
  ) {
    const plugin = await this.resolvePlugin(organizationId, dto.pluginId);
    if (!plugin) {
      throw new NotFoundException(`Workshop plugin "${dto.pluginId}" not found`);
    }

    const endpointUrl =
      dto.endpointUrl ||
      (typeof dto.config?.endpointUrl === 'string' && dto.config.endpointUrl.trim()
        ? dto.config.endpointUrl.trim()
        : null);

    if (endpointUrl) {
      const urlCheck = await this.safeHttp.validateUrl(endpointUrl);
      if (!urlCheck.ok) throw new BadRequestException(urlCheck.reason);
    }

    const displayName =
      dto.name?.trim() ||
      (typeof dto.config?.displayName === 'string' && dto.config.displayName.trim()
        ? dto.config.displayName.trim()
        : plugin.name);

    const { cleanConfig, extractedSecrets } = this.partitionSecrets(dto.config, dto.secrets, plugin.secretFields);

    const transportMode =
      plugin.id === 'bub.feishu-bridge'
        ? FeishuProtocol.resolveConnectionMode(cleanConfig, dto.transportMode) === 'long_connection'
          ? 'feishu_ws'
          : 'webhook'
        : dto.transportMode ||
          (plugin.kind === 'bot-template'
            ? 'cli'
            : typeof dto.config?.transport === 'string' && dto.config.transport === 'gateway_ws'
              ? 'gateway_ws'
              : 'webhook');

    const explicitExistingBot = Boolean(
      dto.botId || (typeof dto.config?.botId === 'string' && dto.config.botId.trim()),
    );
    const botId =
      dto.botId ||
      (typeof dto.config?.botId === 'string' && dto.config.botId.trim()
        ? dto.config.botId.trim()
        : `workshop-${plugin.id.replace(/[^a-z0-9]/gi, '-')}-${randomUUID().slice(0, 8)}`);
    if (explicitExistingBot) {
      await this.assertBotBelongsToOrg(organizationId, botId);
    }

    const row = await this.prisma.workshopInstallation.create({
      data: {
        organizationId, pluginId: plugin.id, version: plugin.version, kind: plugin.kind,
        name: displayName, enabled: true, configJson: JSON.stringify(cleanConfig),
        botId, endpointUrl, transportMode, status: 'active', createdBy: userId,
      },
    });

    let issuedSigningSecret: string | undefined;
    if (plugin.kind === 'remote-bot' && !extractedSecrets.signingSecret) {
      issuedSigningSecret = this.vault.generateSigningSecret();
      extractedSecrets.signingSecret = issuedSigningSecret;
    }

    await this.persistSecrets(organizationId, row.id, extractedSecrets);
    await this.agentSync.syncRemoteBot({
      plugin, organizationId, actorUserId: userId, botId, explicitExistingBot, displayName,
      config: cleanConfig, endpointUrl, transportMode, signingSecret: extractedSecrets.signingSecret, enabled: true,
    });
    if (plugin.id === 'bub.feishu-bridge') void this.feishuWs?.syncInstallation(row.id);

    return {
      installation: await this.formatInstallation(row),
      issuedCredentials: issuedSigningSecret
        ? { signingSecret: issuedSigningSecret, inboundWebhookPath: `/api/workshop/webhooks/${row.id}` }
        : {
            inboundWebhookPath: `/api/workshop/webhooks/${row.id}`,
            applyCommand: plugin.kind === 'bot-template' ? `bub workshop apply ${row.id}` : undefined,
          },
    };
  }

  async updateInstallation(
    organizationId: string | null,
    installationId: string,
    dto: UpdateWorkshopInstallationDto,
  ) {
    const existing = await this.requireInstallation(organizationId, installationId);
    if (typeof dto.endpointUrl === 'string' && dto.endpointUrl.trim()) {
      const urlCheck = await this.safeHttp.validateUrl(dto.endpointUrl.trim());
      if (!urlCheck.ok) throw new BadRequestException(urlCheck.reason);
    }

    const plugin = await this.resolvePlugin(organizationId, existing.pluginId);
    const { cleanConfig, extractedSecrets } = this.partitionSecrets(dto.config, dto.secrets, plugin?.secretFields);
    const nextConfigJson = dto.config ? JSON.stringify(cleanConfig) : existing.configJson;
    const nextBotId =
      dto.config && typeof cleanConfig.botId === 'string' && cleanConfig.botId.trim()
        ? cleanConfig.botId.trim()
        : existing.botId;
    if (nextBotId && nextBotId !== existing.botId) await this.assertBotBelongsToOrg(organizationId, nextBotId);

    const nextTransportMode =
      existing.pluginId === 'bub.feishu-bridge'
        ? FeishuProtocol.resolveConnectionMode(
            FeishuProtocol.parseConfig(nextConfigJson),
            dto.transportMode ?? existing.transportMode,
          ) === 'long_connection'
          ? 'feishu_ws'
          : 'webhook'
        : dto.transportMode ?? existing.transportMode;

    const updated = await this.prisma.workshopInstallation.update({
      where: { id: existing.id },
      data: {
        name: dto.name?.trim() || existing.name,
        enabled: dto.enabled ?? existing.enabled,
        configJson: nextConfigJson,
        botId: nextBotId,
        endpointUrl: dto.endpointUrl !== undefined ? dto.endpointUrl : existing.endpointUrl,
        transportMode: nextTransportMode,
        updatedAt: new Date(),
      },
    });

    await this.persistSecrets(organizationId, existing.id, extractedSecrets);
    await this.agentSync.syncRemoteBot({
      plugin, organizationId, actorUserId: existing.createdBy, botId: updated.botId,
      explicitExistingBot: Boolean(dto.config && typeof cleanConfig.botId === 'string' && cleanConfig.botId.trim()),
      displayName: updated.name, config: safeJsonParse<Record<string, unknown>>(updated.configJson, {}),
      endpointUrl: updated.endpointUrl, transportMode: updated.transportMode,
      signingSecret: extractedSecrets.signingSecret, enabled: updated.enabled,
    });
    if (existing.pluginId === 'bub.feishu-bridge') void this.feishuWs?.syncInstallation(updated.id);

    return { installation: await this.formatInstallation(updated) };
  }

  async deleteInstallation(organizationId: string | null, installationId: string) {
    const existing = await this.requireInstallation(organizationId, installationId);
    const plugin = await this.resolvePlugin(organizationId, existing.pluginId);
    await this.feishuWs?.stopInstallation(existing.id);
    await this.prisma.workshopInstallation.delete({ where: { id: existing.id } });
    await this.agentSync.teardownRemoteBot(organizationId, plugin, existing.botId);
    return { ok: true, id: existing.id };
  }

  async testInstallation(organizationId: string | null, installationId: string) {
    const existing = await this.requireInstallation(organizationId, installationId);

    if (
      existing.pluginId === 'bub.feishu-bridge' &&
      FeishuProtocol.resolveConnectionMode(
        FeishuProtocol.parseConfig(existing.configJson),
        existing.transportMode,
      ) === 'long_connection' &&
      this.feishuWs
    ) {
      const wsRes = await this.feishuWs.testAndReconnect(existing.id);
      await this.prisma.workshopInstallation.update({
        where: { id: existing.id },
        data: {
          lastTestedAt: new Date(),
          lastError: wsRes.ok
            ? null
            : (wsRes.checks.find((c) => c.status === 'fail')?.detail ?? 'Feishu WebSocket check failed'),
          status: wsRes.ok ? 'active' : 'degraded',
        },
      });
      return wsRes;
    }

    if (this.imBridge.hasAdapter(existing.pluginId) && !existing.endpointUrl) {
      return this.imBridge.testInstallation(existing);
    }

    if (existing.kind === 'remote-bot' && existing.endpointUrl) {
      const result = await this.dispatcher.sendPing({
        id: existing.id, organizationId: existing.organizationId,
        endpointUrl: existing.endpointUrl, pluginId: existing.pluginId,
      });
      return {
        ok: result.ok,
        checks: [{
          name: 'Webhook Ping',
          status: result.ok ? 'pass' : 'fail',
          detail: result.ok ? `HTTP ${result.httpStatus} (${result.latencyMs}ms)` : result.error || 'Ping failed',
        }],
        delivery: result,
      };
    }

    return {
      ok: true,
      checks: [{
        name: 'Configuration',
        status: 'pass',
        detail:
          existing.kind === 'bot-template'
            ? 'Open this plugin in BubAI Desktop to run local environment checks and activate.'
            : 'Gateway WS mode ready. Connect with your issued bot token.',
      }],
    };
  }

  async rotateSecret(organizationId: string | null, installationId: string) {
    const existing = await this.requireInstallation(organizationId, installationId);
    const { plaintext, summary } = await this.vault.rotateSigningSecret(organizationId, existing.id);
    const plugin = await this.resolvePlugin(organizationId, existing.pluginId);
    await this.agentSync.syncRotatedSecret(organizationId, plugin, existing.botId, plaintext);
    return { ok: true, signingSecret: plaintext, secret: summary };
  }

  async listDeliveries(organizationId: string | null, installationId: string) {
    const existing = await this.requireInstallation(organizationId, installationId);
    const deliveries = await this.prisma.workshopDeliveryLog.findMany({
      where: { installationId: existing.id }, orderBy: { createdAt: 'desc' }, take: 50,
    });
    return { deliveries };
  }

  async handleInboundWebhook(
    installationId: string,
    headers: Record<string, string | string[] | undefined>,
    body: Record<string, unknown>,
  ) {
    const installation = await this.prisma.workshopInstallation.findUnique({ where: { id: installationId } });
    if (!installation || !installation.enabled) {
      throw new NotFoundException('Workshop webhook endpoint not found or disabled');
    }
    if (this.imBridge.hasAdapter(installation.pluginId)) {
      return this.imBridge.handleInboundWebhook(installation, body, headers);
    }

    if (body.type === 'url_verification' && typeof body.challenge === 'string') {
      await this.prisma.workshopDeliveryLog.create({
        data: {
          organizationId: installation.organizationId, installationId: installation.id,
          direction: 'inbound', eventType: 'url_verification', deliveryId: randomUUID(),
          httpStatus: 200, latencyMs: 0, ok: true,
        },
      });
      return { challenge: body.challenge };
    }

    const headerDeliveryId =
      (typeof headers['x-bub-delivery-id'] === 'string' && headers['x-bub-delivery-id']) ||
      (typeof body.eventId === 'string' && body.eventId) ||
      (typeof (body.header as Record<string, unknown> | undefined)?.event_id === 'string'
        ? String((body.header as Record<string, unknown>).event_id)
        : randomUUID());

    const duplicate = await this.prisma.workshopDeliveryLog.findFirst({
      where: { installationId: installation.id, direction: 'inbound', deliveryId: headerDeliveryId },
      select: { id: true },
    });
    if (duplicate) return { ok: true, duplicate: true, deliveryId: headerDeliveryId };

    const eventType =
      (typeof headers['x-bub-event'] === 'string' && headers['x-bub-event']) ||
      (typeof body.type === 'string' && body.type) ||
      'webhook.event';

    await this.prisma.workshopDeliveryLog.create({
      data: {
        organizationId: installation.organizationId, installationId: installation.id,
        direction: 'inbound', eventType, deliveryId: headerDeliveryId,
        httpStatus: 200, latencyMs: 0, ok: true, requestPreview: JSON.stringify(body).slice(0, 500),
      },
    });
    return { ok: true, accepted: true, deliveryId: headerDeliveryId };
  }

  private async assertBotBelongsToOrg(organizationId: string | null, botId: string) {
    if (!organizationId || !botId) return;
    const profile = await this.prisma.agentProfile.findUnique({ where: { agentId: botId }, select: { organizationId: true } });
    if (profile?.organizationId && profile.organizationId !== organizationId) {
      throw new BadRequestException('Selected bot does not belong to this workspace');
    }
  }
}
