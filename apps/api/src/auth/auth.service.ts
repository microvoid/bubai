import { createHash } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  createAuth,
  resolveDisplayName,
  type Auth,
} from '@bubai/auth';
import type { ChatPrismaClient } from '@bubai/db';
import { DEFAULT_LOCALE, resolveLocale, type SupportedLocale } from '@bubai/i18n';
import { PRISMA_CLIENT } from '../common/constants/injection-tokens.js';
import { RequestLocaleContext } from '../common/i18n/locale.util.js';
import { safeTokenEquals } from '../common/security/crypto.util.js';
import { AppConfigService } from '../config/app-config.service.js';
import type { AuthRequestContext } from '../common/decorators/current-user.decorator.js';
import { AccountEmailService } from './account-email.service.js';
import { BotApiKeyCache } from './bot-api-key-cache.util.js';
import { OfficialLlmAuthBridgeService } from './official-llm-auth-bridge.service.js';

export type BotAuthResult = NonNullable<AuthRequestContext['botAuth']>;

export interface ResolvedAuthSession {
  userId: string;
  organizationId: string | null;
  user: {
    id: string;
    name: string;
    email: string;
    image?: string | null;
  };
}

export interface RequestIdentity {
  authenticated: boolean;
  userId: string;
  organizationId: string | null;
  user: ResolvedAuthSession['user'] | null;
}

export interface BotVerificationResult {
  ok: boolean;
  botUserId?: string;
  method?: 'bot-key' | 'bot-server-key' | 'static-token' | 'local-dev';
}

