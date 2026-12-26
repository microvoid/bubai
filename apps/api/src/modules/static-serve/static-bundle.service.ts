import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  PayloadTooLargeException,
} from '@nestjs/common';
import { Prisma, type ChatPrismaClient } from '@bubai/db';
import type { Request, Response } from 'express';
import { WorkspaceAccessPolicy } from '../../auth/workspace-access.policy.js';
import { PRISMA_CLIENT, UPLOAD_STORAGE } from '../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../common/constants/patterns.js';
import type { ChannelRow } from '../../common/events/domain-events.js';
import { SecurityHeadersPolicy } from '../../common/security/security-headers.js';
import { AppConfigService } from '../../config/app-config.service.js';
import { UploadPathService } from '../../storage/upload-path.service.js';
import type { UploadStorage } from '../../storage/upload-storage.interface.js';
import { ChannelAccessPolicy } from '../channels/policies/channel-access.policy.js';
import { WorkspaceQuotaService } from '../quotas/workspace-quota.service.js';
import {
  BUNDLE_ACTIVE_HTML_SVG_EXT_RE,
  BUNDLE_ACTIVE_HTML_SVG_MIME_RE,
  BUNDLE_OPAQUE_SANDBOX_CSP,
  MAX_BUNDLE_FILES,
  MAX_BUNDLE_TEXT_PREVIEW_BYTES,
  MAX_BUNDLE_TOTAL_BYTES,
  STATIC_BUNDLE_MANIFEST_MIME,
  STATIC_BUNDLE_SCOPE,
  StaticBundlePolicy,
  type BundleUploadFileInput,
  type StoredBundleFileEntry,
  type StoredBundleManifest,
} from './static-bundle.policy.js';
import { StaticEmbedEscapePolicy } from './static-embed-escape.policy.js';
import { STATIC_SITE_COOKIE_NAME, StaticTicketPolicy } from './static-ticket.policy.js';

export { MAX_BUNDLE_FILES, MAX_BUNDLE_TOTAL_BYTES, STATIC_BUNDLE_SCOPE };
export type { BundleUploadFileInput };

