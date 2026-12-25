import 'reflect-metadata';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR, APP_PIPE, Reflector } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { AUTH_DDL } from '@bubai/auth';
import { openChatDatabase } from '@bubai/db';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccountEmailService } from '../../auth/account-email.service.js';
import { AuthService } from '../../auth/auth.service.js';
import { SessionAuthGuard } from '../../auth/guards/session-auth.guard.js';
import { WorkspaceAccessGuard } from '../../auth/guards/workspace-access.guard.js';
import { WorkspaceAccessPolicy } from '../../auth/workspace-access.policy.js';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import { GlobalHttpExceptionFilter } from '../../common/filters/http-exception.filter.js';
import { NoStoreCacheInterceptor } from '../../common/interceptors/no-store-cache.interceptor.js';
import { AppZodValidationPipe } from '../../common/pipes/zod-validation.pipe.js';
import { AppConfigService } from '../../config/app-config.service.js';
import { QuotaPlansPolicy, type WorkspaceQuotaMode } from '../quotas/quota-plans.policy.js';
import { WorkspaceQuotaRepository } from '../quotas/workspace-quota.repository.js';
import { WorkspaceQuotaService } from '../quotas/workspace-quota.service.js';
import { InviteLinksController } from './invite-links.controller.js';
import {
  CreateInviteLinkDto,
  DeleteInviteLinkQueryDto,
  INVITE_LINK_TOKEN_REGEX,
  ListInviteLinksQueryDto,
} from './invite-links.dto.js';
import { InviteLinksService } from './invite-links.service.js';

// Register parameter metadata for Vitest esbuild transform so AppZodValidationPipe resolves DTOs.
Reflect.defineMetadata(
  'design:paramtypes',
  [String, String, ListInviteLinksQueryDto],
  InviteLinksController.prototype,
  'listActiveLinks',
);
Reflect.defineMetadata(
  'design:paramtypes',
  [String, String, CreateInviteLinkDto],
  InviteLinksController.prototype,
  'createLink',
);
Reflect.defineMetadata(
  'design:paramtypes',
  [String, String, String, DeleteInviteLinkQueryDto],
  InviteLinksController.prototype,
  'revokeLink',
);
Reflect.defineMetadata(
  'design:paramtypes',
  [String, String],
  InviteLinksController.prototype,
  'previewLink',
);
Reflect.defineMetadata(
  'design:paramtypes',
  [String, String],
  InviteLinksController.prototype,
  'acceptLink',
);

