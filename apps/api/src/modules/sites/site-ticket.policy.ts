import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { SiteVisibility, SiteVisitorRole } from '@bubx/bot-adapters/workshop';
import { safeTokenEquals } from '../../common/security/crypto.util.js';
import { AppConfigService } from '../../config/app-config.service.js';

export const SITE_SESSION_COOKIE_NAME = '__bub_site_sess';
export const ANON_VISITOR_PREFIX = 'anon_';
const SITE_TICKET_DEFAULT_TTL_SEC = 60;
const SITE_COOKIE_DEFAULT_TTL_SEC = 3600;
const MAX_CONSUMED_JTIS = 50_000;

export interface SiteVisitorContext {
  uid: string;
  role: SiteVisitorRole;
  anonymous: boolean;
}

export interface SiteAuthTicketPayload {
  v: 1;
  kind: 'site_auth_ticket';
  jti: string;
  siteId: string;
  slug: string;
  orgId: string | null;
  userId: string;
  role?: SiteVisitorRole;
  visibility: SiteVisibility;
  aclVersion: number;
  exp: number;
}

export interface SiteSessionCookiePayload {
  v: 1;
  kind: 'site_session_cookie';
  siteId: string;
  slug: string;
  orgId: string | null;
  userId: string | null;
  role?: SiteVisitorRole;
  visibility: SiteVisibility;
  aclVersion: number;
  exp: number;
}

interface EncryptedLinkToken {
  ciphertext: string;
  iv: string;
  authTag: string;
}

@Injectable()
export class SiteTicketPolicy {
  private readonly signingKey: Buffer;
  private readonly cipherKey: Buffer;
  private readonly consumedJtis = new Map<string, number>();

  constructor(config: AppConfigService) {
    this.signingKey = createHmac('sha256', config.betterAuthSecret)
      .update('bubai-site-hosting-ticket-v1')
      .digest();
    this.cipherKey = createHash('sha256')
      .update(`bubai-site-link-token:${config.workshopVaultMasterKey}`, 'utf8')
      .digest();
  }

  encryptLinkToken(plaintext: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.cipherKey, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    const payload: EncryptedLinkToken = {
      ciphertext: encrypted.toString('base64'),
      iv: iv.toString('base64'),
      authTag: authTag.toString('base64'),
    };
    return JSON.stringify(payload);
  }

