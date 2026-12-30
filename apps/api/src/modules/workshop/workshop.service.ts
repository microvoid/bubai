import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { ChatPrismaClient } from '@bubai/db';
import {
  BadRequestException, ForbiddenException, Inject, Injectable,
  NotFoundException, Optional, UnauthorizedException,
} from '@nestjs/common';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../common/constants/patterns.js';
import type { ChannelRow } from '../../common/events/domain-events.js';
import { safeTokenEquals } from '../../common/security/crypto.util.js';
import { AppConfigService } from '../../config/app-config.service.js';
import { ChannelAccessPolicy } from '../channels/policies/channel-access.policy.js';
import { WorkspaceQuotaService } from '../quotas/workspace-quota.service.js';
import { FeishuProtocol } from './feishu-protocol.policy.js';
import { FeishuWsManagerService } from './feishu-ws-manager.service.js';
import { ImBridgeDispatcherService } from './im-bridge-dispatcher.service.js';
import { SafeOutboundHttpService } from './safe-http.service.js';
import { SecretVaultService } from './secret-vault.service.js';
import { WebhookDispatcherService } from './webhook-dispatcher.service.js';
import { WorkshopAgentSyncService } from './workshop-agent-sync.service.js';
import { WorkshopCatalogService } from './workshop-catalog.service.js';
import { WorkshopInboundDedupPolicy } from './workshop-inbound-dedup.policy.js';
import { isUniqueConstraintError } from './workshop-prisma.policy.js';
import { WorkshopSiteService } from './workshop-site.service.js';
import { WorkshopStaticServeService } from './workshop-static-serve.service.js';
import { WorkshopTurnUsageService } from './workshop-turn-usage.service.js';
import type {
  CreateWorkshopInstallationDto, ImportWorkshopPluginDto, UpdateWorkshopInstallationDto,
} from './workshop.dto.js';

