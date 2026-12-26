import { BadRequestException, Inject, Injectable, Optional } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import type { ChatPrismaClient } from '@bubai/db';
import type { BotStaticConfigAckPayload } from '@bubx/bot-adapters/runtimes/cli/schema';
import { STATIC_SERVE_CAPABILITY } from '@bubx/bot-adapters/runtimes/cli/schema';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import { BotGatewayAgentsConnectedEvent } from '../../common/events/domain-events.js';
import { EventNames } from '../../common/events/event-names.js';
import { AppConfigService } from '../../config/app-config.service.js';
import { BotGatewayStaticServeTracker } from '../agents/adapters/bot-gateway-static-serve.adapter.js';
import { BotGatewayAdapter } from '../agents/adapters/bot-gateway.adapter.js';
import { StaticServeConfigPolicy } from '../agents/policies/static-serve-config.policy.js';
import { SafeOutboundHttpService } from './safe-http.service.js';

export interface StaticServeTestCheck {
  name: string;
  status: 'pass' | 'fail';
  detail: string;
  code?: string;
  detailCode?: string;
  params?: Record<string, string | number>;
}

const ISOLATED_ORIGIN_MISSING_DETAIL =
  'BUBAI_STATIC_ORIGIN / BUBAI_STATIC_PORT is not configured as a distinct origin';

