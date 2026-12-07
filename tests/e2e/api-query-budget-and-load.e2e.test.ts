import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { AUTH_DDL } from '../../packages/auth/src';
import { openChatDatabase, Prisma } from '../../packages/db/src';
import { registerTestUser } from './account-mailbox';
import { freePort } from './local-services';
import { resolveServerCommand } from '../helpers/spawn-server';

const SERVER_CMD = resolveServerCommand();
const BOT_TOKEN = 'e2e-budget-bot-token';
const AUTH_SECRET = 'e2e-query-budget-secret-0123456789abcdef0123456789';

class CookieJar {
  private cookies = new Map<string, string>();

  updateFrom(res: Response) {
    const raw = typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')!] : []);
    for (const entry of raw) {
      const pair = entry.split(';')[0]?.trim();
      if (!pair) continue;
      const eqIdx = pair.indexOf('=');
      if (eqIdx <= 0) continue;
      const name = pair.slice(0, eqIdx).trim();
      const value = pair.slice(eqIdx + 1).trim();
      if (!value || /max-age=0/i.test(entry)) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }

  header(): string {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }
}

async function waitForServerReady(url: string, timeoutMs = 75_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/healthz`);
      if (res.ok) return;
    } catch {
      // booting
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Isolated server did not become ready at ${url}`);
}

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx]!;
}

