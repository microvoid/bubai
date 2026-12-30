import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  PayloadTooLargeException,
} from '@nestjs/common';
import type { ChatPrismaClient } from '@bubai/db';
import { normalizeSiteDbPolicy, normalizeSiteVisibility } from '@bubx/bot-adapters/workshop';
import { PRISMA_CLIENT, UPLOAD_STORAGE } from '../../common/constants/injection-tokens.js';
import type { UploadStorage } from '../../storage/upload-storage.interface.js';
import type { SiteActor } from './site-access.guard.js';
import { SiteManagementService, type SiteDto } from './site-management.service.js';
import {
  MAX_SITE_FILES,
  MAX_SITE_TOTAL_BYTES,
  SitePolicy,
  type SiteDeploymentManifest,
  type SiteManifestFileEntry,
} from './site.policy.js';
import { SiteSqliteQueryService } from './site-sqlite-query.service.js';
import { SiteTicketPolicy } from './site-ticket.policy.js';

export interface SiteUploadFileInput {
  originalname: string;
  mimetype: string;
  size: number;
  buffer?: Buffer;
  path?: string;
}

@Injectable()
export class SitePublishService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    @Inject(UPLOAD_STORAGE) private readonly storage: UploadStorage,
    private readonly management: SiteManagementService,
    private readonly ticketPolicy: SiteTicketPolicy,
    private readonly sqliteQuery: SiteSqliteQueryService,
  ) {}

  async publishSite(
    actor: SiteActor,
    params: {
      slug: string;
      name?: string;
      description?: string;
      visibility?: string;
      spaFallback?: boolean;
      configJson?: string;
      schemaSql?: string;
      note?: string;
      pathsJson?: string;
      files: readonly SiteUploadFileInput[];
    },
  ): Promise<{ site: SiteDto; deployment: { version: number; fileCount: number; totalBytes: number } }> {
    const slugCheck = SitePolicy.validateSlug(params.slug);
    if (!slugCheck.ok) throw new BadRequestException(slugCheck.error);
    if (!params.files.length) throw new BadRequestException('At least one file is required to publish a site');
    if (params.files.length > MAX_SITE_FILES) {
      throw new PayloadTooLargeException(`Site exceeds maximum file count (${MAX_SITE_FILES})`);
    }

    const parsedCfg = SitePolicy.parseSiteConfigJson(params.configJson);
    const relPaths = this.resolveUploadPaths(params.files, params.pathsJson);

    let totalBytes = 0;
    for (const file of params.files) totalBytes += file.size;
    if (totalBytes > MAX_SITE_TOTAL_BYTES) {
      throw new PayloadTooLargeException(`Site bundle exceeds ${Math.round(MAX_SITE_TOTAL_BYTES / 1024 / 1024)} MiB`);
    }

    let site = await this.prisma.botSite.findUnique({ where: { slug: slugCheck.slug } });
    if (site) {
      const orgMismatch = actor.orgId ? site.organizationId !== actor.orgId : site.organizationId !== null;
      if (orgMismatch) throw new ConflictException(`Slug "${slugCheck.slug}" is already taken`);
      if (
        site.visibility === 'private' &&
        site.ownerUserId !== actor.userId &&
        actor.role !== 'owner' &&
        actor.role !== 'admin'
      ) {
        throw new ForbiddenException('Only the site owner can republish this private site');
      }
    } else {
      await this.management.assertSiteCountQuota(actor);
      const initialVis = normalizeSiteVisibility(
        params.visibility ?? parsedCfg.visibility,
        actor.pluginConfig.defaultVisibility,
      );
      const linkToken = initialVis === 'link' ? SitePolicy.generateLinkToken() : null;
      site = await this.prisma.botSite.create({
        data: {
          organizationId: actor.orgId,
          slug: slugCheck.slug,
          name: params.name?.trim() || parsedCfg.name || slugCheck.slug,
          description: params.description?.trim() ?? parsedCfg.description ?? '',
          botId: actor.botId,
          ownerUserId: actor.userId,
          visibility: initialVis,
          enabled: true,
          aclVersion: 1,
          linkTokenHash: linkToken?.hash ?? null,
          linkTokenEnc: linkToken ? this.ticketPolicy.encryptLinkToken(linkToken.token) : null,
          activeVersion: 0,
          spaFallback: params.spaFallback ?? parsedCfg.spaFallback ?? false,
          dbPolicyJson: JSON.stringify(parsedCfg.dbPolicy ?? normalizeSiteDbPolicy(null)),
        },
      });
    }

    const latest = await this.prisma.botSiteDeployment.findFirst({
      where: { siteId: site.id },
      orderBy: { version: 'desc' },
      select: { version: true },
    });
    const nextVersion = (latest?.version ?? site.activeVersion) + 1;

    const manifestFiles: Record<string, SiteManifestFileEntry> = {};
    for (let i = 0; i < params.files.length; i += 1) {
      const file = params.files[i]!;
      const relPath = relPaths[i]!;
      const bytes = file.buffer ?? (file.path ? fs.readFileSync(file.path) : Buffer.alloc(0));
      const mimeType = SitePolicy.detectMimeType(relPath, file.mimetype);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const storedName = `${site.id}-v${nextVersion}-${randomUUID().slice(0, 8)}-${relPath.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(-80)}`;
      const objectPath = `sites/${site.id}/v${nextVersion}/${relPath}`;
      const put = await this.storage.put(storedName, bytes, mimeType, { objectPath });
      manifestFiles[relPath] = { objectKey: put.objectKey, storedName, mimeType, size: bytes.length, sha256 };
    }

    const entryFile = manifestFiles['index.html']
      ? 'index.html'
      : Object.keys(manifestFiles).find((k) => k.endsWith('.html')) ?? Object.keys(manifestFiles)[0] ?? 'index.html';
    const manifest: SiteDeploymentManifest = {
      v: 1,
      entryFile,
      fileCount: params.files.length,
      totalBytes,
      files: manifestFiles,
    };

    await this.prisma.botSiteDeployment.create({
      data: {
        siteId: site.id,
        version: nextVersion,
        manifestJson: JSON.stringify(manifest),
        fileCount: params.files.length,
        totalBytes: BigInt(totalBytes),
        createdByUserId: actor.kind === 'user' ? actor.userId : null,
        createdByBotId: actor.botId,
        note: params.note?.trim().slice(0, 200) || '',
      },
    });

    let dbSizeBytes = Number(site.dbSizeBytes);
    if (params.schemaSql?.trim()) {
      const res = await this.sqliteQuery.executeAdminSql(site.id, params.schemaSql, {
        snapshotKey: site.dbSnapshotKey,
        maxDbSizeBytes: actor.pluginConfig.maxDbSizeMb * 1024 * 1024,
      });
      dbSizeBytes = res.dbSizeBytes;
    }

    const nextVisibility = params.visibility
      ? normalizeSiteVisibility(params.visibility, normalizeSiteVisibility(site.visibility))
      : parsedCfg.visibility ?? normalizeSiteVisibility(site.visibility);
    const visibilityChanged = nextVisibility !== site.visibility;
    let linkTokenHash = site.linkTokenHash;
    let linkTokenEnc = site.linkTokenEnc;
    if (nextVisibility === 'link' && !linkTokenHash) {
      const gen = SitePolicy.generateLinkToken();
      linkTokenHash = gen.hash;
      linkTokenEnc = this.ticketPolicy.encryptLinkToken(gen.token);
    }

    const updated = await this.prisma.botSite.update({
      where: { id: site.id },
      data: {
        name: params.name?.trim() || parsedCfg.name || site.name,
        description:
          params.description !== undefined ? params.description.trim() : parsedCfg.description ?? site.description,
        botId: actor.botId ?? site.botId,
        visibility: nextVisibility,
        aclVersion: visibilityChanged ? site.aclVersion + 1 : site.aclVersion,
        linkTokenHash,
        linkTokenEnc,
        activeVersion: nextVersion,
        spaFallback: params.spaFallback ?? parsedCfg.spaFallback ?? site.spaFallback,
        dbPolicyJson: parsedCfg.dbPolicy ? JSON.stringify(parsedCfg.dbPolicy) : site.dbPolicyJson,
        dbSizeBytes: BigInt(dbSizeBytes),
        staticSizeBytes: BigInt(totalBytes),
        updatedAt: new Date(),
      },
    });

    return {
      site: this.management.formatSite(updated),
      deployment: { version: nextVersion, fileCount: params.files.length, totalBytes },
    };
  }

  private resolveUploadPaths(files: readonly SiteUploadFileInput[], pathsJson?: string): string[] {
    let customPaths: string[] | null = null;
    if (pathsJson?.trim()) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(pathsJson);
      } catch {
        throw new BadRequestException('pathsJson must be a valid JSON array');
      }
      if (!Array.isArray(parsed) || parsed.length !== files.length) {
        throw new BadRequestException('pathsJson length must match uploaded file count');
      }
      customPaths = parsed.map((item) => String(item ?? ''));
    }
    const seen = new Set<string>();
    const resolved: string[] = [];
    for (let i = 0; i < files.length; i += 1) {
      const raw = customPaths ? customPaths[i]! : files[i]!.originalname;
      const check = SitePolicy.normalizeRelativePath(raw);
      if (!check.ok) throw new BadRequestException(check.error);
      if (seen.has(check.relPath)) throw new BadRequestException(`Duplicate file path "${check.relPath}"`);
      seen.add(check.relPath);
      resolved.push(check.relPath);
    }
    return resolved;
  }
}
