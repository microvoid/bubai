import 'reflect-metadata';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Test } from '@nestjs/testing';
import { APP_FILTER, APP_GUARD, APP_PIPE, Reflector } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AUTH_DDL } from '@bubai/auth';
import { openChatDatabase } from '@bubai/db';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { AccountEmailService } from '../../auth/account-email.service.js';
import { AuthService } from '../../auth/auth.service.js';
import { SessionAuthGuard } from '../../auth/guards/session-auth.guard.js';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import { GlobalHttpExceptionFilter } from '../../common/filters/http-exception.filter.js';
import { RateLimitMiddleware } from '../../common/middleware/rate-limit.middleware.js';
import { AppZodValidationPipe } from '../../common/pipes/zod-validation.pipe.js';
import { AppConfigService } from '../../config/app-config.service.js';
import {
  CreateWaitlistEntryDto,
  ListWaitlistQueryDto,
  UpdateWaitlistStatusDto,
} from './waitlist.dto.js';
import { WaitlistController } from './waitlist.controller.js';
import { WaitlistEnabledGuard } from './waitlist-enabled.guard.js';
import { WaitlistService } from './waitlist.service.js';

// Vitest esbuild transform does not emit TypeScript design:paramtypes metadata;
// register controller method parameter types so AppZodValidationPipe resolves DTO schemas.
Reflect.defineMetadata(
  'design:paramtypes',
  [Object, Object, CreateWaitlistEntryDto],
  WaitlistController.prototype,
  'submitWaitlist',
);
Reflect.defineMetadata(
  'design:paramtypes',
  [String, ListWaitlistQueryDto],
  WaitlistController.prototype,
  'listAdminWaitlist',
);
Reflect.defineMetadata(
  'design:paramtypes',
  [String, String, UpdateWaitlistStatusDto],
  WaitlistController.prototype,
  'updateAdminWaitlistStatus',
);

