import { Inject, Injectable } from '@nestjs/common';
import type { ChatPrismaClient } from '@bubai/db';
import { normalizeSiteVisibility, type SiteVisibility } from '@bubx/bot-adapters/workshop';
import type { Request, Response } from 'express';
import { AuthService } from '../../auth/auth.service.js';
import { WorkspaceAccessPolicy } from '../../auth/workspace-access.policy.js';
import { PRISMA_CLIENT, UPLOAD_STORAGE } from '../../common/constants/injection-tokens.js';
import { AppConfigService } from '../../config/app-config.service.js';
import type { UploadStorage } from '../../storage/upload-storage.interface.js';
import { SiteDataApiService } from './site-data-api.service.js';
import { SitePolicy, type SiteDeploymentManifest } from './site.policy.js';
import { SiteClientSdkPolicy } from './site-sdk.policy.js';
import { SiteTicketPolicy, type SiteVisitorContext } from './site-ticket.policy.js';

@Injectable()
export class SiteGatewayService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    @Inject(UPLOAD_STORAGE) private readonly storage: UploadStorage,
    private readonly config: AppConfigService,
    private readonly authService: AuthService,
    private readonly workspaceAccess: WorkspaceAccessPolicy,
    private readonly ticketPolicy: SiteTicketPolicy,
    private readonly dataApi: SiteDataApiService,
  ) {}

  async authorizeBrowserAccess(
    req: Request,
    res: Response,
    params: { slug: string; returnTo?: string; format?: string },
  ): Promise<void> {
    const slug = params.slug.trim().toLowerCase();
    const site = await this.prisma.botSite.findUnique({ where: { slug } });
    if (!site || !site.enabled) {
      res.status(404).json({ ok: false, code: 'NOT_FOUND', error: 'Site not found' });
      return;
    }

    const visibility = normalizeSiteVisibility(site.visibility, 'workspace');
    if (visibility === 'public') {
      const base = this.resolveSiteOriginBase();
      const safeReturn = this.sanitizeReturnPath(params.returnTo);
      const publicUrl = `${base.origin}${base.pathPrefix}/${encodeURIComponent(site.slug)}/${safeReturn}`;
      if (params.format === 'json') {
        res.status(200).json({ ok: true, url: publicUrl });
        return;
      }
      res.redirect(302, publicUrl);
      return;
    }

    const identity = await this.authService.resolveRequestIdentity(req.headers);
    if (!identity || (this.config.authRequired && !identity.authenticated)) {
      if (params.format === 'json') {
        res.status(401).json({ ok: false, code: 'UNAUTHORIZED', error: 'Sign in to BubAI to view this site' });
        return;
      }
      const mainOrigin = this.config.betterAuthBaseUrl.replace(/\/+$/, '');
      res.redirect(302, `${mainOrigin}/?redirect=${encodeURIComponent(`${mainOrigin}${req.originalUrl}`)}`);
      return;
    }

    const allowed =
      visibility === 'private'
        ? site.ownerUserId === identity.userId
        : await this.workspaceAccess.hasWorkspaceAccess(identity.userId, site.organizationId);
    if (!allowed) {
      res.status(403).json({
        ok: false,
        code: 'FORBIDDEN',
        error: visibility === 'private' ? 'This site is private to its owner' : 'Workspace access required',
      });
      return;
    }

    const ticket = this.ticketPolicy.issueTicket({
      siteId: site.id,
      slug: site.slug,
      orgId: site.organizationId,
      userId: identity.userId,
      role: site.ownerUserId === identity.userId ? 'site_owner' : 'member',
      visibility,
      aclVersion: site.aclVersion,
    });
    const base = this.resolveSiteOriginBase();
    const safeReturn = this.sanitizeReturnPath(params.returnTo);
    const exchangeUrl = `${base.origin}${base.pathPrefix}/_bub/exchange?_st=${encodeURIComponent(ticket)}&returnTo=${encodeURIComponent(safeReturn)}`;
    if (params.format === 'json') {
      res.status(200).json({ ok: true, url: exchangeUrl });
      return;
    }
    res.redirect(302, exchangeUrl);
  }

  async handleTicketExchange(req: Request, res: Response, options: { pathPrefix: string }): Promise<void> {
    const rawTicket = typeof req.query._st === 'string' ? req.query._st : '';
    const consumed = this.ticketPolicy.consumeTicket(rawTicket);
    if (!consumed.ok) {
      res.status(403).json({ ok: false, code: 'INVALID_TICKET', error: consumed.reason });
      return;
    }
    const { payload } = consumed;
    const cookieVal = this.ticketPolicy.issueSessionCookie({
      siteId: payload.siteId,
      slug: payload.slug,
      orgId: payload.orgId,
      userId: payload.userId,
      role: payload.role,
      visibility: payload.visibility,
      aclVersion: payload.aclVersion,
    });
    res.setHeader(
      'Set-Cookie',
      this.ticketPolicy.buildSetCookieHeader({
        value: cookieVal,
        slug: payload.slug,
        pathPrefix: options.pathPrefix,
        secure: this.isHttpsRequest(req),
      }),
    );
    const safeReturn = this.sanitizeReturnPath(typeof req.query.returnTo === 'string' ? req.query.returnTo : '');
    const prefix = options.pathPrefix.replace(/\/+$/, '');
    res.redirect(302, `${prefix}/${encodeURIComponent(payload.slug)}/${safeReturn}`);
  }

  async handleSiteRequest(
    req: Request,
    res: Response,
    options: { slug: string; rawRelPath: string; pathPrefix: string; hasTrailingSlash: boolean },
  ): Promise<void> {
    const slug = options.slug.trim().toLowerCase();
    if (!options.rawRelPath && !options.hasTrailingSlash && req.method === 'GET') {
      const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
      const prefix = options.pathPrefix.replace(/\/+$/, '');
      res.redirect(301, `${prefix}/${encodeURIComponent(slug)}/${qs}`);
      return;
    }

    const site = await this.prisma.botSite.findUnique({ where: { slug } });
    if (!site || !site.enabled) {
      res.status(404).json({ ok: false, code: 'NOT_FOUND', error: 'Site not found' });
      return;
    }

    const visibility = normalizeSiteVisibility(site.visibility, 'workspace');
    const isApiRoute =
      options.rawRelPath !== '_bub/sdk.js' &&
      (options.rawRelPath === 'api' || options.rawRelPath.startsWith('api/'));

    const visitor = await this.enforceAccessGate(req, res, {
      site,
      visibility,
      pathPrefix: options.pathPrefix,
      rawRelPath: options.rawRelPath,
      isApiRoute,
    });
    if (!visitor) return;

    if (options.rawRelPath === '_bub/sdk.js' && (req.method === 'GET' || req.method === 'HEAD')) {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.status(200).send(SiteClientSdkPolicy.buildJs(site.slug, options.pathPrefix));
      return;
    }

    if (options.rawRelPath.startsWith('api/')) {
      await this.dataApi.handleRequest(req, res, site, options.rawRelPath.slice(4), visitor);
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.status(405).json({ ok: false, code: 'METHOD_NOT_ALLOWED', error: 'Method not allowed' });
      return;
    }

    await this.serveStaticAsset(res, site, options.rawRelPath);
  }

  private async enforceAccessGate(
    req: Request,
    res: Response,
    params: {
      site: {
        id: string;
        slug: string;
        organizationId: string | null;
        ownerUserId: string;
        aclVersion: number;
        linkTokenHash: string | null;
      };
      visibility: SiteVisibility;
      pathPrefix: string;
      rawRelPath: string;
      isApiRoute: boolean;
    },
  ): Promise<SiteVisitorContext | null> {
    const { site, visibility } = params;
    const rawCookie = this.ticketPolicy.parseCookie(req.headers.cookie);
    const verified = this.ticketPolicy.verifySessionCookie(rawCookie, {
      siteId: site.id,
      slug: site.slug,
      aclVersion: site.aclVersion,
      visibility,
    });

    if (visibility === 'public') {
      if (verified.ok) return SiteTicketPolicy.resolveVisitorContext(verified.payload, site.ownerUserId);
      const anonUid = SiteTicketPolicy.generateAnonymousVisitorId();
      const shouldSetCookie =
        params.isApiRoute || !params.rawRelPath || params.rawRelPath.endsWith('/') || params.rawRelPath.endsWith('.html');
      if (shouldSetCookie) {
        this.setVisitorCookie(res, req, site, params.pathPrefix, {
          userId: anonUid,
          role: 'anon',
          visibility: 'public',
        });
      }
      return { uid: anonUid, role: 'anon', anonymous: true };
    }

    const rawLinkKey = typeof req.query.k === 'string' ? req.query.k : undefined;
    if (visibility === 'link' && rawLinkKey) {
      if (!SitePolicy.verifyLinkToken(rawLinkKey, site.linkTokenHash)) {
        res.status(403).json({ ok: false, code: 'INVALID_SHARE_KEY', error: 'Invalid or expired share link' });
        return null;
      }
      const existingAnonUid =
        verified.ok && SiteTicketPolicy.isAnonymousVisitorId(verified.payload.userId) ? verified.payload.userId! : null;
      const anonUid = existingAnonUid ?? SiteTicketPolicy.generateAnonymousVisitorId();
      this.setVisitorCookie(res, req, site, params.pathPrefix, {
        userId: anonUid,
        role: 'anon',
        visibility: 'link',
      });
      if (!params.isApiRoute && req.method === 'GET') {
        res.redirect(302, this.stripQueryKey(req.originalUrl, 'k'));
        return null;
      }
      return { uid: anonUid, role: 'anon', anonymous: true };
    }

    if (verified.ok) {
      return SiteTicketPolicy.resolveVisitorContext(verified.payload, site.ownerUserId);
    }

    if (visibility === 'link') {
      res.status(403).json({
        ok: false,
        code: 'SHARE_LINK_REQUIRED',
        error: 'This site requires a valid share link (?k=...) to view',
      });
      return null;
    }

    if (params.isApiRoute || req.method !== 'GET') {
      res.status(401).json({
        ok: false,
        code: 'SITE_AUTH_REQUIRED',
        error: 'Open the site page in your browser to authenticate',
      });
      return null;
    }

    const mainOrigin = this.config.betterAuthBaseUrl.replace(/\/+$/, '');
    const returnTo = this.sanitizeReturnPath(params.rawRelPath);
    res.redirect(
      302,
      `${mainOrigin}/api/sites/authorize?slug=${encodeURIComponent(site.slug)}&returnTo=${encodeURIComponent(returnTo)}`,
    );
    return null;
  }

  private setVisitorCookie(
    res: Response,
    req: Request,
    site: { id: string; slug: string; organizationId: string | null; aclVersion: number },
    pathPrefix: string,
    identity: { userId: string; role: 'site_owner' | 'member' | 'anon'; visibility: SiteVisibility },
  ): void {
    const cookieVal = this.ticketPolicy.issueSessionCookie({
      siteId: site.id,
      slug: site.slug,
      orgId: site.organizationId,
      userId: identity.userId,
      role: identity.role,
      visibility: identity.visibility,
      aclVersion: site.aclVersion,
    });
    res.setHeader(
      'Set-Cookie',
      this.ticketPolicy.buildSetCookieHeader({
        value: cookieVal,
        slug: site.slug,
        pathPrefix,
        secure: this.isHttpsRequest(req),
      }),
    );
  }

  private async serveStaticAsset(
    res: Response,
    site: { id: string; activeVersion: number; spaFallback: boolean },
    rawRelPath: string,
  ): Promise<void> {
    if (site.activeVersion <= 0) {
      res.status(404).json({ ok: false, code: 'NO_DEPLOYMENT', error: 'Site has no published files yet' });
      return;
    }
    const deployment = await this.prisma.botSiteDeployment.findUnique({
      where: { siteId_version: { siteId: site.id, version: site.activeVersion } },
      select: { manifestJson: true },
    });
    if (!deployment) {
      res.status(404).json({ ok: false, code: 'DEPLOYMENT_MISSING', error: 'Active deployment not found' });
      return;
    }
    let manifest: SiteDeploymentManifest;
    try {
      manifest = JSON.parse(deployment.manifestJson) as SiteDeploymentManifest;
    } catch {
      res.status(500).json({ ok: false, error: 'Corrupted deployment manifest' });
      return;
    }

    let lookupPath = rawRelPath.replace(/^\/+/, '');
    if (!lookupPath || lookupPath.endsWith('/')) lookupPath = `${lookupPath}${manifest.entryFile || 'index.html'}`;
    const pathCheck = SitePolicy.normalizeRelativePath(lookupPath);
    if (!pathCheck.ok) {
      res.status(403).json({ ok: false, code: 'FORBIDDEN_PATH', error: pathCheck.error });
      return;
    }

    let entry = manifest.files[pathCheck.relPath];
    if (!entry && site.spaFallback && !pathCheck.relPath.includes('.')) {
      entry = manifest.files[manifest.entryFile || 'index.html'];
    }
    if (!entry) {
      res.status(404).json({ ok: false, code: 'NOT_FOUND', error: 'File not found in site deployment' });
      return;
    }

    const stored = await this.storage.get(entry.storedName, undefined, entry.objectKey);
    if (!stored?.stream) {
      res.status(404).json({ ok: false, code: 'OBJECT_MISSING', error: 'Stored site asset not found' });
      return;
    }
    res.setHeader('Content-Type', entry.mimeType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (entry.mimeType === 'image/svg+xml') {
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; sandbox",
      );
    }
    res.setHeader('Cache-Control', entry.mimeType.startsWith('text/html') ? 'private, no-cache' : 'private, max-age=300');
    res.setHeader('ETag', `"${entry.sha256.slice(0, 16)}"`);
    res.status(200);
    stored.stream.pipe(res);
  }

  private resolveSiteOriginBase(): { origin: string; pathPrefix: string } {
    if (this.config.siteOrigin) return { origin: this.config.siteOrigin, pathPrefix: '' };
    return { origin: this.config.betterAuthBaseUrl.replace(/\/+$/, ''), pathPrefix: '/__site' };
  }

  private sanitizeReturnPath(raw: string | undefined): string {
    if (!raw) return '';
    const cleaned = raw.replace(/^\/+/, '').replace(/\\/g, '/');
    if (cleaned.includes('..') || cleaned.includes('\0') || /^https?:/i.test(cleaned)) return '';
    return cleaned;
  }

  private stripQueryKey(originalUrl: string, keyToRemove: string): string {
    const parsed = new URL(originalUrl, 'http://localhost');
    parsed.searchParams.delete(keyToRemove);
    const qs = parsed.searchParams.toString();
    return qs ? `${parsed.pathname}?${qs}` : parsed.pathname;
  }

  private isHttpsRequest(req: Request): boolean {
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0]?.trim().toLowerCase();
    return req.secure || proto === 'https';
  }
}
