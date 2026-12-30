import path from 'node:path';
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { ChatPrismaClient } from '@bubai/db';
import type { Request, Response } from 'express';
import mime from 'mime-types';
import { WorkspaceAccessPolicy } from '../../auth/workspace-access.policy.js';
import { PRISMA_CLIENT, UPLOAD_STORAGE } from '../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../common/constants/patterns.js';
import type { ChannelRow } from '../../common/events/domain-events.js';
import { SecurityHeadersPolicy } from '../../common/security/security-headers.js';
import { AppConfigService } from '../../config/app-config.service.js';
import type { UploadStorage } from '../../storage/upload-storage.interface.js';
import { BotGatewayStaticServeTracker, StaticServeStreamError } from '../agents/adapters/bot-gateway-static-serve.adapter.js';
import { BotGatewayAdapter } from '../agents/adapters/bot-gateway.adapter.js';
import { StaticServeConfigPolicy } from '../agents/policies/static-serve-config.policy.js';
import { ChannelAccessPolicy } from '../channels/policies/channel-access.policy.js';
import { UploadsService } from '../uploads/services/uploads.service.js';
import { STATIC_SITE_COOKIE_NAME, StaticTicketPolicy } from './static-ticket.policy.js';
import { StaticEmbedEscapePolicy } from './static-embed-escape.policy.js';
import { StaticUpstreamService } from './static-upstream.service.js';

const OPAQUE_SANDBOX_CSP = 'sandbox allow-scripts allow-forms allow-popups';
const ACTIVE_HTML_SVG_MIME_RE = /^(?:text\/html|application\/xhtml\+xml|image\/svg\+xml)$/i;
const ACTIVE_HTML_SVG_EXT_RE = /\.(?:html?|xhtml|svg)$/i;

