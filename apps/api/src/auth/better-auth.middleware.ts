import { Inject, Injectable, NestMiddleware, Optional } from '@nestjs/common';
import type { ChatPrismaClient } from '@bubai/db';
import { translateServer } from '@bubai/i18n';
import type { NextFunction, Request, Response } from 'express';
import { PRISMA_CLIENT } from '../common/constants/injection-tokens.js';
import { RequestLocaleContext } from '../common/i18n/locale.util.js';
import { RateLimitMiddleware } from '../common/middleware/rate-limit.middleware.js';
import { BetterAuthQuotaService } from '../modules/quotas/better-auth-quota.service.js';
import { WorkspaceQuotaException } from '../modules/quotas/workspace-quota.exception.js';
import { BroadcastService } from '../realtime/broadcast.service.js';
import { AuthService } from './auth.service.js';
import { BetterAuthResponseWriter } from './better-auth-response-writer.util.js';

class AuthPayloadTooLargeError extends Error {
  constructor() {
    super('Request body exceeds 1MB limit');
  }
}

function safeParseJsonObject(raw: string | undefined): Record<string, unknown> | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

@Injectable()
export class BetterAuthMiddleware implements NestMiddleware {
  static readonly MAX_BODY_BYTES = 1024 * 1024; // 1MB

  constructor(
    private readonly authService: AuthService,
    @Optional() @Inject(PRISMA_CLIENT) private readonly prisma?: ChatPrismaClient,
    @Optional() private readonly broadcast?: BroadcastService,
    @Optional() private readonly rateLimiter?: RateLimitMiddleware,
    @Optional() private readonly betterAuthQuota?: BetterAuthQuotaService,
  ) {}

  static inspectAuthEmailPayload(
    rawBody: string | undefined,
    contentType = '',
  ): { valid: true; email: string | null } | { valid: false } {
    if (!rawBody || !rawBody.trim()) return { valid: true, email: null };
    const normalizedType = contentType.toLowerCase();
    const inspectForm = (): { valid: true; email: string | null } | { valid: false } => {
      const rawEmails = new URLSearchParams(rawBody).getAll('email');
      if (rawEmails.length > 1) return { valid: false };
      const val = rawEmails[0]?.trim().toLowerCase() ?? '';
      return { valid: true, email: val || null };
    };
    const inspectJson = (): { valid: true; email: string | null } | { valid: false } | null => {
      const json = safeParseJsonObject(rawBody);
      if (!json) return null;
      if ('email' in json && json.email !== undefined && json.email !== null && typeof json.email !== 'string') {
        return { valid: false };
      }
      const val = typeof json.email === 'string' ? json.email.trim().toLowerCase() : '';
      return { valid: true, email: val || null };
    };
    if (normalizedType.includes('application/x-www-form-urlencoded')) {
      return inspectForm();
    }
    const jsonResult = inspectJson();
    if (jsonResult !== null) return jsonResult;
    return inspectForm();
  }

  private readHeader(req: Request, name: string): string {
    const headers = req.headers;
    if (!headers) return '';
    const direct = headers[name] ?? headers[name.toLowerCase()];
    if (direct !== undefined) return (Array.isArray(direct) ? direct[0] : direct)?.trim() ?? '';
    const matchedKey = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
    const val = matchedKey ? headers[matchedKey] : undefined;
    return (Array.isArray(val) ? val[0] : val)?.trim() ?? '';
  }

  private isTrustedOrigin(origin: string): boolean {
    if (typeof this.authService.isOriginTrusted === 'function') return this.authService.isOriginTrusted(origin);
    return Array.isArray(this.authService.trustedOrigins) ? this.authService.trustedOrigins.includes(origin) : false;
  }

