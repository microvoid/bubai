import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { ChatPrismaClient } from '@bubai/db';
import {
  evaluateSiteSecurityWarnings,
  normalizeSiteDbPolicy,
  normalizeSiteVisibility,
  type SiteDbPolicy,
  type SiteSecurityWarning,
  type SiteVisibility,
} from '@bubx/bot-adapters/workshop';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../common/constants/patterns.js';
import { AppConfigService } from '../../config/app-config.service.js';
import type { SiteActor } from './site-access.guard.js';
import { SitePolicy } from './site.policy.js';
import { SiteSqliteQueryService } from './site-sqlite-query.service.js';
import { SiteSqliteService } from './site-sqlite.service.js';
import { SiteTicketPolicy } from './site-ticket.policy.js';

export interface SiteDto {
  id: string;
  organizationId: string | null;
  slug: string;
  name: string;
  description: string;
  botId: string | null;
  ownerUserId: string;
  visibility: SiteVisibility;
  enabled: boolean;
  aclVersion: number;
  activeVersion: number;
  spaFallback: boolean;
  dbPolicy: SiteDbPolicy;
  securityWarnings: SiteSecurityWarning[];
  dbSnapshotKey: string | null;
  dbSizeBytes: number;
  staticSizeBytes: number;
  url: string;
  shareUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

@Injectable()
export class SiteManagementService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly config: AppConfigService,
    private readonly ticketPolicy: SiteTicketPolicy,
    private readonly sqlite: SiteSqliteService,
    private readonly sqliteQuery: SiteSqliteQueryService,
  ) {}

  buildSitePublicBase(): { origin: string; pathPrefix: string; isolated: boolean } {
    if (this.config.siteOrigin) {
      return { origin: this.config.siteOrigin, pathPrefix: '', isolated: true };
    }
    return {
      origin: this.config.betterAuthBaseUrl.replace(/\/+$/, ''),
      pathPrefix: '/__site',
      isolated: false,
    };
  }

  buildSiteUrl(slug: string): string {
    const base = this.buildSitePublicBase();
    return `${base.origin}${base.pathPrefix}/${encodeURIComponent(slug)}/`;
  }

  formatSite(row: {
    id: string;
    organizationId: string | null;
    slug: string;
    name: string;
    description: string;
    botId: string | null;
    ownerUserId: string;
    visibility: string;
    enabled: boolean;
    aclVersion: number;
    linkTokenEnc: string | null;
    activeVersion: number;
    spaFallback: boolean;
    dbPolicyJson: string;
    dbSnapshotKey: string | null;
    dbSizeBytes: bigint;
    staticSizeBytes: bigint;
    createdAt: Date;
    updatedAt: Date;
  }): SiteDto {
    const visibility = normalizeSiteVisibility(row.visibility, 'workspace');
    const dbPolicy = normalizeSiteDbPolicy(row.dbPolicyJson);
    const securityWarnings = evaluateSiteSecurityWarnings(visibility, dbPolicy);
    const url = this.buildSiteUrl(row.slug);
    let shareUrl: string | null = null;
    if (visibility === 'link' && row.linkTokenEnc) {
      const token = this.ticketPolicy.decryptLinkToken(row.linkTokenEnc);
      if (token) shareUrl = `${url}?k=${encodeURIComponent(token)}`;
    }
    return {
      id: row.id,
      organizationId: row.organizationId,
      slug: row.slug,
      name: row.name,
      description: row.description,
      botId: row.botId,
      ownerUserId: row.ownerUserId,
      visibility,
      enabled: row.enabled,
      aclVersion: row.aclVersion,
      activeVersion: row.activeVersion,
      spaFallback: row.spaFallback,
      dbPolicy,
      securityWarnings,
      dbSnapshotKey: row.dbSnapshotKey,
      dbSizeBytes: Number(row.dbSizeBytes),
      staticSizeBytes: Number(row.staticSizeBytes),
      url,
      shareUrl,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  async listSites(actor: SiteActor): Promise<{
    sites: SiteDto[];
    siteOrigin: string | null;
    publicBaseUrl: string;
    isolatedOrigin: boolean;
  }> {
    const rows = await this.prisma.botSite.findMany({
      where: actor.orgId ? { organizationId: actor.orgId } : { organizationId: null },
      orderBy: { updatedAt: 'desc' },
    });
    const base = this.buildSitePublicBase();
    const visible = rows.filter(
      (row) =>
        row.visibility !== 'private' ||
        row.ownerUserId === actor.userId ||
        actor.role === 'owner' ||
        actor.role === 'admin',
    );
    return {
      sites: visible.map((row) => this.formatSite(row)),
      siteOrigin: this.config.siteOrigin ?? null,
      publicBaseUrl: `${base.origin}${base.pathPrefix}`,
      isolatedOrigin: base.isolated,
    };
  }

  async requireSiteForActor(actor: SiteActor, idOrSlug: string) {
    const raw = idOrSlug.trim();
    const row = UUID_REGEX.test(raw)
      ? await this.prisma.botSite.findUnique({ where: { id: raw } })
      : await this.prisma.botSite.findUnique({ where: { slug: raw.toLowerCase() } });
    if (!row) throw new NotFoundException('Site not found');
    const orgMismatch = actor.orgId ? row.organizationId !== actor.orgId : row.organizationId !== null;
    if (orgMismatch) throw new NotFoundException('Site not found');
    if (
      row.visibility === 'private' &&
      row.ownerUserId !== actor.userId &&
      actor.role !== 'owner' &&
      actor.role !== 'admin'
    ) {
      throw new ForbiddenException('Only the site owner can manage this private site');
    }
    return row;
  }

  async assertSiteCountQuota(actor: SiteActor): Promise<void> {
    const count = await this.prisma.botSite.count({
      where: actor.orgId ? { organizationId: actor.orgId } : { organizationId: null },
    });
    if (count >= actor.pluginConfig.maxSites) {
      throw new ForbiddenException(`Workspace site limit reached (${actor.pluginConfig.maxSites})`);
    }
  }

  async createSite(
    actor: SiteActor,
    input: {
      slug: string;
      name?: string;
      description?: string;
      visibility?: SiteVisibility;
      spaFallback?: boolean;
      dbPolicy?: SiteDbPolicy;
      schemaSql?: string;
    },
  ): Promise<{ site: SiteDto }> {
    const slugCheck = SitePolicy.validateSlug(input.slug);
    if (!slugCheck.ok) throw new BadRequestException(slugCheck.error);
    await this.assertSiteCountQuota(actor);

    const existing = await this.prisma.botSite.findUnique({ where: { slug: slugCheck.slug } });
    if (existing) throw new ConflictException(`Slug "${slugCheck.slug}" is already taken`);

    const visibility = normalizeSiteVisibility(input.visibility, actor.pluginConfig.defaultVisibility);
    const linkToken = visibility === 'link' ? SitePolicy.generateLinkToken() : null;
    const dbPolicy = normalizeSiteDbPolicy(input.dbPolicy);

    const created = await this.prisma.botSite.create({
      data: {
        organizationId: actor.orgId,
        slug: slugCheck.slug,
        name: input.name?.trim() || slugCheck.slug,
        description: input.description?.trim() || '',
        botId: actor.botId,
        ownerUserId: actor.userId,
        visibility,
        enabled: true,
        aclVersion: 1,
        linkTokenHash: linkToken?.hash ?? null,
        linkTokenEnc: linkToken ? this.ticketPolicy.encryptLinkToken(linkToken.token) : null,
        activeVersion: 0,
        spaFallback: Boolean(input.spaFallback),
        dbPolicyJson: JSON.stringify(dbPolicy),
      },
    });

    if (input.schemaSql?.trim()) {
      const { dbSizeBytes } = await this.sqliteQuery.executeAdminSql(created.id, input.schemaSql, {
        maxDbSizeBytes: actor.pluginConfig.maxDbSizeMb * 1024 * 1024,
      });
      const updated = await this.prisma.botSite.update({
        where: { id: created.id },
        data: { dbSizeBytes: BigInt(dbSizeBytes), updatedAt: new Date() },
      });
      return { site: this.formatSite(updated) };
    }
    return { site: this.formatSite(created) };
  }

  async updateSite(
    actor: SiteActor,
    idOrSlug: string,
    patch: {
      name?: string;
      description?: string;
      visibility?: SiteVisibility;
      enabled?: boolean;
      spaFallback?: boolean;
      dbPolicy?: SiteDbPolicy;
      rotateLink?: boolean;
    },
  ): Promise<{ site: SiteDto }> {
    const existing = await this.requireSiteForActor(actor, idOrSlug);
    const nextVisibility = patch.visibility
      ? normalizeSiteVisibility(patch.visibility, normalizeSiteVisibility(existing.visibility))
      : normalizeSiteVisibility(existing.visibility);
    const nextEnabled = patch.enabled !== undefined ? Boolean(patch.enabled) : existing.enabled;

    let linkTokenHash = existing.linkTokenHash;
    let linkTokenEnc = existing.linkTokenEnc;
    const mustBumpAcl =
      nextVisibility !== existing.visibility ||
      nextEnabled !== existing.enabled ||
      Boolean(patch.rotateLink);

    if (nextVisibility === 'link' && (!linkTokenHash || patch.rotateLink)) {
      const gen = SitePolicy.generateLinkToken();
      linkTokenHash = gen.hash;
      linkTokenEnc = this.ticketPolicy.encryptLinkToken(gen.token);
    }

    const updated = await this.prisma.botSite.update({
      where: { id: existing.id },
      data: {
        name: patch.name?.trim() || existing.name,
        description: patch.description !== undefined ? patch.description.trim() : existing.description,
        visibility: nextVisibility,
        enabled: nextEnabled,
        aclVersion: mustBumpAcl ? existing.aclVersion + 1 : existing.aclVersion,
        linkTokenHash,
        linkTokenEnc,
        spaFallback: patch.spaFallback !== undefined ? Boolean(patch.spaFallback) : existing.spaFallback,
        dbPolicyJson: patch.dbPolicy ? JSON.stringify(normalizeSiteDbPolicy(patch.dbPolicy)) : existing.dbPolicyJson,
        updatedAt: new Date(),
      },
    });
    return { site: this.formatSite(updated) };
  }

  async listDeployments(actor: SiteActor, idOrSlug: string) {
    const site = await this.requireSiteForActor(actor, idOrSlug);
    const rows = await this.prisma.botSiteDeployment.findMany({
      where: { siteId: site.id },
      orderBy: { version: 'desc' },
      take: 30,
    });
    return {
      siteId: site.id,
      activeVersion: site.activeVersion,
      deployments: rows.map((row) => ({
        id: row.id,
        version: row.version,
        fileCount: row.fileCount,
        totalBytes: Number(row.totalBytes),
        createdByUserId: row.createdByUserId,
        createdByBotId: row.createdByBotId,
        note: row.note,
        active: row.version === site.activeVersion,
        createdAt: row.createdAt.toISOString(),
      })),
    };
  }

  async rollbackSite(actor: SiteActor, idOrSlug: string, version: number): Promise<{ site: SiteDto }> {
    const site = await this.requireSiteForActor(actor, idOrSlug);
    const target = await this.prisma.botSiteDeployment.findUnique({
      where: { siteId_version: { siteId: site.id, version } },
    });
    if (!target) throw new NotFoundException(`Deployment version v${version} not found`);
    const updated = await this.prisma.botSite.update({
      where: { id: site.id },
      data: {
        activeVersion: target.version,
        staticSizeBytes: target.totalBytes,
        updatedAt: new Date(),
      },
    });
    return { site: this.formatSite(updated) };
  }

  async deleteSite(actor: SiteActor, idOrSlug: string): Promise<{ ok: true; id: string; slug: string }> {
    const site = await this.requireSiteForActor(actor, idOrSlug);
    await this.prisma.botSite.delete({ where: { id: site.id } });
    await this.sqlite.removeSiteDatabase(site.id);
    return { ok: true, id: site.id, slug: site.slug };
  }

  async recordDbStats(siteId: string, dbSizeBytes: number, snapshotKey?: string): Promise<void> {
    await this.prisma.botSite.update({
      where: { id: siteId },
      data: {
        dbSizeBytes: BigInt(dbSizeBytes),
        ...(snapshotKey ? { dbSnapshotKey: snapshotKey } : {}),
        updatedAt: new Date(),
      },
    });
  }
}
