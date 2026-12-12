import { createHash } from 'node:crypto';
import {
  Inject,
  Injectable,
  Optional,
  type NestMiddleware,
  type OnModuleDestroy,
} from '@nestjs/common';
import { translateServer } from '@bubai/i18n';
import type { NextFunction, Request, Response } from 'express';
import { AppConfigService } from '../../config/app-config.service.js';
import { RequestLocaleContext } from '../i18n/locale.util.js';

const AUTH_SENSITIVE_POST_RE =
  /^\/api\/auth\/(?:sign-in(?:\/|$)|sign-up(?:\/|$)|email-otp(?:\/|$)|forget-password(?:\/|$)|request-password-reset(?:\/|$)|reset-password(?:\/|$)|send-verification-email(?:\/|$))/i;

const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_WAITLIST_WINDOW_MS = 10 * 60_000;
const DEFAULT_AUTH_MAX = 20;
const DEFAULT_API_MAX = 600;
const DEFAULT_WAITLIST_MAX = 5;
const DEFAULT_MAX_TRACKED_KEYS = 10_000;

export const RATE_LIMIT_OPTIONS = Symbol('RATE_LIMIT_OPTIONS');

export interface RateLimitOptions {
  windowMs?: number;
  waitlistWindowMs?: number;
  authMax?: number;
  apiMax?: number;
  waitlistMax?: number;
  maxTrackedKeys?: number;
  now?: () => number;
}

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSec: number;
}

@Injectable()
export class RateLimitMiddleware implements NestMiddleware, OnModuleDestroy {
  private readonly windowMs: number;
  private readonly waitlistWindowMs: number;
  private readonly authMaxOverride?: number;
  private readonly apiMaxOverride?: number;
  private readonly waitlistMaxOverride?: number;
  private readonly maxTrackedKeys: number;
  private readonly nowFn: () => number;
  private readonly authBuckets = new Map<string, number[]>();
  private readonly apiBuckets = new Map<string, number[]>();
  private readonly waitlistBuckets = new Map<string, number[]>();
  private readonly sweepTimer: NodeJS.Timeout;

  constructor(
    @Optional() private readonly config?: AppConfigService,
    @Optional() @Inject(RATE_LIMIT_OPTIONS) options: RateLimitOptions = {},
  ) {
    this.windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
    this.waitlistWindowMs = options.waitlistWindowMs ?? DEFAULT_WAITLIST_WINDOW_MS;
    this.authMaxOverride = options.authMax;
    this.apiMaxOverride = options.apiMax;
    this.waitlistMaxOverride = options.waitlistMax;
    this.maxTrackedKeys =
      typeof options.maxTrackedKeys === 'number' &&
      Number.isFinite(options.maxTrackedKeys) &&
      options.maxTrackedKeys >= 1
        ? Math.floor(options.maxTrackedKeys)
        : DEFAULT_MAX_TRACKED_KEYS;
    this.nowFn = options.now ?? (() => Date.now());
    this.sweepTimer = setInterval(() => this.pruneExpired(), this.windowMs);
    this.sweepTimer.unref();
  }

  static isAuthSensitivePostPath(pathname: string): boolean {
    return AUTH_SENSITIVE_POST_RE.test(pathname);
  }

  onModuleDestroy(): void {
    clearInterval(this.sweepTimer);
  }

  reset(): void {
    this.authBuckets.clear();
    this.apiBuckets.clear();
    this.waitlistBuckets.clear();
  }

  private get authMax(): number {
    return this.authMaxOverride ?? this.config?.authRateLimitMax ?? DEFAULT_AUTH_MAX;
  }

  private get apiMax(): number {
    return this.apiMaxOverride ?? this.config?.apiRateLimitMax ?? DEFAULT_API_MAX;
  }

  private get waitlistMax(): number {
    return this.waitlistMaxOverride ?? this.config?.waitlistRateLimitMax ?? DEFAULT_WAITLIST_MAX;
  }

  consumeAccountAuth(email: string): RateLimitResult {
    const normalized = email.trim().toLowerCase();
    const limit = this.authMax;
    if (!normalized) {
      return { allowed: true, limit, remaining: limit, retryAfterSec: 0 };
    }
    const emailHash = createHash('sha256').update(normalized, 'utf8').digest('hex');
    const result = this.consume(this.authBuckets, `auth:email:${emailHash}`, limit);
    return { ...result, limit };
  }