@Injectable()
export class WorkshopStaticServeService {
  private readonly revisions = new Map<string, number>();
  private readonly autoProvisionInFlight = new Set<string>();

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly config: AppConfigService,
    private readonly botGateway: BotGatewayAdapter,
    private readonly staticServeTracker: BotGatewayStaticServeTracker,
    @Optional() private readonly safeHttp?: SafeOutboundHttpService,
  ) {}

  async validateConfig(config: Record<string, unknown>): Promise<void> {
    const normalized = StaticServeConfigPolicy.normalizeConfig(config);
    if (normalized.mode === 'upstream_http') {
      const baseUrl = normalized.upstream?.baseUrl?.trim();
      if (!baseUrl) {
        throw new BadRequestException('upstreamBaseUrl is required when mode is upstream_http');
      }
      if (this.safeHttp) {
        const check = await this.safeHttp.validateUrl(baseUrl);
        if (!check.ok) {
          throw new BadRequestException(check.reason);
        }
      }
    }
  }

  getInstallationRuntimeSummary(installationId: string) {
    const baseUrl = this.config.betterAuthBaseUrl.replace(/\/+$/, '');
    return {
      syncState: this.staticServeTracker.getSyncState(installationId),
      recentLogs: this.staticServeTracker.getRecentAuditLogs(installationId),
      staticOrigin: this.config.staticOrigin ?? null,
      openBaseUrl: `${baseUrl}/api/static/open/${installationId}`,
    };
  }

  @OnEvent(EventNames.BotGatewayAgentsConnected)
  async handleBotGatewayAgentsConnected(event: BotGatewayAgentsConnectedEvent): Promise<void> {
    if (!event.agentIds?.length || !this.prisma.workshopInstallation?.findMany) return;
    const existingRows = await this.prisma.workshopInstallation.findMany({
      where: {
        pluginId: 'bub.static-serve',
        botId: { in: event.agentIds },
      },
    });
    const botsWithAnyRow = new Set(
      existingRows.map((row) => row.botId).filter((id): id is string => Boolean(id)),
    );
    const enabledRows = existingRows.filter((row) => row.enabled);
    await Promise.allSettled(enabledRows.map((row) => this.syncInstallationRow(row)));

    const unconfiguredBotIds = event.agentIds.filter((id) => !botsWithAnyRow.has(id));
    if (unconfiguredBotIds.length > 0) {
      await Promise.allSettled(
        unconfiguredBotIds.map((agentId) => this.ensureDefaultInstallationForBot(agentId)),
      );
    }
  }

  async ensureDefaultInstallationForBot(agentId: string): Promise<void> {
    if (!this.prisma.workshopInstallation?.create || !this.prisma.agentProfile?.findUnique) return;
    const socket = this.botGateway.getStaticServeSocket(agentId);
    if (!socket || !socket.online || !socket.capabilities.includes(STATIC_SERVE_CAPABILITY)) {
      return;
    }
    const profile = await this.prisma.agentProfile.findUnique({
      where: { agentId },
      select: {
        organizationId: true,
        displayName: true,
        defaultName: true,
        ownerUserId: true,
        archived: true,
      },
    });
    if (!profile || profile.archived) return;

    const lockKey = `${profile.organizationId ?? ''}:${agentId}`;
    if (this.autoProvisionInFlight.has(lockKey)) return;
    this.autoProvisionInFlight.add(lockKey);
    try {
      const existing = await this.prisma.workshopInstallation.findFirst({
        where: {
          pluginId: 'bub.static-serve',
          botId: agentId,
          ...(profile.organizationId ? { organizationId: profile.organizationId } : {}),
        },
        select: { id: true },
      });
      if (existing) return;

      const botLabel = profile.displayName?.trim() || profile.defaultName?.trim() || '';
      const defaultConfig = {
        botId: agentId,
        mode: 'gateway_tunnel',
        enableOutMount: true,
        enableWorkspaceMount: true,
        accessScope: 'workspace',
        autoPreviewAttachments: true,
      };
      const created = await this.prisma.workshopInstallation.create({
        data: {
          organizationId: profile.organizationId ?? null,
          pluginId: 'bub.static-serve',
          version: '1.0.0',
          kind: 'bot-capability',
          name: botLabel ? `Static File Server · ${botLabel}` : 'Static File Server',
          enabled: true,
          configJson: JSON.stringify(defaultConfig),
          botId: agentId,
          endpointUrl: null,
          transportMode: 'gateway_tunnel',
          status: 'active',
          createdBy: profile.ownerUserId ?? null,
        },
      });
      await this.syncInstallationRow(created);
    } catch {
      // Best-effort auto-provision; never block bot connect presence.
    } finally {
      this.autoProvisionInFlight.delete(lockKey);
    }
  }

  async syncInstallation(installationId: string) {
    const row = await this.prisma.workshopInstallation.findUnique({ where: { id: installationId } });
    if (!row || row.pluginId !== 'bub.static-serve') return null;
    return this.syncInstallationRow(row);
  }

  async unsyncInstallation(row: { id: string; pluginId: string; botId: string | null }): Promise<void> {
    if (row.pluginId !== 'bub.static-serve') return;
    this.staticServeTracker.clearSyncState(row.id);
    if (!row.botId) return;
    const socket = this.botGateway.getStaticServeSocket(row.botId);
    if (!socket || !socket.online) return;
    const revision = this.nextRevision(row.id);
    try {
      await this.staticServeTracker.dispatchConfigSync(socket, {
        agentId: row.botId,
        installationId: row.id,
        revision,
        enabled: false,
        config: { mode: 'gateway_tunnel', mounts: [] },
      });
    } catch {
      // Best-effort unsync when bot is disconnecting or unsupported.
    }
  }

  async syncInstallationRow(row: {
    id: string;
    pluginId: string;
    botId: string | null;
    enabled: boolean;
    configJson: string;
    status?: string;
    lastError?: string | null;
  }) {
    if (row.pluginId !== 'bub.static-serve' || !row.botId) return null;
    const socket = this.botGateway.getStaticServeSocket(row.botId);
    if (!socket || !socket.online || !socket.capabilities.includes(STATIC_SERVE_CAPABILITY)) {
      return null;
    }
    const normalized = StaticServeConfigPolicy.normalizeConfig(row.configJson);
    const revision = this.nextRevision(row.id);
    try {
      const ack = await this.staticServeTracker.dispatchConfigSync(socket, {
        agentId: row.botId,
        installationId: row.id,
        revision,
        enabled: row.enabled,
        config: normalized,
      });
      await this.reconcileStatusAfterSync(row, ack);
      return ack;
    } catch {
      return null;
    }
  }

  async testInstallation(row: {
    id: string;
    pluginId: string;
    botId: string | null;
    enabled: boolean;
    configJson: string;
  }) {
    const normalized = StaticServeConfigPolicy.normalizeConfig(row.configJson);
    const botId = row.botId?.trim() || '';
    const online = Boolean(botId && this.botGateway.isAgentOnline(botId));
    const presence = botId ? this.botGateway.getAgentPresence(botId) : null;
    const hello = botId ? this.staticServeTracker.getAgentHello(botId) : null;
    const protocolSupported = Boolean(
      online && (presence?.capabilities?.includes(STATIC_SERVE_CAPABILITY) || hello?.protocolVersion === 1),
    );

    const checks: StaticServeTestCheck[] = [
      {
        name: 'Bot online',
        code: 'bot_online',
        status: online ? 'pass' : 'fail',
        detailCode: online ? 'bot_online_connected' : 'bot_online_offline',
        params: { botId: botId || '(unbound)' },
        detail: online
          ? `Bot ${botId} is connected to /ws/bot`
          : `Bot ${botId || '(unbound)'} is offline (not connected to /ws/bot)`,
      },
      {
        name: 'Protocol v1 (static_serve)',
        code: 'protocol_v1',
        status: protocolSupported ? 'pass' : 'fail',
        detailCode: protocolSupported
          ? 'protocol_v1_supported'
          : online
            ? 'protocol_v1_unsupported'
            : 'protocol_v1_offline',
        params: { version: hello?.protocolVersion ?? 1 },
        detail: protocolSupported
          ? `Protocol v${hello?.protocolVersion ?? 1} (${STATIC_SERVE_CAPABILITY}) supported`
          : online
            ? 'Connected bot does not advertise static_serve capability; please upgrade bub CLI'
            : 'Bot is offline; cannot verify protocol v1',
      },
    ];

    let latestSync = this.staticServeTracker.getSyncState(row.id);
    if (online && protocolSupported && normalized.mode === 'gateway_tunnel') {
      await this.syncInstallationRow(row);
      latestSync = this.staticServeTracker.getSyncState(row.id);
    }

    const socket = botId ? this.botGateway.getStaticServeSocket(botId) : undefined;
    for (const mountPrefix of ['out', 'workspace'] as const) {
      const mountLabel = `Mount /${mountPrefix} readable`;
      const mountSpec = normalized.mounts.find((m) => m.prefix === mountPrefix);
      if (!mountSpec || !mountSpec.enabled) {
        checks.push({
          name: mountLabel,
          code: 'mount_readable',
          status: 'pass',
          detailCode: 'mount_disabled',
          params: { mount: mountPrefix },
          detail: `Mount /${mountPrefix} is disabled by configuration`,
        });
        continue;
      }

      if (normalized.mode === 'upstream_http') {
        const baseUrl = normalized.upstream?.baseUrl ?? '';
        const urlCheck = this.safeHttp ? await this.safeHttp.validateUrl(baseUrl) : { ok: Boolean(baseUrl), reason: 'Missing upstream URL' };
        const reason = 'reason' in urlCheck ? urlCheck.reason : 'Invalid upstream URL';
        checks.push({
          name: mountLabel,
          code: 'mount_readable',
          status: urlCheck.ok ? 'pass' : 'fail',
          detailCode: urlCheck.ok ? 'mount_upstream_valid' : 'mount_upstream_invalid',
          params: { mount: mountPrefix, url: baseUrl, reason },
          detail: urlCheck.ok ? `Upstream URL validated (${baseUrl})` : reason,
        });
        continue;
      }

      if (!online || !protocolSupported) {
        checks.push({
          name: mountLabel,
          code: 'mount_readable',
          status: 'fail',
          detailCode: 'mount_bot_offline',
          params: { mount: mountPrefix },
          detail: `Cannot probe /${mountPrefix}: target bot is offline or unsupported`,
        });
        continue;
      }

      const rejected = latestSync?.rejectedMounts?.find((r) => r.prefix === mountPrefix);
      if (rejected) {
        checks.push({
          name: mountLabel,
          code: 'mount_readable',
          status: 'fail',
          detailCode: 'mount_rejected',
          params: { mount: mountPrefix, code: rejected.code, error: rejected.error },
          detail: `${rejected.code}: ${rejected.error}`,
        });
        continue;
      }

      const probe = await this.staticServeTracker.probeMount(socket, {
        installationId: row.id,
        agentId: botId,
        mount: mountPrefix,
      });
      checks.push({
        name: mountLabel,
        code: 'mount_readable',
        status: probe.ok ? 'pass' : 'fail',
        detailCode: probe.ok
          ? probe.status === 404
            ? 'mount_readable_empty'
            : 'mount_readable_http'
          : 'mount_probe_failed',
        params: { mount: mountPrefix, status: probe.status, detail: probe.detail },
        detail: probe.detail,
      });
    }

    const staticOrigin = this.config.staticOrigin;
    const isolated = this.hasIsolatedStaticOrigin();
    checks.push({
      name: 'Isolated static origin',
      code: 'isolated_origin',
      status: isolated ? 'pass' : 'fail',
      detailCode: isolated ? 'isolated_origin_active' : 'isolated_origin_missing',
      params: { origin: staticOrigin ?? '' },
      detail: isolated
        ? `Cross-origin static gateway active at ${staticOrigin}`
        : ISOLATED_ORIGIN_MISSING_DETAIL,
    });

    const ok = checks.every((c) => c.status === 'pass');
    const firstFailure = checks.find((c) => c.status === 'fail')?.detail ?? null;
    await this.prisma.workshopInstallation.update({
      where: { id: row.id },
      data: {
        lastTestedAt: new Date(),
        lastError: ok ? null : firstFailure,
        status: ok ? 'active' : 'degraded',
      },
    });

    return {
      ok,
      checks,
      syncState: this.staticServeTracker.getSyncState(row.id),
      recentLogs: this.staticServeTracker.getRecentAuditLogs(row.id),
    };
  }

  private hasIsolatedStaticOrigin(): boolean {
    const staticOrigin = this.config.staticOrigin;
    const mainOrigin = this.safeOrigin(this.config.betterAuthBaseUrl);
    return Boolean(staticOrigin && staticOrigin !== mainOrigin);
  }

  private async reconcileStatusAfterSync(
    row: { id: string; enabled: boolean; status?: string; lastError?: string | null },
    ack: BotStaticConfigAckPayload,
  ): Promise<void> {
    if (!row.enabled || !this.prisma.workshopInstallation?.update) return;
    const firstRejected = ack.rejectedMounts?.[0];
    if (!ack.ok || firstRejected) {
      const nextError = firstRejected
        ? `${firstRejected.code}: ${firstRejected.error}`
        : ack.error || 'Static serve sync rejected by bot';
      if (row.status !== 'degraded' || row.lastError !== nextError) {
        await this.prisma.workshopInstallation.update({
          where: { id: row.id },
          data: { status: 'degraded', lastError: nextError },
        });
      }
      return;
    }
    if (this.hasIsolatedStaticOrigin()) {
      if (row.status === 'degraded' || row.lastError) {
        await this.prisma.workshopInstallation.update({
          where: { id: row.id },
          data: { status: 'active', lastError: null },
        });
      }
      return;
    }
    if (row.status === 'degraded' && row.lastError && row.lastError !== ISOLATED_ORIGIN_MISSING_DETAIL) {
      await this.prisma.workshopInstallation.update({
        where: { id: row.id },
        data: { lastError: ISOLATED_ORIGIN_MISSING_DETAIL },
      });
    }
  }

  private nextRevision(installationId: string): number {
    const next = (this.revisions.get(installationId) ?? 0) + 1;
    this.revisions.set(installationId, next);
    return next;
  }

  private safeOrigin(rawUrl: string): string {
    try {
      return new URL(rawUrl).origin;
    } catch {
      return rawUrl;
    }
  }
}
