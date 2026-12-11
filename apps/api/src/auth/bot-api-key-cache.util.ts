import { createHash } from 'node:crypto';
import type { Auth } from '@bubai/auth';
import { Prisma, type ChatPrismaClient } from '@bubai/db';

export type BotApiKeyConfigId = 'bot' | 'bot-server';

export interface BotApiKeyVerifyOutcome {
  ok: boolean;
  botUserId?: string;
  method?: 'bot-key' | 'bot-server-key';
}

interface CachedBotKeyEntry {
  expiresAt: number;
  keyId: string;
  botUserId: string;
  method: 'bot-key' | 'bot-server-key';
}

interface BotApiKeyLookupRow {
  id: string;
  configId: string;
  referenceId: string;
  enabled: boolean | null;
  expiresAt: Date | string | null;
  remaining: number | null;
  refillAmount: number | null;
  permissions: string | null;
  metadata: string | null;
  userKind: string;
  botDisabledAt: Date | string | null;
  userBanned: boolean | null;
  userBanExpires: Date | string | null;
}

/**
 * Read-only, TTL-cached verifier for Better Auth bot API keys (`bot_` / `bot-server_`).
 * Eliminates `@better-auth/api-key`'s unconditional `UPDATE apikey (last_request, updated_at)`
 * write storm while matching `defaultKeyHasher` and all key/user validity checks 1:1.
 */
export class BotApiKeyCache {
  private readonly cache = new Map<string, CachedBotKeyEntry>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(
    private readonly prisma: ChatPrismaClient,
    options?: { ttlMs?: number; maxEntries?: number },
  ) {
    this.ttlMs = options?.ttlMs ?? 45_000;
    this.maxEntries = options?.maxEntries ?? 1_000;
  }

  /** Matches `@better-auth/api-key` `defaultKeyHasher` (SHA-256 -> unpadded base64url). */
  static hashKey(rawToken: string): string {
    return createHash('sha256').update(rawToken, 'utf8').digest('base64url');
  }

  clear(): void {
    this.cache.clear();
  }

  invalidateForUser(botUserId: string): void {
    const target = botUserId?.trim();
    if (!target) return;
    for (const [key, entry] of this.cache.entries()) {
      if (entry.botUserId === target) {
        this.cache.delete(key);
      }
    }
  }

  invalidateForKeyId(keyId: string): void {
    const target = keyId?.trim();
    if (!target) return;
    for (const [key, entry] of this.cache.entries()) {
      if (entry.keyId === target) {
        this.cache.delete(key);
      }
    }
  }

  invalidateForToken(rawToken: string): void {
    const trimmed = rawToken?.trim();
    if (!trimmed) return;
    const hashed = BotApiKeyCache.hashKey(trimmed);
    this.cache.delete(`bot:${hashed}`);
    this.cache.delete(`bot-server:${hashed}`);
  }

  installInvalidationHooks(
    authInstance: Auth,
    onUserRevoked?: (userId?: string) => void,
  ): void {
    const api = authInstance.api as unknown as Record<string, unknown>;
    const wrap = (methodName: string, onComplete: (firstArg: unknown) => void) => {
      const original = api[methodName];
      if (typeof original !== 'function') return;
      const wrapped = async (...args: unknown[]) => {
        const result = await (original as (...callArgs: unknown[]) => Promise<unknown>).apply(api, args);
        try {
          onComplete(args[0]);
        } catch {
          // Never fail credential mutations due to cache invalidation.
        }
        return result;
      };
      Object.assign(wrapped, original);
      api[methodName] = wrapped;
    };

    const extractBody = (arg: unknown): Record<string, unknown> | null => {
      if (!arg || typeof arg !== 'object') return null;
      const body = (arg as { body?: unknown }).body;
      return body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
    };

    wrap('updateApiKey', (arg) => {
      const body = extractBody(arg);
      const keyId = typeof body?.keyId === 'string' ? body.keyId : undefined;
      const userId = typeof body?.userId === 'string' ? body.userId : undefined;
      if (keyId) this.invalidateForKeyId(keyId);
      if (userId) this.invalidateForUser(userId);
      if (!keyId && !userId) this.clear();
    });
    wrap('deleteApiKey', (arg) => {
      const body = extractBody(arg);
      const keyId = typeof body?.keyId === 'string' ? body.keyId : undefined;
      if (keyId) this.invalidateForKeyId(keyId);
      else this.clear();
    });
    wrap('createApiKey', (arg) => {
      const body = extractBody(arg);
      if (typeof body?.userId === 'string') this.invalidateForUser(body.userId);
    });
    wrap('disableBotUser', (arg) => {
      const body = extractBody(arg);
      if (typeof body?.userId === 'string') this.invalidateForUser(body.userId);
      else this.clear();
    });
    for (const userMutator of ['banUser', 'removeUser'] as const) {
      wrap(userMutator, (arg) => {
        const body = extractBody(arg);
        const userId = typeof body?.userId === 'string' ? body.userId : undefined;
        if (userId) this.invalidateForUser(userId);
        else this.clear();
        onUserRevoked?.(userId);
      });
    }
  }