  consumeWaitlist(clientIp: string, email: string): RateLimitResult {
    const limit = this.waitlistMax;
    const windowMs = this.waitlistWindowMs;
    const normalizedIp = (clientIp || 'unknown').trim() || 'unknown';
    const ipHash = createHash('sha256').update(normalizedIp, 'utf8').digest('hex');
    const ipKey = `waitlist:ip:${ipHash}`;

    const ipPeek = this.peekBucket(this.waitlistBuckets, ipKey, limit, windowMs);
    if (!ipPeek.allowed) {
      return { ...ipPeek, limit };
    }

    const normalizedEmail = email.trim().toLowerCase();
    const emailKey = normalizedEmail
      ? `waitlist:email:${createHash('sha256').update(normalizedEmail, 'utf8').digest('hex')}`
      : null;
    if (emailKey) {
      const emailPeek = this.peekBucket(this.waitlistBuckets, emailKey, limit, windowMs);
      if (!emailPeek.allowed) {
        return { ...emailPeek, limit };
      }
    }

    const ipResult = this.consume(this.waitlistBuckets, ipKey, limit, windowMs);
    if (!ipResult.allowed) {
      return { ...ipResult, limit };
    }

    if (!emailKey) {
      return { ...ipResult, limit };
    }

    const emailResult = this.consume(this.waitlistBuckets, emailKey, limit, windowMs);
    if (!emailResult.allowed) {
      return { ...emailResult, limit };
    }

    return {
      allowed: true,
      limit,
      remaining: Math.min(ipResult.remaining, emailResult.remaining),
      retryAfterSec: 0,
    };
  }

  sendRateLimitResponse(
    req: Request,
    res: Response,
    params: { isAuthSensitive: boolean; limit: number; retryAfterSec: number },
  ): void {
    const locale = RequestLocaleContext.extractRequestLocale(req);
    const code = params.isAuthSensitive ? 'AUTH_RATE_LIMITED' : 'RATE_LIMITED';
    const localizedMessage = translateServer(locale, `server:errors.${code}`);
    res.setHeader('X-RateLimit-Limit', String(params.limit));
    res.setHeader('X-RateLimit-Remaining', '0');
    res.setHeader('Retry-After', String(params.retryAfterSec));
    res.status(429).json({
      statusCode: 429,
      code,
      error: localizedMessage,
      message: localizedMessage,
    });
  }

  use(req: Request, res: Response, next: NextFunction): void {
    const method = (req.method || 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      next();
      return;
    }

    const pathname = this.extractPathname(req);
    if (!pathname.startsWith('/api/')) {
      next();
      return;
    }

    const clientIp = this.extractClientIp(req);
    const isAuthSensitive = method === 'POST' && AUTH_SENSITIVE_POST_RE.test(pathname);
    const scope = isAuthSensitive ? 'auth' : 'api';
    const limit = isAuthSensitive ? this.authMax : this.apiMax;
    const targetBuckets = isAuthSensitive ? this.authBuckets : this.apiBuckets;
    const ipResult = this.consume(targetBuckets, `${scope}:${clientIp}`, limit);

    if (!ipResult.allowed) {
      this.sendRateLimitResponse(req, res, {
        isAuthSensitive,
        limit,
        retryAfterSec: ipResult.retryAfterSec,
      });
      return;
    }

    let remaining = ipResult.remaining;
    if (!isAuthSensitive) {
      const accountHash = this.extractAccountCredentialHash(req);
      if (accountHash) {
        const acctResult = this.consume(this.apiBuckets, `api:acct:${accountHash}`, limit);
        if (!acctResult.allowed) {
          this.sendRateLimitResponse(req, res, {
            isAuthSensitive: false,
            limit,
            retryAfterSec: acctResult.retryAfterSec,
          });
          return;
        }
        remaining = Math.min(remaining, acctResult.remaining);
      }
    }

    res.setHeader('X-RateLimit-Limit', String(limit));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    next();
  }