@Injectable()
export class StaticBundleService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    @Inject(UPLOAD_STORAGE) private readonly storage: UploadStorage,
    private readonly config: AppConfigService,
    private readonly workspaceAccess: WorkspaceAccessPolicy,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly ticketPolicy: StaticTicketPolicy,
    @Optional() private readonly workspaceQuota?: WorkspaceQuotaService,
  ) {}

  async createBundle(params: {
    files: readonly BundleUploadFileInput[];
    pathsJson?: string;
    name?: string;
    entryFile?: string;
    kind?: string;
    botId?: string;
    authUserId: string | null;
    viewerUserId: string;
    authOrgId: string | null;
    turnChannelId: string | null;
    formChannelId?: string;
  }) {
    const files = params.files ?? [];
    if (!files.length) throw new BadRequestException('At least one bundle file is required');
    if (files.length > MAX_BUNDLE_FILES) {
      throw new PayloadTooLargeException(`Bundle exceeds maximum file count (${MAX_BUNDLE_FILES})`);
    }
    if (this.config.authRequired && !params.turnChannelId && !params.authUserId) {
      throw new ForbiddenException('Authentication required');
    }

    const channelId = params.turnChannelId ?? params.formChannelId;
    let privateChannelId: string | null = null;
    let orgId: string | null = params.authOrgId;
    if (channelId) {
      if (!UUID_REGEX.test(channelId)) throw new BadRequestException('Invalid channelId');
      const channel = (await this.prisma.channel.findUnique({ where: { id: channelId } })) as ChannelRow | null;
      if (
        !channel ||
        (!params.turnChannelId &&
          (!this.channelAccess.channelBelongsToOrg(channel, params.authOrgId) ||
            !(await this.workspaceAccess.hasWorkspaceAccess(params.viewerUserId, params.authOrgId)) ||
            !(await this.channelAccess.canReadChannel(channel, params.viewerUserId))))
      ) {
        throw new NotFoundException('Channel not found');
      }
      if (channel.kind === 'dm' || channel.visibility === 'private') privateChannelId = channel.id;
      orgId = channel.organizationId ?? params.authOrgId;
    } else if (
      this.config.authRequired &&
      !params.turnChannelId &&
      !(await this.workspaceAccess.hasWorkspaceAccess(params.viewerUserId, orgId))
    ) {
      throw new ForbiddenException('Workspace access denied');
    }

    const parsedPaths = StaticBundlePolicy.parseDeclaredPaths(params.pathsJson, files);
    const normalizedEntries: Array<{ file: BundleUploadFileInput; relPath: string; mimeType: string }> = [];
    const seenPaths = new Set<string>();
    let totalBytes = 0;

    for (let i = 0; i < files.length; i += 1) {
      const file = files[i]!;
      const relPath = StaticBundlePolicy.normalizeAndValidateRelPath(parsedPaths[i] ?? file.originalname);
      if (seenPaths.has(relPath)) throw new BadRequestException(`Duplicate bundle path: ${relPath}`);
      seenPaths.add(relPath);
      StaticBundlePolicy.assertSafeBundleRelPath(relPath);
      totalBytes += Math.max(0, file.size);
      if (totalBytes > MAX_BUNDLE_TOTAL_BYTES) {
        throw new PayloadTooLargeException(`Bundle exceeds maximum total size (${MAX_BUNDLE_TOTAL_BYTES} bytes)`);
      }
      normalizedEntries.push({
        file,
        relPath,
        mimeType: StaticBundlePolicy.resolveFileMime(relPath, file.mimetype),
      });
    }

    if (orgId) await this.workspaceQuota?.assertCanUpload(orgId, totalBytes);

    const bundleId = randomUUID();
    const orgSegment = orgId ? `organization/${orgId}` : 'global';
    const manifestFiles: Record<string, StoredBundleFileEntry> = {};

    for (const item of normalizedEntries) {
      const hash = createHash('sha256').update(item.relPath).digest('hex').slice(0, 12);
      const safeBase = UploadPathService.sanitizeStoredFilename(path.basename(item.relPath));
      const storedName = `sb-${bundleId}-${hash}-${safeBase}`;
      const objectPath = `${orgSegment}/static-bundles/${bundleId}/${item.relPath}`;
      const body =
        item.file.tempPath && !item.file.buffer
          ? { filePath: item.file.tempPath, size: item.file.size }
          : (item.file.buffer ?? Buffer.alloc(0));
      const stored = await this.storage.put(storedName, body, item.mimeType, { objectPath });
      manifestFiles[item.relPath] = {
        storedName,
        objectKey: stored.objectKey,
        mimeType: item.mimeType,
        size: item.file.size,
      };
    }

    const entryFile = StaticBundlePolicy.resolveEntryFile(params.entryFile, Object.keys(manifestFiles));
    const displayName = UploadPathService.normalizeDisplayFilename(
      params.name?.trim() || path.basename(entryFile) || 'site',
    );
    const manifest: StoredBundleManifest = {
      version: 1,
      bundleId,
      name: displayName,
      entryFile,
      fileCount: normalizedEntries.length,
      totalBytes,
      ...(params.botId?.trim() ? { botId: params.botId.trim() } : {}),
      files: manifestFiles,
    };
    const manifestStoredName = StaticBundlePolicy.manifestStoredName(bundleId);
    const manifestBuf = Buffer.from(JSON.stringify(manifest), 'utf8');
    const manifestStored = await this.storage.put(manifestStoredName, manifestBuf, STATIC_BUNDLE_MANIFEST_MIME, {
      objectPath: `${orgSegment}/static-bundles/${bundleId}/_manifest.json`,
    });

    await this.prisma.upload.create({
      data: {
        storedName: manifestStoredName,
        objectKey: manifestStored.objectKey,
        originalName: displayName,
        size: totalBytes,
        channelId: channelId ?? null,
        scope: STATIC_BUNDLE_SCOPE,
        sha256: createHash('sha256').update(manifestBuf).digest('hex'),
        mimeType: STATIC_BUNDLE_MANIFEST_MIME,
        privateChannelId,
        organizationId: orgId,
        uploadedByUserId: params.authUserId,
        pendingAttachment: manifest as unknown as Prisma.InputJsonValue,
      },
    });

    const { openUrl, attachment } = StaticBundlePolicy.buildAttachment({
      bundleId,
      displayName,
      entryFile,
      entryMime: manifestFiles[entryFile]?.mimeType || 'text/html; charset=utf-8',
      fileCount: normalizedEntries.length,
      totalBytes,
      kind: params.kind,
      botId: params.botId,
    });
    return { ok: true as const, bundleId, entryFile, fileCount: normalizedEntries.length, totalBytes, openUrl, attachment };
  }

  async openBundleResource(params: {
    bundleId: string;
    rawRelPath: string;
    authUserId: string | null;
    viewerUserId: string;
    orgId: string | null;
    embed?: boolean;
  }) {
    const { row, manifest } = await this.authorizeBundleRead(params);
    const resolvedRel = StaticBundlePolicy.resolveRequestedPath(params.rawRelPath, manifest);
    const ticket = this.ticketPolicy.issueBundleTicket({
      orgId: row.organizationId ?? null,
      bundleId: manifest.bundleId,
      userId: params.viewerUserId,
    });
    const { baseOrigin, isolated } = this.resolveStaticTargetOrigin();
    const prefix = isolated ? `${baseOrigin}/b/${manifest.bundleId}` : `/__static/b/${manifest.bundleId}`;
    const encodedRel = StaticBundlePolicy.encodeRelPath(resolvedRel);
    const embedSuffix = params.embed ? '&embed=1' : '';
    return {
      ok: true as const,
      url: `${prefix}/${encodedRel}?_bt=${encodeURIComponent(ticket)}${embedSuffix}`,
      isolated,
      expiresInSec: 60,
    };
  }

  async serveBundleTextPreview(
    res: Response,
    params: {
      bundleId: string;
      rawRelPath: string;
      authUserId: string | null;
      viewerUserId: string;
      orgId: string | null;
    },
  ): Promise<void> {
    const { manifest } = await this.authorizeBundleRead(params);
    const resolvedRel = StaticBundlePolicy.resolveRequestedPath(params.rawRelPath, manifest);
    const entry = manifest.files[resolvedRel];
    if (!entry) throw new NotFoundException('Bundle file not found');
    if (entry.size > MAX_BUNDLE_TEXT_PREVIEW_BYTES) {
      throw new PayloadTooLargeException('File exceeds inline text preview limit');
    }
    const readRes = await this.storage.get(entry.storedName, undefined, entry.objectKey);
    if (!readRes || !readRes.stream) throw new NotFoundException('Bundle file not found');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Content-Disposition', 'attachment');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.status(200);
    readRes.stream.pipe(res);
  }

  async serveBundleResource(
    req: Request,
    res: Response,
    params: { bundleId: string; rawRelPath: string; cookiePathPrefix: string; isolated: boolean },
  ): Promise<void> {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.status(405).json({ ok: false, error: 'Method not allowed' });
      return;
    }
    const { bundleId, rawRelPath, cookiePathPrefix, isolated } = params;
    if (!UUID_REGEX.test(bundleId)) {
      res.status(400).json({ ok: false, code: 'INVALID_BUNDLE_ID', error: 'Invalid bundleId' });
      return;
    }
    const rawTicket = typeof req.query?._bt === 'string' ? req.query._bt.trim() : '';
    if (rawTicket) {
      const consumed = this.ticketPolicy.consumeBundleTicket(rawTicket, bundleId);
      if (!consumed.ok) {
        res.status(403).json({ ok: false, code: 'INVALID_STATIC_TICKET', error: consumed.reason });
        return;
      }
      const cookieVal = this.ticketPolicy.issueBundleCookieValue({
        orgId: consumed.payload.orgId,
        bundleId: consumed.payload.bundleId,
        userId: consumed.payload.userId,
      });
      res.setHeader('Set-Cookie', this.ticketPolicy.buildBundleSetCookieHeader({
        value: cookieVal,
        bundleId,
        pathPrefix: cookiePathPrefix,
        secure: SecurityHeadersPolicy.isHttpsRequest(req, this.config.isProduction),
      }));
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.redirect(302, this.ticketPolicy.stripTicketFromUrl(req.originalUrl || req.url));
      return;
    }

    const cookieVal = this.ticketPolicy.parseCookie(req.headers.cookie, STATIC_SITE_COOKIE_NAME);
    if (!cookieVal) {
      res.status(401).json({ ok: false, code: 'STATIC_AUTH_REQUIRED', error: 'Static preview session cookie required' });
      return;
    }
    const verifiedCookie = this.ticketPolicy.verifyBundleCookieValue(cookieVal, bundleId);
    if (!verifiedCookie.ok) {
      res.status(403).json({ ok: false, code: 'INVALID_STATIC_SESSION', error: verifiedCookie.reason });
      return;
    }

    const loaded = await this.loadBundleRow(bundleId);
    if (!loaded) {
      res.status(404).json({ ok: false, code: 'BUNDLE_NOT_FOUND', error: 'Static bundle not found' });
      return;
    }
    if ((loaded.row.organizationId ?? null) !== (verifiedCookie.payload.orgId ?? null)) {
      res.status(403).json({ ok: false, code: 'WORKSPACE_MISMATCH', error: 'Session does not match bundle workspace' });
      return;
    }

    let resolvedRel: string;
    try {
      resolvedRel = StaticBundlePolicy.resolveRequestedPath(rawRelPath, loaded.manifest);
    } catch {
      res.status(400).json({ ok: false, code: 'INVALID_PATH', error: 'Invalid path' });
      return;
    }
    const entry = loaded.manifest.files[resolvedRel];
    if (!entry) {
      res.status(404).json({ ok: false, code: 'FILE_NOT_FOUND', error: 'File not found in bundle' });
      return;
    }

    const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined;
    const readRes = await this.storage.get(entry.storedName, rangeHeader, entry.objectKey);
    if (!readRes) {
      res.status(404).json({ ok: false, code: 'FILE_NOT_FOUND', error: 'File not found' });
      return;
    }

    const baseMime = entry.mimeType.split(';')[0]?.trim().toLowerCase() || 'application/octet-stream';
    const isHtmlOrSvg = BUNDLE_ACTIVE_HTML_SVG_MIME_RE.test(baseMime) || BUNDLE_ACTIVE_HTML_SVG_EXT_RE.test(resolvedRel);
    const frameAncestors = StaticBundlePolicy.buildFrameAncestors([
      this.config.betterAuthBaseUrl,
      this.config.publicUrl,
      ...(this.config.betterAuthTrustedOriginsEnv ?? []),
    ]);

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.setHeader('Content-Type', entry.mimeType);
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader(
      'Content-Security-Policy',
      !isolated && isHtmlOrSvg ? `${BUNDLE_OPAQUE_SANDBOX_CSP}; ${frameAncestors}` : frameAncestors,
    );

    const embed = StaticEmbedEscapePolicy.isEmbedRequested(req.query?.embed);
    const injectEmbed = StaticEmbedEscapePolicy.shouldInject({
      embed, method: req.method, status: readRes.status, contentType: entry.mimeType, hasRange: Boolean(rangeHeader),
    });

    for (const key of ['Content-Length', 'Content-Range', 'Accept-Ranges', 'ETag', 'Last-Modified'] as const) {
      let val: string | undefined = readRes.headers[key];
      if (val && injectEmbed && key === 'Content-Length') val = StaticEmbedEscapePolicy.adjustContentLength(val) ?? val;
      if (val && injectEmbed && key === 'ETag') val = StaticEmbedEscapePolicy.adjustEtag(val) ?? val;
      if (val) res.setHeader(key, val);
    }

    res.status(readRes.status);
    if (req.method === 'HEAD' || !readRes.stream) {
      readRes.stream?.destroy();
      res.end();
      return;
    }
    StaticEmbedEscapePolicy.pipeStreamWithOptionalInject(readRes.stream, res, injectEmbed);
  }

  private async authorizeBundleRead(params: {
    bundleId: string;
    authUserId: string | null;
    viewerUserId: string;
    orgId: string | null;
  }) {
    if (!UUID_REGEX.test(params.bundleId)) throw new BadRequestException('Invalid bundleId');
    if (this.config.authRequired && !params.authUserId) throw new ForbiddenException('Authentication required');
    const loaded = await this.loadBundleRow(params.bundleId);
    if (!loaded) throw new NotFoundException('Static bundle not found');
    const { row } = loaded;
    if ((row.organizationId ?? null) !== (params.orgId ?? null)) {
      throw new ForbiddenException('Bundle does not belong to active workspace');
    }
    if (this.config.authRequired && !(await this.workspaceAccess.hasWorkspaceAccess(params.viewerUserId, params.orgId))) {
      throw new ForbiddenException('Workspace access denied');
    }
    if (row.privateChannelId) {
      const ch = (await this.prisma.channel.findUnique({ where: { id: row.privateChannelId } })) as ChannelRow | null;
      if (!ch || !this.channelAccess.channelBelongsToOrg(ch, params.orgId) || !(await this.channelAccess.canReadChannel(ch, params.viewerUserId))) {
        throw new ForbiddenException('Channel access denied');
      }
    }
    return loaded;
  }

  private async loadBundleRow(bundleId: string) {
    const row = await this.prisma.upload.findUnique({ where: { storedName: StaticBundlePolicy.manifestStoredName(bundleId) } });
    if (!row || row.scope !== STATIC_BUNDLE_SCOPE) return null;
    const raw = row.pendingAttachment as unknown as Partial<StoredBundleManifest> | null;
    if (!raw || raw.version !== 1 || raw.bundleId !== bundleId || !raw.files || typeof raw.files !== 'object') {
      return null;
    }
    return { row, manifest: raw as StoredBundleManifest };
  }

  private resolveStaticTargetOrigin(): { baseOrigin: string; isolated: boolean } {
    const staticOrigin = this.config.staticOrigin;
    const mainOrigin = this.safeOrigin(this.config.betterAuthBaseUrl);
    return staticOrigin && staticOrigin !== mainOrigin
      ? { baseOrigin: staticOrigin, isolated: true }
      : { baseOrigin: mainOrigin, isolated: false };
  }

  private safeOrigin(rawUrl: string): string {
    try { return new URL(rawUrl).origin; } catch { return rawUrl; }
  }
}