describe('WaitlistModule real PGlite + HTTP integration (anti-abuse, idempotency, admin auth)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function createAppHarness(opts: {
    waitlistEnabled: boolean;
    waitlistRateLimitMax?: number;
  }) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-waitlist-db-'));
    const db = await openChatDatabase({
      dataDir: tmpDir,
      databaseUrl: '',
      beforeDdl: AUTH_DDL,
    });

    const config = {
      nodeEnv: 'test',
      isProduction: false,
      port: 4999,
      authRequired: true,
      emailPasswordEnabled: true,
      homeEnabled: true,
      waitlistEnabled: opts.waitlistEnabled,
      waitlistRateLimitMax: opts.waitlistRateLimitMax ?? 5,
      authRateLimitMax: 100,
      apiRateLimitMax: 1000,
      betterAuthBaseUrl: 'http://127.0.0.1:4999',
      betterAuthSecret: 'test-waitlist-secret-0123456789abcdef0123456789abcdef',
      betterAuthTrustedOriginsEnv: [],
      email: { accountId: '', apiToken: '', from: '' },
    } as unknown as AppConfigService;

    const accountEmail = {
      sendAccountLink: async () => ({ delivered: false, mode: 'disabled' as const }),
      sendVerificationOtp: async () => ({ delivered: false, mode: 'disabled' as const }),
    } as unknown as AccountEmailService;

    const rateLimiter = new RateLimitMiddleware(config, {
      waitlistMax: opts.waitlistRateLimitMax ?? 5,
      waitlistWindowMs: 10 * 60_000,
    });

    const authService = new AuthService(db.prisma, config, accountEmail);
    const waitlistService = new WaitlistService(db.prisma, config, authService);
    const waitlistEnabledGuard = new WaitlistEnabledGuard(config);
    const reflector = new Reflector();
    const sessionAuthGuard = new SessionAuthGuard(reflector, authService);

    const moduleRef = await Test.createTestingModule({
      controllers: [WaitlistController],
      providers: [
        { provide: PRISMA_CLIENT, useValue: db.prisma },
        { provide: AppConfigService, useValue: config },
        { provide: AccountEmailService, useValue: accountEmail },
        { provide: RateLimitMiddleware, useValue: rateLimiter },
        { provide: AuthService, useValue: authService },
        { provide: WaitlistEnabledGuard, useValue: waitlistEnabledGuard },
        { provide: WaitlistService, useValue: waitlistService },
        { provide: APP_GUARD, useValue: sessionAuthGuard },
        { provide: APP_FILTER, useValue: new GlobalHttpExceptionFilter() },
        { provide: APP_PIPE, useValue: new AppZodValidationPipe() },
      ],
    }).compile();

    const app = moduleRef.createNestApplication<NestExpressApplication>();
    app.set('trust proxy', 1);
    await app.init();

    cleanups.push(async () => {
      rateLimiter.onModuleDestroy();
      await app.close();
      await db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    async function createUserSession(params: {
      email: string;
      name: string;
      role?: 'admin' | null;
      createOrgSlug?: string;
    }) {
      const signUp = await authService.auth.api.signUpEmail({
        body: {
          email: params.email,
          password: 'test-password-123456',
          name: params.name,
        },
      });
      const userId = signUp.user.id;
      await db.prisma.user.update({
        where: { id: userId },
        data: {
          emailVerified: true,
          ...(params.role ? { role: params.role } : {}),
        },
      });
      const signIn = await authService.auth.api.signInEmail({
        body: {
          email: params.email,
          password: 'test-password-123456',
        },
        returnHeaders: true,
      });
      const token = signIn.headers.get('set-auth-token') || signIn.response.token || '';
      expect(token.length).toBeGreaterThan(0);
      let orgId: string | null = null;
      if (params.createOrgSlug) {
        const now = new Date();
        const org = await db.prisma.organization.create({
          data: {
            id: `org-${params.createOrgSlug}`,
            name: `${params.name} Org`,
            slug: params.createOrgSlug,
            createdAt: now,
          },
        });
        await db.prisma.member.create({
          data: {
            id: `mem-${params.createOrgSlug}`,
            organizationId: org.id,
            userId,
            role: 'owner',
            createdAt: now,
          },
        });
        orgId = org.id;
      }
      return { userId, token, orgId };
    }

    return {
      app,
      db,
      rateLimiter,
      server: app.getHttpServer(),
      createUserSession,
    };
  }

  it('Anti-example 1: returns 404 WAITLIST_DISABLED and writes 0 rows when BUBAI_WAITLIST_ENABLED=false', async () => {
    const { db, server } = await createAppHarness({ waitlistEnabled: false });

    const resEn = await request(server)
      .post('/api/waitlist')
      .set('X-Bubai-Locale', 'en')
      .send({
        email: 'disabled-test@example.com',
        teamSize: '2-10',
        planInterest: 'pro',
      });

    expect(resEn.status).toBe(404);
    expect(resEn.body).toMatchObject({
      statusCode: 404,
      code: 'WAITLIST_DISABLED',
    });
    expect(typeof resEn.body.message).toBe('string');
    expect(resEn.body.message.length).toBeGreaterThan(0);

    const resZh = await request(server)
      .post('/api/waitlist')
      .set('X-Bubai-Locale', 'zh-CN')
      .send({});

    expect(resZh.status).toBe(404);
    expect(resZh.body).toMatchObject({
      statusCode: 404,
      code: 'WAITLIST_DISABLED',
    });
    expect(resZh.body.message).toContain('候补名单');

    expect(await db.prisma.waitlistEntry.count()).toBe(0);
  });

  it('Anti-example 2: blocks invalid email (400), drops honeypot silently with 0 DB writes, and enforces IP + email rate limit (429 + Retry-After)', async () => {
    const { db, server } = await createAppHarness({
      waitlistEnabled: true,
      waitlistRateLimitMax: 3,
    });

    // Invalid email -> 400
    const invalidRes = await request(server)
      .post('/api/waitlist')
      .set('X-Forwarded-For', '198.51.100.10')
      .send({ email: 'not-an-email', teamSize: '2-10' });
    expect(invalidRes.status).toBe(400);
    expect(invalidRes.body.code).toBe('VALIDATION_FAILED');

    // Note exceeding 200 chars -> 400
    const longNoteRes = await request(server)
      .post('/api/waitlist')
      .set('X-Forwarded-For', '198.51.100.10')
      .send({ email: 'valid@example.com', note: 'x'.repeat(201) });
    expect(longNoteRes.status).toBe(400);

    // Honeypot filled -> 200 ok but ZERO DB rows written
    const honeypotRes = await request(server)
      .post('/api/waitlist')
      .set('X-Forwarded-For', '198.51.100.10')
      .send({
        email: 'bot-trap@example.com',
        teamSize: '50+',
        planInterest: 'enterprise',
        website: '  https://spam.example.test  ',
      });
    expect(honeypotRes.status).toBe(200);
    expect(honeypotRes.body).toEqual({ ok: true, alreadyRegistered: false });
    expect(await db.prisma.waitlistEntry.count()).toBe(0);

    // IP rate limit (max 3 per window): 3 different emails from same IP succeed, 4th returns 429 + Retry-After
    for (let i = 1; i <= 3; i += 1) {
      const okRes = await request(server)
        .post('/api/waitlist')
        .set('X-Forwarded-For', '198.51.100.20')
        .send({ email: `ip-limit-${i}@example.com`, teamSize: '2-10', planInterest: 'pro' });
      expect(okRes.status).toBe(200);
    }

    const ipBlocked = await request(server)
      .post('/api/waitlist')
      .set('X-Forwarded-For', '198.51.100.20')
      .send({ email: 'ip-limit-4@example.com', teamSize: '2-10', planInterest: 'pro' });
    expect(ipBlocked.status).toBe(429);
    expect(Number(ipBlocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(ipBlocked.body.code).toBe('WAITLIST_RATE_LIMITED');

    // Email rate limit across distinct IPs (normalized case/whitespace): 3 succeed, 4th returns 429 + Retry-After
    const emailVariants = [
      'SharedTarget@Example.COM',
      ' sharedtarget@example.com ',
      'SHAREDTARGET@example.com',
    ];
    for (let i = 0; i < emailVariants.length; i += 1) {
      const okRes = await request(server)
        .post('/api/waitlist')
        .set('X-Forwarded-For', `198.51.100.${30 + i}`)
        .send({ email: emailVariants[i], planInterest: 'ultra' });
      expect(okRes.status).toBe(200);
    }

    const emailBlocked = await request(server)
      .post('/api/waitlist')
      .set('X-Forwarded-For', '198.51.100.99')
      .send({ email: 'sharedtarget@EXAMPLE.com', planInterest: 'ultra' });
    expect(emailBlocked.status).toBe(429);
    expect(Number(emailBlocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(emailBlocked.body.code).toBe('WAITLIST_RATE_LIMITED');
  });

  it('Anti-example 3: normalizes & upserts idempotently without leaking data, hashes IP, and captures optional userId', async () => {
    const { db, server, createUserSession } = await createAppHarness({
      waitlistEnabled: true,
      waitlistRateLimitMax: 10,
    });

    const rawIp = '203.0.113.42';
    const first = await request(server)
      .post('/api/waitlist')
      .set('X-Forwarded-For', rawIp)
      .set('X-Bubai-Locale', 'zh-CN')
      .set('Authorization', 'Bearer invalid-garbage-token')
      .send({
        email: '  Founder@Acme.DEV  ',
        teamSize: '2-10',
        planInterest: 'pro',
        note: '  Initial team rollout  ',
        source: 'home_hero',
      });

    expect(first.status).toBe(200);
    expect(first.body).toEqual({ ok: true, alreadyRegistered: false });
    expect(Object.keys(first.body).sort()).toEqual(['alreadyRegistered', 'ok']);

    const rowAfterFirst = await db.prisma.waitlistEntry.findUnique({
      where: { email: 'founder@acme.dev' },
    });
    expect(rowAfterFirst).not.toBeNull();
    expect(rowAfterFirst?.teamSize).toBe('2-10');
    expect(rowAfterFirst?.planInterest).toBe('pro');
    expect(rowAfterFirst?.note).toBe('Initial team rollout');
    expect(rowAfterFirst?.locale).toBe('zh-CN');
    expect(rowAfterFirst?.source).toBe('home_hero');
    expect(rowAfterFirst?.status).toBe('pending');
    expect(rowAfterFirst?.userId).toBeNull();
    expect(rowAfterFirst?.ipHash).toMatch(/^[0-9a-f]{64}$/);
    expect(rowAfterFirst?.ipHash).not.toContain(rawIp);

    // Repeat submission with mixed-case email and authenticated session updates preferences in-place
    const signedIn = await createUserSession({
      email: 'founder@acme.dev',
      name: 'Acme Founder',
    });

    const second = await request(server)
      .post('/api/waitlist')
      .set('X-Forwarded-For', rawIp)
      .set('X-Bubai-Locale', 'en')
      .set('Authorization', `Bearer ${signedIn.token}`)
      .send({
        email: 'FOUNDER@acme.dev',
        teamSize: '11-50',
        planInterest: 'ultra',
        note: 'Expanding to 30 engineers',
        source: 'settings_quota',
      });

    expect(second.status).toBe(200);
    expect(second.body).toEqual({ ok: true, alreadyRegistered: true });
    expect(Object.keys(second.body).sort()).toEqual(['alreadyRegistered', 'ok']);
    expect(await db.prisma.waitlistEntry.count()).toBe(1);

    const rowAfterSecond = await db.prisma.waitlistEntry.findUnique({
      where: { email: 'founder@acme.dev' },
    });
    expect(rowAfterSecond?.id).toBe(rowAfterFirst?.id);
    expect(rowAfterSecond?.teamSize).toBe('11-50');
    expect(rowAfterSecond?.planInterest).toBe('ultra');
    expect(rowAfterSecond?.note).toBe('Expanding to 30 engineers');
    expect(rowAfterSecond?.source).toBe('settings_quota');
    expect(rowAfterSecond?.locale).toBe('en');
    expect(rowAfterSecond?.userId).toBe(signedIn.userId);
  });

  it('Anti-example 4: enforces 401/403 on admin endpoints and allows platform admin list/filter/status updates', async () => {
    const { server, createUserSession } = await createAppHarness({
      waitlistEnabled: true,
      waitlistRateLimitMax: 20,
    });

    const normalUser = await createUserSession({
      email: 'member@example.test',
      name: 'Normal Member',
    });
    const workspaceOwner = await createUserSession({
      email: 'ws-owner@example.test',
      name: 'Workspace Owner',
      createOrgSlug: 'ws-owner-org',
    });
    const platformAdmin = await createUserSession({
      email: 'platform-admin@example.test',
      name: 'Platform Admin',
      role: 'admin',
    });

    // Seed two waitlist entries
    await request(server)
      .post('/api/waitlist')
      .send({ email: 'alpha@team.test', teamSize: '2-10', planInterest: 'pro', source: 'home_hero' })
      .expect(200);
    await request(server)
      .post('/api/waitlist')
      .send({ email: 'beta@team.test', teamSize: '50+', planInterest: 'enterprise', source: 'home_footer' })
      .expect(200);

    // Unauthenticated -> 401
    await request(server).get('/api/admin/waitlist').expect(401);
    await request(server)
      .patch('/api/admin/waitlist/00000000-0000-4000-8000-000000000000')
      .send({ status: 'invited' })
      .expect(401);

    // Regular user -> 403
    await request(server)
      .get('/api/admin/waitlist')
      .set('Authorization', `Bearer ${normalUser.token}`)
      .expect(403);
    await request(server)
      .patch('/api/admin/waitlist/00000000-0000-4000-8000-000000000000')
      .set('Authorization', `Bearer ${normalUser.token}`)
      .send({ status: 'invited' })
      .expect(403);

    // Workspace owner (NOT platform admin) -> 403
    await request(server)
      .get('/api/admin/waitlist')
      .set('Authorization', `Bearer ${workspaceOwner.token}`)
      .expect(403);
    await request(server)
      .patch('/api/admin/waitlist/00000000-0000-4000-8000-000000000000')
      .set('Authorization', `Bearer ${workspaceOwner.token}`)
      .send({ status: 'invited' })
      .expect(403);

    // Platform admin -> list & filter
    const listAll = await request(server)
      .get('/api/admin/waitlist?status=&planInterest=&limit=10&offset=0')
      .set('Authorization', `Bearer ${platformAdmin.token}`)
      .expect(200);
    expect(listAll.body.total).toBe(2);
    expect(listAll.body.items).toHaveLength(2);
    // Ensure ipHash is not leaked in admin list payload
    expect('ipHash' in listAll.body.items[0]).toBe(false);

    const alphaEntry = listAll.body.items.find(
      (item: { email: string }) => item.email === 'alpha@team.test',
    );
    expect(alphaEntry).toBeDefined();

    // Update status -> invited
    const patched = await request(server)
      .patch(`/api/admin/waitlist/${alphaEntry.id}`)
      .set('Authorization', `Bearer ${platformAdmin.token}`)
      .send({ status: 'invited' })
      .expect(200);
    expect(patched.body.ok).toBe(true);
    expect(patched.body.item.status).toBe('invited');

    // Filter by status=invited & planInterest=pro
    const filtered = await request(server)
      .get('/api/admin/waitlist?status=invited&planInterest=pro&limit=10&offset=0')
      .set('Authorization', `Bearer ${platformAdmin.token}`)
      .expect(200);
    expect(filtered.body.total).toBe(1);
    expect(filtered.body.items[0].email).toBe('alpha@team.test');

    // Non-existent UUID & malformed ID -> 404
    await request(server)
      .patch('/api/admin/waitlist/00000000-0000-4000-8000-000000000000')
      .set('Authorization', `Bearer ${platformAdmin.token}`)
      .send({ status: 'converted' })
      .expect(404);
    await request(server)
      .patch('/api/admin/waitlist/not-a-valid-uuid')
      .set('Authorization', `Bearer ${platformAdmin.token}`)
      .send({ status: 'archived' })
      .expect(404);
  });

  it('Anti-example 5 (cross-account ownership protection): prevents Account B or anonymous requests from overwriting Account A entry, allows Account A updates, and keeps unregistered third-party email unbound', async () => {
    const { db, server, createUserSession } = await createAppHarness({
      waitlistEnabled: true,
      waitlistRateLimitMax: 20,
    });

    const accountA = await createUserSession({
      email: 'alice@company.test',
      name: 'Alice Owner',
    });
    const accountB = await createUserSession({
      email: 'bob@company.test',
      name: 'Bob Other',
    });

    // 1. Account A registers her own email (Pro)
    const aFirst = await request(server)
      .post('/api/waitlist')
      .set('X-Forwarded-For', '203.0.113.101')
      .set('X-Bubai-Locale', 'en')
      .set('Authorization', `Bearer ${accountA.token}`)
      .send({
        email: 'Alice@Company.TEST',
        teamSize: '2-10',
        planInterest: 'pro',
        note: 'Alice original note',
        source: 'settings_quota',
      });
    expect(aFirst.status).toBe(200);
    expect(aFirst.body).toEqual({ ok: true, alreadyRegistered: false });

    const initialRow = await db.prisma.waitlistEntry.findUnique({
      where: { email: 'alice@company.test' },
    });
    expect(initialRow?.userId).toBe(accountA.userId);
    expect(initialRow?.planInterest).toBe('pro');
    expect(initialRow?.teamSize).toBe('2-10');
    expect(initialRow?.note).toBe('Alice original note');

    // 2. Account B tries to overwrite Alice's waitlist entry -> silent 200 alreadyRegistered=true, DB unchanged!
    const bAttempt = await request(server)
      .post('/api/waitlist')
      .set('X-Forwarded-For', '203.0.113.102')
      .set('X-Bubai-Locale', 'zh-CN')
      .set('Authorization', `Bearer ${accountB.token}`)
      .send({
        email: 'alice@company.test',
        teamSize: '50+',
        planInterest: 'ultra',
        note: 'Hijacked by Bob',
        source: 'home_hero',
      });
    expect(bAttempt.status).toBe(200);
    expect(bAttempt.body).toEqual({ ok: true, alreadyRegistered: true });

    const afterBobRow = await db.prisma.waitlistEntry.findUnique({
      where: { email: 'alice@company.test' },
    });
    expect(afterBobRow?.userId).toBe(accountA.userId);
    expect(afterBobRow?.planInterest).toBe('pro');
    expect(afterBobRow?.teamSize).toBe('2-10');
    expect(afterBobRow?.note).toBe('Alice original note');
    expect(afterBobRow?.source).toBe('settings_quota');
    expect(afterBobRow?.locale).toBe('en');
    expect(afterBobRow?.ipHash).toBe(initialRow?.ipHash);
    expect(afterBobRow?.updatedAt.getTime()).toBe(initialRow?.updatedAt.getTime());

    // 3. Anonymous request tries to overwrite Alice's bound entry -> silent 200 alreadyRegistered=true, DB unchanged!
    const anonAttempt = await request(server)
      .post('/api/waitlist')
      .set('X-Forwarded-For', '203.0.113.103')
      .set('X-Bubai-Locale', 'zh-CN')
      .send({
        email: 'alice@company.test',
        teamSize: '1',
        planInterest: 'enterprise',
        note: 'Anonymous overwrite',
        source: 'home_footer',
      });
    expect(anonAttempt.status).toBe(200);
    expect(anonAttempt.body).toEqual({ ok: true, alreadyRegistered: true });

    const afterAnonRow = await db.prisma.waitlistEntry.findUnique({
      where: { email: 'alice@company.test' },
    });
    expect(afterAnonRow?.userId).toBe(accountA.userId);
    expect(afterAnonRow?.planInterest).toBe('pro');
    expect(afterAnonRow?.teamSize).toBe('2-10');
    expect(afterAnonRow?.note).toBe('Alice original note');
    expect(afterAnonRow?.updatedAt.getTime()).toBe(initialRow?.updatedAt.getTime());

    // 4. Account A resubmits her own email -> updates preferences cleanly and keeps userId=A
    const aSecond = await request(server)
      .post('/api/waitlist')
      .set('X-Forwarded-For', '203.0.113.104')
      .set('Authorization', `Bearer ${accountA.token}`)
      .send({
        email: 'alice@company.test',
        teamSize: '11-50',
        planInterest: 'ultra',
        note: 'Alice updated note',
        source: 'home_hero',
      });
    expect(aSecond.status).toBe(200);
    expect(aSecond.body).toEqual({ ok: true, alreadyRegistered: true });

    const afterAliceUpdate = await db.prisma.waitlistEntry.findUnique({
      where: { email: 'alice@company.test' },
    });
    expect(afterAliceUpdate?.userId).toBe(accountA.userId);
    expect(afterAliceUpdate?.planInterest).toBe('ultra');
    expect(afterAliceUpdate?.teamSize).toBe('11-50');
    expect(afterAliceUpdate?.note).toBe('Alice updated note');
    expect(afterAliceUpdate?.source).toBe('home_hero');

    // 5. Account B submits an unregistered third-party email -> creates row with userId=null (never binds Bob!)
    const bThirdParty = await request(server)
      .post('/api/waitlist')
      .set('X-Forwarded-For', '203.0.113.105')
      .set('Authorization', `Bearer ${accountB.token}`)
      .send({
        email: 'thirdparty@external.test',
        teamSize: '2-10',
        planInterest: 'pro',
        source: 'home_hero',
      });
    expect(bThirdParty.status).toBe(200);
    expect(bThirdParty.body).toEqual({ ok: true, alreadyRegistered: false });

    const thirdPartyRow = await db.prisma.waitlistEntry.findUnique({
      where: { email: 'thirdparty@external.test' },
    });
    expect(thirdPartyRow).not.toBeNull();
    expect(thirdPartyRow?.userId).toBeNull();
  });
});
