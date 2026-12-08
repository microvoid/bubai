import { Inject, Injectable, NestMiddleware, Optional } from '@nestjs/common';
import type { ChatPrismaClient } from '@bubai/db';
import { translateServer } from '@bubai/i18n';
import type { NextFunction, Request, Response } from 'express';
import { PRISMA_CLIENT } from '../common/constants/injection-tokens.js';
import { RequestLocaleContext } from '../common/i18n/locale.util.js';
import { RateLimitMiddleware } from '../common/middleware/rate-limit.middleware.js';
import { BroadcastService } from '../realtime/broadcast.service.js';
import { AuthService } from './auth.service.js';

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
    if (direct !== undefined) {
      return (Array.isArray(direct) ? direct[0] : direct)?.trim() ?? '';
    }
    const matchedKey = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
    const val = matchedKey ? headers[matchedKey] : undefined;
    return (Array.isArray(val) ? val[0] : val)?.trim() ?? '';
  }

  private isTrustedOrigin(origin: string): boolean {
    if (typeof this.authService.isOriginTrusted === 'function') {
      return this.authService.isOriginTrusted(origin);
    }
    return Array.isArray(this.authService.trustedOrigins)
      ? this.authService.trustedOrigins.includes(origin)
      : false;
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

      const rawBodyStr =
        (isAuthSensitivePost || isRemoveMember || isLeaveOrg) && body
          ? Buffer.from(body).toString('utf8')
          : undefined;
      const reqJson = isRemoveMember || isLeaveOrg ? safeParseJsonObject(rawBodyStr) : null;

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
        isRemoveMember || isLeaveOrg
          ? await this.authService.resolveAuthSession(headers)
          : null;
      const preTarget = isRemoveMember
        ? await this.resolveRemoveMemberTarget(reqJson, preSession?.organizationId ?? null)
        : null;

      const webReq = new Request(url.toString(), {
        method: req.method,
        headers,
        body: body && body.byteLength > 0 ? Buffer.from(body) : undefined,
      });

      const webRes = await RequestLocaleContext.runWithRequestLocale(req, () =>
        this.authService.auth.handler(webReq),
      );
      if (req.method === 'POST') {
        this.authService.clearSessionCache();
      }

      const buf = Buffer.from(await webRes.arrayBuffer());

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

      const setCookies =
        typeof webRes.headers.getSetCookie === 'function' ? webRes.headers.getSetCookie() : [];
      for (const [key, value] of webRes.headers.entries()) {
        if (key.toLowerCase() === 'set-cookie') continue;
        res.setHeader(key, value);
      }
      if (setCookies.length > 0) {
        res.setHeader('set-cookie', setCookies);
      }

      res.end(buf);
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
      this.authService.clearSessionCache();
      this.broadcast?.disconnectUserFromOrg(revokedUserId, revokedOrgId);
    } catch (err) {
      console.error('[Api] Failed to revoke removed org member session/WS:', err);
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
