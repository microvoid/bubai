import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SiteDbHttpError,
  SiteDoSqlEngine,
  type SqlStorageLike,
} from '../../../../deploy-cloudflare/site-db-worker/sql-engine.js';
import type { AppConfigService } from '../../config/app-config.service.js';
import { LocalUploadStorage } from '../../storage/local-upload.storage.js';
import { RangeParserService } from '../../storage/range-parser.service.js';
import { SiteDataApiService } from './site-data-api.service.js';
import { SiteDoSqliteService } from './site-do-sqlite.service.js';
import { SiteSqliteQueryService } from './site-sqlite-query.service.js';
import { SiteSqliteService } from './site-sqlite.service.js';

function createNodeSqliteShim(dbFile: string): { storage: SqlStorageLike; close: () => void } {
  const db = new DatabaseSync(dbFile, { allowExtension: false });
  const storage: SqlStorageLike = {
    get databaseSize() {
      try {
        return fs.statSync(dbFile).size;
      } catch {
        return 0;
      }
    },
    exec(query: string, ...bindings: unknown[]) {
      const stmt = db.prepare(query);
      const cleaned = query
        .replace(/--[^\n]*/g, ' ')
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .trim();
      const isReader =
        /^(?:SELECT|WITH|EXPLAIN|PRAGMA)\b/i.test(cleaned) ||
        /\bRETURNING\b/i.test(cleaned);
      const params = bindings as SQLInputValue[];
      if (isReader) {
        const rows = stmt.all(...params) as Record<string, unknown>[];
        const cols = rows.length > 0 ? Object.keys(rows[0]!) : [];
        return { columnNames: cols, toArray: () => rows };
      }
      stmt.run(...params);
      return { columnNames: [], toArray: () => [] };
    },
  };
  return { storage, close: () => db.close() };
}

