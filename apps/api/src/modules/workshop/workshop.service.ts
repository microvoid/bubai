import { randomUUID } from 'node:crypto';
import type { ChatPrismaClient } from '@buzz-botmux/db';
import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import { FeishuWebhookService } from './feishu-webhook.service.js';
import { SafeOutboundHttpService } from './safe-http.service.js';
import { SecretVaultService } from './secret-vault.service.js';
import { WebhookDispatcherService } from './webhook-dispatcher.service.js';
import { WorkshopCatalogService } from './workshop-catalog.service.js';
import type {
  CreateWorkshopInstallationDto,
  ImportWorkshopPluginDto,
  UpdateWorkshopInstallationDto,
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
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly catalog: WorkshopCatalogService,
    private readonly vault: SecretVaultService,
    private readonly safeHttp: SafeOutboundHttpService,
    private readonly dispatcher: WebhookDispatcherService,
    private readonly feishuWebhook: FeishuWebhookService,
  ) {}

  listCatalog(organizationId: string | null) {
    return this.catalog.listCatalog(organizationId);
  }

  resolvePlugin(organizationId: string | null, pluginId: string) {
    return this.catalog.resolvePlugin(organizationId, pluginId);
  }

  importPlugin(
    organizationId: string | null,
    userId: string,
    dto: ImportWorkshopPluginDto,
  ) {
    return this.catalog.importPlugin(organizationId, userId, dto);
  }

  async listInstallations(organizationId: string | null) {
    const rows = await this.prisma.workshopInstallation.findMany({
      where: organizationId ? { organizationId } : { organizationId: null },
      orderBy: { createdAt: 'desc' },
    });
    const items = await Promise.all(
      rows.map(async (row) => ({
        id: row.id,
        pluginId: row.pluginId,
        version: row.version,
        kind: row.kind,
        name: row.name,
        enabled: row.enabled,
        config: safeJsonParse<Record<string, unknown>>(row.configJson, {}),
        botId: row.botId,
        endpointUrl: row.endpointUrl,
        transportMode: row.transportMode,
        status: row.status,
        consecutiveFailures: row.consecutiveFailures,
        lastError: row.lastError,
        lastTestedAt: row.lastTestedAt,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        secrets: await this.vault.listMaskedSecrets(row.id),
      })),
    );
    return { installations: items };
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
      if (!urlCheck.ok) {
        throw new BadRequestException(urlCheck.reason);
      }
    }

    const displayName =
      dto.name?.trim() ||
      (typeof dto.config?.displayName === 'string' && dto.config.displayName.trim()
        ? dto.config.displayName.trim()
        : plugin.name);

    const transportMode =
      dto.transportMode ||
      (plugin.kind === 'bot-template'
        ? 'cli'
        : typeof dto.config?.transport === 'string' && dto.config.transport === 'gateway_ws'
          ? 'gateway_ws'
          : 'webhook');

    const botId =
      dto.botId ||
      (typeof dto.config?.botId === 'string' && dto.config.botId.trim()
        ? dto.config.botId.trim()
        : `workshop-${plugin.id.replace(/[^a-z0-9]/gi, '-')}-${randomUUID().slice(0, 8)}`);

    // Strip any secretFields from plain configJson so secrets only live in WorkshopSecret
    const secretFieldSet = new Set(plugin.secretFields ?? []);
    const cleanConfig: Record<string, unknown> = {};
    const extractedSecrets: Record<string, string> = { ...(dto.secrets ?? {}) };
    for (const [key, value] of Object.entries(dto.config ?? {})) {
      if (secretFieldSet.has(key) && typeof value === 'string' && value.trim()) {
        extractedSecrets[key] = value.trim();
      } else {
        cleanConfig[key] = value;
      }
    }

    const row = await this.prisma.workshopInstallation.create({
      data: {
        organizationId,
        pluginId: plugin.id,
        version: plugin.version,
        kind: plugin.kind,
        name: displayName,
        enabled: true,
        configJson: JSON.stringify(cleanConfig),
        botId,
        endpointUrl,
        transportMode,
        status: 'active',
        createdBy: userId,
      },
    });

    let issuedSigningSecret: string | undefined;
    if (plugin.kind === 'remote-bot' && !extractedSecrets.signingSecret) {
      issuedSigningSecret = this.vault.generateSigningSecret();
      extractedSecrets.signingSecret = issuedSigningSecret;
    }

    for (const [secretKey, plaintext] of Object.entries(extractedSecrets)) {
      if (plaintext.trim()) {
        await this.vault.putSecret({
          organizationId,
          installationId: row.id,
          secretKey,
          plaintext: plaintext.trim(),
        });
      }
    }

    return {
      installation: {
        id: row.id,
        pluginId: row.pluginId,
        version: row.version,
        kind: row.kind,
        name: row.name,
        enabled: row.enabled,
        config: cleanConfig,
        botId: row.botId,
        endpointUrl: row.endpointUrl,
        transportMode: row.transportMode,
        status: row.status,
        secrets: await this.vault.listMaskedSecrets(row.id),
      },
      issuedCredentials: issuedSigningSecret
        ? {
            signingSecret: issuedSigningSecret,
            inboundWebhookPath: `/api/workshop/webhooks/${row.id}`,
          }
        : {
            inboundWebhookPath: `/api/workshop/webhooks/${row.id}`,
            applyCommand:
              plugin.kind === 'bot-template' ? `bub workshop apply ${row.id}` : undefined,
          },
    };
  }

  async updateInstallation(
    organizationId: string | null,
    installationId: string,
    dto: UpdateWorkshopInstallationDto,
  ) {
    const existing = await this.prisma.workshopInstallation.findFirst({
      where: { id: installationId, organizationId: organizationId ?? null },
    });
    if (!existing) {
      throw new NotFoundException('Workshop installation not found');
    }

    if (typeof dto.endpointUrl === 'string' && dto.endpointUrl.trim()) {
      const urlCheck = await this.safeHttp.validateUrl(dto.endpointUrl.trim());
      if (!urlCheck.ok) {
        throw new BadRequestException(urlCheck.reason);
      }
    }

    const updated = await this.prisma.workshopInstallation.update({
      where: { id: existing.id },
      data: {
        name: dto.name?.trim() || existing.name,
        enabled: dto.enabled ?? existing.enabled,
        configJson: dto.config ? JSON.stringify(dto.config) : existing.configJson,
        endpointUrl:
          dto.endpointUrl !== undefined ? dto.endpointUrl : existing.endpointUrl,
        transportMode: dto.transportMode ?? existing.transportMode,
        updatedAt: new Date(),
      },
    });

    if (dto.secrets) {
      for (const [key, value] of Object.entries(dto.secrets)) {
        if (value.trim()) {
          await this.vault.putSecret({
            organizationId,
            installationId: existing.id,
            secretKey: key,
            plaintext: value.trim(),
          });
        }
      }
    }

    return {
      installation: {
        id: updated.id,
        pluginId: updated.pluginId,
        version: updated.version,
        kind: updated.kind,
        name: updated.name,
        enabled: updated.enabled,
        config: safeJsonParse<Record<string, unknown>>(updated.configJson, {}),
        botId: updated.botId,
        endpointUrl: updated.endpointUrl,
        transportMode: updated.transportMode,
        status: updated.status,
        consecutiveFailures: updated.consecutiveFailures,
        lastError: updated.lastError,
        lastTestedAt: updated.lastTestedAt,
        secrets: await this.vault.listMaskedSecrets(updated.id),
      },
    };
  }

  async deleteInstallation(organizationId: string | null, installationId: string) {
    const existing = await this.prisma.workshopInstallation.findFirst({
      where: { id: installationId, organizationId: organizationId ?? null },
    });
    if (!existing) {
      throw new NotFoundException('Workshop installation not found');
    }
    await this.prisma.workshopInstallation.delete({ where: { id: existing.id } });
    return { ok: true, id: existing.id };
  }

  async testInstallation(organizationId: string | null, installationId: string) {
    const existing = await this.prisma.workshopInstallation.findFirst({
      where: { id: installationId, organizationId: organizationId ?? null },
    });
    if (!existing) {
      throw new NotFoundException('Workshop installation not found');
    }

    if (existing.pluginId === 'bub.feishu-bridge' && !existing.endpointUrl) {
      return this.feishuWebhook.testInstallation(existing);
    }

    if (existing.kind === 'remote-bot' && existing.endpointUrl) {
      const result = await this.dispatcher.sendPing({
        id: existing.id,
        organizationId: existing.organizationId,
        endpointUrl: existing.endpointUrl,
        pluginId: existing.pluginId,
      });
      return {
        ok: result.ok,
        checks: [
          {
            name: 'Webhook Ping',
            status: result.ok ? 'pass' : 'fail',
            detail: result.ok
              ? `HTTP ${result.httpStatus} (${result.latencyMs}ms)`
              : result.error || 'Ping failed',
          },
        ],
        delivery: result,
      };
    }

    return {
      ok: true,
      checks: [
        {
          name: 'Configuration',
          status: 'pass',
          detail:
            existing.kind === 'bot-template'
              ? `Run "bub workshop apply ${existing.id}" on your host machine to run local CLI preflight.`
              : 'Gateway WS mode ready. Connect with your issued bot token.',
        },
      ],
    };
  }

  async rotateSecret(organizationId: string | null, installationId: string) {
    const existing = await this.prisma.workshopInstallation.findFirst({
      where: { id: installationId, organizationId: organizationId ?? null },
    });
    if (!existing) {
      throw new NotFoundException('Workshop installation not found');
    }
    const { plaintext, summary } = await this.vault.rotateSigningSecret(
      organizationId,
      existing.id,
    );
    return {
      ok: true,
      signingSecret: plaintext,
      secret: summary,
    };
  }

  async listDeliveries(organizationId: string | null, installationId: string) {
    const existing = await this.prisma.workshopInstallation.findFirst({
      where: { id: installationId, organizationId: organizationId ?? null },
    });
    if (!existing) {
      throw new NotFoundException('Workshop installation not found');
    }
    const deliveries = await this.prisma.workshopDeliveryLog.findMany({
      where: { installationId: existing.id },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    return { deliveries };
  }

  async handleInboundWebhook(
    installationId: string,
    headers: Record<string, string | string[] | undefined>,
    body: Record<string, unknown>,
  ) {
    const installation = await this.prisma.workshopInstallation.findUnique({
      where: { id: installationId },
    });
    if (!installation || !installation.enabled) {
      throw new NotFoundException('Workshop webhook endpoint not found or disabled');
    }

    if (installation.pluginId === 'bub.feishu-bridge') {
      return this.feishuWebhook.handleInboundEvent(installation, body);
    }

    // Support Feishu / Slack URL verification challenge out of the box
    if (body.type === 'url_verification' && typeof body.challenge === 'string') {
      await this.prisma.workshopDeliveryLog.create({
        data: {
          organizationId: installation.organizationId,
          installationId: installation.id,
          direction: 'inbound',
          eventType: 'url_verification',
          deliveryId: randomUUID(),
          httpStatus: 200,
          latencyMs: 0,
          ok: true,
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

    // Idempotency dedup check
    const duplicate = await this.prisma.workshopDeliveryLog.findFirst({
      where: {
        installationId: installation.id,
        direction: 'inbound',
        deliveryId: headerDeliveryId,
      },
      select: { id: true },
    });
    if (duplicate) {
      return { ok: true, duplicate: true, deliveryId: headerDeliveryId };
    }

    const eventType =
      (typeof headers['x-bub-event'] === 'string' && headers['x-bub-event']) ||
      (typeof body.type === 'string' && body.type) ||
      'webhook.event';

    await this.prisma.workshopDeliveryLog.create({
      data: {
        organizationId: installation.organizationId,
        installationId: installation.id,
        direction: 'inbound',
        eventType,
        deliveryId: headerDeliveryId,
        httpStatus: 200,
        latencyMs: 0,
        ok: true,
        requestPreview: JSON.stringify(body).slice(0, 500),
      },
    });

    return { ok: true, accepted: true, deliveryId: headerDeliveryId };
  }
}