@Injectable()
export class AuthService {
  private readonly authInstance: Auth;
  private readonly trustedOriginList: string[];
  private readonly trustedOriginSet: Set<string>;
  private readonly botKeyCache: BotApiKeyCache;

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly config: AppConfigService,
    private readonly accountEmail: AccountEmailService,
    @Optional() private readonly officialLlmBridge?: OfficialLlmAuthBridgeService,
  ) {
    const authBaseUrl = this.resolveValidatedAuthBaseUrl();
    this.trustedOriginList = this.computeTrustedOrigins(authBaseUrl);
    this.trustedOriginSet = new Set(this.trustedOriginList);
    this.botKeyCache = new BotApiKeyCache(prisma, { ttlMs: 45_000, maxEntries: 1_000 });

    const llmGatewayOptions = this.officialLlmBridge?.buildPluginOptions({
      verifyBotKey: (rawToken) => this.botKeyCache.verify(rawToken, 'bot'),
      resolveHumanSession: (headers) => this.resolveAuthSession(headers),
    });

    this.authInstance = createAuth({
      prisma,
      secret: this.config.betterAuthSecret,
      baseURL: authBaseUrl,
      trustedOrigins: this.trustedOriginList,
      emailAndPassword: this.config.emailPasswordEnabled,
      sendAccountLink: async (kind, email, url) => {
        const locale = await this.resolveEmailLocale(email);
        return this.accountEmail.sendAccountLink(kind, email, url, locale);
      },
      sendVerificationOTP: async (params) => {
        const locale = await this.resolveEmailLocale(params.email);
        return this.accountEmail.sendVerificationOtp({ ...params, locale });
      },
      ...(llmGatewayOptions ? { llmGateway: llmGatewayOptions } : {}),
    });
    this.botKeyCache.installInvalidationHooks(this.authInstance, (userId) => {
      if (userId) this.invalidateSessionCacheForUser(userId);
      else this.clearSessionCache();
    });
  }

  private async resolveEmailLocale(email: string): Promise<SupportedLocale> {
    const ambient = RequestLocaleContext.getAmbientLocaleContext();
    if (ambient?.explicitLocale) {
      return ambient.explicitLocale;
    }
    try {
      const user = await this.prisma.user.findUnique({
        where: { email },
        select: { locale: true },
      });
      if (user?.locale) {
        return resolveLocale(user.locale, DEFAULT_LOCALE);
      }
    } catch {
      // Fall back to Accept-Language / default locale if DB lookup fails.
    }
    return ambient?.acceptLanguageLocale ?? DEFAULT_LOCALE;
  }

  get auth(): Auth {
    return this.authInstance;
  }

  get authRequired(): boolean {
    return this.config.authRequired;
  }

  get isProduction(): boolean {
    return this.config.isProduction;
  }

  get trustedOrigins(): string[] {
    return this.trustedOriginList;
  }

  isOriginTrusted(origin?: string | null): boolean {
    return Boolean(origin && this.trustedOriginSet.has(origin));
  }

  resolveDisplayName(name?: string | null, email?: string | null): string {
    return resolveDisplayName(name, email);
  }

  toWebHeaders(rawHeaders: IncomingHttpHeaders | Headers): Headers {
    if (rawHeaders instanceof Headers) {
      return new Headers(rawHeaders);
    }
    const headers = new Headers();
    for (const [key, value] of Object.entries(rawHeaders)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const item of value) {
          headers.append(key, item);
        }
      } else {
        headers.set(key, value);
      }
    }
    return headers;
  }

  buildSessionHeaders(rawHeaders: IncomingHttpHeaders | Headers, queryToken?: string | null): Headers {
    const headers = this.toWebHeaders(rawHeaders);
    if (queryToken && !headers.get('authorization')) {
      headers.set('authorization', `Bearer ${queryToken.trim()}`);
    }
    return headers;
  }

  private readonly sessionCache = new Map<
    string,
    { expiresAt: number; value: ResolvedAuthSession }
  >();
  private readonly sessionCacheTtlMs = 15_000;
  private readonly sessionCacheMaxEntries = 500;

  clearSessionCache(): void {
    this.sessionCache.clear();
  }

  invalidateSessionCacheForHeaders(rawHeaders: IncomingHttpHeaders | Headers): void {
    const cacheKey = this.sessionCacheKey(this.toWebHeaders(rawHeaders));
    if (cacheKey) this.sessionCache.delete(cacheKey);
  }

  invalidateSessionCacheForUser(userId: string): void {
    const target = userId?.trim();
    if (!target) return;
    for (const [key, entry] of this.sessionCache.entries()) {
      if (entry.value.userId === target) this.sessionCache.delete(key);
    }
  }

  invalidateBotKeyCache(): void {
    this.botKeyCache.clear();
  }

  invalidateBotKeyCacheForUser(botUserId: string): void {
    this.botKeyCache.invalidateForUser(botUserId);
  }

  invalidateBotKeyCacheForKeyId(keyId: string): void {
    this.botKeyCache.invalidateForKeyId(keyId);
  }

  invalidateBotKeyCacheForToken(rawToken: string): void {
    this.botKeyCache.invalidateForToken(rawToken);
  }

  static hashBotApiKey(rawToken: string): string {
    return BotApiKeyCache.hashKey(rawToken);
  }

  private sessionCacheKey(headers: Headers): string | null {
    const auth = headers.get('authorization')?.trim();
    const cookie = headers.get('cookie')?.trim();
    if (!auth && !cookie) return null;
    return createHash('sha256')
      .update(`${auth || ''}\0${cookie || ''}`)
      .digest('base64url');
  }

  async resolveAuthSession(rawHeaders: IncomingHttpHeaders | Headers): Promise<ResolvedAuthSession | null> {
    try {
      const headers = this.toWebHeaders(rawHeaders);
      const cacheKey = this.sessionCacheKey(headers);
      const now = Date.now();
      if (cacheKey) {
        const cached = this.sessionCache.get(cacheKey);
        if (cached && cached.expiresAt > now) {
          return cached.value;
        }
        if (cached) this.sessionCache.delete(cacheKey);
      }

      const result = await this.authInstance.api.getSession({ headers });
      if (!result?.user?.id || !result.session) return null;
      const activeOrgId =
        'activeOrganizationId' in result.session &&
        typeof result.session.activeOrganizationId === 'string' &&
        result.session.activeOrganizationId.trim()
          ? result.session.activeOrganizationId.trim()
          : null;
      const resolved: ResolvedAuthSession = {
        userId: result.user.id,
        organizationId: activeOrgId,
        user: {
          id: result.user.id,
          name: resolveDisplayName(result.user.name, result.user.email),
          email: result.user.email,
          image: result.user.image ?? null,
        },
      };
      if (cacheKey) {
        if (this.sessionCache.size >= this.sessionCacheMaxEntries) {
          const oldest = this.sessionCache.keys().next().value;
          if (oldest) this.sessionCache.delete(oldest);
        }
        this.sessionCache.set(cacheKey, {
          expiresAt: now + this.sessionCacheTtlMs,
          value: resolved,
        });
      }
      return resolved;
    } catch {
      return null;
    }
  }

  async resolveRequestIdentity(
    rawHeaders: IncomingHttpHeaders | Headers,
    fallbackUserId?: string | null,
  ): Promise<RequestIdentity | null> {
    const session = await this.resolveAuthSession(rawHeaders);
    if (session) {
      return {
        authenticated: true,
        userId: session.userId,
        organizationId: session.organizationId,
        user: session.user,
      };
    }

    if (this.config.authRequired) {
      return null;
    }

    return {
      authenticated: false,
      userId: fallbackUserId?.trim() || 'u-owner',
      organizationId: null,
      user: null,
    };
  }

  async verifyBotRequest(
    rawHeaders: IncomingHttpHeaders | Headers,
    queryToken?: string | null,
  ): Promise<BotVerificationResult> {
    const headers = this.toWebHeaders(rawHeaders);
    const authHeader = headers.get('authorization') || '';
    const bearer = authHeader.startsWith('Bearer ')
      ? authHeader.slice(7).trim()
      : (queryToken?.trim() || '');

    if (bearer.startsWith('bot-server_')) {
      return this.botKeyCache.verify(bearer, 'bot-server');
    }

    if (bearer.startsWith('bot_')) {
      return this.botKeyCache.verify(bearer, 'bot');
    }

    const staticToken = this.config.bubaiBotToken;
    if (staticToken) {
      if (!safeTokenEquals(bearer, staticToken)) return { ok: false };
      return { ok: true, method: 'static-token' };
    }

    if (this.config.authRequired) {
      return { ok: false };
    }

    return { ok: true, method: 'local-dev' };
  }

  static isLoopbackOrigin(origin: string, options?: { allowTauriHttps?: boolean }): boolean {
    try {
      const trimmed = origin.trim();
      const normalized = trimmed.replace(/:\*(?=\/|$)/, ':80');
      const parsed = new URL(normalized);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
      const host = parsed.hostname.toLowerCase().replace(/\.+$/g, '');
      const bareHost = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
      const isLoopbackHost =
        bareHost === 'localhost' ||
        bareHost.endsWith('.localhost') ||
        bareHost === '0.0.0.0' ||
        bareHost === '::1' ||
        bareHost === '::' ||
        bareHost.startsWith('127.') ||
        bareHost.startsWith('::ffff:7f');
      if (!isLoopbackHost) return false;
      if (options?.allowTauriHttps && trimmed.toLowerCase() === 'https://tauri.localhost') {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  private resolveValidatedAuthBaseUrl(): string {
    if (!this.config.isProduction) {
      return this.config.betterAuthBaseUrl;
    }

    const hasExplicitProp = 'explicitBetterAuthBaseUrl' in (this.config as object);
    const rawBaseUrl = hasExplicitProp
      ? this.config.explicitBetterAuthBaseUrl
      : this.config.betterAuthBaseUrl?.trim();

    if (!rawBaseUrl) {
      throw new Error(
        'Production requires BETTER_AUTH_URL or PUBLIC_URL to be configured to a non-loopback public URL',
      );
    }

    let parsedBaseUrl: URL;
    try {
      parsedBaseUrl = new URL(rawBaseUrl);
    } catch {
      throw new Error(`Production BETTER_AUTH_URL/PUBLIC_URL is not a valid URL: ${rawBaseUrl}`);
    }

    if (
      (parsedBaseUrl.protocol !== 'https:' && parsedBaseUrl.protocol !== 'http:') ||
      AuthService.isLoopbackOrigin(rawBaseUrl, { allowTauriHttps: false })
    ) {
      throw new Error(
        `Refusing to start in production with loopback or invalid BETTER_AUTH_URL/PUBLIC_URL: ${rawBaseUrl}`,
      );
    }

    for (const origin of this.config.betterAuthTrustedOriginsEnv ?? []) {
      if (AuthService.isLoopbackOrigin(origin, { allowTauriHttps: true })) {
        throw new Error(
          `Refusing to start in production with loopback origin in BETTER_AUTH_TRUSTED_ORIGINS: ${origin}`,
        );
      }
    }

    return rawBaseUrl.replace(/\/+$/, '');
  }

  private computeTrustedOrigins(authBaseUrl: string): string[] {
    const port = this.config.port;
    const devOrigins = this.config.isProduction
      ? []
      : [
          `http://localhost:${port}`,
          `http://127.0.0.1:${port}`,
          'http://localhost:5173',
          'http://127.0.0.1:5173',
          'http://localhost:1420',
          'http://127.0.0.1:1420',
          'http://localhost:8081',
          'http://127.0.0.1:8081',
        ];
    const candidates = [
      authBaseUrl,
      ...devOrigins,
      'tauri://localhost',
      'https://tauri.localhost',
      ...(this.config.betterAuthTrustedOriginsEnv ?? []),
    ].filter(Boolean);
    const filtered = this.config.isProduction
      ? candidates.filter((origin) => !AuthService.isLoopbackOrigin(origin, { allowTauriHttps: true }))
      : candidates;
    return [...new Set(filtered)];
  }
}