  private extractAccountCredentialHash(req: Request): string | null {
    const rawAuth = req.headers?.authorization;
    const authHeader = (Array.isArray(rawAuth) ? rawAuth[0] : rawAuth)?.trim() ?? '';
    let credential = '';
    if (/^bearer\s+/i.test(authHeader)) {
      credential = authHeader.replace(/^bearer\s+/i, '').trim();
    } else {
      const rawCookie = req.headers?.cookie;
      const cookieHeader = Array.isArray(rawCookie) ? rawCookie.join('; ') : (rawCookie ?? '');
      if (cookieHeader) {
        for (const pair of cookieHeader.split(';')) {
          const eqIdx = pair.indexOf('=');
          if (eqIdx === -1) continue;
          const name = pair.slice(0, eqIdx).trim();
          if (
            name === 'better-auth.session_token' ||
            name === '__Secure-better-auth.session_token'
          ) {
            const value = pair.slice(eqIdx + 1).trim();
            if (value) {
              credential = value;
              break;
            }
          }
        }
      }
    }
    if (!credential) return null;
    return createHash('sha256').update(credential, 'utf8').digest('hex').slice(0, 24);
  }

  private peekBucket(
    buckets: Map<string, number[]>,
    key: string,
    limit: number,
    windowMs: number,
  ): { allowed: boolean; remaining: number; retryAfterSec: number } {
    const now = this.nowFn();
    const cutoff = now - windowMs;
    const existing = buckets.get(key);
    const timestamps = existing ? existing.filter((ts) => ts > cutoff) : [];
    if (timestamps.length >= limit) {
      const oldest = timestamps[0] ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      buckets.set(key, timestamps);
      return { allowed: false, remaining: 0, retryAfterSec };
    }
    return { allowed: true, remaining: Math.max(0, limit - timestamps.length), retryAfterSec: 0 };
  }

  private consume(
    buckets: Map<string, number[]>,
    key: string,
    limit: number,
    windowMs = this.windowMs,
  ): { allowed: boolean; remaining: number; retryAfterSec: number } {
    const now = this.nowFn();
    const cutoff = now - windowMs;
    const existing = buckets.get(key);
    const timestamps = existing ? existing.filter((ts) => ts > cutoff) : [];

    if (timestamps.length >= limit) {
      const oldest = timestamps[0] ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      buckets.set(key, timestamps);
      return { allowed: false, remaining: 0, retryAfterSec };
    }

    if (!buckets.has(key) && buckets.size >= this.maxTrackedKeys) {
      this.pruneExpiredMap(buckets, windowMs);
      if (buckets.size >= this.maxTrackedKeys) {
        return {
          allowed: false,
          remaining: 0,
          retryAfterSec: this.computeOldestRetryAfterSec(buckets, now, windowMs),
        };
      }
    }

    timestamps.push(now);
    buckets.set(key, timestamps);
    return {
      allowed: true,
      remaining: Math.max(0, limit - timestamps.length),
      retryAfterSec: 0,
    };
  }

  private computeOldestRetryAfterSec(
    buckets: Map<string, number[]>,
    now: number,
    windowMs = this.windowMs,
  ): number {
    let earliestExpiry = now + windowMs;
    for (const timestamps of buckets.values()) {
      const latest = timestamps[timestamps.length - 1];
      if (latest !== undefined) {
        earliestExpiry = Math.min(earliestExpiry, latest + windowMs);
      }
    }
    return Math.max(1, Math.ceil((earliestExpiry - now) / 1000));
  }

  private pruneExpiredMap(buckets: Map<string, number[]>, windowMs = this.windowMs): void {
    const cutoff = this.nowFn() - windowMs;
    for (const [key, timestamps] of buckets) {
      const kept = timestamps.filter((ts) => ts > cutoff);
      if (kept.length === 0) {
        buckets.delete(key);
      } else {
        buckets.set(key, kept);
      }
    }
  }

  private pruneExpired(): void {
    this.pruneExpiredMap(this.authBuckets, this.windowMs);
    this.pruneExpiredMap(this.apiBuckets, this.windowMs);
    this.pruneExpiredMap(this.waitlistBuckets, this.waitlistWindowMs);
  }

  private extractPathname(req: Request): string {
    const raw = req.originalUrl || req.url || req.path || '/';
    const qIdx = raw.indexOf('?');
    return qIdx === -1 ? raw : raw.slice(0, qIdx);
  }

  extractClientIp(req: Request): string {
    if (typeof req.ip === 'string' && req.ip.trim()) {
      return req.ip.trim();
    }
    const remote = req.socket?.remoteAddress;
    if (typeof remote === 'string' && remote.trim()) {
      return remote.trim();
    }
    return 'unknown';
  }
}