  async use(req: Request, res: Response, next: NextFunction): Promise<void> {
    if (req.method !== 'GET' && req.method !== 'POST') {
      next();
      return;
    }

    try {
      const origin = this.readHeader(req, 'origin');
      if (
        this.authService.isProduction &&
        origin &&
        AuthService.isLoopbackOrigin(origin, { allowTauriHttps: true }) &&
        !this.isTrustedOrigin(origin)
      ) {
        const locale = RequestLocaleContext.extractRequestLocale(req);
        const code = 'FORBIDDEN';
        const localizedMessage = translateServer(locale, 'server:errors.FORBIDDEN');
        res.status(403).json({
          statusCode: 403,
          code,
          error: localizedMessage,
          message: localizedMessage,
        });
        return;
      }

      const protocol = (req.headers['x-forwarded-proto'] as string) || req.protocol || 'http';
      const host = req.headers.host || '127.0.0.1';
      const url = new URL(req.originalUrl || req.url, `${protocol}://${host}`);
      const headers = this.authService.toWebHeaders(req.headers);

      let body: Uint8Array | undefined;
      if (req.method === 'POST') {
        try {
          body = await this.readRawBody(req);
        } catch (err) {
          if (err instanceof AuthPayloadTooLargeError) {
            const locale = RequestLocaleContext.extractRequestLocale(req);
            const code = 'PAYLOAD_TOO_LARGE';
            res.status(413).json({
              statusCode: 413,
              code,
              error: 'Payload Too Large',
              message: translateServer(locale, 'server:errors.PAYLOAD_TOO_LARGE'),
            });
            return;
          }
          throw err;
        }
      }

      const normalizedPath = url.pathname.replace(/\/+$/, '');
      const isAuthSensitivePost =
        req.method === 'POST' && RateLimitMiddleware.isAuthSensitivePostPath(normalizedPath);
      const isRemoveMember =
        req.method === 'POST' && normalizedPath === '/api/auth/organization/remove-member';
      const isLeaveOrg =
        req.method === 'POST' && normalizedPath === '/api/auth/organization/leave';
      const isBotKeyMutationPath =
        req.method === 'POST' && BetterAuthMiddleware.isBotKeyMutationPath(normalizedPath);
      const isQuotaCheckedPost =
        req.method === 'POST' && BetterAuthQuotaService.isBetterAuthQuotaPath(normalizedPath);
      const sessionInvalidationScope =
        req.method === 'POST'
          ? BetterAuthMiddleware.resolveSessionInvalidationScope(normalizedPath)
          : 'none';
      const needsBodyJson =
        isRemoveMember || isLeaveOrg || isQuotaCheckedPost || sessionInvalidationScope === 'target-user';

      const rawBodyStr =
        (isAuthSensitivePost || needsBodyJson) && body
          ? Buffer.from(body).toString('utf8')
          : undefined;
      const reqJson = needsBodyJson ? safeParseJsonObject(rawBodyStr) : null;

      if (isAuthSensitivePost) {
        const emailCheck = BetterAuthMiddleware.inspectAuthEmailPayload(
          rawBodyStr,
          this.readHeader(req, 'content-type'),
        );
        if (!emailCheck.valid) {
          const locale = RequestLocaleContext.extractRequestLocale(req);
          const code = 'VALIDATION_FAILED';
          const localizedMessage = translateServer(locale, 'server:errors.VALIDATION_FAILED');
          res.status(400).json({
            statusCode: 400,
            code,
            error: localizedMessage,
            message: localizedMessage,
          });
          return;
        }
        if (this.rateLimiter && emailCheck.email) {
          const accountLimit = this.rateLimiter.consumeAccountAuth(emailCheck.email);
          if (!accountLimit.allowed) {
            this.rateLimiter.sendRateLimitResponse(req, res, {
              isAuthSensitive: true,
              limit: accountLimit.limit,
              retryAfterSec: accountLimit.retryAfterSec,
            });
            return;
          }
          res.setHeader('X-RateLimit-Limit', String(accountLimit.limit));
          res.setHeader('X-RateLimit-Remaining', String(accountLimit.remaining));
        }
      }
      const preSession =
        isRemoveMember || isLeaveOrg || isQuotaCheckedPost || sessionInvalidationScope === 'current-user'
          ? await this.authService.resolveAuthSession(headers)
          : null;
      if (isQuotaCheckedPost && this.betterAuthQuota && preSession) {
        try {
          await this.betterAuthQuota.checkOrgQuota({ normalizedPath, reqJson, session: preSession });
        } catch (err) {
          if (err instanceof WorkspaceQuotaException) {
            res.status(402).json(err.toLocalizedResponse(RequestLocaleContext.extractRequestLocale(req)));
            return;
          }
          throw err;
        }
      }
      const preTarget = isRemoveMember
        ? await this.resolveRemoveMemberTarget(reqJson, preSession?.organizationId ?? null)
        : null;

      const { abortController, cleanup } = BetterAuthResponseWriter.attachAbortSignal(req, res);
      try {
        const webReq = new Request(url.toString(), {
          method: req.method,
          headers,
          body: body && body.byteLength > 0 ? Buffer.from(body) : undefined,
          signal: abortController.signal,
        });

        const webRes = await RequestLocaleContext.runWithRequestLocale(req, () =>
          this.authService.auth.handler(webReq),
        );

        if (BetterAuthResponseWriter.isEventStreamResponse(webRes)) {
          await BetterAuthResponseWriter.pipeEventStream(webRes, res, abortController);
          return;
        }

        const buf = Buffer.from(await webRes.arrayBuffer());

        if (req.method === 'POST' && webRes.ok) {
          if (isBotKeyMutationPath) {
            this.authService.invalidateBotKeyCache?.();
          }
          this.invalidateSessionCacheAfterPost({
            scope: sessionInvalidationScope,
            headers,
            preSession,
            reqJson,
            resJson:
              sessionInvalidationScope === 'target-user'
                ? safeParseJsonObject(buf.toString('utf8'))
                : null,
          });
        }

        if ((isRemoveMember || isLeaveOrg) && webRes.ok) {
          await this.revokeRemovedOrgMember({
            isLeaveOrg,
            reqJson,
            resJson: safeParseJsonObject(buf.toString('utf8')),
            preSession,
            preTarget,
          });
        }

        res.status(webRes.status);
        BetterAuthResponseWriter.applyHeaders(webRes, res);
        res.end(buf);
      } finally {
        cleanup();
      }
    } catch (err) {
      next(err);
    }
  }