describe('Cloudflare DO SQLite Worker engine + SiteDoSqliteService dual-driver HTTP integration', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function createDoHarness() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-site-do-'));
    const doDir = path.join(tmpDir, 'do-storage');
    const localSiteDir = path.join(tmpDir, 'gce-local-should-stay-empty');
    const uploadDir = path.join(tmpDir, 'r2-mock');
    fs.mkdirSync(doDir, { recursive: true });
    fs.mkdirSync(localSiteDir, { recursive: true });
    fs.mkdirSync(uploadDir, { recursive: true });

    const secret = 'test-do-shared-secret-9876543210';
    const instances = new Map<string, { engine: SiteDoSqlEngine; close: () => void; file: string }>();

    const getDoInstance = (siteId: string) => {
      let entry = instances.get(siteId);
      if (!entry) {
        const file = path.join(doDir, `${siteId}.sqlite`);
        const shim = createNodeSqliteShim(file);
        entry = { engine: new SiteDoSqlEngine(shim.storage), close: shim.close, file };
        instances.set(siteId, entry);
      }
      return entry;
    };

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/healthz') {
          res.end(JSON.stringify({ ok: true, driver: 'cf_do_sqlite' }));
          return;
        }
        if (req.headers['x-site-db-secret'] !== secret) {
          res.statusCode = 401;
          res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
          return;
        }
        const match = /^\/v1\/sites\/([^/]+)(\/.*)?$/.exec(req.url || '');
        if (!match) {
          res.statusCode = 404;
          res.end(JSON.stringify({ ok: false, error: 'Not found' }));
          return;
        }
        const siteId = decodeURIComponent(match[1]!);
        const route = match[2] || (req.method === 'DELETE' ? '/wipe' : '/tables');
        try {
          if (req.method === 'DELETE' && route === '/wipe') {
            const existing = instances.get(siteId);
            if (existing) {
              existing.close();
              fs.rmSync(existing.file, { force: true });
              instances.delete(siteId);
            }
            res.end(JSON.stringify({ ok: true }));
            return;
          }
          const { engine } = getDoInstance(siteId);
          if (req.method === 'GET' && route === '/tables') {
            res.end(JSON.stringify(engine.listTables()));
            return;
          }
          if (req.method === 'GET' && route === '/dump') {
            res.end(JSON.stringify(engine.dumpPortableSql()));
            return;
          }
          const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {};
          if (req.method === 'POST' && route === '/rows/list') {
            res.end(JSON.stringify(engine.listRows(body as Parameters<SiteDoSqlEngine['listRows']>[0])));
            return;
          }
          if (req.method === 'POST' && route === '/rows/insert') {
            res.statusCode = 201;
            res.end(JSON.stringify(engine.insertRow(body as Parameters<SiteDoSqlEngine['insertRow']>[0])));
            return;
          }
          if (req.method === 'POST' && route === '/rows/update') {
            res.end(JSON.stringify(engine.updateRow(body as Parameters<SiteDoSqlEngine['updateRow']>[0])));
            return;
          }
          if (req.method === 'POST' && route === '/rows/delete') {
            res.end(JSON.stringify(engine.deleteRow(body as Parameters<SiteDoSqlEngine['deleteRow']>[0])));
            return;
          }
          if (req.method === 'POST' && route === '/sql') {
            res.end(JSON.stringify(engine.executeSql(body as Parameters<SiteDoSqlEngine['executeSql']>[0])));
            return;
          }
          res.statusCode = 404;
          res.end(JSON.stringify({ ok: false, error: 'Unknown route' }));
        } catch (err) {
          res.statusCode = err instanceof SiteDbHttpError ? err.status : 500;
          res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : 'Error' }));
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;
    const workerUrl = `http://127.0.0.1:${port}`;

    const config = {
      uploadDir,
      siteDataDir: localSiteDir,
      siteDbWorker: { url: workerUrl, secret },
    } as unknown as AppConfigService;

    const uploadStorage = new LocalUploadStorage(config, new RangeParserService());
    const doSqlite = new SiteDoSqliteService(config);
    const sqlite = new SiteSqliteService(config, uploadStorage, doSqlite);
    const sqliteQuery = new SiteSqliteQueryService(sqlite, uploadStorage, doSqlite);

    cleanups.push(async () => {
      for (const inst of instances.values()) inst.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    return { workerUrl, secret, localSiteDir, uploadDir, doSqlite, sqlite, sqliteQuery };
  }

  it('keeps GCE disk 100% stateless, enforces secret auth & per-site DO isolation, supports full SQL/CRUD, and exports portable .sqlite to R2', async () => {
    const h = await createDoHarness();
    const siteA = randomUUID();
    const siteB = randomUUID();

    // Anti-case 1: Missing or invalid X-Site-Db-Secret is rejected (401)
    const badClient = new SiteDoSqliteService({
      siteDbWorker: { url: h.workerUrl, secret: 'wrong-secret' },
    } as unknown as AppConfigService);
    await expect(badClient.listTables(siteA)).rejects.toThrow(/Unauthorized/i);

    // Multi-statement DDL on siteA via dual-driver SiteSqliteQueryService
    await h.sqliteQuery.executeAdminSql(
      siteA,
      `CREATE TABLE tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0);
       INSERT INTO tasks (title, done) VALUES ('stateless GCE', 1);`,
    );

    // Anti-case 2: Per-site physical DO isolation (siteB has zero tables from siteA)
    const tablesA = await h.sqlite.listTables(siteA);
    const tablesB = await h.sqlite.listTables(siteB);
    expect(tablesA.tables.map((t) => t.name)).toEqual(['tasks']);
    expect(tablesA.tables[0]!.rowCount).toBe(1);
    expect(tablesB.tables).toEqual([]);

    // Full CRUD + named query via DO SQLite
    const ins = await h.sqlite.insertRow(siteA, 'tasks', { title: 'cf do ga', done: 0 });
    expect(ins.row?.title).toBe('cf do ga');
    await h.sqlite.updateRow(siteA, 'tasks', String(ins.rowid), { done: 1 });

    const page = await h.sqlite.listRows(siteA, 'tasks', { search: 'cf do' });
    expect(page.total).toBe(1);
    expect(page.rows[0]!.done).toBe(1);

    const named = await h.sqliteQuery.executeNamedQuery(
      siteA,
      { sql: 'SELECT title FROM tasks WHERE done = ? ORDER BY id ASC', readonly: true },
      [1],
    );
    expect(named.rows.map((r) => r.title)).toEqual(['stateless GCE', 'cf do ga']);

    // Anti-case 3: Read-only named query blocks writes; ATTACH DATABASE blocked
    await expect(
      h.sqliteQuery.executeNamedQuery(siteA, { sql: 'DELETE FROM tasks', readonly: true }, []),
    ).rejects.toThrow(/read-only/i);
    await expect(
      h.sqliteQuery.executeAdminSql(siteA, `ATTACH DATABASE '/tmp/x.db' AS x; SELECT 1;`),
    ).rejects.toThrow(/ATTACH/i);

    // Portable R2 snapshot materializes real binary .sqlite from DO dump and leaves GCE siteDataDir EMPTY!
    const snap = await h.sqliteQuery.createR2Snapshot(siteA);
    expect(snap.sizeBytes).toBeGreaterThan(0);
    expect(fs.readdirSync(h.localSiteDir)).toEqual([]);

    // Verify the uploaded snapshot is a genuine binary SQLite file with both rows intact
    const snapFile = path.join(h.uploadDir, path.basename(snap.snapshotKey));
    const verifyDb = new DatabaseSync(snapFile, { readOnly: true });
    try {
      const rows = verifyDb.prepare('SELECT title FROM tasks ORDER BY id ASC').all() as Array<{ title: string }>;
      expect(rows.map((r) => r.title)).toEqual(['stateless GCE', 'cf do ga']);
    } finally {
      verifyDb.close();
    }

    // Anti-case 4: Missing sql / non-string table / empty rowKey return 400/403 (never 500 TypeError)
    const badSqlRes = await fetch(`${h.workerUrl}/v1/sites/${siteA}/sql`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Site-Db-Secret': 'test-do-shared-secret-9876543210' },
      body: JSON.stringify({}),
    });
    expect(badSqlRes.status).toBe(400);
    const badTableRes = await fetch(`${h.workerUrl}/v1/sites/${siteA}/rows/list`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Site-Db-Secret': 'test-do-shared-secret-9876543210' },
      body: JSON.stringify({}),
    });
    expect(badTableRes.status).toBe(403);

    // Delete site wipes DO SQLite cleanly
    await h.sqlite.removeSiteDatabase(siteA);
    const afterDelete = await h.sqlite.listTables(siteA);
    expect(afterDelete.tables).toEqual([]);
  });

  it('enforces ownerColumn RLS, writableColumns, and $auth.uid write RPC end-to-end on the DO SQLite driver', async () => {
    const h = await createDoHarness();
    const siteId = randomUUID();
    await h.sqliteQuery.executeAdminSql(
      siteId,
      `CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, owner_id TEXT NOT NULL, text TEXT NOT NULL, likes INTEGER NOT NULL DEFAULT 0);
       CREATE TABLE note_likes (note_id INTEGER NOT NULL, uid TEXT NOT NULL, PRIMARY KEY (note_id, uid));`,
    );

    const dataApi = new SiteDataApiService(h.sqlite, h.sqliteQuery);
    const siteMeta = {
      id: siteId,
      slug: 'do-rls',
      dbSnapshotKey: null,
      dbPolicyJson: JSON.stringify({
        defaultRead: false,
        tables: {
          notes: {
            ownerColumn: 'owner_id',
            read: 'owner',
            insert: 'all',
            update: 'owner',
            delete: 'owner',
            writableColumns: ['text'],
          },
        },
        queries: {
          like_note: {
            allow: 'all',
            readonly: false,
            sql: 'INSERT OR IGNORE INTO note_likes (note_id, uid) VALUES (?, $auth.uid)',
          },
        },
      }),
    };

    const callApi = async (
      method: string,
      apiSubPath: string,
      visitor: { uid: string; role: 'site_owner' | 'member' | 'anon'; anonymous: boolean },
      body?: Record<string, unknown>,
    ): Promise<{ status: number; json: Record<string, unknown> }> => {
      let status = 200;
      let payload: unknown = null;
      const req = { method, query: {}, body, ip: '127.0.0.1' } as never;
      const res = {
        setHeader: () => res,
        status: (code: number) => {
          status = code;
          return res;
        },
        json: (data: unknown) => {
          payload = data;
          return res;
        },
      } as never;
      await dataApi.handleRequest(req, res, siteMeta, apiSubPath, visitor);
      return { status, json: (payload ?? {}) as Record<string, unknown> };
    };

    const anonA = { uid: 'anon_aaaaaaaaaaaaaaaa', role: 'anon' as const, anonymous: true };
    const anonB = { uid: 'anon_bbbbbbbbbbbbbbbb', role: 'anon' as const, anonymous: true };

    // Insert stamps owner_id=anonA; writableColumns blocks likes spoofing
    expect((await callApi('POST', 'tables/notes', anonA, { text: 'bad', likes: 99 })).status).toBe(403);
    const ins = await callApi('POST', 'tables/notes', anonA, { text: 'from A' });
    expect(ins.status).toBe(201);
    const rowId = (ins.json.row as { id: number; owner_id: string }).id;
    expect((ins.json.row as { owner_id: string }).owner_id).toBe(anonA.uid);

    // Owner read isolation on DO driver
    expect(((await callApi('GET', 'tables/notes', anonA)).json.rows as unknown[]).length).toBe(1);
    expect(((await callApi('GET', 'tables/notes', anonB)).json.rows as unknown[]).length).toBe(0);

    // Cross-visitor PATCH/DELETE blocked atomically on DO driver
    expect((await callApi('PATCH', `tables/notes/${rowId}`, anonB, { text: 'hijack' })).status).toBe(403);
    expect((await callApi('DELETE', `tables/notes/${rowId}`, anonB)).status).toBe(403);
    expect((await callApi('PATCH', `tables/notes/${rowId}`, anonA, { text: 'updated A' })).status).toBe(200);

    // $auth.uid write RPC deduplicates per visitor on DO driver
    expect((await callApi('POST', 'query/like_note', anonA, { params: [rowId] })).json.changes).toBe(1);
    expect((await callApi('POST', 'query/like_note', anonA, { params: [rowId] })).json.changes).toBe(0);
    expect((await callApi('POST', 'query/like_note', anonB, { params: [rowId] })).json.changes).toBe(1);

    // Owner delete succeeds on DO driver and leaves GCE disk empty
    expect((await callApi('DELETE', `tables/notes/${rowId}`, anonA)).status).toBe(200);
    expect(fs.readdirSync(h.localSiteDir)).toEqual([]);
  });
});