@Injectable()
export class StaticGatewayService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    @Inject(UPLOAD_STORAGE) private readonly storage: UploadStorage,
    private readonly config: AppConfigService,
    private readonly workspaceAccess: WorkspaceAccessPolicy,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly uploadsService: UploadsService,
    private readonly botGateway: BotGatewayAdapter,
    private readonly staticServeTracker: BotGatewayStaticServeTracker,
    private readonly ticketPolicy: StaticTicketPolicy,
    private readonly upstreamService: StaticUpstreamService,
  ) {}

  async openSiteResource(params: {
    installationId: string; mount: string; rawRelPath: string;
    authUserId: string | null; viewerUserId: string; orgId: string | null; channelId?: string; embed?: boolean;
  }) {
    const { installationId, mount, rawRelPath, viewerUserId, orgId, channelId } = params;
    if (!UUID_REGEX.test(installationId)) throw new BadRequestException('Invalid installationId');
    if (this.config.authRequired && !params.authUserId) throw new ForbiddenException('Authentication required');
    if (!(await this.workspaceAccess.hasWorkspaceAccess(viewerUserId, orgId))) throw new ForbiddenException('Workspace access denied');

    const row = await this.prisma.workshopInstallation.findUnique({ where: { id: installationId } });
    if (!row || !row.enabled || row.pluginId !== 'bub.static-serve') throw new NotFoundException('Static serve installation not found or disabled');
    if ((row.organizationId ?? null) !== (orgId ?? null)) throw new ForbiddenException('Installation does not belong to active workspace');

    const normalized = StaticServeConfigPolicy.normalizeConfig(row.configJson);
    const scope = normalized.accessPolicy.scope;
    if (scope === 'channel' || channelId) {
      const targetChannelId = channelId?.trim() || '';
      if (!targetChannelId || !UUID_REGEX.test(targetChannelId)) throw new ForbiddenException('Channel access verification required');
      const ch = (await this.prisma.channel.findUnique({ where: { id: targetChannelId } })) as ChannelRow | null;
      if (!ch || !this.channelAccess.channelBelongsToOrg(ch, orgId) || !(await this.channelAccess.canReadChannel(ch, viewerUserId))) {
        throw new ForbiddenException('Channel access denied');
      }
    }
    if (!normalized.mounts.find((m) => m.prefix === mount && m.enabled)) throw new NotFoundException(`Mount "${mount}" is not enabled`);
    if (normalized.mode === 'gateway_tunnel') {
      const botId = row.botId?.trim() || '';
      const socket = botId ? this.botGateway.getStaticServeSocket(botId) : undefined;
      if (!socket || !socket.online) {
        throw new ServiceUnavailableException({ code: 'BOT_OFFLINE', message: 'Target bot is currently offline' });
      }
    }

    const encodedRel = this.validateAndEncodeRelPath(rawRelPath);
    const ticket = this.ticketPolicy.issueSiteTicket({
      orgId: row.organizationId ?? null, installationId: row.id, userId: viewerUserId, scope,
      ...(channelId ? { channelId } : {}),
    });
    const { baseOrigin, isolated } = this.resolveStaticTargetOrigin();
    const pathPrefix = isolated ? `${baseOrigin}/s/${row.id}/${encodeURIComponent(mount)}` : `/__static/s/${row.id}/${encodeURIComponent(mount)}`;
    const embedSuffix = params.embed ? '&embed=1' : '';
    return { ok: true, url: `${pathPrefix}${encodedRel ? `/${encodedRel}` : '/'}?_bt=${encodeURIComponent(ticket)}${embedSuffix}`, isolated, expiresInSec: 60 };
  }

  async openUploadPreview(params: {
    rawStoredName: string;
    authUserId: string | null;
    viewerUserId: string;
    authOrgId: string | null;
    turnChannelId: string | null;
    embed?: boolean;
  }) {
    const { filename, meta, sharedAvatarType } = await this.uploadsService.authorizeFileRead({
      rawFilename: params.rawStoredName,
      authUserId: params.authUserId,
      viewerUserId: params.viewerUserId,
      authOrgId: params.authOrgId,
      turnChannelId: params.turnChannelId,
    });

    const displayName = meta?.originalName || filename;
    const token = this.ticketPolicy.issueUploadPreviewToken({
      storedName: filename,
      objectKey: meta?.objectKey ?? null,
      originalName: displayName,
      mimeType: sharedAvatarType ?? meta?.mimeType ?? null,
      orgId: meta?.organizationId ?? params.authOrgId,
      userId: params.authUserId ?? params.viewerUserId,
    });

    const { baseOrigin, isolated } = this.resolveStaticTargetOrigin();
    const safeFileSeg = encodeURIComponent(path.basename(displayName) || filename);
    const embedQuery = params.embed ? '?embed=1' : '';
    const prefix = isolated ? `${baseOrigin}/u` : '/__static/u';
    return { ok: true, url: `${prefix}/${encodeURIComponent(token)}/${safeFileSeg}${embedQuery}`, isolated, expiresInSec: 600 };
  }

  async serveUploadPreview(req: Request, res: Response, rawToken: string, rawFilename: string): Promise<void> {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.status(405).json({ ok: false, error: 'Method not allowed' });
      return;
    }
    const verified = this.ticketPolicy.verifyUploadPreviewToken(rawToken);
    if (!verified.ok) {
      res.status(403).json({ ok: false, code: 'INVALID_UPLOAD_TOKEN', error: verified.reason });
      return;
    }

    const { payload } = verified;
    const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined;
    const result = await this.storage.get(payload.storedName, rangeHeader, payload.objectKey);
    if (!result) {
      res.status(404).json({ ok: false, code: 'FILE_NOT_FOUND', error: 'File not found' });
      return;
    }

    const displayHint = payload.originalName || rawFilename || payload.storedName;
    const rawMime = this.resolveUploadPreviewMime(payload.mimeType, result.headers['Content-Type'], displayHint);
    const baseMime = rawMime.split(';')[0]?.trim().toLowerCase() || 'application/octet-stream';
    const isHtmlOrSvg = ACTIVE_HTML_SVG_MIME_RE.test(baseMime) || ACTIVE_HTML_SVG_EXT_RE.test(displayHint);

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Type', rawMime);
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('Content-Security-Policy', isHtmlOrSvg ? `${OPAQUE_SANDBOX_CSP}; ${this.buildFrameAncestors()}` : this.buildFrameAncestors());

    const embed = StaticEmbedEscapePolicy.isEmbedRequested(req.query?.embed);
    const injectEmbed = StaticEmbedEscapePolicy.shouldInject({
      embed, method: req.method, status: result.status, contentType: rawMime, hasRange: Boolean(rangeHeader),
    });

    for (const key of ['Content-Length', 'Content-Range', 'Accept-Ranges', 'ETag', 'Last-Modified'] as const) {
      let val: string | undefined = result.headers[key];
      if (val && injectEmbed && key === 'Content-Length') val = StaticEmbedEscapePolicy.adjustContentLength(val) ?? val;
      if (val && injectEmbed && key === 'ETag') val = StaticEmbedEscapePolicy.adjustEtag(val) ?? val;
      if (val) res.setHeader(key, val);
    }

    res.status(result.status);
    if (req.method === 'HEAD' || !result.stream) {
      result.stream?.destroy();
      res.end();
      return;
    }
    StaticEmbedEscapePolicy.pipeStreamWithOptionalInject(result.stream, res, injectEmbed);
  }

  async serveSiteResource(
    req: Request,
    res: Response,
    params: {
      installationId: string;
      mount: string;
      rawRelPath: string;
      cookiePathPrefix: string;
      isolated: boolean;
    },
  ): Promise<void> {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.status(405).json({ ok: false, error: 'Method not allowed' });
      return;
    }

    const { installationId, mount, rawRelPath, cookiePathPrefix, isolated } = params;
    const startedAt = Date.now();
    const rawTicket = typeof req.query?._bt === 'string' ? req.query._bt.trim() : '';

    if (rawTicket) {
      const consumed = this.ticketPolicy.consumeSiteTicket(rawTicket, installationId);
      if (!consumed.ok) {
        res.status(403).json({ ok: false, code: 'INVALID_STATIC_TICKET', error: consumed.reason });
        return;
      }
      const cookieVal = this.ticketPolicy.issueSiteCookieValue({
        orgId: consumed.payload.orgId,
        installationId: consumed.payload.installationId,
        userId: consumed.payload.userId,
        scope: consumed.payload.scope,
      });
      res.setHeader('Set-Cookie', this.ticketPolicy.buildSiteSetCookieHeader({
        value: cookieVal, installationId, pathPrefix: cookiePathPrefix,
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
    const verifiedCookie = this.ticketPolicy.verifySiteCookieValue(cookieVal, installationId);
    if (!verifiedCookie.ok) {
      res.status(403).json({ ok: false, code: 'INVALID_STATIC_SESSION', error: verifiedCookie.reason });
      return;
    }

    const row = await this.prisma.workshopInstallation.findUnique({ where: { id: installationId } });
    if (!row || !row.enabled || row.pluginId !== 'bub.static-serve') {
      res.status(404).json({ ok: false, code: 'INSTALLATION_NOT_FOUND', error: 'Static serve installation not found or disabled' });
      return;
    }
    if ((row.organizationId ?? null) !== (verifiedCookie.payload.orgId ?? null)) {
      res.status(403).json({ ok: false, code: 'WORKSPACE_MISMATCH', error: 'Session does not match installation workspace' });
      return;
    }

    const normalized = StaticServeConfigPolicy.normalizeConfig(row.configJson);
    const frameAncestors = this.buildFrameAncestors();
    const applySiteSecurityHeaders = (contentType?: string) => {
      const baseMime = (contentType ?? '').split(';')[0]?.trim().toLowerCase() || '';
      const isHtmlOrSvg = ACTIVE_HTML_SVG_MIME_RE.test(baseMime) || ACTIVE_HTML_SVG_EXT_RE.test(rawRelPath);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      res.setHeader('Cache-Control', 'private, no-cache');
      res.setHeader(
        'Content-Security-Policy',
        !isolated && isHtmlOrSvg ? `${OPAQUE_SANDBOX_CSP}; ${frameAncestors}` : frameAncestors,
      );
    };

    if (normalized.mode === 'upstream_http') {
      const proxyRes = await this.upstreamService.proxyRequest({
        req, res, installationId: row.id, relPath: rawRelPath, normalizedConfig: normalized,
        applySecurityHeaders: applySiteSecurityHeaders,
      });
      this.staticServeTracker.recordAuditLog({
        ts: new Date().toISOString(), installationId: row.id, method: req.method, mount, path: rawRelPath,
        status: proxyRes.status, bytes: proxyRes.bytes, latencyMs: Date.now() - startedAt,
        mode: 'upstream_http', ...(proxyRes.code ? { code: proxyRes.code } : {}), userId: verifiedCookie.payload.userId,
      });
      return;
    }

    const botId = row.botId?.trim() || '';
    const socket = botId ? this.botGateway.getStaticServeSocket(botId) : undefined;
    if (!socket || !socket.online) {
      applySiteSecurityHeaders('application/json');
      res.status(503).json({ ok: false, code: 'BOT_OFFLINE', error: 'Target bot is currently offline' });
      this.staticServeTracker.recordAuditLog({
        ts: new Date().toISOString(), installationId: row.id, method: req.method, mount, path: rawRelPath,
        status: 503, bytes: 0, latencyMs: Date.now() - startedAt, mode: 'gateway_tunnel', code: 'BOT_OFFLINE',
        userId: verifiedCookie.payload.userId,
      });
      return;
    }

    const embed = StaticEmbedEscapePolicy.isEmbedRequested(req.query?.embed);
    const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined;
    const rawIfNoneMatch = typeof req.headers['if-none-match'] === 'string' ? req.headers['if-none-match'] : undefined;
    let finalStatus = 200;
    let finalCode: string | undefined;
    let totalBytes = 0;
    let injectEmbed = false;

    try {
      const session = this.staticServeTracker.startStream(
        socket,
        {
          installationId: row.id,
          agentId: botId,
          method: req.method === 'HEAD' ? 'HEAD' : 'GET',
          mount,
          path: rawRelPath,
          range: rangeHeader,
          ifNoneMatch: StaticEmbedEscapePolicy.normalizeIfNoneMatchForEmbed(rawIfNoneMatch, embed),
          maxBytes: normalized.limits.maxFileSizeBytes,
        },
        {
          onHead: (head) => {
            finalStatus = head.status;
            finalCode = head.code;
            injectEmbed = StaticEmbedEscapePolicy.shouldInject({
              embed, method: req.method, status: head.status, contentType: head.contentType, hasRange: Boolean(rangeHeader),
            });
            applySiteSecurityHeaders(head.contentType);
            res.status(head.status);
            if (head.contentType) res.setHeader('Content-Type', head.contentType);
            const contentLen = injectEmbed
              ? StaticEmbedEscapePolicy.adjustContentLength(head.contentLength)
              : head.contentLength !== undefined ? String(head.contentLength) : undefined;
            if (contentLen !== undefined) res.setHeader('Content-Length', contentLen);
            const isEmbedVariant = injectEmbed || (embed && head.status === 304 && Boolean(rawIfNoneMatch?.trim().endsWith('-embed"')));
            const etag = isEmbedVariant ? StaticEmbedEscapePolicy.adjustEtag(head.etag) : head.etag;
            if (etag) res.setHeader('ETag', etag);
            if (head.lastModified) res.setHeader('Last-Modified', head.lastModified);
            if (head.acceptRanges) res.setHeader('Accept-Ranges', head.acceptRanges);
            if (head.contentRange) res.setHeader('Content-Range', head.contentRange);
            if (head.status >= 400 && head.error && req.method !== 'HEAD') {
              res.setHeader('Content-Type', 'application/json; charset=utf-8');
              res.write(JSON.stringify({ ok: false, code: head.code || 'STATIC_ERROR', error: head.error }));
            }
          },
          onChunk: (chunk) => {
            totalBytes += chunk.byteLength;
            if (!res.writableEnded) res.write(chunk);
          },
          onEnd: (end) => {
            totalBytes = Math.max(totalBytes, end.totalBytes);
            if (end.code) finalCode = end.code;
            if (injectEmbed && !res.writableEnded) {
              res.write(StaticEmbedEscapePolicy.SCRIPT_BUFFER);
              totalBytes += StaticEmbedEscapePolicy.SCRIPT_BUFFER.byteLength;
            }
            if (!res.writableEnded) res.end();
          },
          onError: (err) => {
            finalStatus = err.status;
            finalCode = err.code;
            if (!res.headersSent) {
              applySiteSecurityHeaders('application/json');
              res.status(err.status).json({ ok: false, code: err.code, error: err.message });
            } else if (!res.writableEnded) {
              res.destroy();
            }
          },
        },
      );

      res.on('close', () => {
        if (!res.writableEnded) session.abort('client_closed');
      });

      await session.done;
    } catch (err) {
      const se = err instanceof StaticServeStreamError ? err : null;
      finalStatus = se?.status ?? 503;
      finalCode = se?.code ?? 'STATIC_STREAM_ERROR';
      if (!res.headersSent) {
        applySiteSecurityHeaders('application/json');
        res.status(finalStatus).json({ ok: false, code: finalCode, error: err instanceof Error ? err.message : String(err) });
      }
    } finally {
      this.staticServeTracker.recordAuditLog({
        ts: new Date().toISOString(), installationId: row.id, method: req.method, mount, path: rawRelPath,
        status: finalStatus, bytes: totalBytes, latencyMs: Date.now() - startedAt, mode: 'gateway_tunnel',
        ...(finalCode ? { code: finalCode } : {}), userId: verifiedCookie.payload.userId,
      });
    }
  }

  private resolveStaticTargetOrigin(): { baseOrigin: string; isolated: boolean } {
    const staticOrigin = this.config.staticOrigin;
    const mainOrigin = this.safeOrigin(this.config.betterAuthBaseUrl);
    return staticOrigin && staticOrigin !== mainOrigin
      ? { baseOrigin: staticOrigin, isolated: true }
      : { baseOrigin: mainOrigin, isolated: false };
  }

  private validateAndEncodeRelPath(rawPath: string): string {
    const cleaned = (rawPath || '').replace(/^\/+/, '');
    if (!cleaned) return '';
    if (cleaned.includes('\0') || cleaned.includes('\\')) throw new BadRequestException('Invalid path');
    const trailingSlash = cleaned.endsWith('/');
    const encoded: string[] = [];
    for (const part of cleaned.split('/').filter(Boolean)) {
      let decoded: string;
      try { decoded = decodeURIComponent(part); } catch { throw new BadRequestException('Malformed URI encoding in path'); }
      if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0')) {
        throw new BadRequestException('Path traversal is forbidden');
      }
      encoded.push(encodeURIComponent(decoded));
    }
    return trailingSlash ? `${encoded.join('/')}/` : encoded.join('/');
  }

  private buildFrameAncestors(): string {
    const allowed = new Set<string>(["'self'"]);
    const add = (raw?: string) => {
      if (!raw) return;
      try {
        const u = new URL(raw);
        if (u.protocol === 'http:' || u.protocol === 'https:') allowed.add(u.origin);
      } catch { /* ignore invalid origin */ }
    };
    add(this.config.betterAuthBaseUrl);
    add(this.config.publicUrl);
    for (const extra of this.config.betterAuthTrustedOriginsEnv ?? []) add(extra);
    return `frame-ancestors ${Array.from(allowed).join(' ')}`;
  }

  private resolveUploadPreviewMime(declared?: string, storage?: string, displayHint = ''): string {
    const specific = (v?: string) => {
      const t = v?.trim();
      const b = t?.split(';')[0]?.trim().toLowerCase();
      return t && b && b !== 'application/octet-stream' ? t : null;
    };
    const explicit = specific(declared) ?? specific(storage);
    if (explicit) return explicit.includes(';') ? explicit : (mime.contentType(explicit) || explicit);
    const inferred = mime.contentType(path.basename(displayHint)) || mime.lookup(displayHint);
    return inferred || declared?.trim() || storage?.trim() || 'application/octet-stream';
  }

  private safeOrigin(rawUrl: string): string {
    try { return new URL(rawUrl).origin; } catch { return rawUrl; }
  }
}
