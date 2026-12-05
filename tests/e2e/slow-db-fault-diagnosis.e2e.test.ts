import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { AUTH_DDL } from '../../packages/auth/src';
import { openChatDatabase, type Prisma } from '../../packages/db/src';
import { freePort } from './local-services';
import { resolveServerCommand } from '../helpers/spawn-server';

const SERVER_CMD = resolveServerCommand();
const AUTH_SECRET = 'e2e-slow-db-fault-secret-0123456789abcdef0123456789';
const READ_DELAY_MS = 60;
const WRITE_DELAY_MS = 100;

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
  throw new Error(`Slow-DB server did not become ready at ${url}`);
}

describe('Slow Read (60ms) + Slow Write (100ms) DB Fault-Injection Diagnosis E2E', () => {
  const port = freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let tempDir = '';
  let serverProc: ChildProcess | null = null;
  let signedToken = '';
  let cookieHeader = '';
  let hotChannelId = '';
  let sampleRootId = '';

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-slow-db-'));
    const dataDir = path.join(tempDir, '.data', 'pglite');
    const handle = await openChatDatabase({ dataDir, databaseUrl: '', beforeDdl: AUTH_DDL });

    const now = new Date();
    const orgId = `org-slow-${randomUUID().slice(0, 8)}`;
    const userId = 'slow-owner-1';
    const rawToken = 'slow-db-session-token-1';
    signedToken = `${rawToken}.${createHmac('sha256', AUTH_SECRET).update(rawToken).digest('base64')}`;

    await handle.prisma.organization.create({
      data: {
        id: orgId,
        name: 'Slow DB Org',
        slug: 'slow-db-org',
        createdAt: now,
      },
    });
    await handle.prisma.user.create({
      data: {
        id: userId,
        name: 'SlowOwner',
        email: 'slow@bubai.local',
        emailVerified: true,
        kind: 'HUMAN',
        createdAt: now,
        updatedAt: now,
      },
    });
    await handle.prisma.member.create({
      data: {
        id: 'mem-slow-1',
        organizationId: orgId,
        userId,
        role: 'owner',
        createdAt: now,
      },
    });
    await handle.prisma.session.create({
      data: {
        id: 'sess-slow-1',
        token: rawToken,
        userId,
        expiresAt: new Date(Date.now() + 86_400_000),
        activeOrganizationId: orgId,
        createdAt: now,
        updatedAt: now,
      },
    });

    // Seed 10 channels + 20 threads (60 messages) in hot channel
    const chRows: Prisma.ChannelCreateManyInput[] = [];
    for (let i = 0; i < 10; i++) {
      const id = randomUUID();
      if (i === 0) hotChannelId = id;
      chRows.push({
        id,
        name: `slow-ch-${i}`,
        topic: `Channel ${i}`,
        visibility: 'public',
        kind: 'channel',
        organizationId: orgId,
        createdByUserId: userId,
        createdAt: now,
      });
    }
    await handle.prisma.channel.createMany({ data: chRows });

    const msgRows: Prisma.MessageCreateManyInput[] = [];
    const baseTs = Date.now() - 600_000;
    let seq = 0;
    for (let i = 0; i < 20; i++) {
      const rootId = randomUUID();
      if (i === 0) sampleRootId = rootId;
      msgRows.push({
        id: rootId,
        channelId: hotChannelId,
        senderAgentId: 'bot-slow',
        content: i === 0 ? 'Hello @SlowOwner root 0' : `Root #${i}`,
        createdAt: new Date(baseTs + seq++ * 1000),
      });
      for (let k = 0; k < 2; k++) {
        msgRows.push({
          id: randomUUID(),
          channelId: hotChannelId,
          threadId: rootId,
          senderAgentId: 'bot-slow',
          content: `Reply ${k} for #${i}`,
          createdAt: new Date(baseTs + seq++ * 1000),
        });
      }
    }
    await handle.prisma.message.createMany({ data: msgRows });
    await handle.close();

    serverProc = spawn(SERVER_CMD.command, SERVER_CMD.args, {
      cwd: tempDir,
      env: {
        ...process.env,
        PORT: String(port),
        BUBAI_BIND_HOST: '127.0.0.1',
        DATABASE_URL: '',
        UPLOAD_DIR: path.join(tempDir, 'uploads'),
        S3_BUCKET: '',
        BOTMUX_DISABLED: 'true',
        BUBAI_BOT_TOKEN: 'slow-bot-token',
        BUBAI_AUTH_REQUIRED: 'true',
        BUBAI_DB_METRICS: '1',
        BUBAI_DB_FAULT_READ_MS: String(READ_DELAY_MS),
        BUBAI_DB_FAULT_WRITE_MS: String(WRITE_DELAY_MS),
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

    // Warm cookie cache via /api/auth/get-session using signed session_token cookie
    const warmRes = await fetch(`${baseUrl}/api/auth/get-session`, {
      headers: {
        Cookie: `better-auth.session_token=${encodeURIComponent(signedToken)}`,
        Origin: 'http://localhost:5173',
      },
    });
    assert.equal(warmRes.status, 200);
    const setCookies = typeof warmRes.headers.getSetCookie === 'function' ? warmRes.headers.getSetCookie() : [];
    const pairs = new Map<string, string>([['better-auth.session_token', encodeURIComponent(signedToken)]]);
    for (const sc of setCookies) {
      const pair = sc.split(';')[0]?.trim();
      if (!pair) continue;
      const eq = pair.indexOf('=');
      if (eq > 0) pairs.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
    cookieHeader = [...pairs.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  });

  after(async () => {
    if (serverProc && serverProc.exitCode == null) {
      serverProc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
    }
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('measures serial DB waterfall depth under simulated slow reads (60ms) and slow writes (100ms)', async () => {
    const run = async (label: string, pathname: string, init: RequestInit = {}, expectedStatus = 200) => {
      const headers = new Headers(init.headers);
      headers.set('Cookie', cookieHeader);
      headers.set('Origin', 'http://localhost:5173');
      const t0 = performance.now();
      const res = await fetch(`${baseUrl}${pathname}`, { ...init, headers });
      await res.arrayBuffer();
      const ms = performance.now() - t0;
      const q = Number(res.headers.get('x-bubai-db-queries') || 0);
      assert.equal(res.status, expectedStatus, `${label} failed with ${res.status}`);
      const serialWaves = ms / READ_DELAY_MS;
      console.info(
        `  ${label.padEnd(44)} ${ms.toFixed(0).padStart(5)}ms | sql=${String(q).padStart(2)} | ~${serialWaves.toFixed(1)} serial RTTs`,
      );
      return { ms, q, serialWaves };
    };

    console.info(`\n[Slow-DB Waterfall Report: read=${READ_DELAY_MS}ms, write=${WRITE_DELAY_MS}ms]`);
    const results = {
      bootstrap: await run('GET /api/bootstrap (10 ch)', '/api/bootstrap'),
      unread: await run('GET /api/unread (10 ch)', '/api/unread'),
      messages: await run('GET /api/channels/:id/messages (20 thr)', `/api/channels/${hotChannelId}/messages?limit=50`),
      thread: await run('GET /api/channels/:id/threads/:rootId', `/api/channels/${hotChannelId}/threads/${sampleRootId}`),
      activity: await run('GET /api/activity', '/api/activity'),
      readPreserve: await run('POST /api/channels/:id/read (preserve)', `/api/channels/${hotChannelId}/read`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ includeThreads: false }),
      }),
      readAll: await run('POST /api/channels/:id/read (all)', `/api/channels/${hotChannelId}/read`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ includeThreads: true }),
      }),
      invite: await run('POST /api/channels/:id/members (invite)', `/api/channels/${hotChannelId}/members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: 'bot-slow', autoReply: false }),
      }),
      placement: await run('POST /api/channels/:id/placement', `/api/channels/${hotChannelId}/placement`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ starred: true }),
      }),
      settings: await run('PATCH /api/channels/:id/settings', `/api/channels/${hotChannelId}/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ topic: 'Slow DB topic' }),
      }),
      reaction: await run('POST /api/messages/:id/reactions', `/api/messages/${sampleRootId}/reactions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ emoji: '🐢' }),
      }),
    };

    // Guardrail: every endpoint stays under 400ms even under 60ms read / 100ms write DB
    for (const [name, r] of Object.entries(results)) {
      assert.ok(r.ms < 400, `Endpoint ${name} exceeded slow-DB waterfall threshold: ${r.ms.toFixed(0)}ms`);
    }
  });
});