  private async resolveRemoveMemberTarget(
    reqJson: Record<string, unknown> | null,
    sessionOrgId: string | null,
  ): Promise<{ userId: string; organizationId: string } | null> {
    if (!this.prisma?.member?.findFirst || !reqJson) return null;
    const memberIdOrEmail =
      typeof reqJson.memberIdOrEmail === 'string' ? reqJson.memberIdOrEmail.trim() : '';
    const orgId =
      (typeof reqJson.organizationId === 'string' && reqJson.organizationId.trim()) ||
      sessionOrgId;
    if (!memberIdOrEmail) return null;
    try {
      const row = await this.prisma.member.findFirst({
        where: {
          ...(orgId ? { organizationId: orgId } : {}),
          OR: [
            { id: memberIdOrEmail },
            { userId: memberIdOrEmail },
            { user: { email: memberIdOrEmail } },
          ],
        },
        select: { userId: true, organizationId: true },
      });
      return row ? { userId: row.userId, organizationId: row.organizationId } : null;
    } catch {
      return null;
    }
  }

  private async revokeRemovedOrgMember(params: {
    isLeaveOrg: boolean;
    reqJson: Record<string, unknown> | null;
    resJson: Record<string, unknown> | null;
    preSession: { userId: string; organizationId: string | null } | null;
    preTarget: { userId: string; organizationId: string } | null;
  }): Promise<void> {
    const memberObj =
      params.resJson?.member && typeof params.resJson.member === 'object'
        ? (params.resJson.member as Record<string, unknown>)
        : null;
    const pickStr = (v: unknown): string | null =>
      typeof v === 'string' && v.trim() ? v.trim() : null;

    const revokedUserId = params.isLeaveOrg
      ? pickStr(memberObj?.userId) ?? pickStr(params.resJson?.userId) ?? params.preSession?.userId ?? null
      : pickStr(memberObj?.userId) ?? pickStr(params.resJson?.userId) ?? params.preTarget?.userId ?? null;
    const revokedOrgId =
      pickStr(memberObj?.organizationId) ??
      pickStr(params.resJson?.organizationId) ??
      pickStr(params.reqJson?.organizationId) ??
      params.preTarget?.organizationId ??
      params.preSession?.organizationId ??
      null;

    if (!revokedUserId || !revokedOrgId) return;

    try {
      if (this.prisma?.session?.updateMany) {
        await this.prisma.session.updateMany({
          where: { userId: revokedUserId, activeOrganizationId: revokedOrgId },
          data: { activeOrganizationId: null },
        });
      }
      if (typeof this.authService.invalidateSessionCacheForUser === 'function') {
        this.authService.invalidateSessionCacheForUser(revokedUserId);
      } else {
        this.authService.clearSessionCache();
      }
      this.broadcast?.disconnectUserFromOrg(revokedUserId, revokedOrgId);
    } catch (err) {
      console.error('[Api] Failed to revoke removed org member session/WS:', err);
    }
  }