  decryptLinkToken(raw: string | null | undefined): string | null {
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as EncryptedLinkToken;
      if (!parsed.ciphertext || !parsed.iv || !parsed.authTag) return null;
      const decipher = createDecipheriv(
        'aes-256-gcm',
        this.cipherKey,
        Buffer.from(parsed.iv, 'base64'),
      );
      decipher.setAuthTag(Buffer.from(parsed.authTag, 'base64'));
      const decrypted = Buffer.concat([
        decipher.update(Buffer.from(parsed.ciphertext, 'base64')),
        decipher.final(),
      ]);
      return decrypted.toString('utf8');
    } catch {
      return null;
    }
  }

  static generateAnonymousVisitorId(): string {
    return `${ANON_VISITOR_PREFIX}${randomBytes(8).toString('hex')}`;
  }

  static isAnonymousVisitorId(uid: string | null | undefined): boolean {
    return typeof uid === 'string' && uid.startsWith(ANON_VISITOR_PREFIX) && uid.length > ANON_VISITOR_PREFIX.length;
  }

  static resolveVisitorContext(
    payload: Pick<SiteSessionCookiePayload, 'userId' | 'role'>,
    siteOwnerUserId: string,
  ): SiteVisitorContext {
    const isAnon =
      payload.role === 'anon' || !payload.userId || SiteTicketPolicy.isAnonymousVisitorId(payload.userId);
    if (isAnon) {
      const uid = SiteTicketPolicy.isAnonymousVisitorId(payload.userId)
        ? payload.userId!
        : SiteTicketPolicy.generateAnonymousVisitorId();
      return { uid, role: 'anon', anonymous: true };
    }
    const role: SiteVisitorRole =
      payload.role === 'site_owner' || payload.userId === siteOwnerUserId ? 'site_owner' : 'member';
    return { uid: payload.userId!, role, anonymous: false };
  }

  issueTicket(params: {
    siteId: string;
    slug: string;
    orgId: string | null;
    userId: string;
    role?: SiteVisitorRole;
    visibility: SiteVisibility;
    aclVersion: number;
    ttlSec?: number;
    nowMs?: number;
  }): string {
    const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
    const ttl = Math.max(1, Math.min(params.ttlSec ?? SITE_TICKET_DEFAULT_TTL_SEC, 300));
    const payload: SiteAuthTicketPayload = {
      v: 1,
      kind: 'site_auth_ticket',
      jti: randomUUID(),
      siteId: params.siteId,
      slug: params.slug,
      orgId: params.orgId ?? null,
      userId: params.userId,
      ...(params.role ? { role: params.role } : {}),
      visibility: params.visibility,
      aclVersion: params.aclVersion,
      exp: nowSec + ttl,
    };
    return this.sign(payload);
  }

  consumeTicket(
    rawToken: string,
    expectedSlug?: string,
    nowMs = Date.now(),
  ): { ok: true; payload: SiteAuthTicketPayload } | { ok: false; reason: string } {
    const verified = this.verify<SiteAuthTicketPayload>(rawToken, nowMs);
    if (!verified.ok) return verified;
    const { payload } = verified;
    if (payload.kind !== 'site_auth_ticket' || !payload.jti) {
      return { ok: false, reason: 'Invalid ticket kind' };
    }
    if (expectedSlug && payload.slug !== expectedSlug) {
      return { ok: false, reason: 'Ticket slug mismatch' };
    }
    this.pruneConsumedJtis(nowMs);
    if (this.consumedJtis.has(payload.jti)) {
      return { ok: false, reason: 'Ticket already consumed' };
    }
    this.consumedJtis.set(payload.jti, payload.exp * 1000);
    return { ok: true, payload };
  }

  issueSessionCookie(params: {
    siteId: string;
    slug: string;
    orgId: string | null;
    userId: string | null;
    role?: SiteVisitorRole;
    visibility: SiteVisibility;
    aclVersion: number;
    ttlSec?: number;
    nowMs?: number;
  }): string {
    const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
    const ttl = Math.max(60, Math.min(params.ttlSec ?? SITE_COOKIE_DEFAULT_TTL_SEC, 86_400));
    const payload: SiteSessionCookiePayload = {
      v: 1,
      kind: 'site_session_cookie',
      siteId: params.siteId,
      slug: params.slug,
      orgId: params.orgId ?? null,
      userId: params.userId,
      ...(params.role ? { role: params.role } : {}),
      visibility: params.visibility,
      aclVersion: params.aclVersion,
      exp: nowSec + ttl,
    };
    return this.sign(payload);
  }

  verifySessionCookie(
    rawCookie: string | undefined,
    expected: { siteId: string; slug: string; aclVersion: number; visibility: SiteVisibility },
    nowMs = Date.now(),
  ): { ok: true; payload: SiteSessionCookiePayload } | { ok: false; reason: string } {
    if (!rawCookie) return { ok: false, reason: 'Missing site session cookie' };
    const verified = this.verify<SiteSessionCookiePayload>(rawCookie, nowMs);
    if (!verified.ok) return verified;
    const { payload } = verified;
    if (payload.kind !== 'site_session_cookie') {
      return { ok: false, reason: 'Invalid session cookie kind' };
    }
    if (payload.siteId !== expected.siteId || payload.slug !== expected.slug) {
      return { ok: false, reason: 'Cookie site scope mismatch' };
    }
    if (payload.aclVersion !== expected.aclVersion) {
      return { ok: false, reason: 'Cookie revoked by ACL version change' };
    }
    const isAnon =
      payload.role === 'anon' || !payload.userId || SiteTicketPolicy.isAnonymousVisitorId(payload.userId);
    if ((expected.visibility === 'private' || expected.visibility === 'workspace') && isAnon) {
      return { ok: false, reason: `Guest cookie cannot access ${expected.visibility} site` };
    }
    return { ok: true, payload };
  }

  buildSetCookieHeader(params: {
    value: string;
    slug: string;
    pathPrefix?: string;
    secure: boolean;
    maxAgeSec?: number;
  }): string {
    const prefix = params.pathPrefix ? params.pathPrefix.replace(/\/+$/, '') : '';
    const cookiePath = `${prefix}/${encodeURIComponent(params.slug)}/`;
    const maxAge = params.maxAgeSec ?? SITE_COOKIE_DEFAULT_TTL_SEC;
    const parts = [
      `${SITE_SESSION_COOKIE_NAME}=${params.value}`,
      `Path=${cookiePath}`,
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${maxAge}`,
    ];
    if (params.secure) parts.push('Secure');
    return parts.join('; ');
  }

  parseCookie(cookieHeader: string | string[] | undefined): string | undefined {
    const raw = Array.isArray(cookieHeader) ? cookieHeader.join('; ') : cookieHeader;
    if (!raw) return undefined;
    for (const part of raw.split(';')) {
      const idx = part.indexOf('=');
      if (idx === -1) continue;
      if (part.slice(0, idx).trim() === SITE_SESSION_COOKIE_NAME) {
        return part.slice(idx + 1).trim();
      }
    }
    return undefined;
  }

  private sign(payload: object): string {
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = createHmac('sha256', this.signingKey).update(encoded).digest('base64url');
    return `${encoded}.${sig}`;
  }

  private verify<T extends { exp: number }>(
    rawToken: string,
    nowMs: number,
  ): { ok: true; payload: T } | { ok: false; reason: string } {
    const dot = rawToken.indexOf('.');
    if (dot <= 0 || dot === rawToken.length - 1) {
      return { ok: false, reason: 'Malformed token' };
    }
    const encoded = rawToken.slice(0, dot);
    const sig = rawToken.slice(dot + 1);
    const expectedSig = createHmac('sha256', this.signingKey).update(encoded).digest('base64url');
    if (!safeTokenEquals(sig, expectedSig)) {
      return { ok: false, reason: 'Invalid token signature' };
    }
    let payload: T;
    try {
      payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as T;
    } catch {
      return { ok: false, reason: 'Unparseable token payload' };
    }
    if (typeof payload.exp !== 'number' || payload.exp * 1000 <= nowMs) {
      return { ok: false, reason: 'Token expired' };
    }
    return { ok: true, payload };
  }

  private pruneConsumedJtis(nowMs: number): void {
    if (this.consumedJtis.size < 1000) return;
    for (const [jti, expiresAt] of this.consumedJtis.entries()) {
      if (expiresAt <= nowMs) this.consumedJtis.delete(jti);
    }
    while (this.consumedJtis.size > MAX_CONSUMED_JTIS) {
      const oldest = this.consumedJtis.keys().next().value;
      if (oldest) this.consumedJtis.delete(oldest);
      else break;
    }
  }
}