  async verify(rawToken: string, configId: BotApiKeyConfigId): Promise<BotApiKeyVerifyOutcome> {
    const hashedKey = BotApiKeyCache.hashKey(rawToken);
    const cacheKey = `${configId}:${hashedKey}`;
    const now = Date.now();
    const cached = this.cache.get(cacheKey);
    if (cached) {
      if (cached.expiresAt > now) {
        return { ok: true, botUserId: cached.botUserId, method: cached.method };
      }
      this.cache.delete(cacheKey);
    }

    const rows = await this.prisma.$queryRaw<BotApiKeyLookupRow[]>(Prisma.sql`
      SELECT
        ak.id,
        ak.config_id AS "configId",
        ak.reference_id AS "referenceId",
        ak.enabled,
        ak.expires_at AS "expiresAt",
        ak.remaining,
        ak.refill_amount AS "refillAmount",
        ak.permissions,
        ak.metadata,
        u.kind AS "userKind",
        u.bot_disabled_at AS "botDisabledAt",
        u.banned AS "userBanned",
        u.ban_expires AS "userBanExpires"
      FROM "apikey" ak
      INNER JOIN "user" u ON u.id = ak.reference_id
      WHERE ak.key = ${hashedKey}
        AND ak.config_id = ${configId}
      LIMIT 1
    `);
    const row = rows[0];
    if (!row || row.configId !== configId || row.enabled !== true) return { ok: false };
    if (row.userKind !== 'BOT' || row.botDisabledAt != null) return { ok: false };
    if (row.userBanned === true) {
      const banExpiresMs = row.userBanExpires ? new Date(row.userBanExpires).getTime() : null;
      if (banExpiresMs === null || !Number.isFinite(banExpiresMs) || banExpiresMs > now) {
        return { ok: false };
      }
    }
    const keyExpiresMs = row.expiresAt ? new Date(row.expiresAt).getTime() : null;
    if (keyExpiresMs !== null && (!Number.isFinite(keyExpiresMs) || now >= keyExpiresMs)) {
      return { ok: false };
    }
    if (row.remaining !== null && row.remaining !== undefined && row.remaining <= 0) {
      return { ok: false };
    }
    if (!this.isValidOptionalJsonObject(row.permissions, false)) return { ok: false };
    if (!this.isValidOptionalJsonObject(row.metadata, true)) return { ok: false };

    const method: 'bot-key' | 'bot-server-key' =
      configId === 'bot-server' ? 'bot-server-key' : 'bot-key';
    const cacheExpiresAt =
      keyExpiresMs !== null ? Math.min(now + this.ttlMs, keyExpiresMs) : now + this.ttlMs;
    if (cacheExpiresAt > now) {
      if (this.cache.size >= this.maxEntries) {
        const oldest = this.cache.keys().next().value;
        if (oldest) this.cache.delete(oldest);
      }
      this.cache.set(cacheKey, {
        expiresAt: cacheExpiresAt,
        keyId: row.id,
        botUserId: row.referenceId,
        method,
      });
    }
    return { ok: true, botUserId: row.referenceId, method };
  }

  private isValidOptionalJsonObject(
    raw: string | null | undefined,
    allowDoubleEncoded: boolean,
  ): boolean {
    if (raw === null || raw === undefined) return true;
    if (typeof raw !== 'string') return false;
    const trimmed = raw.trim();
    if (!trimmed) return true;
    try {
      let parsed: unknown = JSON.parse(trimmed);
      if (allowDoubleEncoded && typeof parsed === 'string') {
        parsed = JSON.parse(parsed);
      }
      return parsed === null || (typeof parsed === 'object' && !Array.isArray(parsed));
    } catch {
      return false;
    }
  }
}