function safeJsonParse<T>(raw: string, fallback: T): T {
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

@Injectable()
export class WorkshopService {
  private readonly agentSync: WorkshopAgentSyncService;
  private readonly inflightWebhookDeliveries = new Map<string, Promise<Record<string, unknown>>>();

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly catalog: WorkshopCatalogService,
    private readonly vault: SecretVaultService,
    private readonly safeHttp: SafeOutboundHttpService,
    private readonly dispatcher: WebhookDispatcherService,
    private readonly imBridge: ImBridgeDispatcherService,
    @Optional() agentSync?: WorkshopAgentSyncService,
    @Optional() private readonly feishuWs?: FeishuWsManagerService,
    @Optional() private readonly config?: AppConfigService,
    @Optional() private readonly channelAccess?: ChannelAccessPolicy,
    @Optional() private readonly workspaceQuota?: WorkspaceQuotaService,
    @Optional() private readonly staticServe?: WorkshopStaticServeService,
    @Optional() private readonly turnUsage?: WorkshopTurnUsageService,
    @Optional() private readonly sitePlugin?: WorkshopSiteService,
  ) {
    this.agentSync = agentSync ?? new WorkshopAgentSyncService(prisma, undefined, undefined, undefined, workspaceQuota);
  }

  private assertOrgContext(organizationId: string | null): void {
    if (this.config?.authRequired && !organizationId) throw new ForbiddenException({ code: 'WORKSPACE_FORBIDDEN', message: 'Workspace context required' });
  }

  private async assertTargetChannelAccessible(
    organizationId: string | null, actorUserId: string | null, config?: Record<string, unknown>,
  ): Promise<void> {
    const rawTarget = typeof config?.targetChannelId === 'string' ? config.targetChannelId.trim() : '';
    if (!rawTarget) return;
    if (!UUID_REGEX.test(rawTarget)) throw new BadRequestException({ code: 'VALIDATION_FAILED', message: 'Invalid targetChannelId' });
    const ch = await this.prisma.channel.findUnique({ where: { id: rawTarget } });
    if (!ch || ch.archived === true) throw new NotFoundException({ code: 'CHANNEL_NOT_FOUND', message: 'Target channel not found' });
    const sameOrg = this.config?.authRequired
      ? Boolean(organizationId) && ch.organizationId === organizationId
      : this.channelAccess
        ? this.channelAccess.channelBelongsToOrg(ch, organizationId)
        : !organizationId || (ch.organizationId ?? null) === organizationId;
    if (!sameOrg) throw new ForbiddenException({ code: 'CHANNEL_FORBIDDEN', message: 'Target channel does not belong to this workspace' });
    if (this.channelAccess && !(await this.channelAccess.canReadChannel(ch as unknown as ChannelRow, actorUserId))) {
      throw new ForbiddenException({ code: 'CHANNEL_FORBIDDEN', message: 'Not authorized to access target channel' });
    }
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
      } else cleanConfig[key] = value;
    }
    return { cleanConfig, extractedSecrets };
  }

  private async requireInstallation(organizationId: string | null, installationId: string) {
    this.assertOrgContext(organizationId);
    const existing = await this.prisma.workshopInstallation.findFirst({
      where: { id: installationId, organizationId: organizationId ?? null },
    });
    if (!existing || (existing.organizationId ?? null) !== (organizationId ?? null)) {
      throw new NotFoundException('Workshop installation not found');
    }
    return existing;
  }

  private async persistSecrets(organizationId: string | null, installationId: string, secrets: Record<string, string>) {
    for (const [secretKey, plaintext] of Object.entries(secrets)) {
      if (plaintext.trim()) await this.vault.putSecret({ organizationId, installationId, secretKey, plaintext: plaintext.trim() });
    }
  }

  listCatalog(organizationId: string | null) { this.assertOrgContext(organizationId); return this.catalog.listCatalog(organizationId); }
  resolvePlugin(organizationId: string | null, pluginId: string) { return this.catalog.resolvePlugin(organizationId, pluginId); }
  importPlugin(organizationId: string | null, userId: string, dto: ImportWorkshopPluginDto) { this.assertOrgContext(organizationId); return this.catalog.importPlugin(organizationId, userId, dto); }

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
      ...(row.pluginId === 'bub.static-serve' ? { staticServe: this.staticServe?.getInstallationRuntimeSummary(row.id) ?? null } : {}),
    };
  }

  async listInstallations(organizationId: string | null) {
    this.assertOrgContext(organizationId);
    const rows = await this.prisma.workshopInstallation.findMany({
      where: organizationId ? { organizationId } : { organizationId: null },
      orderBy: { createdAt: 'desc' },
    });
    return { installations: await Promise.all(rows.map((row) => this.formatInstallation(row))) };
  }

  private async assertValidEndpointUrl(endpointUrl: string | null): Promise<void> {
    if (!endpointUrl) return;
    const urlCheck = await this.safeHttp.validateUrl(endpointUrl);
    if (!urlCheck.ok) throw new BadRequestException(urlCheck.reason);
  }

  private resolveTransportMode(
    pluginId: string,
    pluginKind: string | undefined,
    config: Record<string, unknown>,
    requested?: string | null,
    existingMode?: string | null,
  ): string | null {
    if (pluginId === 'bub.feishu-bridge') {
      return FeishuProtocol.resolveConnectionMode(config, requested ?? existingMode) === 'long_connection' ? 'feishu_ws' : 'webhook';
    }
    if (pluginId === 'bub.static-serve') {
      return typeof config.mode === 'string' && config.mode === 'upstream_http' ? 'upstream_http' : 'gateway_tunnel';
    }
    if (pluginId === 'bub.turn-usage' || pluginId === 'bub.site') return 'workspace_plugin';
    if (existingMode !== undefined) return requested ?? existingMode;
    if (requested) return requested;
    if (pluginKind === 'bot-template') return 'cli';
    if (typeof config.transport === 'string' && config.transport === 'gateway_ws') return 'gateway_ws';
    return 'webhook';
  }

  async createInstallation(organizationId: string | null, userId: string, dto: CreateWorkshopInstallationDto) {
    this.assertOrgContext(organizationId);
    const plugin = await this.resolvePlugin(organizationId, dto.pluginId);
    if (!plugin) throw new NotFoundException(`Workshop plugin "${dto.pluginId}" not found`);

    const cfgEndpoint = typeof dto.config?.endpointUrl === 'string' ? dto.config.endpointUrl.trim() : '';
    const endpointUrl = dto.endpointUrl || cfgEndpoint || null;
    await this.assertValidEndpointUrl(endpointUrl);

    const cfgDisplayName = typeof dto.config?.displayName === 'string' ? dto.config.displayName.trim() : '';
    const displayName = dto.name?.trim() || cfgDisplayName || plugin.name;
    const { cleanConfig, extractedSecrets } = this.partitionSecrets(dto.config, dto.secrets, plugin.secretFields);
    await this.assertTargetChannelAccessible(organizationId, userId, cleanConfig);

    const transportMode = this.resolveTransportMode(plugin.id, plugin.kind, cleanConfig, dto.transportMode);
    const cfgBotId = typeof dto.config?.botId === 'string' ? dto.config.botId.trim() : '';
    const explicitExistingBot = Boolean(dto.botId || cfgBotId);
    const allowsWorkspaceScope = plugin.spec?.scopeMode === 'workspace_or_bots';
    if (plugin.kind === 'bot-capability' && !allowsWorkspaceScope && !explicitExistingBot) throw new BadRequestException('botId is required for bot-capability plugins');
    if (plugin.id === 'bub.static-serve') await this.staticServe?.validateConfig(cleanConfig);
    let normalizedConfig = cleanConfig;
    if (plugin.id === 'bub.turn-usage' && this.turnUsage) normalizedConfig = (await this.turnUsage.validateAndNormalizeConfig(organizationId, cleanConfig, undefined, true)) as unknown as Record<string, unknown>;
    if (plugin.id === 'bub.site' && this.sitePlugin) normalizedConfig = (await this.sitePlugin.validateAndNormalizeConfig(organizationId, cleanConfig, undefined, true)) as unknown as Record<string, unknown>;
    const botId = allowsWorkspaceScope ? null : dto.botId || cfgBotId || `workshop-${plugin.id.replace(/[^a-z0-9]/gi, '-')}-${randomUUID().slice(0, 8)}`;
    if (explicitExistingBot && botId) await this.assertBotBelongsToOrg(organizationId, botId);
    await this.agentSync.assertCanSyncRemoteBot({ plugin, organizationId, botId, explicitExistingBot, enabled: true }, this.workspaceQuota);

    const row = await this.prisma.workshopInstallation.create({
      data: {
        organizationId, pluginId: plugin.id, version: plugin.version, kind: plugin.kind,
        name: displayName, enabled: true, configJson: JSON.stringify(normalizedConfig),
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
    if (plugin.id === 'bub.static-serve') await this.staticServe?.syncInstallation(row.id);
    if (plugin.id === 'bub.turn-usage') await this.turnUsage?.notifyConfigChanged(organizationId);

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
    organizationId: string | null, installationId: string, dto: UpdateWorkshopInstallationDto, actorUserId?: string | null,
  ) {
    const existing = await this.requireInstallation(organizationId, installationId);
    await this.assertValidEndpointUrl(typeof dto.endpointUrl === 'string' ? dto.endpointUrl.trim() : null);

    const plugin = await this.resolvePlugin(organizationId, existing.pluginId);
    const { cleanConfig, extractedSecrets } = this.partitionSecrets(dto.config, dto.secrets, plugin?.secretFields);
    if (dto.config) await this.assertTargetChannelAccessible(organizationId, actorUserId ?? existing.createdBy, cleanConfig);

    const nextConfigJson = dto.config ? JSON.stringify(cleanConfig) : existing.configJson;
    const cfgBotId = dto.config && typeof cleanConfig.botId === 'string' ? cleanConfig.botId.trim() : '';
    const nextBotId = cfgBotId || existing.botId;
    if (nextBotId && nextBotId !== existing.botId) await this.assertBotBelongsToOrg(organizationId, nextBotId);

    const nextEnabled = dto.enabled ?? existing.enabled;
    let parsedNextConfig = safeJsonParse<Record<string, unknown>>(nextConfigJson, {});
    if (existing.pluginId === 'bub.static-serve') await this.staticServe?.validateConfig(parsedNextConfig);
    if (existing.pluginId === 'bub.turn-usage' && this.turnUsage) parsedNextConfig = (await this.turnUsage.validateAndNormalizeConfig(organizationId, parsedNextConfig, existing.id, nextEnabled)) as unknown as Record<string, unknown>;
    if (existing.pluginId === 'bub.site' && this.sitePlugin) parsedNextConfig = (await this.sitePlugin.validateAndNormalizeConfig(organizationId, parsedNextConfig, existing.id, nextEnabled)) as unknown as Record<string, unknown>;
    const finalConfigJson = existing.pluginId === 'bub.turn-usage' || existing.pluginId === 'bub.site' ? JSON.stringify(parsedNextConfig) : nextConfigJson;
    const nextTransportMode = this.resolveTransportMode(existing.pluginId, plugin?.kind, parsedNextConfig, dto.transportMode, existing.transportMode);
    if (nextEnabled) await this.agentSync.assertCanSyncRemoteBot({ plugin, organizationId, botId: nextBotId, explicitExistingBot: Boolean(cfgBotId), enabled: true }, this.workspaceQuota);

    const updated = await this.prisma.workshopInstallation.update({
      where: { id: existing.id },
      data: {
        name: dto.name?.trim() || existing.name, enabled: nextEnabled,
        configJson: finalConfigJson, botId: nextBotId,
        endpointUrl: dto.endpointUrl !== undefined ? dto.endpointUrl : existing.endpointUrl,
        transportMode: nextTransportMode, updatedAt: new Date(),
      },
    });
    if (nextBotId !== existing.botId && existing.botId) await this.prisma.externalChannelBinding?.updateMany?.({ where: { installationId: existing.id, botId: existing.botId }, data: { botId: nextBotId } });

    await this.persistSecrets(organizationId, existing.id, extractedSecrets);
    await this.agentSync.syncRemoteBot({
      plugin, organizationId, actorUserId: existing.createdBy, botId: updated.botId,
      explicitExistingBot: Boolean(cfgBotId), displayName: updated.name,
      config: safeJsonParse<Record<string, unknown>>(updated.configJson, {}),
      endpointUrl: updated.endpointUrl, transportMode: updated.transportMode,
      signingSecret: extractedSecrets.signingSecret, enabled: updated.enabled,
    });
    if (existing.pluginId === 'bub.feishu-bridge') void this.feishuWs?.syncInstallation(updated.id);
    if (existing.pluginId === 'bub.static-serve') await this.staticServe?.syncInstallation(updated.id);
    if (existing.pluginId === 'bub.turn-usage') await this.turnUsage?.notifyConfigChanged(organizationId);

    return { installation: await this.formatInstallation(updated) };
  }

  async deleteInstallation(organizationId: string | null, installationId: string) {
    const existing = await this.requireInstallation(organizationId, installationId);
    const plugin = await this.resolvePlugin(organizationId, existing.pluginId);
    await this.feishuWs?.stopInstallation(existing.id);
    await this.staticServe?.unsyncInstallation(existing);
    await this.prisma.workshopInstallation.delete({ where: { id: existing.id } });
    await this.agentSync.teardownRemoteBot(organizationId, plugin, existing.botId);
    if (existing.pluginId === 'bub.turn-usage') await this.turnUsage?.notifyConfigChanged(organizationId);
    return { ok: true, id: existing.id };
  }

  async getTurnUsageOverview(organizationId: string | null, installationId: string, days = 7) {
    const existing = await this.requireInstallation(organizationId, installationId);
    if (existing.pluginId !== 'bub.turn-usage' || !this.turnUsage) throw new BadRequestException('Not a Turn Usage installation');
    return { overview: await this.turnUsage.getOverview(organizationId, existing, days) };
  }

  async testInstallation(organizationId: string | null, installationId: string) {
    const existing = await this.requireInstallation(organizationId, installationId);
    if (existing.pluginId === 'bub.static-serve' && this.staticServe) return this.staticServe.testInstallation(existing);
    if (existing.pluginId === 'bub.turn-usage' && this.turnUsage) return this.turnUsage.testInstallation(existing);
    if (existing.pluginId === 'bub.site' && this.sitePlugin) return this.sitePlugin.testInstallation(existing);
    const isFeishuWs =
      existing.pluginId === 'bub.feishu-bridge' &&
      FeishuProtocol.resolveConnectionMode(FeishuProtocol.parseConfig(existing.configJson), existing.transportMode) ===
        'long_connection';
    if (isFeishuWs && this.feishuWs) {
      const wsRes = await this.feishuWs.testAndReconnect(existing.id);
      await this.prisma.workshopInstallation.update({
        where: { id: existing.id },
        data: {
          lastTestedAt: new Date(),
          lastError: wsRes.ok ? null : (wsRes.checks.find((c) => c.status === 'fail')?.detail ?? 'Feishu WebSocket check failed'),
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
        id: existing.id, organizationId: existing.organizationId, endpointUrl: existing.endpointUrl, pluginId: existing.pluginId,
      });
      const detail = result.ok ? `HTTP ${result.httpStatus} (${result.latencyMs}ms)` : result.error || 'Ping failed';
      return { ok: result.ok, checks: [{ name: 'Webhook Ping', status: result.ok ? 'pass' : 'fail', detail }], delivery: result };
    }
    const detail = existing.kind === 'bot-template'
      ? 'Open this plugin in BubAI Desktop to run local environment checks and activate.'
      : 'Gateway WS mode ready. Connect with your issued bot token.';
    return { ok: true, checks: [{ name: 'Configuration', status: 'pass', detail }] };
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

  private async verifyInboundSignature(
    installationId: string, headers: Record<string, string | string[] | undefined>,
    body: Record<string, unknown>, rawBody?: Buffer | string,
  ): Promise<{ timestamp: string; signedContent: Buffer }> {
    const signingSecret = await this.vault.getSecret(installationId, 'signingSecret');
    if (!signingSecret) throw new UnauthorizedException('Webhook signing secret is not configured');
    const timestamp = this.readHeader(headers, 'x-bub-timestamp');
    if (!timestamp || !/^\d+$/.test(timestamp)) throw new UnauthorizedException('Missing or invalid X-Bub-Timestamp header');
    const tsSec = Number(timestamp);
    if (!Number.isSafeInteger(tsSec) || Math.abs(Date.now() / 1000 - tsSec) > 300) throw new UnauthorizedException('Stale or invalid X-Bub-Timestamp header');
    const rawSigHeader = this.readHeader(headers, 'x-bub-signature-256');
    if (!rawSigHeader || !rawSigHeader.startsWith('sha256=')) throw new UnauthorizedException('Missing or invalid X-Bub-Signature-256 header');
    const rawPayload = rawBody !== undefined ? (Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8')) : Buffer.from(JSON.stringify(body), 'utf8');
    const signedContent = Buffer.concat([Buffer.from(`${timestamp}.`, 'utf8'), rawPayload]);
    const expectedSig = `sha256=${createHmac('sha256', signingSecret).update(signedContent).digest('hex')}`;
    if (!safeTokenEquals(rawSigHeader.toLowerCase(), expectedSig.toLowerCase())) throw new UnauthorizedException('Invalid X-Bub-Signature-256 signature');
    return { timestamp, signedContent };
  }

  async handleInboundWebhook(
    installationId: string, headers: Record<string, string | string[] | undefined>,
    body: Record<string, unknown>, rawBody?: Buffer | string,
  ) {
    const installation = await this.prisma.workshopInstallation.findUnique({ where: { id: installationId } });
    if (!installation || !installation.enabled) throw new NotFoundException('Workshop webhook endpoint not found or disabled');
    if (this.imBridge.hasAdapter(installation.pluginId)) return this.imBridge.handleInboundWebhook(installation, body, headers, rawBody);
    const { signedContent } = await this.verifyInboundSignature(installation.id, headers, body, rawBody);
    const bodyHeaderEventId = (body.header as Record<string, unknown> | undefined)?.event_id;
    const deliveryId =
      (typeof body.eventId === 'string' && body.eventId.trim()) ||
      (typeof bodyHeaderEventId === 'string' && bodyHeaderEventId.trim()) ||
      `sha256:${createHash('sha256').update(signedContent).digest('hex')}`;
    const isUrlVerification = body.type === 'url_verification' && typeof body.challenge === 'string';
    const dupRes = isUrlVerification ? { challenge: body.challenge as string } : { ok: true, duplicate: true, deliveryId };
    const inflightKey = `${installation.id}:${deliveryId}`;
    const existingInflight = this.inflightWebhookDeliveries.get(inflightKey);
    if (existingInflight) { await existingInflight; return dupRes; }
    const work = (async (): Promise<Record<string, unknown>> => {
      if (await WorkshopInboundDedupPolicy.findInboundDuplicate(this.prisma, installation.id, deliveryId)) return dupRes;
      const eventType = isUrlVerification ? 'url_verification' : this.readHeader(headers, 'x-bub-event') || (typeof body.type === 'string' && body.type) || 'webhook.event';
      try {
        await WorkshopInboundDedupPolicy.recordWebhookInbound(this.prisma, {
          organizationId: installation.organizationId, installationId: installation.id, eventType, deliveryId,
          ...(isUrlVerification ? {} : { requestPreview: JSON.stringify(body).slice(0, 500) }),
        });
      } catch (err) {
        if (isUniqueConstraintError(err)) return dupRes;
        throw err;
      }
      return isUrlVerification ? { challenge: body.challenge as string } : { ok: true, accepted: true, deliveryId };
    })();
    this.inflightWebhookDeliveries.set(inflightKey, work);
    try { return await work; } finally {
      if (this.inflightWebhookDeliveries.get(inflightKey) === work) this.inflightWebhookDeliveries.delete(inflightKey);
    }
  }

  private readHeader(headers: Record<string, string | string[] | undefined> | undefined, name: string): string {
    if (!headers) return '';
    const direct = headers[name] ?? headers[name.toLowerCase()];
    if (direct !== undefined) return (Array.isArray(direct) ? direct[0] : direct)?.trim() ?? '';
    const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
    const val = key ? headers[key] : undefined;
    return (Array.isArray(val) ? val[0] : val)?.trim() ?? '';
  }

  private async assertBotBelongsToOrg(organizationId: string | null, botId: string) {
    if (!organizationId || !botId) return;
    const profile = await this.prisma.agentProfile.findUnique({ where: { agentId: botId }, select: { organizationId: true } });
    if (!profile) return;
    const mismatch = this.config?.authRequired
      ? profile.organizationId !== organizationId
      : Boolean(profile.organizationId && profile.organizationId !== organizationId);
    if (mismatch) throw new BadRequestException('Selected bot does not belong to this workspace');
  }
}
