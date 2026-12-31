import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { AUTH_DDL } from '@bubai/auth';
import { openChatDatabase } from '@bubai/db';
import { DEFAULT_SITE_PLUGIN_CONFIG } from '@bubx/bot-adapters/workshop';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import type { AuthService } from '../../auth/auth.service.js';
import { WorkspaceAccessPolicy } from '../../auth/workspace-access.policy.js';
import type { AppConfigService } from '../../config/app-config.service.js';
import { LocalUploadStorage } from '../../storage/local-upload.storage.js';
import { RangeParserService } from '../../storage/range-parser.service.js';
import { SiteAccessGuard, type SiteActor } from './site-access.guard.js';
import { WorkshopSiteService } from '../workshop/workshop-site.service.js';
import { SiteDataApiService } from './site-data-api.service.js';
import { SiteGatewayService } from './site-gateway.service.js';
import { SiteManagementService } from './site-management.service.js';
import { SiteOriginServerService } from './site-origin-server.service.js';
import { SitePublishService } from './site-publish.service.js';
import { SiteSqliteQueryService } from './site-sqlite-query.service.js';
import { SiteSqliteService } from './site-sqlite.service.js';
import { SiteTicketPolicy } from './site-ticket.policy.js';

describe('bub.site real PGlite + node:sqlite + HTTP isolated gateway integration', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function createHarness() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-site-db-'));
    const db = await openChatDatabase({
      dataDir: path.join(tmpDir, 'pgdata'),
      databaseUrl: '',
      beforeDdl: AUTH_DDL,
    });
    const uploadDir = path.join(tmpDir, 'uploads');
    const siteDataDir = path.join(tmpDir, 'sites-db');
    fs.mkdirSync(uploadDir, { recursive: true });
    fs.mkdirSync(siteDataDir, { recursive: true });

    await db.pglite!.exec(`
      INSERT INTO "user" (id, name, email, email_verified, kind) VALUES
        ('u-owner', 'Owner', 'owner@test.local', true, 'HUMAN'),
        ('u-member', 'Member', 'member@test.local', true, 'HUMAN'),
        ('u-outsider', 'Outsider', 'outsider@test.local', true, 'HUMAN');
      INSERT INTO organization (id, name, slug, created_at) VALUES
        ('org-1', 'Org One', 'org-1', now()),
        ('org-2', 'Org Two', 'org-2', now());
      INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES
        ('m-1', 'org-1', 'u-owner', 'owner', now()),
        ('m-2', 'org-1', 'u-member', 'member', now()),
        ('m-3', 'org-2', 'u-outsider', 'owner', now());
    `);

    let mainBaseUrl = 'http://127.0.0.1:4000';
    let siteOriginUrl = '';

    const config = {
      isProduction: false,
      authRequired: true,
      betterAuthSecret: 'test-site-secret-0123456789abcdef',
      workshopVaultMasterKey: 'test-site-vault-key-0123456789abcdef',
      workshopVaultKeyVersion: 1,
      uploadDir,
      get betterAuthBaseUrl() {
        return mainBaseUrl;
      },
      get siteOrigin() {
        return siteOriginUrl || undefined;
      },
      get siteDataDir() {
        return siteDataDir;
      },
    } as unknown as AppConfigService;
    const storage = new LocalUploadStorage(config, new RangeParserService());

    const fakeAuth = {
      resolveRequestIdentity: async (headers: Record<string, string | string[] | undefined>) => {
        const rawUser = headers['x-test-user'];
        const userId = Array.isArray(rawUser) ? rawUser[0] : rawUser;
        if (!userId) return null;
        const orgId = userId === 'u-outsider' ? 'org-2' : 'org-1';
        return { authenticated: true, userId, organizationId: orgId, user: null };
      },
    } as unknown as AuthService;

    const workspaceAccess = new WorkspaceAccessPolicy(db.prisma, config);
    const ticketPolicy = new SiteTicketPolicy(config);
    const sqlite = new SiteSqliteService(config, storage);
    const sqliteQuery = new SiteSqliteQueryService(sqlite, storage);
    const management = new SiteManagementService(db.prisma, config, ticketPolicy, sqlite, sqliteQuery);
    const publisher = new SitePublishService(db.prisma, storage, management, ticketPolicy, sqliteQuery);
    const dataApi = new SiteDataApiService(sqlite, sqliteQuery);
    const gateway = new SiteGatewayService(
      db.prisma,
      storage,
      config,
      fakeAuth,
      workspaceAccess,
      ticketPolicy,
      dataApi,
    );
    const originServer = new SiteOriginServerService(config, gateway);

    // Boot real dedicated isolated site origin server + real main authorize endpoint
    const startedSite = await originServer.startDedicatedServer(0, '127.0.0.1');
    siteOriginUrl = startedSite.origin;

    const mainApp = express();
    mainApp.get('/api/sites/authorize', (req, res) => {
      void gateway.authorizeBrowserAccess(req, res, {
        slug: String(req.query.slug || ''),
        returnTo: typeof req.query.returnTo === 'string' ? req.query.returnTo : undefined,
        format: typeof req.query.format === 'string' ? req.query.format : undefined,
      });
    });
    const mainServer = http.createServer(mainApp);
    await new Promise<void>((resolve) => mainServer.listen(0, '127.0.0.1', () => resolve()));
    const mainAddr = mainServer.address() as { port: number };
    mainBaseUrl = `http://127.0.0.1:${mainAddr.port}`;

    cleanups.push(async () => {
      await originServer.closeDedicatedServer();
      await new Promise<void>((resolve) => mainServer.close(() => resolve()));
      await db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const ownerActor: SiteActor = {
      kind: 'user',
      userId: 'u-owner',
      botId: null,
      orgId: 'org-1',
      role: 'owner',
      pluginConfig: { ...DEFAULT_SITE_PLUGIN_CONFIG, botIds: [] },
      pluginEnabled: true,
    };
    const memberActor: SiteActor = {
      ...ownerActor,
      userId: 'u-member',
      role: 'member',
    };

    return {
      db,
      sqlite,
      sqliteQuery,
      management,
      publisher,
      siteOrigin: startedSite.origin,
      mainOrigin: mainBaseUrl,
      ownerActor,
      memberActor,
    };
  }

  function extractCookie(res: Response): string {
    const raw = res.headers.get('set-cookie') || '';
    return raw.split(';')[0] || '';
  }

  it('publishes site with SQLite + Data API, enforces 3-tier visibility + instant ACL revocation + cross-site isolation', async () => {
    const h = await createHarness();

    // 1. Publish Site A (link visibility, table policy allows feedback insert, named query top_items)
    const siteAConfig = JSON.stringify({
      db: {
        defaultRead: true,
        tables: {
          feedback: ['read', 'insert'],
          metrics: ['read'],
        },
        queries: {
          top_metrics: { sql: 'SELECT key, val FROM metrics WHERE val >= ? ORDER BY val DESC', readonly: true },
        },
      },
    });
    const pubA = await h.publisher.publishSite(h.ownerActor, {
      slug: 'alpha-dash',
      name: 'Alpha Dashboard',
      visibility: 'link',
      configJson: siteAConfig,
      schemaSql: `
        CREATE TABLE metrics (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL, val INTEGER NOT NULL);
        CREATE TABLE feedback (id INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT NOT NULL);
        INSERT INTO metrics (key, val) VALUES ('latency', 42), ('qps', 1200);
      `,
      files: [
        {
          originalname: 'index.html',
          mimetype: 'text/html',
          size: 32,
          buffer: Buffer.from('<h1>Alpha v1</h1><script src="./_bub/sdk.js"></script>'),
        },
      ],
    });
    expect(pubA.site.visibility).toBe('link');
    expect(pubA.site.shareUrl).toContain('?k=');
    const shareKeyA = new URL(pubA.site.shareUrl!).searchParams.get('k')!;

    // Publish Site B (private to owner)
    const pubB = await h.publisher.publishSite(h.ownerActor, {
      slug: 'beta-secret',
      name: 'Beta Private',
      visibility: 'private',
      schemaSql: `CREATE TABLE secrets (id INTEGER PRIMARY KEY, val TEXT); INSERT INTO secrets (val) VALUES ('top-secret');`,
      files: [
        { originalname: 'index.html', mimetype: 'text/html', size: 17, buffer: Buffer.from('<h1>Beta v1</h1>') },
      ],
    });

    // Anti-case 1: Link site without ?k= or with wrong ?k= is rejected (403)
    const noKeyRes = await fetch(`${h.siteOrigin}/alpha-dash/`, { redirect: 'manual' });
    expect(noKeyRes.status).toBe(403);
    const badKeyRes = await fetch(`${h.siteOrigin}/alpha-dash/?k=wrong-token`, { redirect: 'manual' });
    expect(badKeyRes.status).toBe(403);

    // Valid ?k= sets Path=/alpha-dash/ HttpOnly cookie and 302 strips ?k=
    const exchangeLinkRes = await fetch(`${h.siteOrigin}/alpha-dash/?k=${encodeURIComponent(shareKeyA)}`, {
      redirect: 'manual',
    });
    expect(exchangeLinkRes.status).toBe(302);
    expect(exchangeLinkRes.headers.get('location')).toBe('/alpha-dash/');
    const setCookieHeader = exchangeLinkRes.headers.get('set-cookie') || '';
    expect(setCookieHeader).toContain('HttpOnly');
    expect(setCookieHeader).toContain('Path=/alpha-dash/');
    const cookieA = extractCookie(exchangeLinkRes);

    // Fetch static HTML & SDK with cookieA
    const htmlRes = await fetch(`${h.siteOrigin}/alpha-dash/`, { headers: { cookie: cookieA } });
    expect(htmlRes.status).toBe(200);
    expect(await htmlRes.text()).toContain('Alpha v1');

    const sdkRes = await fetch(`${h.siteOrigin}/alpha-dash/_bub/sdk.js`, { headers: { cookie: cookieA } });
    expect(sdkRes.status).toBe(200);
    expect(await sdkRes.text()).toContain('global.bubSite');

    // Data API: read metrics & named query & insert allowed table succeed
    const listRes = await fetch(`${h.siteOrigin}/alpha-dash/api/tables/metrics`, { headers: { cookie: cookieA } });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { rows: Array<{ key: string; val: number }> };
    expect(listBody.rows.length).toBe(2);

    const queryRes = await fetch(`${h.siteOrigin}/alpha-dash/api/query/top_metrics`, {
      method: 'POST',
      headers: { cookie: cookieA, 'content-type': 'application/json' },
      body: JSON.stringify({ params: [100] }),
    });
    expect(queryRes.status).toBe(200);
    const queryBody = (await queryRes.json()) as { rows: Array<{ key: string; val: number }> };
    expect(queryBody.rows).toEqual([{ key: 'qps', val: 1200 }]);

    const insertOk = await fetch(`${h.siteOrigin}/alpha-dash/api/tables/feedback`, {
      method: 'POST',
      headers: { cookie: cookieA, 'content-type': 'application/json' },
      body: JSON.stringify({ note: 'great!' }),
    });
    expect(insertOk.status).toBe(201);

    // Anti-case 2 (SQL safety): unauthorized write on read-only table, sqlite_master access, undeclared query -> 403
    const writeDenied = await fetch(`${h.siteOrigin}/alpha-dash/api/tables/metrics`, {
      method: 'POST',
      headers: { cookie: cookieA, 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'hack', val: 999 }),
    });
    expect(writeDenied.status).toBe(403);

    const sysTableDenied = await fetch(`${h.siteOrigin}/alpha-dash/api/tables/sqlite_master`, {
      headers: { cookie: cookieA },
    });
    expect(sysTableDenied.status).toBe(403);

    const injectionDenied = await fetch(`${h.siteOrigin}/alpha-dash/api/tables/metrics;DROP%20TABLE%20metrics`, {
      headers: { cookie: cookieA },
    });
    expect(injectionDenied.status).toBe(403);

    // Anti-case 3 (Cross-site isolation): cookieA CANNOT read Site B API or static page
    const crossSiteApi = await fetch(`${h.siteOrigin}/beta-secret/api/tables/secrets`, {
      headers: { cookie: cookieA },
      redirect: 'manual',
    });
    expect(crossSiteApi.status).toBe(401);

    // Anti-case 4 (Instant revocation): rotating link bumps aclVersion and immediately revokes cookieA
    const rotated = await h.management.updateSite(h.ownerActor, pubA.site.id, { rotateLink: true });
    expect(rotated.site.aclVersion).toBe(pubA.site.aclVersion + 1);
    const revokedRes = await fetch(`${h.siteOrigin}/alpha-dash/`, {
      headers: { cookie: cookieA },
      redirect: 'manual',
    });
    expect(revokedRes.status).toBe(403);

    // Anti-case 5 (Private & Workspace visibility boundaries):
    // Member in same org CANNOT authorize private Site B (403)
    const memberPrivateRes = await fetch(`${h.mainOrigin}/api/sites/authorize?slug=beta-secret&format=json`, {
      headers: { 'x-test-user': 'u-member' },
    });
    expect(memberPrivateRes.status).toBe(403);

    // Owner CAN authorize private Site B and consume one-time ticket (second replay fails 403!)
    const ownerAuthRes = await fetch(`${h.mainOrigin}/api/sites/authorize?slug=beta-secret&format=json`, {
      headers: { 'x-test-user': 'u-owner' },
    });
    expect(ownerAuthRes.status).toBe(200);
    const { url: exchangeUrlB } = (await ownerAuthRes.json()) as { url: string };
    const ex1 = await fetch(exchangeUrlB, { redirect: 'manual' });
    expect(ex1.status).toBe(302);
    const cookieB = extractCookie(ex1);
    const replayEx = await fetch(exchangeUrlB, { redirect: 'manual' });
    expect(replayEx.status).toBe(403);

    const betaOk = await fetch(`${h.siteOrigin}/beta-secret/`, { headers: { cookie: cookieB } });
    expect(betaOk.status).toBe(200);
    expect(await betaOk.text()).toContain('Beta v1');

    // Switch Site B to workspace: member succeeds, outsider in org-2 is rejected (403)
    await h.management.updateSite(h.ownerActor, pubB.site.id, { visibility: 'workspace' });
    const memberWsRes = await fetch(`${h.mainOrigin}/api/sites/authorize?slug=beta-secret&format=json`, {
      headers: { 'x-test-user': 'u-member' },
    });
    expect(memberWsRes.status).toBe(200);
    const outsiderWsRes = await fetch(`${h.mainOrigin}/api/sites/authorize?slug=beta-secret&format=json`, {
      headers: { 'x-test-user': 'u-outsider' },
    });
    expect(outsiderWsRes.status).toBe(403);
  });

  it('blocks reserved slugs, path traversal, sensitive files, ATTACH SQL escape; preserves SQLite across rollback and restores from R2 snapshot', async () => {
    const h = await createHarness();

    // Anti-case 6: reserved slug, traversal, .env file blocked
    await expect(
      h.publisher.publishSite(h.ownerActor, {
        slug: 'api',
        files: [{ originalname: 'index.html', mimetype: 'text/html', size: 4, buffer: Buffer.from('test') }],
      }),
    ).rejects.toThrow(/reserved/i);

    await expect(
      h.publisher.publishSite(h.ownerActor, {
        slug: 'safe-site',
        pathsJson: JSON.stringify(['../escape.html']),
        files: [{ originalname: 'escape.html', mimetype: 'text/html', size: 4, buffer: Buffer.from('test') }],
      }),
    ).rejects.toThrow(/traversal/i);

    await expect(
      h.publisher.publishSite(h.ownerActor, {
        slug: 'safe-site',
        pathsJson: JSON.stringify(['.env']),
        files: [{ originalname: '.env', mimetype: 'text/plain', size: 6, buffer: Buffer.from('SECRET') }],
      }),
    ).rejects.toThrow(/Sensitive file/i);

    // Publish v1 -> v2, mutate SQLite, rollback v2 -> v1 and verify SQLite survives
    const v1 = await h.publisher.publishSite(h.ownerActor, {
      slug: 'rollback-demo',
      visibility: 'link',
      schemaSql: `CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL); INSERT INTO notes (body) VALUES ('v1-note');`,
      files: [{ originalname: 'index.html', mimetype: 'text/html', size: 11, buffer: Buffer.from('<h1>v1</h1>') }],
    });
    const v2 = await h.publisher.publishSite(h.ownerActor, {
      slug: 'rollback-demo',
      files: [{ originalname: 'index.html', mimetype: 'text/html', size: 11, buffer: Buffer.from('<h1>v2</h1>') }],
    });
    expect(v2.deployment.version).toBe(2);

    // Anti-case 7: ATTACH DATABASE blocked in admin SQL console (prevents cross-site SQLite escape)
    await expect(
      h.sqliteQuery.executeAdminSql(v1.site.id, `ATTACH DATABASE '/tmp/other.sqlite' AS other; SELECT 1;`),
    ).rejects.toThrow(/ATTACH/i);

    await h.sqlite.insertRow(v1.site.id, 'notes', { body: 'added-during-v2' });

    // Rollback static v2 -> v1: static reverts to v1, SQLite keeps BOTH rows
    const rolled = await h.management.rollbackSite(h.ownerActor, v1.site.id, 1);
    expect(rolled.site.activeVersion).toBe(1);
    const shareKey = new URL(rolled.site.shareUrl!).searchParams.get('k')!;
    const ex = await fetch(`${h.siteOrigin}/rollback-demo/?k=${encodeURIComponent(shareKey)}`, { redirect: 'manual' });
    const ck = extractCookie(ex);
    const pageHtml = await (await fetch(`${h.siteOrigin}/rollback-demo/`, { headers: { cookie: ck } })).text();
    expect(pageHtml).toBe('<h1>v1</h1>');

    const rowsAfterRollback = await h.sqlite.listRows(v1.site.id, 'notes');
    expect(rowsAfterRollback.total).toBe(2);

    // Snapshot to R2 (LocalUploadStorage), wipe local SQLite file, verify cold-start auto-hydration restores rows!
    const snap = await h.sqliteQuery.createR2Snapshot(v1.site.id);
    await h.management.recordDbStats(v1.site.id, snap.sizeBytes, snap.snapshotKey);
    await h.sqlite.removeSiteDatabase(v1.site.id);
    expect(fs.existsSync(h.sqlite.getDbPath(v1.site.id))).toBe(false);

    const hydratedRows = await h.sqlite.listRows(v1.site.id, 'notes', { snapshotKey: snap.snapshotKey });
    expect(hydratedRows.total).toBe(2);
    expect(hydratedRows.rows.map((r) => r.body).sort()).toEqual(['added-during-v2', 'v1-note']);
  });

  it('enforces bub.site singleton workspace install and bot scope allow/deny in SiteAccessGuard', async () => {
    const h = await createHarness();
    await h.db.pglite!.exec(`
      INSERT INTO agent_profiles (agent_id, organization_id, display_name, default_name, owner_user_id, archived)
      VALUES
        ('bot-allowed', 'org-1', 'Allowed Bot', 'Allowed Bot', 'u-owner', false),
        ('bot-denied', 'org-1', 'Denied Bot', 'Denied Bot', 'u-owner', false);
    `);

    const workshopSite = new WorkshopSiteService(h.db.prisma, { authRequired: true } as unknown as AppConfigService);
    const normalized = await workshopSite.validateAndNormalizeConfig(
      'org-1',
      { scope: 'selected_bots', botIds: ['bot-allowed'], defaultVisibility: 'private', maxSites: 5 },
      undefined,
      true,
    );
    expect(normalized.scope).toBe('selected_bots');
    expect(normalized.defaultVisibility).toBe('private');

    const inst = await h.db.prisma.workshopInstallation.create({
      data: {
        organizationId: 'org-1',
        pluginId: 'bub.site',
        version: '1.0.0',
        kind: 'bot-capability',
        name: 'Site Hosting',
        enabled: true,
        configJson: JSON.stringify(normalized),
        transportMode: 'workspace_plugin',
        status: 'active',
        createdBy: 'u-owner',
      },
    });

    // Second enabled installation in same workspace must fail (singleton guard)
    await expect(
      workshopSite.validateAndNormalizeConfig('org-1', { scope: 'workspace' }, undefined, true),
    ).rejects.toThrow(/already enabled/i);

    const guard = new SiteAccessGuard(
      h.db.prisma,
      {
        verifyBotRequest: async (headers: Record<string, string | undefined>) => {
          const auth = headers.authorization || '';
          if (auth === 'Bearer bot_allowed_key') return { ok: true, botUserId: 'bot-allowed', method: 'bot-key' };
          if (auth === 'Bearer bot_denied_key') return { ok: true, botUserId: 'bot-denied', method: 'bot-key' };
          return { ok: false };
        },
        resolveRequestIdentity: async () => null,
      } as unknown as AuthService,
      new WorkspaceAccessPolicy(h.db.prisma, { authRequired: true } as unknown as AppConfigService),
      { authRequired: true } as unknown as AppConfigService,
    );

    const makeCtx = (authorization: string) => {
      const req: Record<string, unknown> = { headers: { authorization }, query: {} };
      return {
        req,
        ctx: {
          getType: () => 'http',
          switchToHttp: () => ({ getRequest: () => req }),
        } as never,
      };
    };

    const allowedCall = makeCtx('Bearer bot_allowed_key');
    expect(await guard.canActivate(allowedCall.ctx)).toBe(true);
    expect((allowedCall.req.siteActor as SiteActor).botId).toBe('bot-allowed');
    expect((allowedCall.req.siteActor as SiteActor).pluginConfig.defaultVisibility).toBe('private');

    const deniedCall = makeCtx('Bearer bot_denied_key');
    await expect(guard.canActivate(deniedCall.ctx)).rejects.toThrow(/not enabled for this bot/i);

    // Disable installation -> even previously allowed bot is blocked
    await h.db.prisma.workshopInstallation.update({
      where: { id: inst.id },
      data: { enabled: false },
    });
    const disabledCall = makeCtx('Bearer bot_allowed_key');
    await expect(guard.canActivate(disabledCall.ctx)).rejects.toThrow(/not enabled in this workspace/i);
  });

  it('supports 4th tier public visibility (clean URL without ?k=), enforces dbPolicy/cross-org/disable/downgrade anti-cases', async () => {
    const h = await createHarness();
    const outsiderActor: SiteActor = {
      kind: 'user',
      userId: 'u-outsider',
      botId: null,
      orgId: 'org-2',
      role: 'owner',
      pluginConfig: { ...DEFAULT_SITE_PLUGIN_CONFIG, botIds: [] },
      pluginEnabled: true,
    };

    const pub = await h.publisher.publishSite(h.ownerActor, {
      slug: 'open-board',
      name: 'Open Board',
      visibility: 'public',
      configJson: JSON.stringify({
        db: {
          defaultRead: true,
          tables: {
            posts: ['read'],
            guestbook: ['read', 'insert'],
          },
          queries: {
            post_count: { sql: 'SELECT COUNT(*) AS cnt FROM posts', readonly: true },
          },
        },
      }),
      schemaSql: `
        CREATE TABLE posts (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL);
        CREATE TABLE guestbook (id INTEGER PRIMARY KEY AUTOINCREMENT, msg TEXT NOT NULL);
        INSERT INTO posts (title) VALUES ('Hello Public World');
      `,
      files: [
        {
          originalname: 'index.html',
          mimetype: 'text/html',
          size: 25,
          buffer: Buffer.from('<h1>Open Board Public</h1>'),
        },
      ],
    });

    expect(pub.site.visibility).toBe('public');
    expect(pub.site.shareUrl).toBeNull();
    expect(pub.site.url).toBe(`${h.siteOrigin}/open-board/`);

    // 1. Anonymous visitor opens clean URL with NO ?k= and NO cookie -> 200
    const htmlRes = await fetch(`${h.siteOrigin}/open-board/`, { redirect: 'manual' });
    expect(htmlRes.status).toBe(200);
    expect(await htmlRes.text()).toContain('Open Board Public');
    expect(htmlRes.headers.get('cache-control')).toContain('no-cache');

    const sdkRes = await fetch(`${h.siteOrigin}/open-board/_bub/sdk.js`);
    expect(sdkRes.status).toBe(200);
    expect(await sdkRes.text()).toContain('global.bubSite');

    const readRes = await fetch(`${h.siteOrigin}/open-board/api/tables/posts`);
    expect(readRes.status).toBe(200);
    expect(((await readRes.json()) as { rows: Array<{ title: string }> }).rows[0]?.title).toBe('Hello Public World');

    const queryRes = await fetch(`${h.siteOrigin}/open-board/api/query/post_count`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ params: [] }),
    });
    expect(queryRes.status).toBe(200);
    expect(((await queryRes.json()) as { rows: Array<{ cnt: number }> }).rows).toEqual([{ cnt: 1 }]);

    const insertAllowed = await fetch(`${h.siteOrigin}/open-board/api/tables/guestbook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ msg: 'hi' }),
    });
    expect(insertAllowed.status).toBe(201);

    // /api/sites/authorize on a public site redirects directly without login
    const authJson = await fetch(`${h.mainOrigin}/api/sites/authorize?slug=open-board&format=json`);
    expect(authJson.status).toBe(200);
    expect((await authJson.json()) as { ok: boolean; url: string }).toEqual({
      ok: true,
      url: `${h.siteOrigin}/open-board/`,
    });
    const authRedirect = await fetch(`${h.mainOrigin}/api/sites/authorize?slug=open-board`, { redirect: 'manual' });
    expect(authRedirect.status).toBe(302);
    expect(authRedirect.headers.get('location')).toBe(`${h.siteOrigin}/open-board/`);

    // Anti-case 1: Read-only table write, sqlite_master, and cross-org management remain strictly blocked
    const writeDenied = await fetch(`${h.siteOrigin}/open-board/api/tables/posts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'hack' }),
    });
    expect(writeDenied.status).toBe(403);

    const sysTableDenied = await fetch(`${h.siteOrigin}/open-board/api/tables/sqlite_master`);
    expect(sysTableDenied.status).toBe(403);

    await expect(h.management.updateSite(outsiderActor, 'open-board', { name: 'Hijacked' })).rejects.toThrow(/not found/i);
    await expect(h.management.deleteSite(outsiderActor, 'open-board')).rejects.toThrow(/not found/i);

    // Anti-case 2: Disabling public site immediately takes static, Data API, and authorize offline (404)
    await h.management.updateSite(h.ownerActor, pub.site.id, { enabled: false });
    expect((await fetch(`${h.siteOrigin}/open-board/`, { redirect: 'manual' })).status).toBe(404);
    expect((await fetch(`${h.siteOrigin}/open-board/api/tables/posts`)).status).toBe(404);
    expect((await fetch(`${h.mainOrigin}/api/sites/authorize?slug=open-board&format=json`)).status).toBe(404);
    await h.management.updateSite(h.ownerActor, pub.site.id, { enabled: true });

    // Anti-case 3: Downgrading public -> link generates ?k= and blocks bare URL immediately
    const asLink = await h.management.updateSite(h.ownerActor, pub.site.id, { visibility: 'link' });
    expect(asLink.site.shareUrl).toContain('?k=');
    expect((await fetch(`${h.siteOrigin}/open-board/`, { redirect: 'manual' })).status).toBe(403);

    // Obtain a guest link cookie, upgrade link -> public, then downgrade public -> private: old cookie MUST be revoked!
    const linkKey = new URL(asLink.site.shareUrl!).searchParams.get('k')!;
    const exLink = await fetch(`${h.siteOrigin}/open-board/?k=${encodeURIComponent(linkKey)}`, { redirect: 'manual' });
    expect(exLink.status).toBe(302);
    const oldLinkCookie = extractCookie(exLink);

    const backPublic = await h.management.updateSite(h.ownerActor, pub.site.id, { visibility: 'public' });
    expect(backPublic.site.shareUrl).toBeNull();
    expect((await fetch(`${h.siteOrigin}/open-board/`)).status).toBe(200);

    // Anti-case 4: Downgrade public -> private immediately blocks anonymous & old link cookie
    await h.management.updateSite(h.ownerActor, pub.site.id, { visibility: 'private' });
    const anonHtml = await fetch(`${h.siteOrigin}/open-board/`, { redirect: 'manual' });
    expect(anonHtml.status).toBe(302);
    expect(anonHtml.headers.get('location')).toContain('/api/sites/authorize');
    const oldCookieApi = await fetch(`${h.siteOrigin}/open-board/api/tables/posts`, {
      headers: { cookie: oldLinkCookie },
    });
    expect(oldCookieApi.status).toBe(401);
  });
});
