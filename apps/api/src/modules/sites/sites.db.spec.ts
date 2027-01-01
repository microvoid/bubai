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
    let anonWriteLimitPerMin = 40;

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
      get siteAnonWriteLimitPerMin() {
        return anonWriteLimitPerMin;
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
    const dataApi = new SiteDataApiService(sqlite, sqliteQuery, config);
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
      setAnonWriteLimit(limit: number) {
        anonWriteLimitPerMin = limit;
      },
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

  it('enforces Supabase-style RLS (ownerColumn, writableColumns, $auth.uid RPC, anon_<id>, role gates, fail-closed, rate-limit)', async () => {
    const h = await createHarness();

    const getAuthCookie = async (slug: string, userId: string): Promise<string> => {
      const auth = await fetch(`${h.mainOrigin}/api/sites/authorize?slug=${slug}`, {
        headers: { 'x-test-user': userId },
        redirect: 'manual',
      });
      expect(auth.status).toBe(302);
      const ex = await fetch(auth.headers.get('location')!, { redirect: 'manual' });
      expect(ex.status).toBe(302);
      return extractCookie(ex);
    };

    // 1. Workspace site with full RLS, writableColumns, and $auth.uid RPCs
    await h.publisher.publishSite(h.ownerActor, {
      slug: 'rls-board',
      name: 'RLS Board',
      visibility: 'workspace',
      configJson: JSON.stringify({
        db: {
          defaultRead: false,
          tables: {
            ideas: {
              ownerColumn: 'owner_id',
              read: 'all',
              insert: 'member',
              update: 'owner',
              delete: 'owner',
              writableColumns: ['title', 'detail'],
            },
            broken_rls: {
              ownerColumn: 'missing_owner_col',
              read: 'owner',
              insert: 'all',
            },
          },
          queries: {
            upvote: {
              allow: 'member',
              readonly: false,
              sql: 'INSERT OR IGNORE INTO idea_votes (idea_id, user_id) VALUES (?, $auth.uid)',
            },
            set_status: {
              allow: 'site_owner',
              readonly: false,
              sql: 'UPDATE ideas SET status = ? WHERE id = ?',
            },
            my_role: {
              allow: 'all',
              readonly: true,
              sql: 'SELECT $auth.uid AS uid, $auth.role AS role',
            },
            stacked_write: {
              allow: 'site_owner',
              readonly: false,
              sql: 'DELETE FROM ideas; DROP TABLE ideas',
            },
          },
        },
      }),
      schemaSql: `
        CREATE TABLE ideas (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          owner_id TEXT NOT NULL,
          title TEXT NOT NULL,
          detail TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'open',
          votes INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE idea_votes (
          idea_id INTEGER NOT NULL,
          user_id TEXT NOT NULL,
          PRIMARY KEY (idea_id, user_id)
        );
        CREATE TABLE broken_rls (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          secret TEXT NOT NULL
        );
        INSERT INTO broken_rls (secret) VALUES ('must-never-leak');
      `,
      files: [{ originalname: 'index.html', mimetype: 'text/html', size: 16, buffer: Buffer.from('<h1>RLS Demo</h1>') }],
    });

    const ownerCookie = await getAuthCookie('rls-board', 'u-owner');
    const memberCookie = await getAuthCookie('rls-board', 'u-member');

    // /api/me & $auth.uid/$auth.role binding
    const meOwner = (await (
      await fetch(`${h.siteOrigin}/rls-board/api/me`, { headers: { cookie: ownerCookie } })
    ).json()) as { uid: string; role: string; anonymous: boolean };
    expect(meOwner).toMatchObject({ uid: 'u-owner', role: 'site_owner', anonymous: false });

    const meMember = (await (
      await fetch(`${h.siteOrigin}/rls-board/api/me`, { headers: { cookie: memberCookie } })
    ).json()) as { uid: string; role: string; anonymous: boolean };
    expect(meMember).toMatchObject({ uid: 'u-member', role: 'member', anonymous: false });

    const roleQuery = (await (
      await fetch(`${h.siteOrigin}/rls-board/api/query/my_role`, {
        method: 'POST',
        headers: { cookie: memberCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ params: [] }),
      })
    ).json()) as { rows: Array<{ uid: string; role: string }> };
    expect(roleQuery.rows).toEqual([{ uid: 'u-member', role: 'member' }]);

    // Anti-case 1: writableColumns blocks votes/status/owner_id spoofing on insert
    const spoofInsert = await fetch(`${h.siteOrigin}/rls-board/api/tables/ideas`, {
      method: 'POST',
      headers: { cookie: memberCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'spoof', votes: 999999 }),
    });
    expect(spoofInsert.status).toBe(403);
    expect(((await spoofInsert.json()) as { code: string }).code).toBe('COLUMN_NOT_WRITABLE');

    const spoofOwner = await fetch(`${h.siteOrigin}/rls-board/api/tables/ideas`, {
      method: 'POST',
      headers: { cookie: memberCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'spoof', owner_id: 'u-owner' }),
    });
    expect(spoofOwner.status).toBe(403);
    expect(((await spoofOwner.json()) as { code: string }).code).toBe('COLUMN_NOT_WRITABLE');

    // Valid insert stamps owner_id = u-member automatically
    const created = await fetch(`${h.siteOrigin}/rls-board/api/tables/ideas`, {
      method: 'POST',
      headers: { cookie: memberCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Member idea', detail: 'legit' }),
    });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as { rowid: number; row: { id: number; owner_id: string } };
    expect(createdBody.row.owner_id).toBe('u-member');

    // Anti-case 2: Another user (even site_owner via browser RLS) cannot PATCH/DELETE u-member's row
    const crossPatch = await fetch(`${h.siteOrigin}/rls-board/api/tables/ideas/${createdBody.row.id}`, {
      method: 'PATCH',
      headers: { cookie: ownerCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Hijacked' }),
    });
    expect(crossPatch.status).toBe(403);
    expect(((await crossPatch.json()) as { code: string }).code).toBe('ROW_ACCESS_DENIED');

    const crossDel = await fetch(`${h.siteOrigin}/rls-board/api/tables/ideas/${createdBody.row.id}`, {
      method: 'DELETE',
      headers: { cookie: ownerCookie },
    });
    expect(crossDel.status).toBe(403);

    // Row owner cannot spoof protected column on PATCH, but CAN edit writable column
    const patchVotes = await fetch(`${h.siteOrigin}/rls-board/api/tables/ideas/${createdBody.row.id}`, {
      method: 'PATCH',
      headers: { cookie: memberCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ votes: 999 }),
    });
    expect(patchVotes.status).toBe(403);

    const ownPatch = await fetch(`${h.siteOrigin}/rls-board/api/tables/ideas/${createdBody.row.id}`, {
      method: 'PATCH',
      headers: { cookie: memberCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Member idea v2' }),
    });
    expect(ownPatch.status).toBe(200);

    // Anti-case 3: $auth.uid write RPC enforces 1 vote per user
    const vote1 = (await (
      await fetch(`${h.siteOrigin}/rls-board/api/query/upvote`, {
        method: 'POST',
        headers: { cookie: memberCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ params: [createdBody.row.id] }),
      })
    ).json()) as { changes: number };
    expect(vote1.changes).toBe(1);

    const voteDup = (await (
      await fetch(`${h.siteOrigin}/rls-board/api/query/upvote`, {
        method: 'POST',
        headers: { cookie: memberCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ params: [createdBody.row.id] }),
      })
    ).json()) as { changes: number };
    expect(voteDup.changes).toBe(0);

    const voteOwner = (await (
      await fetch(`${h.siteOrigin}/rls-board/api/query/upvote`, {
        method: 'POST',
        headers: { cookie: ownerCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ params: [createdBody.row.id] }),
      })
    ).json()) as { changes: number };
    expect(voteOwner.changes).toBe(1);

    // Anti-case 4: allow='site_owner' blocks member, allows site_owner
    const memberStatus = await fetch(`${h.siteOrigin}/rls-board/api/query/set_status`, {
      method: 'POST',
      headers: { cookie: memberCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ params: ['done', createdBody.row.id] }),
    });
    expect(memberStatus.status).toBe(403);
    expect(((await memberStatus.json()) as { code: string }).code).toBe('QUERY_ROLE_DENIED');

    const ownerStatus = await fetch(`${h.siteOrigin}/rls-board/api/query/set_status`, {
      method: 'POST',
      headers: { cookie: ownerCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ params: ['done', createdBody.row.id] }),
    });
    expect(ownerStatus.status).toBe(200);

    // Anti-case 5: Stacked multi-statement write RPC is rejected
    const stackedRes = await fetch(`${h.siteOrigin}/rls-board/api/query/stacked_write`, {
      method: 'POST',
      headers: { cookie: ownerCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ params: [] }),
    });
    expect(stackedRes.status).toBe(403);

    // Anti-case 6: Fail-closed when ownerColumn does not exist on table
    const brokenRead = await fetch(`${h.siteOrigin}/rls-board/api/tables/broken_rls`, {
      headers: { cookie: memberCookie },
    });
    expect(brokenRead.status).toBe(403);
    expect(((await brokenRead.json()) as { code: string }).code).toBe('RLS_MISCONFIGURED');

    const brokenInsert = await fetch(`${h.siteOrigin}/rls-board/api/tables/broken_rls`, {
      method: 'POST',
      headers: { cookie: memberCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ secret: 'x' }),
    });
    expect(brokenInsert.status).toBe(403);

    // Row owner CAN delete own row
    const ownDel = await fetch(`${h.siteOrigin}/rls-board/api/tables/ideas/${createdBody.row.id}`, {
      method: 'DELETE',
      headers: { cookie: memberCookie },
    });
    expect(ownDel.status).toBe(200);

    // 2. Link & Public anonymous visitors get stable signed anon_<id> cookies + owner RLS + rate limit
    const linkSite = await h.publisher.publishSite(h.ownerActor, {
      slug: 'anon-rls',
      name: 'Anon RLS',
      visibility: 'link',
      configJson: JSON.stringify({
        db: {
          defaultRead: false,
          tables: {
            saves: {
              ownerColumn: 'player_uid',
              read: 'owner',
              insert: 'all',
              update: 'owner',
              delete: 'owner',
              writableColumns: ['score'],
            },
            members_only: {
              read: 'member',
              insert: 'member',
            },
          },
          queries: {
            member_rpc: { allow: 'member', readonly: true, sql: 'SELECT 1 AS ok' },
          },
        },
      }),
      schemaSql: `
        CREATE TABLE saves (id INTEGER PRIMARY KEY AUTOINCREMENT, player_uid TEXT NOT NULL, score INTEGER NOT NULL);
        CREATE TABLE members_only (id INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT NOT NULL);
      `,
      files: [{ originalname: 'index.html', mimetype: 'text/html', size: 16, buffer: Buffer.from('<h1>Anon RLS</h1>') }],
    });

    const linkKey = new URL(linkSite.site.shareUrl!).searchParams.get('k')!;
    const g1Ex = await fetch(`${h.siteOrigin}/anon-rls/?k=${encodeURIComponent(linkKey)}`, { redirect: 'manual' });
    const g1Cookie = extractCookie(g1Ex);
    const g2Ex = await fetch(`${h.siteOrigin}/anon-rls/?k=${encodeURIComponent(linkKey)}`, { redirect: 'manual' });
    const g2Cookie = extractCookie(g2Ex);

    const g1Me = (await (await fetch(`${h.siteOrigin}/anon-rls/api/me`, { headers: { cookie: g1Cookie } })).json()) as {
      uid: string;
      role: string;
      anonymous: boolean;
    };
    const g2Me = (await (await fetch(`${h.siteOrigin}/anon-rls/api/me`, { headers: { cookie: g2Cookie } })).json()) as {
      uid: string;
      role: string;
      anonymous: boolean;
    };
    expect(g1Me.uid).toMatch(/^anon_[0-9a-f]{16}$/);
    expect(g2Me.uid).toMatch(/^anon_[0-9a-f]{16}$/);
    expect(g1Me.uid).not.toBe(g2Me.uid);
    expect(g1Me.role).toBe('anon');
    expect(g1Me.anonymous).toBe(true);

    // Re-visiting ?k= with existing g1Cookie preserves the same anon_<id>
    const g1Revisit = await fetch(`${h.siteOrigin}/anon-rls/?k=${encodeURIComponent(linkKey)}`, {
      headers: { cookie: g1Cookie },
      redirect: 'manual',
    });
    const g1Cookie2 = extractCookie(g1Revisit);
    const g1MeAfter = (await (
      await fetch(`${h.siteOrigin}/anon-rls/api/me`, { headers: { cookie: g1Cookie2 } })
    ).json()) as { uid: string };
    expect(g1MeAfter.uid).toBe(g1Me.uid);

    // Guest 1 inserts own score; Guest 2 cannot see, update, or delete Guest 1's row
    const g1Ins = await fetch(`${h.siteOrigin}/anon-rls/api/tables/saves`, {
      method: 'POST',
      headers: { cookie: g1Cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ score: 120 }),
    });
    expect(g1Ins.status).toBe(201);
    const g1Row = (await g1Ins.json()) as { row: { id: number; player_uid: string } };
    expect(g1Row.row.player_uid).toBe(g1Me.uid);

    const g1List = (await (
      await fetch(`${h.siteOrigin}/anon-rls/api/tables/saves`, { headers: { cookie: g1Cookie } })
    ).json()) as { rows: unknown[] };
    expect(g1List.rows.length).toBe(1);

    const g2List = (await (
      await fetch(`${h.siteOrigin}/anon-rls/api/tables/saves`, { headers: { cookie: g2Cookie } })
    ).json()) as { rows: unknown[] };
    expect(g2List.rows.length).toBe(0);

    expect(
      (
        await fetch(`${h.siteOrigin}/anon-rls/api/tables/saves/${g1Row.row.id}`, {
          method: 'PATCH',
          headers: { cookie: g2Cookie, 'content-type': 'application/json' },
          body: JSON.stringify({ score: 9999 }),
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await fetch(`${h.siteOrigin}/anon-rls/api/tables/saves/${g1Row.row.id}`, {
          method: 'PATCH',
          headers: { cookie: g1Cookie, 'content-type': 'application/json' },
          body: JSON.stringify({ score: 180 }),
        })
      ).status,
    ).toBe(200);

    // Anon blocked from member-only table & RPC
    expect(
      (await fetch(`${h.siteOrigin}/anon-rls/api/tables/members_only`, { headers: { cookie: g1Cookie } })).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${h.siteOrigin}/anon-rls/api/query/member_rpc`, {
          method: 'POST',
          headers: { cookie: g1Cookie, 'content-type': 'application/json' },
          body: JSON.stringify({ params: [] }),
        })
      ).status,
    ).toBe(403);

    // Public site auto-stamps anon_<id> cookie on first visit without redirect
    await h.management.updateSite(h.ownerActor, linkSite.site.id, { visibility: 'public' });
    const pubHtml = await fetch(`${h.siteOrigin}/anon-rls/`, { redirect: 'manual' });
    expect(pubHtml.status).toBe(200);
    const pubAnonCookie = extractCookie(pubHtml);
    expect(pubAnonCookie).toContain('__bub_site_sess=');
    const pubMe = (await (
      await fetch(`${h.siteOrigin}/anon-rls/api/me`, { headers: { cookie: pubAnonCookie } })
    ).json()) as { uid: string; role: string };
    expect(pubMe.uid).toMatch(/^anon_[0-9a-f]{16}$/);
    expect(pubMe.role).toBe('anon');

    // Anti-case 7: Anonymous write rate limit triggers 429 RATE_LIMITED
    h.setAnonWriteLimit(2);
    try {
      const r1 = await fetch(`${h.siteOrigin}/anon-rls/api/tables/saves`, {
        method: 'POST',
        headers: { cookie: pubAnonCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ score: 1 }),
      });
      const r2 = await fetch(`${h.siteOrigin}/anon-rls/api/tables/saves`, {
        method: 'POST',
        headers: { cookie: pubAnonCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ score: 2 }),
      });
      const r3 = await fetch(`${h.siteOrigin}/anon-rls/api/tables/saves`, {
        method: 'POST',
        headers: { cookie: pubAnonCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ score: 3 }),
      });
      expect([r1.status, r2.status, r3.status]).toContain(429);
    } finally {
      h.setAnonWriteLimit(40);
    }

    // Downgrading public -> workspace immediately rejects anon_<id> cookie
    await h.management.updateSite(h.ownerActor, linkSite.site.id, { visibility: 'workspace' });
    const downgradedApi = await fetch(`${h.siteOrigin}/anon-rls/api/tables/saves`, {
      headers: { cookie: pubAnonCookie },
    });
    expect(downgradedApi.status).toBe(401);
  });

  it('enforces deny-by-default defaultRead=false, emits accurate securityWarnings, and hardens site.bubai.app response headers', async () => {
    const h = await createHarness();

    // 1. Public site published WITHOUT site.json denies all browser table reads by default (403)
    const noConfig = await h.publisher.publishSite(h.ownerActor, {
      slug: 'default-deny-form',
      name: 'Default Deny Form',
      visibility: 'public',
      schemaSql: `
        CREATE TABLE submissions (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT NOT NULL);
        INSERT INTO submissions (name, email) VALUES ('Alice', 'alice@example.com');
      `,
      files: [
        { originalname: 'index.html', mimetype: 'text/html', size: 22, buffer: Buffer.from('<h1>Safe By Default</h1>') },
        { originalname: 'icon.svg', mimetype: 'image/svg+xml', size: 37, buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>') },
      ],
    });
    expect(noConfig.site.dbPolicy.defaultRead).toBe(false);
    expect(noConfig.site.securityWarnings).toEqual([]);

    const deniedDump = await fetch(`${h.siteOrigin}/default-deny-form/api/tables/submissions`);
    expect(deniedDump.status).toBe(403);
    expect(((await deniedDump.json()) as { code: string }).code).toBe('DB_POLICY_DENIED');

    // Hardened response headers on HTML, SDK, API, and standalone SVG
    const htmlRes = await fetch(`${h.siteOrigin}/default-deny-form/`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('x-frame-options')).toBe('DENY');
    expect(htmlRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(htmlRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(htmlRes.headers.get('cross-origin-resource-policy')).toBe('same-origin');
    expect(htmlRes.headers.get('permissions-policy')).toContain('camera=()');
    const htmlCsp = htmlRes.headers.get('content-security-policy') || '';
    expect(htmlCsp).toContain("frame-ancestors 'none'");
    expect(htmlCsp).toContain("object-src 'none'");
    expect(htmlCsp).toContain("base-uri 'self'");

    const svgRes = await fetch(`${h.siteOrigin}/default-deny-form/icon.svg`);
    expect(svgRes.status).toBe(200);
    const svgCsp = svgRes.headers.get('content-security-policy') || '';
    expect(svgCsp).toContain("default-src 'none'");
    expect(svgCsp).toContain('sandbox');
    expect(svgRes.headers.get('x-frame-options')).toBe('DENY');

    const sdkRes = await fetch(`${h.siteOrigin}/default-deny-form/_bub/sdk.js`);
    expect(sdkRes.status).toBe(200);
    expect(sdkRes.headers.get('x-frame-options')).toBe('DENY');
    expect(sdkRes.headers.get('cross-origin-resource-policy')).toBe('same-origin');

    // 2. Write-only public form (omitting read & defaultRead) allows POST 201, blocks GET/PATCH/DELETE 403, emits 0 warnings
    const safeForm = await h.publisher.publishSite(h.ownerActor, {
      slug: 'safe-public-form',
      name: 'Safe Public Form',
      visibility: 'public',
      configJson: JSON.stringify({
        db: {
          tables: {
            submissions: {
              insert: 'all',
              writableColumns: ['name', 'email'],
            },
          },
        },
      }),
      schemaSql: `CREATE TABLE submissions (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT NOT NULL, internal_flag TEXT DEFAULT '');`,
      files: [{ originalname: 'index.html', mimetype: 'text/html', size: 13, buffer: Buffer.from('<h1>Form</h1>') }],
    });
    expect(safeForm.site.dbPolicy.defaultRead).toBe(false);
    expect(safeForm.site.securityWarnings).toEqual([]);

    const postOk = await fetch(`${h.siteOrigin}/safe-public-form/api/tables/submissions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Bob', email: 'bob@example.com' }),
    });
    expect(postOk.status).toBe(201);
    const createdRow = (await postOk.json()) as { row: { id: number } };
    expect((await fetch(`${h.siteOrigin}/safe-public-form/api/tables/submissions`)).status).toBe(403);
    expect(
      (
        await fetch(`${h.siteOrigin}/safe-public-form/api/tables/submissions/${createdRow.row.id}`, {
          method: 'DELETE',
        })
      ).status,
    ).toBe(403);

    // 3. Risky public config emits high warnings; switching visibility to workspace clears warnings
    const riskySite = await h.publisher.publishSite(h.ownerActor, {
      slug: 'risky-public-form',
      name: 'Risky Public Form',
      visibility: 'public',
      configJson: JSON.stringify({
        db: {
          defaultRead: true,
          tables: {
            submissions: ['read', 'insert', 'delete'],
          },
        },
      }),
      files: [{ originalname: 'index.html', mimetype: 'text/html', size: 14, buffer: Buffer.from('<h1>Risky</h1>') }],
    });
    expect(riskySite.site.securityWarnings.map((w) => w.code)).toEqual([
      'EXTERNAL_DEFAULT_READ',
      'EXTERNAL_PUBLIC_FORM_READ',
      'EXTERNAL_ANON_MUTATION',
      'EXTERNAL_ANON_UNRESTRICTED_INSERT',
    ]);

    const lockedDown = await h.management.updateSite(h.ownerActor, riskySite.site.id, { visibility: 'workspace' });
    expect(lockedDown.site.securityWarnings).toEqual([]);
  });
});
