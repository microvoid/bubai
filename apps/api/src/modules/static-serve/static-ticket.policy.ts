import { createHmac, randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { StaticServeAccessScope } from '@bubx/bot-adapters/runtimes/cli/schema';
import { safeTokenEquals } from '../../common/security/crypto.util.js';
import { AppConfigService } from '../../config/app-config.service.js';

export const STATIC_SITE_COOKIE_NAME = '__bub_static_sess';
const SITE_TICKET_DEFAULT_TTL_SEC = 60;
const SITE_COOKIE_DEFAULT_TTL_SEC = 3600;
const UPLOAD_PREVIEW_DEFAULT_TTL_SEC = 600;
const MAX_CONSUMED_JTIS = 50_000;

export interface SiteTicketPayload {
  v: 1;
  kind: 'site_ticket';
  jti: string;
  orgId: string | null;
  installationId: string;
  userId: string;
  scope: StaticServeAccessScope;
  channelId?: string;
  exp: number;
}

export interface SiteCookiePayload {
  v: 1;
  kind: 'site_cookie';
  orgId: string | null;
  installationId: string;
  userId: string;
  scope: StaticServeAccessScope;
  exp: number;
}

export interface UploadPreviewTokenPayload {
  v: 1;
  kind: 'upload_preview';
  storedName: string;
  objectKey?: string;
  originalName?: string;
  mimeType?: string;
  orgId?: string | null;
  userId?: string | null;
  exp: number;
}

export interface BundleTicketPayload {
  v: 1;
  kind: 'bundle_ticket';
  jti: string;
  orgId: string | null;
  bundleId: string;
  userId: string;
  exp: number;
}

export interface BundleCookiePayload {
  v: 1;
  kind: 'bundle_cookie';
  orgId: string | null;
  bundleId: string;
  userId: string;
  exp: number;
}

@Injectable()
export class StaticTicketPolicy {
  private readonly signingKey: Buffer;
  private readonly consumedJtis = new Map<string, number>();

  constructor(private readonly config: AppConfigService) {
    this.signingKey = createHmac('sha256', this.config.betterAuthSecret)
      .update('bubai-static-serve-ticket-v1')
      .digest();
  }

  issueSiteTicket(params: {
    orgId: string | null;
    installationId: string;
    userId: string;
    scope: StaticServeAccessScope;
    channelId?: string;
    ttlSec?: number;
    nowMs?: number;
  }): string {
    const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
    const ttl = Math.max(1, Math.min(params.ttlSec ?? SITE_TICKET_DEFAULT_TTL_SEC, 300));
    const payload: SiteTicketPayload = {
      v: 1,
      kind: 'site_ticket',
      jti: randomUUID(),
      orgId: params.orgId ?? null,
      installationId: params.installationId,
      userId: params.userId,
      scope: params.scope,
      ...(params.channelId ? { channelId: params.channelId } : {}),
      exp: nowSec + ttl,
    };
    return this.signPayload(payload);
  }

  consumeSiteTicket(
    rawToken: string,
    expectedInstallationId: string,
    nowMs = Date.now(),
  ): { ok: true; payload: SiteTicketPayload } | { ok: false; reason: string } {
    const verified = this.verifyPayload<SiteTicketPayload>(rawToken, nowMs);
    if (!verified.ok) return verified;
    const { payload } = verified;
    if (payload.kind !== 'site_ticket' || typeof payload.jti !== 'string' || !payload.jti) {
      return { ok: false, reason: 'Invalid ticket kind' };
    }
    if (payload.installationId !== expectedInstallationId) {
      return { ok: false, reason: 'Ticket installation mismatch' };
    }
    this.pruneConsumedJtis(nowMs);
    if (this.consumedJtis.has(payload.jti)) {
      return { ok: false, reason: 'Ticket already consumed' };
    }
    this.consumedJtis.set(payload.jti, payload.exp * 1000);
    return { ok: true, payload };
  }

  issueSiteCookieValue(params: {
    orgId: string | null;
    installationId: string;
    userId: string;
    scope: StaticServeAccessScope;
    ttlSec?: number;
    nowMs?: number;
  }): string {
    const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
    const ttl = Math.max(60, Math.min(params.ttlSec ?? SITE_COOKIE_DEFAULT_TTL_SEC, 86_400));
    const payload: SiteCookiePayload = {
      v: 1,
      kind: 'site_cookie',
      orgId: params.orgId ?? null,
      installationId: params.installationId,
      userId: params.userId,
      scope: params.scope,
      exp: nowSec + ttl,
    };
    return this.signPayload(payload);
  }

  verifySiteCookieValue(
    rawCookie: string | undefined,
    expectedInstallationId: string,
    nowMs = Date.now(),
  ): { ok: true; payload: SiteCookiePayload } | { ok: false; reason: string } {
    if (!rawCookie) return { ok: false, reason: 'Missing session cookie' };
    const verified = this.verifyPayload<SiteCookiePayload>(rawCookie, nowMs);
    if (!verified.ok) return verified;
    const { payload } = verified;
    if (payload.kind !== 'site_cookie') {
      return { ok: false, reason: 'Invalid session cookie kind' };
    }
    if (payload.installationId !== expectedInstallationId) {
      return { ok: false, reason: 'Cookie installation scope mismatch' };
    }
    return { ok: true, payload };
  }

  buildSiteSetCookieHeader(params: {
    value: string;
    installationId: string;
    pathPrefix?: string;
    secure: boolean;
    maxAgeSec?: number;
  }): string {
    const prefix = params.pathPrefix ? params.pathPrefix.replace(/\/+$/, '') : '';
    const cookiePath = `${prefix}/s/${encodeURIComponent(params.installationId)}/`;
    const maxAge = params.maxAgeSec ?? SITE_COOKIE_DEFAULT_TTL_SEC;
    const parts = [
      `${STATIC_SITE_COOKIE_NAME}=${params.value}`,
      `Path=${cookiePath}`,
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${maxAge}`,
    ];
    if (params.secure) parts.push('Secure');
    return parts.join('; ');
  }

  parseCookie(cookieHeader: string | string[] | undefined, name = STATIC_SITE_COOKIE_NAME): string | undefined {
    const raw = Array.isArray(cookieHeader) ? cookieHeader.join('; ') : cookieHeader;
    if (!raw) return undefined;
    for (const part of raw.split(';')) {
      const idx = part.indexOf('=');
      if (idx === -1) continue;
      const key = part.slice(0, idx).trim();
      if (key === name) {
        return part.slice(idx + 1).trim();
      }
    }
    return undefined;
  }

  issueUploadPreviewToken(params: {
    storedName: string;
    objectKey?: string | null;
    originalName?: string | null;
    mimeType?: string | null;
    orgId?: string | null;
    userId?: string | null;
    ttlSec?: number;
    nowMs?: number;
  }): string {
    const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
    const ttl = Math.max(30, Math.min(params.ttlSec ?? UPLOAD_PREVIEW_DEFAULT_TTL_SEC, 3600));
    const payload: UploadPreviewTokenPayload = {
      v: 1,
      kind: 'upload_preview',
      storedName: params.storedName,
      ...(params.objectKey ? { objectKey: params.objectKey } : {}),
      ...(params.originalName ? { originalName: params.originalName } : {}),
      ...(params.mimeType ? { mimeType: params.mimeType } : {}),
      ...(params.orgId !== undefined ? { orgId: params.orgId } : {}),
      ...(params.userId !== undefined ? { userId: params.userId } : {}),
      exp: nowSec + ttl,
    };
    return this.signPayload(payload);
  }

  verifyUploadPreviewToken(
    rawToken: string,
    nowMs = Date.now(),
  ): { ok: true; payload: UploadPreviewTokenPayload } | { ok: false; reason: string } {
    const verified = this.verifyPayload<UploadPreviewTokenPayload>(rawToken, nowMs);
    if (!verified.ok) return verified;
    const { payload } = verified;
    if (payload.kind !== 'upload_preview' || typeof payload.storedName !== 'string' || !payload.storedName) {
      return { ok: false, reason: 'Invalid upload preview token' };
    }
    return { ok: true, payload };
  }

  issueBundleTicket(params: {
    orgId: string | null;
    bundleId: string;
    userId: string;
    ttlSec?: number;
    nowMs?: number;
  }): string {
    const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
    const ttl = Math.max(1, Math.min(params.ttlSec ?? SITE_TICKET_DEFAULT_TTL_SEC, 300));
    const payload: BundleTicketPayload = {
      v: 1,
      kind: 'bundle_ticket',
      jti: randomUUID(),
      orgId: params.orgId ?? null,
      bundleId: params.bundleId,
      userId: params.userId,
      exp: nowSec + ttl,
    };
    return this.signPayload(payload);
  }

  consumeBundleTicket(
    rawToken: string,
    expectedBundleId: string,
    nowMs = Date.now(),
  ): { ok: true; payload: BundleTicketPayload } | { ok: false; reason: string } {
    const verified = this.verifyPayload<BundleTicketPayload>(rawToken, nowMs);
    if (!verified.ok) return verified;
    const { payload } = verified;
    if (payload.kind !== 'bundle_ticket' || typeof payload.jti !== 'string' || !payload.jti) {
      return { ok: false, reason: 'Invalid bundle ticket kind' };
    }
    if (payload.bundleId !== expectedBundleId) {
      return { ok: false, reason: 'Ticket bundle mismatch' };
    }
    this.pruneConsumedJtis(nowMs);
    if (this.consumedJtis.has(payload.jti)) {
      return { ok: false, reason: 'Ticket already consumed' };
    }
    this.consumedJtis.set(payload.jti, payload.exp * 1000);
    return { ok: true, payload };
  }

  issueBundleCookieValue(params: {
    orgId: string | null;
    bundleId: string;
    userId: string;
    ttlSec?: number;
    nowMs?: number;
  }): string {
    const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
    const ttl = Math.max(60, Math.min(params.ttlSec ?? SITE_COOKIE_DEFAULT_TTL_SEC, 86_400));
    const payload: BundleCookiePayload = {
      v: 1,
      kind: 'bundle_cookie',
      orgId: params.orgId ?? null,
      bundleId: params.bundleId,
      userId: params.userId,
      exp: nowSec + ttl,
    };
    return this.signPayload(payload);
  }

  verifyBundleCookieValue(
    rawCookie: string | undefined,
    expectedBundleId: string,
    nowMs = Date.now(),
  ): { ok: true; payload: BundleCookiePayload } | { ok: false; reason: string } {
    if (!rawCookie) return { ok: false, reason: 'Missing session cookie' };
    const verified = this.verifyPayload<BundleCookiePayload>(rawCookie, nowMs);
    if (!verified.ok) return verified;
    const { payload } = verified;
    if (payload.kind !== 'bundle_cookie') {
      return { ok: false, reason: 'Invalid bundle session cookie kind' };
    }
    if (payload.bundleId !== expectedBundleId) {
      return { ok: false, reason: 'Cookie bundle scope mismatch' };
    }
    return { ok: true, payload };
  }

  buildBundleSetCookieHeader(params: {
    value: string;
    bundleId: string;
    pathPrefix?: string;
    secure: boolean;
    maxAgeSec?: number;
  }): string {
    const prefix = params.pathPrefix ? params.pathPrefix.replace(/\/+$/, '') : '';
    const cookiePath = `${prefix}/b/${encodeURIComponent(params.bundleId)}/`;
    const maxAge = params.maxAgeSec ?? SITE_COOKIE_DEFAULT_TTL_SEC;
    const parts = [
      `${STATIC_SITE_COOKIE_NAME}=${params.value}`,
      `Path=${cookiePath}`,
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${maxAge}`,
    ];
    if (params.secure) parts.push('Secure');
    return parts.join('; ');
  }

  stripTicketFromUrl(rawUrl: string): string {
    const [pathname, rawQuery] = rawUrl.split('?');
    if (!rawQuery) return pathname || '/';
    const params = new URLSearchParams(rawQuery);
    params.delete('_bt');
    const rest = params.toString();
    return rest ? `${pathname}?${rest}` : (pathname || '/');
  }

  private signPayload(payload: object): string {
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = createHmac('sha256', this.signingKey).update(encoded).digest('base64url');
    return `${encoded}.${sig}`;
  }

  private verifyPayload<T extends { v?: number; exp?: number }>(
    rawToken: string,
    nowMs: number,
  ): { ok: true; payload: T } | { ok: false; reason: string } {
    const trimmed = typeof rawToken === 'string' ? rawToken.trim() : '';
    const dot = trimmed.indexOf('.');
    if (dot <= 0 || dot !== trimmed.lastIndexOf('.')) {
      return { ok: false, reason: 'Malformed token' };
    }
    const encoded = trimmed.slice(0, dot);
    const sig = trimmed.slice(dot + 1);
    if (!encoded || !sig) return { ok: false, reason: 'Malformed token' };

    const expectedSig = createHmac('sha256', this.signingKey).update(encoded).digest('base64url');
    if (!safeTokenEquals(sig, expectedSig)) {
      return { ok: false, reason: 'Invalid token signature' };
    }

    let payload: T;
    try {
      payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as T;
    } catch {
      return { ok: false, reason: 'Invalid token payload' };
    }
    if (!payload || payload.v !== 1 || typeof payload.exp !== 'number') {
      return { ok: false, reason: 'Invalid token claims' };
    }
    if (payload.exp <= Math.floor(nowMs / 1000)) {
      return { ok: false, reason: 'Token expired' };
    }
    return { ok: true, payload };
  }

  private pruneConsumedJtis(nowMs: number): void {
    if (this.consumedJtis.size < 256) {
      for (const [jti, expMs] of this.consumedJtis) {
        if (expMs <= nowMs) this.consumedJtis.delete(jti);
      }
      return;
    }
    for (const [jti, expMs] of this.consumedJtis) {
      if (expMs <= nowMs || this.consumedJtis.size > MAX_CONSUMED_JTIS) {
        this.consumedJtis.delete(jti);
      }
    }
  }
}
