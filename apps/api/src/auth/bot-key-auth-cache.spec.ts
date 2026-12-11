import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { AUTH_DDL, botCredentials } from '@bubai/auth';
import { openChatDatabase, runWithDbMetrics } from '@bubai/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from './auth.service.js';
import { BetterAuthMiddleware } from './better-auth.middleware.js';

function createAuthServiceForDb(prisma: Awaited<ReturnType<typeof openChatDatabase>>['prisma']) {
  return new AuthService(
    prisma,
    {
      port: 4000,
      isProduction: false,
      authRequired: true,
      emailPasswordEnabled: false,
      betterAuthSecret: 'test-secret-012345678901234567890123456789',
      betterAuthBaseUrl: 'http://127.0.0.1:4000',
      betterAuthTrustedOriginsEnv: [],
      bubaiBotToken: '',
    } as never,
    { sendAccountLink: vi.fn(), sendVerificationOtp: vi.fn() } as never,
  );
}

describe('AuthService zero-write cached bot key verification & invalidation', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('verifies bot_ and bot-server_ keys read-only (zero UPDATE apikey), hits TTL cache, and invalidates immediately on revoke/disable/expiry', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-bot-auth-cache-'));
    const db = await openChatDatabase({
      dataDir: tmpDir,
      databaseUrl: '',
      beforeDdl: AUTH_DDL,
      enableMetrics: true,
    });
    cleanups.push(async () => {
      await db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const authService = createAuthServiceForDb(db.prisma);

    // Seed human creator + bot user
    await db.prisma.user.create({
      data: {
        id: 'u-creator',
        name: 'Creator',
        email: 'creator@example.com',
        kind: 'HUMAN',
      },
    });
    await authService.auth.api.createBotUser({
      body: {
        id: 'bot-alpha',
        name: 'Alpha Bot',
        email: 'alpha@bot.bubai.local',
        createdByUserId: 'u-creator',
      },
    });

    const botCreds = botCredentials(authService.auth.api, 'bot');
    const serverCreds = botCredentials(authService.auth.api, 'bot-server');
    const issuedBot = await botCreds.issueBotKey('bot-alpha', { name: 'alpha-key' });
    const issuedServer = await serverCreds.issueBotKey('bot-alpha', { name: 'alpha-server-key' });

    const beforeRow = await db.prisma.apikey.findUniqueOrThrow({
      where: { id: issuedBot.keyId },
      select: { lastRequest: true, updatedAt: true },
    });
    expect(beforeRow.lastRequest).toBeNull();

    // 1. Cold verify executes exactly 1 read-only query and ZERO UPDATEs on apikey
    const cold = await runWithDbMetrics(() =>
      authService.verifyBotRequest({ authorization: `Bearer ${issuedBot.key}` }),
    );
    expect(cold.result).toEqual({ ok: true, botUserId: 'bot-alpha', method: 'bot-key' });
    expect(cold.queries).toBe(1);

    // Verify zero writes occurred on apikey row
    const afterRow = await db.prisma.apikey.findUniqueOrThrow({
      where: { id: issuedBot.keyId },
      select: { lastRequest: true, updatedAt: true },
    });
    expect(afterRow.lastRequest).toBeNull();
    expect(afterRow.updatedAt.getTime()).toBe(beforeRow.updatedAt.getTime());

    // 2. Subsequent verifications hit in-memory TTL cache (0 DB queries)
    const warm = await runWithDbMetrics(async () => {
      const results = [];
      for (let i = 0; i < 5; i += 1) {
        results.push(
          await authService.verifyBotRequest({ authorization: `Bearer ${issuedBot.key}` }),
        );
      }
      return results;
    });
    expect(warm.queries).toBe(0);
    expect(warm.result).toHaveLength(5);
    expect(warm.result.every((r) => r.ok && r.botUserId === 'bot-alpha' && r.method === 'bot-key')).toBe(true);

    // 3. bot-server_ key verifies with config_id = 'bot-server' and caches independently
    const serverCold = await runWithDbMetrics(() =>
      authService.verifyBotRequest({ authorization: `Bearer ${issuedServer.key}` }),
    );
    expect(serverCold.result).toEqual({
      ok: true,
      botUserId: 'bot-alpha',
      method: 'bot-server-key',
    });
    expect(serverCold.queries).toBe(1);
    const serverWarm = await runWithDbMetrics(() =>
      authService.verifyBotRequest({ authorization: `Bearer ${issuedServer.key}` }),
    );
    expect(serverWarm.queries).toBe(0);
    expect(serverWarm.result.ok).toBe(true);

    // 4. Revoking the bot key immediately invalidates cache (no 45s stale window)
    await botCreds.revokeBotKey('bot-alpha', issuedBot.keyId);
    const afterRevoke = await authService.verifyBotRequest({
      authorization: `Bearer ${issuedBot.key}`,
    });
    expect(afterRevoke).toEqual({ ok: false });

    // 5. Disabling the bot user immediately invalidates cached bot-server key as well
    await authService.auth.api.disableBotUser({ body: { userId: 'bot-alpha' } });
    const afterDisable = await authService.verifyBotRequest({
      authorization: `Bearer ${issuedServer.key}`,
    });
    expect(afterDisable).toEqual({ ok: false });

    // 6. Short-lived key respects expires_at cap (does not stay cached past expiresAt)
    await authService.auth.api.createBotUser({
      body: {
        id: 'bot-expiring',
        name: 'Expiring Bot',
        email: 'expiring@bot.bubai.local',
        createdByUserId: 'u-creator',
      },
    });
    const issuedExpiring = await botCreds.issueBotKey('bot-expiring', { name: 'short-key' });
    await db.prisma.apikey.update({
      where: { id: issuedExpiring.keyId },
      data: { expiresAt: new Date(Date.now() + 80) },
    });
    expect(
      await authService.verifyBotRequest({ authorization: `Bearer ${issuedExpiring.key}` }),
    ).toEqual({ ok: true, botUserId: 'bot-expiring', method: 'bot-key' });

    await new Promise((r) => setTimeout(r, 110));
    expect(
      await authService.verifyBotRequest({ authorization: `Bearer ${issuedExpiring.key}` }),
    ).toEqual({ ok: false });

    // 7. Exhausted remaining = 0 and banned bot user are rejected
    const issuedQuota = await botCreds.issueBotKey('bot-expiring', { name: 'quota-key' });
    await db.prisma.apikey.update({
      where: { id: issuedQuota.keyId },
      data: { remaining: 0 },
    });
    expect(
      await authService.verifyBotRequest({ authorization: `Bearer ${issuedQuota.key}` }),
    ).toEqual({ ok: false });

    const issuedBanned = await botCreds.issueBotKey('bot-expiring', { name: 'ban-key' });
    expect(
      await authService.verifyBotRequest({ authorization: `Bearer ${issuedBanned.key}` }),
    ).toEqual({ ok: true, botUserId: 'bot-expiring', method: 'bot-key' });
    await db.prisma.user.update({
      where: { id: 'bot-expiring' },
      data: { banned: true },
    });
    authService.invalidateBotKeyCacheForUser('bot-expiring');
    expect(
      await authService.verifyBotRequest({ authorization: `Bearer ${issuedBanned.key}` }),
    ).toEqual({ ok: false });
  });

  it('BetterAuthMiddleware invalidates only the affected session instead of wiping the global sessionCache on POST /api/auth/*', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-session-cache-'));
    const db = await openChatDatabase({
      dataDir: tmpDir,
      databaseUrl: '',
      beforeDdl: AUTH_DDL,
    });
    cleanups.push(async () => {
      await db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const authService = createAuthServiceForDb(db.prisma);
    const getSessionSpy = vi
      .spyOn(authService.auth.api, 'getSession')
      .mockImplementation((async (ctx?: { headers?: Headers }) => {
        const cookie = ctx?.headers?.get('cookie') ?? '';
        if (cookie.includes('tok-alice')) {
          return {
            user: { id: 'u-alice', name: 'Alice', email: 'alice@example.com', image: null },
            session: { activeOrganizationId: 'org-1' },
          } as never;
        }
        if (cookie.includes('tok-bob')) {
          return {
            user: { id: 'u-bob', name: 'Bob', email: 'bob@example.com', image: null },
            session: { activeOrganizationId: 'org-2' },
          } as never;
        }
        return null;
      }) as never);
    vi.spyOn(authService.auth, 'handler').mockImplementation(
      async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );

    const middleware = new BetterAuthMiddleware(authService);

    // Populate session cache for both Alice and Bob
    expect((await authService.resolveAuthSession({ cookie: 'better-auth.session_token=tok-alice' }))?.userId).toBe('u-alice');
    expect((await authService.resolveAuthSession({ cookie: 'better-auth.session_token=tok-bob' }))?.userId).toBe('u-bob');
    expect(getSessionSpy).toHaveBeenCalledTimes(2);

    const invokePost = async (pathname: string, cookie?: string) => {
      const req = Object.assign(Readable.from([Buffer.from('{}')]), {
        method: 'POST',
        originalUrl: pathname,
        url: pathname,
        protocol: 'http',
        headers: {
          host: '127.0.0.1:4000',
          'content-type': 'application/json',
          ...(cookie ? { cookie } : {}),
        },
      });
      const res = {
        status: vi.fn().mockReturnThis(),
        setHeader: vi.fn(),
        json: vi.fn(),
        end: vi.fn(),
      };
      await middleware.use(req as never, res as never, vi.fn());
    };

    // 1. Pre-auth POST (send-verification-otp) does not evict either Alice or Bob
    await invokePost('/api/auth/email-otp/send-verification-otp');
    await authService.resolveAuthSession({ cookie: 'better-auth.session_token=tok-alice' });
    await authService.resolveAuthSession({ cookie: 'better-auth.session_token=tok-bob' });
    expect(getSessionSpy).toHaveBeenCalledTimes(2);

    // 2. Alice switches organization -> evicts ONLY Alice, Bob stays cached
    await invokePost('/api/auth/organization/set-active', 'better-auth.session_token=tok-alice');
    await authService.resolveAuthSession({ cookie: 'better-auth.session_token=tok-bob' });
    expect(getSessionSpy).toHaveBeenCalledTimes(2); // Bob still cached!
    await authService.resolveAuthSession({ cookie: 'better-auth.session_token=tok-alice' });
    expect(getSessionSpy).toHaveBeenCalledTimes(3); // Alice refreshed!
  });
});