describe('API Query Budget, Load Benchmark & Index Verification E2E', () => {
  const port = freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let tempDir = '';
  let mailLogPath = '';
  let serverProc: ChildProcess | null = null;
  const jar = new CookieJar();

  let hotChannelId = '';
  let sampleRootId = '';
  let sampleMessageId = '';
  const extraChannelIds: string[] = [];

  async function apiFetch(pathname: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    if (jar.header()) headers.set('Cookie', jar.header());
    headers.set('Origin', 'http://localhost:5173');
    const res = await fetch(`${baseUrl}${pathname}`, { ...init, headers });
    jar.updateFrom(res);
    return res;
  }

  async function postBotMessage(body: Record<string, unknown>) {
    const res = await fetch(`${baseUrl}/api/bot/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${BOT_TOKEN}`,
      },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 201, `bot message failed: ${await res.clone().text()}`);
    return (await res.json()) as { message: { id: string } };
  }

  function readQueryCount(res: Response, label: string): number {
    const raw = res.headers.get('x-bubai-db-queries');
    assert.ok(raw !== null, `Missing X-Bubai-Db-Queries header on ${label}`);
    const count = Number(raw);
    assert.ok(Number.isFinite(count), `Invalid X-Bubai-Db-Queries="${raw}" on ${label}`);
    return count;
  }

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-budget-e2e-'));
    mailLogPath = path.join(tempDir, 'account-mail.log');
    serverProc = spawn('sh', ['-c', 'exec "$1" "$2" > "$3"', 'budget-server', SERVER_CMD.command, SERVER_CMD.args[0]!, mailLogPath], {
      cwd: tempDir,
      env: {
        ...process.env,
        NODE_ENV: 'test',
        PORT: String(port),
        BUBAI_BIND_HOST: '127.0.0.1',
        DATABASE_URL: '',
        UPLOAD_DIR: path.join(tempDir, 'uploads'),
        S3_BUCKET: '',
        BOTMUX_DISABLED: 'true',
        BUBAI_BOT_TOKEN: BOT_TOKEN,
        BUBAI_AUTH_REQUIRED: 'true',
        BUBAI_EMAIL_PASSWORD_ENABLED: 'true',
        BUBAI_DB_METRICS: '1',
        BETTER_AUTH_URL: baseUrl,
        BETTER_AUTH_TRUSTED_ORIGINS: 'http://localhost:5173',
        BETTER_AUTH_SECRET: AUTH_SECRET,
        CLOUDFLARE_ACCOUNT_ID: '',
        CLOUDFLARE_EMAIL_API_TOKEN: '',
        EMAIL_FROM: '',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });

    await waitForServerReady(baseUrl);

    const signUpRes = await registerTestUser(
      baseUrl,
      'budget-owner@example.com',
      'BudgetOwner',
      'budget-password-123456',
      () => fs.readFileSync(mailLogPath, 'utf8'),
    );
    assert.equal(signUpRes.status, 200);
    jar.updateFrom(signUpRes);

    const createOrgRes = await apiFetch('/api/auth/organization/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Budget Org', slug: 'budget-org' }),
    });
    assert.equal(createOrgRes.status, 200);
    const org = (await createOrgRes.json()) as { id: string };

    const setActiveRes = await apiFetch('/api/auth/organization/set-active', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ organizationId: org.id }),
    });
    assert.equal(setActiveRes.status, 200);

    // Seed 10 channels
    const hotRes = await apiFetch('/api/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'hot-opt', topic: 'High activity channel' }),
    });
    assert.equal(hotRes.status, 201);
    hotChannelId = ((await hotRes.json()) as { channel: { id: string } }).channel.id;

    for (let i = 0; i < 9; i++) {
      const chRes = await apiFetch('/api/channels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: `bench-ch-${i}` }),
      });
      assert.equal(chRes.status, 201);
      extraChannelIds.push(((await chRes.json()) as { channel: { id: string } }).channel.id);
    }

    // Seed 25 threads (25 roots + 50 bulky replies) in hotChannelId
    for (let i = 0; i < 25; i++) {
      const { message: root } = await postBotMessage({
        channelId: hotChannelId,
        botId: 'bot-bench',
        content: i === 0 ? 'Hello @BudgetOwner root 0' : `Root topic #${i}`,
      });
      if (i === 0) {
        sampleRootId = root.id;
        sampleMessageId = root.id;
      }
      await postBotMessage({
        channelId: hotChannelId,
        threadId: root.id,
        botId: 'bot-bench',
        content: `Reply A for #${i} ` + 'A'.repeat(1200),
        adapterMeta: { blob: 'X'.repeat(2000) },
      });
      await postBotMessage({
        channelId: hotChannelId,
        threadId: root.id,
        botId: 'bot-bench',
        content: `Reply B for #${i} ` + 'B'.repeat(1200),
        adapterMeta: { blob: 'Y'.repeat(2000) },
      });
    }

    // Seed a couple of messages in extra channels
    for (const chId of extraChannelIds.slice(0, 4)) {
      await postBotMessage({ channelId: chId, botId: 'bot-bench', content: 'Channel activity' });
    }

    // Warm cookie cache
    const warm = await apiFetch('/api/bootstrap');
    assert.equal(warm.status, 200);
  });

  after(async () => {
    if (serverProc && serverProc.exitCode == null) {
      serverProc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
    }
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('enforces per-request SQL query budgets across core endpoints (no N+1 or redundant lookups)', async () => {
    const report: Array<{ endpoint: string; queries: number; budget: number; ms: string }> = [];

    const check = async (
      endpoint: string,
      budget: number,
      pathname: string,
      init?: RequestInit,
      expectedStatus = 200,
    ) => {
      const res = await apiFetch(pathname, init);
      assert.equal(res.status, expectedStatus, `${endpoint} failed: ${await res.clone().text()}`);
      const queries = readQueryCount(res, endpoint);
      const ms = res.headers.get('x-bubai-duration-ms') || '?';
      report.push({ endpoint, queries, budget, ms });
      return { res, queries };
    };

    await check('GET /api/bootstrap (10+ channels)', 14, '/api/bootstrap');
    await check('GET /api/unread (10+ channels)', 6, '/api/unread');
    await check('GET /api/channels/:id/messages (25 threads)', 8, `/api/channels/${hotChannelId}/messages?limit=50`);
    await check('GET /api/channels/:id/threads/:rootId', 5, `/api/channels/${hotChannelId}/threads/${sampleRootId}`);
    await check('GET /api/activity', 9, '/api/activity');
    await check(
      'POST /api/channels/:id/read (25 unread threads, preserve)',
      6,
      `/api/channels/${hotChannelId}/read`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ includeThreads: false }) },
    );
    await check(
      'POST /api/channels/:id/read (25 threads, includeThreads=true)',
      6,
      `/api/channels/${hotChannelId}/read`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ includeThreads: true }) },
    );
    await check(
      'POST /api/channels/:id/members (invite agent)',
      5,
      `/api/channels/${hotChannelId}/members`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ agentId: 'bot-bench', autoReply: false }) },
    );
    await check(
      'POST /api/channels/:id/placement',
      2,
      `/api/channels/${hotChannelId}/placement`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ starred: true }) },
    );
    await check(
      'PATCH /api/channels/:id/settings',
      2,
      `/api/channels/${hotChannelId}/settings`,
      { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ topic: 'Updated topic' }) },
    );
    await check(
      'POST /api/messages/:id/reactions',
      4,
      `/api/messages/${sampleMessageId}/reactions`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ emoji: '🔥' }) },
    );
    await check(
      'GET /api/agents/:agentId/activity',
      2,
      '/api/agents/bot-bench/activity',
    );
    await check(
      'POST /api/agents/provision',
      12,
      '/api/agents/provision',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Bench Agent', externalId: 'bench-ext-1' }) },
      201,
    );

    console.info('\n[Query Budget Report]');
    for (const row of report) {
      const mark = row.queries <= row.budget ? 'OK' : 'OVER';
      console.info(`  [${mark}] ${row.endpoint}: ${row.queries} queries (budget <= ${row.budget}, ${row.ms}ms)`);
    }

    const violations = report.filter((r) => r.queries > r.budget);
    assert.equal(
      violations.length,
      0,
      `Query budget exceeded:\n${violations.map((v) => `  - ${v.endpoint}: ${v.queries} > ${v.budget}`).join('\n')}`,
    );
  });

  it('handles concurrent mixed API load with zero errors and bounded P95 latency', async () => {
    const tasks = [
      () => apiFetch('/api/bootstrap'),
      () => apiFetch('/api/unread'),
      () => apiFetch(`/api/channels/${hotChannelId}/messages?limit=50`),
      () => apiFetch(`/api/channels/${hotChannelId}/threads/${sampleRootId}`),
      () => apiFetch('/api/activity'),
      () => apiFetch(`/api/channels/${hotChannelId}/members`),
      () => apiFetch('/api/agents/bot-bench/activity'),
      () => apiFetch(`/api/channels/${hotChannelId}/messages?limit=50`),
      () => apiFetch('/api/bootstrap'),
      () => apiFetch(`/api/channels/${hotChannelId}/pins`),
      () => apiFetch('/api/unread'),
      () => apiFetch(`/api/channels/${hotChannelId}/threads/${sampleRootId}`),
    ];

    const timings: number[] = [];
    const results = await Promise.all(
      tasks.map(async (run) => {
        const t0 = performance.now();
        const res = await run();
        await res.arrayBuffer();
        timings.push(performance.now() - t0);
        return res.status;
      }),
    );

    assert.ok(results.every((status) => status === 200), `Unexpected statuses in load burst: ${results.join(',')}`);
    const p50 = percentile(timings, 50);
    const p95 = percentile(timings, 95);
    console.info(`[Load Burst] 12 concurrent requests: p50=${p50.toFixed(1)}ms p95=${p95.toFixed(1)}ms max=${Math.max(...timings).toFixed(1)}ms`);
    assert.ok(p95 < 1500, `P95 latency too high under 12x load: ${p95.toFixed(1)}ms`);
  });

  it('registers all expected performance indexes in PostgreSQL / PGlite', async () => {
    const idxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-idx-verify-'));
    const handle = await openChatDatabase({ dataDir: idxDir, databaseUrl: '', beforeDdl: AUTH_DDL });
    try {
      const rows = await handle.prisma.$queryRaw<Array<{ indexname: string }>>(
        Prisma.sql`SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`,
      );
      const names = new Set(rows.map((r) => r.indexname));
      const required = [
        'messages_channel_roots_created_idx',
        'messages_channel_thread_created_idx',
        'messages_sender_agent_created_idx',
        'channel_reads_user_idx',
        'thread_reads_user_channel_idx',
        'visible_root_reads_user_msg_idx',
      ];
      const missing = required.filter((idx) => !names.has(idx));
      assert.deepEqual(missing, [], `Missing required performance indexes: ${missing.join(', ')}`);
    } finally {
      await handle.close();
      fs.rmSync(idxDir, { recursive: true, force: true });
    }
  });
});
