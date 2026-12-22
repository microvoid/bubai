import { ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { ChatPrismaClient } from '@bubai/db';
import {
  STATIC_SERVE_CAPABILITY,
  type BotTurnStaticServeContext,
} from '@bubx/bot-adapters/runtimes/cli/schema';
import { WorkspaceAccessPolicy } from '../../../auth/workspace-access.policy.js';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import { BotGatewayStaticServeTracker } from '../adapters/bot-gateway-static-serve.adapter.js';
import { BotGatewayAdapter } from '../adapters/bot-gateway.adapter.js';
import { StaticServeConfigPolicy } from '../policies/static-serve-config.policy.js';

@Injectable()
export class AgentCapabilitiesService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly config: AppConfigService,
    private readonly workspaceAccess: WorkspaceAccessPolicy,
    private readonly botGateway: BotGatewayAdapter,
    private readonly staticServeTracker: BotGatewayStaticServeTracker,
  ) {}

  async getAgentCapabilities(
    agentId: string,
    viewerUserId: string,
    organizationId: string | null,
  ) {
    if (!(await this.workspaceAccess.hasWorkspaceAccess(viewerUserId, organizationId))) {
      throw new ForbiddenException('Forbidden');
    }
    if (organizationId && !(await this.workspaceAccess.isOrgMember(agentId, organizationId))) {
      throw new NotFoundException('Agent not found');
    }

    const installations = await this.prisma.workshopInstallation.findMany({
      where: {
        botId: agentId,
        kind: 'bot-capability',
        ...(organizationId ? { organizationId } : {}),
      },
      orderBy: { createdAt: 'desc' },
    });

    const presence = this.botGateway.getAgentPresence(agentId);
    const botOnline = this.botGateway.isAgentOnline(agentId);
    const hello = this.staticServeTracker.getAgentHello(agentId);
    const protocolSupported = Boolean(
      presence?.capabilities?.includes(STATIC_SERVE_CAPABILITY) || hello?.protocolVersion === 1,
    );
    const baseUrl = this.config.betterAuthBaseUrl.replace(/\/+$/, '');

    const capabilities = installations.map((row) => {
      const normalized =
        row.pluginId === 'bub.static-serve'
          ? StaticServeConfigPolicy.normalizeConfig(row.configJson)
          : null;
      const syncState = this.staticServeTracker.getSyncState(row.id);
      const openBaseUrl = `${baseUrl}/api/static/open/${row.id}`;
      return {
        installationId: row.id,
        pluginId: row.pluginId,
        version: row.version,
        kind: row.kind,
        name: row.name,
        enabled: row.enabled,
        status: row.status,
        lastError: row.lastError,
        lastTestedAt: row.lastTestedAt,
        mode: normalized?.mode ?? row.transportMode ?? 'gateway_tunnel',
        openBaseUrl,
        staticOrigin: this.config.staticOrigin ?? null,
        botOnline,
        protocolSupported,
        allowedRoots: hello?.allowedRoots ?? [],
        appliedMounts: syncState?.appliedMounts ?? [],
        rejectedMounts: syncState?.rejectedMounts ?? [],
        syncState,
        recentAuditLogs: this.staticServeTracker.getRecentAuditLogs(row.id),
      };
    });

    return {
      agentId,
      botOnline,
      protocolSupported,
      allowedRoots: hello?.allowedRoots ?? [],
      capabilities,
    };
  }

  async resolveTurnStaticServeContext(
    agentId: string,
    organizationId: string | null,
    baseOutboundUrl: string,
  ): Promise<BotTurnStaticServeContext | undefined> {
    if (!this.prisma.workshopInstallation?.findFirst) return undefined;
    const row = await this.prisma.workshopInstallation.findFirst({
      where: {
        botId: agentId,
        pluginId: 'bub.static-serve',
        enabled: true,
        ...(organizationId ? { organizationId } : {}),
      },
      orderBy: { updatedAt: 'desc' },
    });
    if (!row) return undefined;

    const cfg = StaticServeConfigPolicy.normalizeConfig(row.configJson);
    const enabledMounts = cfg.mounts
      .filter((m) => m.enabled)
      .map((m) => ({ prefix: m.prefix, writable: !m.readOnly }));

    return {
      enabled: true,
      installationId: row.id,
      mode: cfg.mode,
      openBaseUrl: `${baseOutboundUrl.replace(/\/+$/, '')}/api/static/open/${row.id}`,
      autoPreviewAttachments: cfg.autoPreviewAttachments,
      mounts: enabledMounts,
    };
  }
}