  private static readonly CURRENT_USER_SESSION_PATHS = new Set([
    '/api/auth/change-password', '/api/auth/set-password',
    '/api/auth/revoke-sessions', '/api/auth/revoke-other-sessions', '/api/auth/delete-user',
  ]);
  private static readonly TARGET_USER_SESSION_PATHS = new Set([
    '/api/auth/admin/ban-user', '/api/auth/admin/remove-user',
    '/api/auth/admin/revoke-user-sessions', '/api/auth/admin/set-user-password', '/api/auth/reset-password',
  ]);
  private static readonly CURRENT_HEADER_SESSION_PATHS = new Set([
    '/api/auth/sign-out', '/api/auth/revoke-session', '/api/auth/organization/set-active',
    '/api/auth/organization/leave', '/api/auth/organization/create', '/api/auth/organization/accept-invitation',
    '/api/auth/organization/delete', '/api/auth/update-user', '/api/auth/change-email',
    '/api/auth/admin/impersonate-user', '/api/auth/admin/stop-impersonating',
  ]);

  static isBotKeyMutationPath(normalizedPath: string): boolean {
    return (
      normalizedPath.startsWith('/api/auth/api-key/') ||
      normalizedPath === '/api/auth/bot/disable' ||
      normalizedPath === '/api/auth/admin/ban-user' ||
      normalizedPath === '/api/auth/admin/remove-user'
    );
  }

  static resolveSessionInvalidationScope(
    normalizedPath: string,
  ): 'none' | 'current-headers' | 'current-user' | 'target-user' {
    if (BetterAuthMiddleware.CURRENT_USER_SESSION_PATHS.has(normalizedPath)) return 'current-user';
    if (BetterAuthMiddleware.TARGET_USER_SESSION_PATHS.has(normalizedPath)) return 'target-user';
    if (
      BetterAuthMiddleware.CURRENT_HEADER_SESSION_PATHS.has(normalizedPath) ||
      normalizedPath.startsWith('/api/auth/sign-in/') ||
      normalizedPath.startsWith('/api/auth/sign-up/')
    ) {
      return 'current-headers';
    }
    return 'none';
  }

  private invalidateSessionCacheAfterPost(params: {
    scope: 'none' | 'current-headers' | 'current-user' | 'target-user';
    headers: Headers;
    preSession: { userId: string } | null;
    reqJson: Record<string, unknown> | null;
    resJson: Record<string, unknown> | null;
  }): void {
    const { scope, headers, preSession, reqJson, resJson } = params;
    if (scope === 'none') return;
    if (scope === 'current-headers') {
      this.authService.invalidateSessionCacheForHeaders?.(headers);
      return;
    }
    if (scope === 'current-user') {
      if (preSession?.userId && typeof this.authService.invalidateSessionCacheForUser === 'function') {
        this.authService.invalidateSessionCacheForUser(preSession.userId);
      } else {
        this.authService.invalidateSessionCacheForHeaders?.(headers);
      }
      return;
    }
    const userObj = resJson?.user && typeof resJson.user === 'object' ? (resJson.user as Record<string, unknown>) : null;
    const pickStr = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
    const targetUserId = pickStr(reqJson?.userId) ?? pickStr(resJson?.userId) ?? pickStr(userObj?.id);
    if (targetUserId && typeof this.authService.invalidateSessionCacheForUser === 'function') {
      this.authService.invalidateSessionCacheForUser(targetUserId);
      return;
    }
    this.authService.invalidateSessionCacheForHeaders?.(headers);
    if (!targetUserId && !headers.get('cookie') && !headers.get('authorization')) {
      this.authService.clearSessionCache();
    }
  }

  private async readRawBody(req: Request): Promise<Uint8Array> {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of req) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > BetterAuthMiddleware.MAX_BODY_BYTES) {
        throw new AuthPayloadTooLargeError();
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks, totalBytes);
  }
}
