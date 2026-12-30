import { BadRequestException, Inject, Injectable, Optional } from '@nestjs/common';
import type { ChatPrismaClient } from '@bubai/db';
import { normalizeSitePluginConfig, type SitePluginConfig } from '@bubx/bot-adapters/workshop';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import { AppConfigService } from '../../config/app-config.service.js';

@Injectable()
export class WorkshopSiteService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    @Optional() private readonly config?: AppConfigService,
  ) {}

  async validateAndNormalizeConfig(
    organizationId: string | null,
    rawConfig: Record<string, unknown> | undefined,
    excludeInstallationId?: string,
    nextEnabled = true,
  ): Promise<SitePluginConfig> {
    const normalized = normalizeSitePluginConfig(rawConfig);
    if (normalized.scope === 'selected_bots' && normalized.botIds.length === 0) {
      throw new BadRequestException('Select at least one bot when scope is selected_bots');
    }

    if (organizationId && normalized.scope === 'selected_bots' && normalized.botIds.length > 0) {
      const profiles = await this.prisma.agentProfile.findMany({
        where: { agentId: { in: normalized.botIds } },
        select: { agentId: true, organizationId: true },
      });
      for (const profile of profiles) {
        const mismatch = this.config?.authRequired
          ? profile.organizationId !== organizationId
          : Boolean(profile.organizationId && profile.organizationId !== organizationId);
        if (mismatch) {
          throw new BadRequestException(`Bot "${profile.agentId}" does not belong to this workspace`);
        }
      }
    }

    if (nextEnabled) {
      const existing = await this.prisma.workshopInstallation.findFirst({
        where: {
          ...(organizationId ? { organizationId } : { organizationId: null }),
          pluginId: 'bub.site',
          enabled: true,
          ...(excludeInstallationId ? { id: { not: excludeInstallationId } } : {}),
        },
        select: { id: true },
      });
      if (existing) {
        throw new BadRequestException(
          'Site Hosting plugin is already enabled in this workspace; edit the existing installation instead',
        );
      }
    }

    return normalized;
  }

  async testInstallation(row: { id: string; organizationId: string | null; enabled: boolean; configJson: string }) {
    const cfg = normalizeSitePluginConfig(row.configJson);
    const siteCount = await this.prisma.botSite.count({
      where: row.organizationId ? { organizationId: row.organizationId } : { organizationId: null },
    });
    const origin = this.config?.siteOrigin ?? `${this.config?.betterAuthBaseUrl ?? ''}/__site`;
    return {
      ok: row.enabled,
      checks: [
        {
          name: 'Plugin status',
          status: row.enabled ? 'pass' : 'fail',
          detail: row.enabled
            ? `Enabled (${cfg.scope}, default visibility: ${cfg.defaultVisibility})`
            : 'Plugin installation is disabled',
        },
        {
          name: 'Site gateway origin',
          status: 'pass',
          detail: this.config?.siteOrigin
            ? `Isolated origin configured: ${origin}`
            : `Local fallback active: ${origin}`,
        },
        {
          name: 'Site SQLite engine',
          status: 'pass',
          detail: this.config?.siteDbWorker
            ? `Cloudflare DO SQLite (GA, stateless): ${this.config.siteDbWorker.url}`
            : `Local node:sqlite (${this.config?.siteDataDir ?? '.data/sites'})`,
        },
        {
          name: 'Workspace sites',
          status: 'pass',
          detail: `${siteCount} / ${cfg.maxSites} sites used (max DB ${cfg.maxDbSizeMb} MiB per site)`,
        },
      ],
    };
  }
}