describe('InviteLinksModule real PGlite + HTTP integration', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function createHarness(initialQuotaMode: WorkspaceQuotaMode = 'enforce') {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-invite-links-db-'));
    const db = await openChatDatabase({
      dataDir: tmpDir,
      databaseUrl: '',
      beforeDdl: AUTH_DDL,
    });

    let quotaMode: WorkspaceQuotaMode = initialQuotaMode;
    const config = {
      nodeEnv: 'test',
      isProduction: false,
      port: 4998,
      authRequired: true,
      emailPasswordEnabled: true,
      homeEnabled: true,
      waitlistEnabled: false,
      betterAuthBaseUrl: 'http://127.0.0.1:4998',
      betterAuthSecret: 'test-invite-links-secret-0123456789abcdef0123456789',
      betterAuthTrustedOriginsEnv: [],
      email: { accountId: '', apiToken: '', from: '' },
      get quotaMode() {
        return quotaMode;
      },
    } as unknown as AppConfigService;

    const accountEmail = {
      sendAccountLink: async () => ({ delivered: false, mode: 'disabled' as const }),
      sendVerificationOtp: async () => ({ delivered: false, mode: 'disabled' as const }),
    } as unknown as AccountEmailService;

    const authService = new AuthService(db.prisma, config, accountEmail);
    const quotaPolicy = new QuotaPlansPolicy();
    const quotaRepo = new WorkspaceQuotaRepository(db.prisma, quotaPolicy);
    const quotaService = new WorkspaceQuotaService(
      db.prisma,
      config,
      quotaPolicy,
      undefined,
      quotaRepo,
    );
    const workspaceAccess = new WorkspaceAccessPolicy(db.prisma, config);
    const reflector = new Reflector();
    const sessionAuthGuard = new SessionAuthGuard(reflector, authService);
    const workspaceAccessGuard = new WorkspaceAccessGuard(reflector, workspaceAccess, db.prisma);
    const noStoreInterceptor = new NoStoreCacheInterceptor(reflector);
    const inviteLinksService = new InviteLinksService(db.prisma, authService, quotaService);

    const moduleRef = await Test.createTestingModule({
      controllers: [InviteLinksController],
      providers: [
        { provide: PRISMA_CLIENT, useValue: db.prisma },
        { provide: AppConfigService, useValue: config },
        { provide: AccountEmailService, useValue: accountEmail },
        { provide: AuthService, useValue: authService },
        { provide: WorkspaceAccessPolicy, useValue: workspaceAccess },
        { provide: WorkspaceQuotaService, useValue: quotaService },
        { provide: InviteLinksService, useValue: inviteLinksService },
        { provide: APP_GUARD, useValue: sessionAuthGuard },
        { provide: APP_INTERCEPTOR, useValue: noStoreInterceptor },
        { provide: APP_FILTER, useValue: new GlobalHttpExceptionFilter() },
        { provide: APP_PIPE, useValue: new AppZodValidationPipe() },
      ],
    })
      .overrideGuard(WorkspaceAccessGuard)
      .useValue(workspaceAccessGuard)
      .compile();

    const app = moduleRef.createNestApplication<NestExpressApplication>();
    await app.init();

    cleanups.push(async () => {
      await app.close();
      await db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    async function createUserSession(params: {
      email: string;
      name: string;
      kind?: 'HUMAN' | 'BOT';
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
      if (params.kind && params.kind !== 'HUMAN') {
        await db.prisma.user.update({
          where: { id: userId },
          data: { kind: params.kind },
        });
        authService.invalidateSessionCacheForUser(userId);
      }
      return { userId, token, email: params.email, name: params.name };
    }

    async function createOrgWithOwner(slug: string, name: string, ownerUserId: string) {
      const now = new Date();
      const org = await db.prisma.organization.create({
        data: { id: `org-${slug}`, name, slug, createdAt: now },
      });
      await db.prisma.member.create({
        data: {
          id: `mem-${slug}-owner`,
          organizationId: org.id,
          userId: ownerUserId,
          role: 'owner',
          createdAt: now,
        },
      });
      await setActiveOrgForUser(ownerUserId, org.id);
      return org;
    }

    async function addMember(orgId: string, userId: string, role: 'owner' | 'admin' | 'member') {
      await db.prisma.member.create({
        data: {
          id: `mem-${orgId}-${userId}`,
          organizationId: orgId,
          userId,
          role,
          createdAt: new Date(),
        },
      });
    }

    async function setActiveOrgForUser(userId: string, orgId: string | null) {
      await db.prisma.session.updateMany({
        where: { userId },
        data: { activeOrganizationId: orgId },
      });
      authService.invalidateSessionCacheForUser(userId);
    }

    return {
      db,
      app,
      server: app.getHttpServer(),
      authService,
      inviteLinksService,
      quotaService,
      createUserSession,
      createOrgWithOwner,
      addMember,
      setActiveOrgForUser,
      setQuotaMode: (next: WorkspaceQuotaMode) => {
        quotaMode = next;
      },
    };
  }

  it('Positive flow: owner/admin create default & custom links, list, workspace-less user previews & accepts, useCount increments, and admin revokes idempotently', async () => {
    const h = await createHarness('enforce');
    const owner = await h.createUserSession({ email: 'owner@acme.test', name: 'Alice Owner' });
    const admin = await h.createUserSession({ email: 'admin@acme.test', name: 'Bob Admin' });
    const joiner1 = await h.createUserSession({ email: 'joiner1@acme.test', name: 'Carol Joiner' });
    const joiner2 = await h.createUserSession({ email: 'joiner2@acme.test', name: 'Dave Joiner' });

    const orgA = await h.createOrgWithOwner('acme', 'Acme Studio', owner.userId);
    await h.addMember(orgA.id, admin.userId, 'admin');
    await h.setActiveOrgForUser(admin.userId, orgA.id);

    // 1. Owner creates default link (member, 7d = 168h, unlimited uses)
    const createDefaultRes = await request(h.server)
      .post('/api/workspace/invite-links')
      .set('Authorization', `Bearer ${owner.token}`)
      .send({})
      .expect(201);

    expect(createDefaultRes.headers['cache-control']).toContain('no-store');
    expect(createDefaultRes.body).toMatchObject({
      organizationId: orgA.id,
      role: 'member',
      maxUses: null,
      useCount: 0,
      createdBy: { id: owner.userId, name: 'Alice Owner', email: 'owner@acme.test' },
    });
    expect(INVITE_LINK_TOKEN_REGEX.test(createDefaultRes.body.token)).toBe(true);
    expect(createDefaultRes.body.expiresAt).toBeTruthy();

    // 2. Admin creates custom link (admin role, maxUses=5, expiresInHours=24)
    const createCustomRes = await request(h.server)
      .post('/api/workspace/invite-links')
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ role: 'admin', maxUses: 5, expiresInHours: 24 })
      .expect(201);

    expect(createCustomRes.body).toMatchObject({
      organizationId: orgA.id,
      role: 'admin',
      maxUses: 5,
      useCount: 0,
      createdBy: { id: admin.userId, name: 'Bob Admin', email: 'admin@acme.test' },
    });

    // 3. List returns both active links ordered createdAt DESC
    const listRes = await request(h.server)
      .get('/api/workspace/invite-links')
      .set('Authorization', `Bearer ${owner.token}`)
      .expect(200);
    expect(listRes.body.links).toHaveLength(2);
    expect(listRes.body.links[0].id).toBe(createCustomRes.body.id);
    expect(listRes.body.links[1].id).toBe(createDefaultRes.body.id);

    // 4. Workspace-less user (activeOrganizationId === null) previews link (no token returned)
    const previewRes = await request(h.server)
      .get(`/api/invite-links/${createDefaultRes.body.token}`)
      .set('Authorization', `Bearer ${joiner1.token}`)
      .expect(200);
    expect(previewRes.body).toMatchObject({
      id: createDefaultRes.body.id,
      organizationId: orgA.id,
      organizationName: 'Acme Studio',
      role: 'member',
      inviterName: 'Alice Owner',
      inviterEmail: 'owner@acme.test',
      maxUses: null,
      useCount: 0,
      alreadyMember: false,
    });
    expect('token' in previewRes.body).toBe(false);

    // 5. joiner1 accepts default link -> becomes member, useCount=1, session cache invalidated
    const invalidateSpy = vi.spyOn(h.authService, 'invalidateSessionCacheForUser');
    const accept1Res = await request(h.server)
      .post(`/api/invite-links/${createDefaultRes.body.token}/accept`)
      .set('Authorization', `Bearer ${joiner1.token}`)
      .expect(200);
    expect(accept1Res.body).toEqual({
      organizationId: orgA.id,
      organizationName: 'Acme Studio',
      role: 'member',
      alreadyMember: false,
    });
    expect(invalidateSpy).toHaveBeenCalledWith(joiner1.userId);

    const joiner1Membership = await h.db.prisma.member.findFirst({
      where: { organizationId: orgA.id, userId: joiner1.userId },
    });
    expect(joiner1Membership?.role).toBe('member');

    // 6. joiner2 accepts custom admin link -> becomes admin, useCount=1
    const accept2Res = await request(h.server)
      .post(`/api/invite-links/${createCustomRes.body.token}/accept`)
      .set('Authorization', `Bearer ${joiner2.token}`)
      .expect(200);
    expect(accept2Res.body).toEqual({
      organizationId: orgA.id,
      organizationName: 'Acme Studio',
      role: 'admin',
      alreadyMember: false,
    });
    const joiner2Membership = await h.db.prisma.member.findFirst({
      where: { organizationId: orgA.id, userId: joiner2.userId },
    });
    expect(joiner2Membership?.role).toBe('admin');

    const linkAfterAccept = await h.db.prisma.workspaceInviteLink.findUnique({
      where: { id: createCustomRes.body.id },
    });
    expect(linkAfterAccept?.useCount).toBe(1);

    // 7. Admin revokes default link (idempotent) -> disappears from active list
    const revoke1 = await request(h.server)
      .delete(`/api/workspace/invite-links/${createDefaultRes.body.id}`)
      .set('Authorization', `Bearer ${admin.token}`)
      .expect(200);
    expect(revoke1.body.ok).toBe(true);
    expect(revoke1.body.id).toBe(createDefaultRes.body.id);
    expect(typeof revoke1.body.revokedAt).toBe('string');

    const revoke2 = await request(h.server)
      .delete(`/api/workspace/invite-links/${createDefaultRes.body.id}`)
      .set('Authorization', `Bearer ${admin.token}`)
      .expect(200);
    expect(revoke2.body).toEqual(revoke1.body);

    const listAfterRevoke = await request(h.server)
      .get('/api/workspace/invite-links')
      .set('Authorization', `Bearer ${owner.token}`)
      .expect(200);
    expect(listAfterRevoke.body.links).toHaveLength(1);
    expect(listAfterRevoke.body.links[0].id).toBe(createCustomRes.body.id);
  });

  it('Counterexample 1 (RBAC, cross-tenant isolation, BOT block, owner role rejection, 20-link cap)', async () => {
    const h = await createHarness('off');
    const ownerA = await h.createUserSession({ email: 'owner-a@test.local', name: 'Owner A' });
    const memberA = await h.createUserSession({ email: 'member-a@test.local', name: 'Member A' });
    const ownerB = await h.createUserSession({ email: 'owner-b@test.local', name: 'Owner B' });
    const botUser = await h.createUserSession({
      email: 'bot1@bot.bubai.local',
      name: 'Helper Bot',
      kind: 'BOT',
    });

    const orgA = await h.createOrgWithOwner('org-a', 'Org A', ownerA.userId);
    const orgB = await h.createOrgWithOwner('org-b', 'Org B', ownerB.userId);
    await h.addMember(orgA.id, memberA.userId, 'member');
    await h.setActiveOrgForUser(memberA.userId, orgA.id);

    const linkA = await request(h.server)
      .post('/api/workspace/invite-links')
      .set('Authorization', `Bearer ${ownerA.token}`)
      .send({})
      .expect(201);

    // Unauthenticated requests -> 401
    await request(h.server).get('/api/workspace/invite-links').expect(401);
    await request(h.server).get(`/api/invite-links/${linkA.body.token}`).expect(401);

    // Plain member in Org A -> 403 on list / create / revoke
    await request(h.server)
      .get('/api/workspace/invite-links')
      .set('Authorization', `Bearer ${memberA.token}`)
      .expect(403);
    await request(h.server)
      .post('/api/workspace/invite-links')
      .set('Authorization', `Bearer ${memberA.token}`)
      .send({})
      .expect(403);
    await request(h.server)
      .delete(`/api/workspace/invite-links/${linkA.body.id}`)
      .set('Authorization', `Bearer ${memberA.token}`)
      .expect(403);

    // Owner of Org B targeting Org A explicitly -> 403 on list / create / revoke
    await request(h.server)
      .get(`/api/workspace/invite-links?organizationId=${orgA.id}`)
      .set('Authorization', `Bearer ${ownerB.token}`)
      .expect(403);
    await request(h.server)
      .post('/api/workspace/invite-links')
      .set('Authorization', `Bearer ${ownerB.token}`)
      .send({ organizationId: orgA.id })
      .expect(403);
    await request(h.server)
      .delete(`/api/workspace/invite-links/${linkA.body.id}?organizationId=${orgA.id}`)
      .set('Authorization', `Bearer ${ownerB.token}`)
      .expect(403);

    // Owner of Org B trying to revoke Org A's link ID inside Org B context -> 404 INVITE_LINK_NOT_FOUND
    const crossRevoke = await request(h.server)
      .delete(`/api/workspace/invite-links/${linkA.body.id}`)
      .set('Authorization', `Bearer ${ownerB.token}`)
      .expect(404);
    expect(crossRevoke.body.code).toBe('INVITE_LINK_NOT_FOUND');

    // BOT user preview / accept -> 403 INVITE_LINK_BOT_FORBIDDEN
    const botPreview = await request(h.server)
      .get(`/api/invite-links/${linkA.body.token}`)
      .set('Authorization', `Bearer ${botUser.token}`)
      .set('X-Bubai-Locale', 'zh-CN')
      .expect(403);
    expect(botPreview.body.code).toBe('INVITE_LINK_BOT_FORBIDDEN');
    expect(botPreview.body.error).toContain('Bot');

    const botAccept = await request(h.server)
      .post(`/api/invite-links/${linkA.body.token}/accept`)
      .set('Authorization', `Bearer ${botUser.token}`)
      .expect(403);
    expect(botAccept.body.code).toBe('INVITE_LINK_BOT_FORBIDDEN');

    // DTO rejects role: 'owner', invalid expiresInHours / maxUses -> 400 VALIDATION_FAILED
    const ownerRoleRes = await request(h.server)
      .post('/api/workspace/invite-links')
      .set('Authorization', `Bearer ${ownerA.token}`)
      .send({ role: 'owner' })
      .expect(400);
    expect(ownerRoleRes.body.code).toBe('VALIDATION_FAILED');

    await request(h.server)
      .post('/api/workspace/invite-links')
      .set('Authorization', `Bearer ${ownerA.token}`)
      .send({ expiresInHours: 0 })
      .expect(400);

    await request(h.server)
      .post('/api/workspace/invite-links')
      .set('Authorization', `Bearer ${ownerA.token}`)
      .send({ maxUses: 1001 })
      .expect(400);

    // Active link cap: 20 max per workspace (orgB starts at 0)
    for (let i = 0; i < 20; i += 1) {
      await request(h.server)
        .post('/api/workspace/invite-links')
        .set('Authorization', `Bearer ${ownerB.token}`)
        .send({ expiresInHours: null })
        .expect(201);
    }
    const overLimitRes = await request(h.server)
      .post('/api/workspace/invite-links')
      .set('Authorization', `Bearer ${ownerB.token}`)
      .send({})
      .expect(400);
    expect(overLimitRes.body.code).toBe('INVITE_LINK_LIMIT_REACHED');
    expect(orgB.id).toBe('org-org-b');
  });

  it('Counterexample 2 (revoked/expired 410 errors, malformed token 404, and concurrent maxUses=1 oversubscription prevention)', async () => {
    const h = await createHarness('enforce');
    const owner = await h.createUserSession({ email: 'owner-race@test.local', name: 'Owner Race' });
    const u1 = await h.createUserSession({ email: 'u1-race@test.local', name: 'User One' });
    const u2 = await h.createUserSession({ email: 'u2-race@test.local', name: 'User Two' });
    const org = await h.createOrgWithOwner('race-org', 'Race Studio', owner.userId);

    // Malformed & unknown token -> 404 INVITE_LINK_NOT_FOUND
    const badTokenRes = await request(h.server)
      .get('/api/invite-links/not-a-valid-token')
      .set('Authorization', `Bearer ${u1.token}`)
      .expect(404);
    expect(badTokenRes.body.code).toBe('INVITE_LINK_NOT_FOUND');

    // Revoked link -> 410 INVITE_LINK_REVOKED on preview & accept
    const toRevoke = await request(h.server)
      .post('/api/workspace/invite-links')
      .set('Authorization', `Bearer ${owner.token}`)
      .send({})
      .expect(201);
    await request(h.server)
      .delete(`/api/workspace/invite-links/${toRevoke.body.id}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .expect(200);

    const revokedPreview = await request(h.server)
      .get(`/api/invite-links/${toRevoke.body.token}`)
      .set('Authorization', `Bearer ${u1.token}`)
      .set('X-Bubai-Locale', 'zh-CN')
      .expect(410);
    expect(revokedPreview.body.code).toBe('INVITE_LINK_REVOKED');
    expect(revokedPreview.body.error).toContain('撤销');

    const revokedAccept = await request(h.server)
      .post(`/api/invite-links/${toRevoke.body.token}/accept`)
      .set('Authorization', `Bearer ${u1.token}`)
      .expect(410);
    expect(revokedAccept.body.code).toBe('INVITE_LINK_REVOKED');

    // Expired link -> 410 INVITE_LINK_EXPIRED on preview & accept
    const toExpire = await request(h.server)
      .post('/api/workspace/invite-links')
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ expiresInHours: 1 })
      .expect(201);
    await h.db.prisma.workspaceInviteLink.update({
      where: { id: toExpire.body.id },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });

    const expiredPreview = await request(h.server)
      .get(`/api/invite-links/${toExpire.body.token}`)
      .set('Authorization', `Bearer ${u1.token}`)
      .expect(410);
    expect(expiredPreview.body.code).toBe('INVITE_LINK_EXPIRED');

    const expiredAccept = await request(h.server)
      .post(`/api/invite-links/${toExpire.body.token}/accept`)
      .set('Authorization', `Bearer ${u1.token}`)
      .expect(410);
    expect(expiredAccept.body.code).toBe('INVITE_LINK_EXPIRED');

    // Concurrent accept with maxUses=1: exactly 1 succeeds, 1 gets 410 INVITE_LINK_EXHAUSTED, useCount === 1
    const singleUse = await request(h.server)
      .post('/api/workspace/invite-links')
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ maxUses: 1 })
      .expect(201);

    const [res1, res2] = await Promise.all([
      request(h.server)
        .post(`/api/invite-links/${singleUse.body.token}/accept`)
        .set('Authorization', `Bearer ${u1.token}`),
      request(h.server)
        .post(`/api/invite-links/${singleUse.body.token}/accept`)
        .set('Authorization', `Bearer ${u2.token}`),
    ]);

    const statuses = [res1.status, res2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 410]);

    const failed = res1.status === 410 ? res1 : res2;
    const succeeded = res1.status === 200 ? res1 : res2;
    expect(failed.body.code).toBe('INVITE_LINK_EXHAUSTED');
    expect(succeeded.body.alreadyMember).toBe(false);

    const linkRow = await h.db.prisma.workspaceInviteLink.findUnique({
      where: { id: singleUse.body.id },
    });
    expect(linkRow?.useCount).toBe(1);

    // Exhausted link disappears from active list
    const activeList = await request(h.server)
      .get('/api/workspace/invite-links')
      .set('Authorization', `Bearer ${owner.token}`)
      .expect(200);
    expect(activeList.body.links).toHaveLength(0);

    // Non-member previewing exhausted link -> 410 INVITE_LINK_EXHAUSTED
    const loser = res1.status === 410 ? u1 : u2;
    const winner = res1.status === 200 ? u1 : u2;
    const loserPreview = await request(h.server)
      .get(`/api/invite-links/${singleUse.body.token}`)
      .set('Authorization', `Bearer ${loser.token}`)
      .expect(410);
    expect(loserPreview.body.code).toBe('INVITE_LINK_EXHAUSTED');

    // Already-member winner previewing exhausted link -> 200 with alreadyMember=true
    const winnerPreview = await request(h.server)
      .get(`/api/invite-links/${singleUse.body.token}`)
      .set('Authorization', `Bearer ${winner.token}`)
      .expect(200);
    expect(winnerPreview.body.alreadyMember).toBe(true);
    expect(winnerPreview.body.organizationId).toBe(org.id);
  });

  it('Counterexample 3 (same-user idempotent & concurrent accept, and 402 member quota enforcement with rollback)', async () => {
    const h = await createHarness('enforce');
    const owner = await h.createUserSession({ email: 'owner-quota@test.local', name: 'Quota Owner' });
    const repeater = await h.createUserSession({ email: 'repeater@test.local', name: 'Repeater' });
    const overflowUser = await h.createUserSession({ email: 'overflow@test.local', name: 'Overflow' });
    const org = await h.createOrgWithOwner('quota-org', 'Quota Studio', owner.userId);

    const link = await request(h.server)
      .post('/api/workspace/invite-links')
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ maxUses: 10 })
      .expect(201);

    // 1. Concurrent accepts by the SAME user -> both 200, 1st alreadyMember=false, 2nd alreadyMember=true,
    //    exactly 1 member row, useCount === 1
    const [r1, r2] = await Promise.all([
      request(h.server)
        .post(`/api/invite-links/${link.body.token}/accept`)
        .set('Authorization', `Bearer ${repeater.token}`),
      request(h.server)
        .post(`/api/invite-links/${link.body.token}/accept`)
        .set('Authorization', `Bearer ${repeater.token}`),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect([r1.body.alreadyMember, r2.body.alreadyMember].sort()).toEqual([false, true]);

    // Sequential repeat accept -> alreadyMember=true, useCount still 1
    const r3 = await request(h.server)
      .post(`/api/invite-links/${link.body.token}/accept`)
      .set('Authorization', `Bearer ${repeater.token}`)
      .expect(200);
    expect(r3.body).toEqual({
      organizationId: org.id,
      organizationName: 'Quota Studio',
      role: 'member',
      alreadyMember: true,
    });

    const memberCountForRepeater = await h.db.prisma.member.count({
      where: { organizationId: org.id, userId: repeater.userId },
    });
    expect(memberCountForRepeater).toBe(1);

    const linkAfterRepeat = await h.db.prisma.workspaceInviteLink.findUnique({
      where: { id: link.body.id },
    });
    expect(linkAfterRepeat?.useCount).toBe(1);

    // 2. Fill Free workspace member quota (maxMembers = 10: currently 2 humans -> seed 8 active agents)
    for (let i = 1; i <= 8; i += 1) {
      await h.db.prisma.agentProfile.create({
        data: {
          agentId: `ag_quota_${i}`,
          organizationId: org.id,
          archived: false,
          displayName: `Agent ${i}`,
        },
      });
    }

    // Creating a new invite link at 10/10 -> 402 WORKSPACE_QUOTA_EXCEEDED
    const createBlocked = await request(h.server)
      .post('/api/workspace/invite-links')
      .set('Authorization', `Bearer ${owner.token}`)
      .send({})
      .expect(402);
    expect(createBlocked.body).toMatchObject({
      code: 'WORKSPACE_QUOTA_EXCEEDED',
      resource: 'members',
      used: 10,
      limit: 10,
    });

    // Non-member accepting existing link at 10/10 -> 402 AND useCount stays 1 (unchanged), no member row added
    const acceptBlocked = await request(h.server)
      .post(`/api/invite-links/${link.body.token}/accept`)
      .set('Authorization', `Bearer ${overflowUser.token}`)
      .expect(402);
    expect(acceptBlocked.body).toMatchObject({
      code: 'WORKSPACE_QUOTA_EXCEEDED',
      resource: 'members',
      used: 10,
      limit: 10,
    });

    const linkAfterBlocked = await h.db.prisma.workspaceInviteLink.findUnique({
      where: { id: link.body.id },
    });
    expect(linkAfterBlocked?.useCount).toBe(1);

    const overflowMembership = await h.db.prisma.member.findFirst({
      where: { organizationId: org.id, userId: overflowUser.userId },
    });
    expect(overflowMembership).toBeNull();

    // Existing member accepting at 10/10 still succeeds idempotently (alreadyMember: true)
    const existingAtCap = await request(h.server)
      .post(`/api/invite-links/${link.body.token}/accept`)
      .set('Authorization', `Bearer ${repeater.token}`)
      .expect(200);
    expect(existingAtCap.body.alreadyMember).toBe(true);
  });
});
