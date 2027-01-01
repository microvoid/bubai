import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { collectSiteDirectoryFiles, runSiteCommand } from './site';

describe('bub site CLI', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  test('collectSiteDirectoryFiles excludes .env, .git, node_modules, and site.json when requested', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-site-cli-'));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    fs.writeFileSync(path.join(tmp, 'index.html'), '<h1>Hello</h1>');
    fs.mkdirSync(path.join(tmp, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'assets', 'app.js'), 'console.log(1);');
    fs.writeFileSync(path.join(tmp, 'site.json'), '{"db":{"defaultRead":true}}');
    fs.writeFileSync(path.join(tmp, '.env'), 'SECRET=123');
    fs.mkdirSync(path.join(tmp, '.git'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.git', 'config'), 'ignored');
    fs.mkdirSync(path.join(tmp, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'node_modules', 'pkg', 'index.js'), 'ignored');

    const files = collectSiteDirectoryFiles(tmp, { excludeSiteJson: true });
    const rels = files.map((f) => f.relPath).sort();
    expect(rels).toEqual(['assets/app.js', 'index.html']);
  });

  test('bub site publish + db query hit real HTTP server with auth header and multipart payload', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-site-cli-http-'));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    fs.writeFileSync(path.join(tmp, 'index.html'), '<h1>CLI Site</h1>');
    fs.writeFileSync(path.join(tmp, 'site.json'), JSON.stringify({ db: { defaultRead: true } }));

    const received: Array<{ method: string; url: string; auth?: string; bodyLen: number }> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks);
        received.push({
          method: req.method || '',
          url: req.url || '',
          auth: req.headers.authorization,
          bodyLen: rawBody.length,
        });
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/api/sites/publish') {
          res.end(
            JSON.stringify({
              site: {
                slug: 'cli-demo',
                name: 'CLI Demo',
                visibility: 'workspace',
                url: 'https://site.bubai.app/cli-demo/',
                shareUrl: null,
              },
              deployment: { version: 1, fileCount: 1, totalBytes: 17 },
            }),
          );
          return;
        }
        if (req.url === '/api/sites/cli-demo/db/sql') {
          res.end(
            JSON.stringify({
              columns: ['cnt'],
              rows: [{ cnt: 3 }],
              changes: 0,
              durationMs: 1.2,
            }),
          );
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'Not found' }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

    await runSiteCommand({
      sub: 'publish',
      rest: [tmp],
      flags: { slug: 'cli-demo', name: 'CLI Demo', json: true },
      serverUrl: baseUrl,
      token: 'bot_test_token',
    });

    await runSiteCommand({
      sub: 'db',
      rest: ['query'],
      flags: { slug: 'cli-demo', sql: 'SELECT COUNT(*) AS cnt FROM items', json: true },
      serverUrl: baseUrl,
      token: 'bot_test_token',
    });

    expect(received.length).toBe(2);
    expect(received[0]!.url).toBe('/api/sites/publish');
    expect(received[0]!.auth).toBe('Bearer bot_test_token');
    expect(received[0]!.bodyLen).toBeGreaterThan(20);
    expect(received[1]!.url).toBe('/api/sites/cli-demo/db/sql');
  });

  test('bub site publish & access support public visibility without share key', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-site-cli-public-'));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    fs.writeFileSync(path.join(tmp, 'index.html'), '<h1>Public CLI Site</h1>');

    const requests: Array<{ method: string; url: string; body: string }> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        requests.push({ method: req.method || '', url: req.url || '', body });
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/api/sites/publish') {
          res.end(
            JSON.stringify({
              site: {
                slug: 'pub-cli',
                name: 'Public CLI',
                visibility: 'public',
                url: 'https://site.bubai.app/pub-cli/',
                shareUrl: null,
              },
              deployment: { version: 1, fileCount: 1, totalBytes: 24 },
            }),
          );
          return;
        }
        if (req.url === '/api/sites/pub-cli' && req.method === 'PATCH') {
          res.end(
            JSON.stringify({
              site: {
                slug: 'pub-cli',
                visibility: 'public',
                enabled: true,
                aclVersion: 2,
                url: 'https://site.bubai.app/pub-cli/',
                shareUrl: null,
              },
            }),
          );
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'Not found' }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

    await runSiteCommand({
      sub: 'publish',
      rest: [tmp],
      flags: { slug: 'pub-cli', visibility: 'public', json: true },
      serverUrl: baseUrl,
      token: 'bot_test_token',
    });
    await runSiteCommand({
      sub: 'access',
      rest: [],
      flags: { slug: 'pub-cli', visibility: 'public', json: true },
      serverUrl: baseUrl,
      token: 'bot_test_token',
    });

    expect(requests.length).toBe(2);
    expect(requests[0]!.body).toContain('name="visibility"');
    expect(requests[0]!.body).toContain('public');
    expect(JSON.parse(requests[1]!.body)).toEqual({ visibility: 'public' });
  });

  test('bub site publish & access print security warnings for risky external configs and document defaults in help', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-site-cli-warn-'));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    fs.writeFileSync(path.join(tmp, 'index.html'), '<h1>Form</h1>');

    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        const warnings = [
          { code: 'EXTERNAL_DEFAULT_READ', severity: 'high', targets: [] },
          { code: 'EXTERNAL_PUBLIC_FORM_READ', severity: 'high', targets: ['submissions'] },
        ];
        if (req.url === '/api/sites/publish') {
          res.end(
            JSON.stringify({
              site: {
                slug: 'warn-form',
                name: 'Warn Form',
                visibility: 'public',
                url: 'https://site.bubai.app/warn-form/',
                shareUrl: null,
                securityWarnings: warnings,
              },
              deployment: { version: 1, fileCount: 1, totalBytes: 13 },
            }),
          );
          return;
        }
        if (req.url === '/api/sites/warn-form' && req.method === 'PATCH') {
          res.end(
            JSON.stringify({
              site: {
                slug: 'warn-form',
                visibility: 'public',
                enabled: true,
                aclVersion: 2,
                url: 'https://site.bubai.app/warn-form/',
                shareUrl: null,
                securityWarnings: warnings,
              },
            }),
          );
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'Not found' }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

    const warns: string[] = [];
    const logs: string[] = [];
    const origWarn = console.warn;
    const origLog = console.log;
    console.warn = (...args: unknown[]) => warns.push(args.join(' '));
    console.log = (...args: unknown[]) => logs.push(args.join(' '));
    try {
      await runSiteCommand({
        sub: 'publish',
        rest: [tmp],
        flags: { slug: 'warn-form', visibility: 'public' },
        serverUrl: baseUrl,
        token: 'bot_test_token',
      });
      await runSiteCommand({
        sub: 'access',
        rest: [],
        flags: { slug: 'warn-form', visibility: 'public' },
        serverUrl: baseUrl,
        token: 'bot_test_token',
      });
      await runSiteCommand({
        sub: 'help',
        rest: [],
        flags: {},
        serverUrl: baseUrl,
      });
    } finally {
      console.warn = origWarn;
      console.log = origLog;
    }

    expect(warns.filter((line) => line.includes('SECURITY WARNING [HIGH]')).length).toBe(4);
    expect(warns.some((line) => line.includes('submissions'))).toBe(true);
    expect(logs.some((line) => line.includes('db.defaultRead defaults to false'))).toBe(true);
  });
});
