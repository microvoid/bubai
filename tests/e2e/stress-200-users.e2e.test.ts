import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { AUTH_DDL } from '../../packages/auth/src';
import { openChatDatabase, Prisma } from '../../packages/db/src';
import { freePort } from './local-services';
import { resolveServerCommand } from '../helpers/spawn-server';

const SERVER_CMD = resolveServerCommand();
const AUTH_SECRET = 'e2e-stress-200-users-secret-0123456789abcdef0123456789';

const USER_COUNT = 200;
const OTHER_ORG_USERS = 100;
const CHANNEL_COUNT = 12;
const HISTORY_ROOTS_PER_CHANNEL = 25; // 12 * 25 = 300 roots
const REPLIES_PER_ROOT = 4; // 300 * 4 = 1,200 replies -> 1,500 total historical messages
const WS_CONCURRENT_USERS = 50;
const HTTP_WAVE_CONCURRENCY = 40;

interface EndpointStats {
  latencies: number[];
  queries: number[];
  errors: number;
}

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx]!;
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
  throw new Error(`Stress server did not become ready at ${url}`);
}

describe('200-User Multi-Channel Stress Test E2E', () => {
  const port = freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  let tempDir = '';
  let serverProc: ChildProcess | null = null;
  let serverStderr = '';

  const users: Array<{ id: string; name: string; token: string }> = [];
  const channelIds: string[] = [];
  const sampleMessageIds: string[] = [];

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-stress-200-'));
    const dataDir = path.join(tempDir, '.data', 'pglite');
    const handle = await openChatDatabase({ dataDir, databaseUrl: '', beforeDdl: AUTH_DDL });

    const now = new Date();
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const mainOrgId = `org-stress-main-${randomUUID().slice(0, 8)}`;
    const otherOrgId = `org-stress-other-${randomUUID().slice(0, 8)}`;

    await handle.prisma.organization.createMany({
      data: [
        { id: mainOrgId, name: 'Stress Main Org', slug: 'stress-main', createdAt: now },
        { id: otherOrgId, name: 'Stress Other Org', slug: 'stress-other', createdAt: now },
      ],
    });

    // 1. Bulk insert 200 users in mainOrg + 100 noise users in otherOrg
    const userRows: Prisma.UserCreateManyInput[] = [];
    const memberRows: Prisma.MemberCreateManyInput[] = [];
    const sessionRows: Prisma.SessionCreateManyInput[] = [];

    for (let i = 0; i < USER_COUNT; i++) {
      const id = `stress-u-${String(i + 1).padStart(3, '0')}`;
      const name = `StressUser${i + 1}`;
      const rawToken = `stress-session-token-${String(i + 1).padStart(3, '0')}`;
      const signedToken = `${rawToken}.${createHmac('sha256', AUTH_SECRET).update(rawToken).digest('base64')}`;
      users.push({ id, name, token: signedToken });
      userRows.push({
        id,
        name,
        email: `${id}@stress.bubai.local`,
        emailVerified: true,
        kind: 'HUMAN',
        createdAt: now,
        updatedAt: now,
      });
      memberRows.push({
        id: `mem-${id}`,
        organizationId: mainOrgId,
        userId: id,
        role: i === 0 ? 'owner' : 'member',
        createdAt: now,
      });
      sessionRows.push({
        id: `sess-${id}`,
        token: rawToken,
        userId: id,
        expiresAt,
        activeOrganizationId: mainOrgId,
        createdAt: now,
        updatedAt: now,
      });
    }

    for (let i = 0; i < OTHER_ORG_USERS; i++) {
      const id = `other-u-${String(i + 1).padStart(3, '0')}`;
      userRows.push({
        id,
        name: `OtherUser${i + 1}`,
        email: `${id}@other.bubai.local`,
        emailVerified: true,
        kind: 'HUMAN',
        createdAt: now,
        updatedAt: now,
      });
      memberRows.push({
        id: `mem-${id}`,
        organizationId: otherOrgId,
        userId: id,
        role: 'member',
        createdAt: now,
      });
    }

    await handle.prisma.user.createMany({ data: userRows });
    await handle.prisma.member.createMany({ data: memberRows });
    await handle.prisma.session.createMany({ data: sessionRows });

    // 2. Bulk insert 12 channels (10 public + 2 private)
    const chRows: Prisma.ChannelCreateManyInput[] = [];
    for (let c = 0; c < CHANNEL_COUNT; c++) {
      const id = randomUUID();
      channelIds.push(id);
      chRows.push({
        id,
        name: c < 10 ? `stress-ch-${c}` : `stress-priv-${c}`,
        topic: `Stress channel #${c}`,
        visibility: c < 10 ? 'public' : 'private',
        kind: 'channel',
        organizationId: mainOrgId,
        createdByUserId: users[0]!.id,
        createdAt: now,
      });
    }
    await handle.prisma.channel.createMany({ data: chRows });

    // Add 50 members to each private channel
    const privMembers: Prisma.ChannelMemberCreateManyInput[] = [];
    for (const privId of channelIds.slice(10)) {
      for (let i = 0; i < 50; i++) {
        privMembers.push({ channelId: privId, userId: users[i]!.id });
      }
    }
    await handle.prisma.channelMember.createMany({ data: privMembers });

    // 3. Bulk insert 1,500 historical messages (300 roots + 1,200 replies with bulky cards & content)
    const msgBatch: Prisma.MessageCreateManyInput[] = [];
    const baseTs = Date.now() - 3_600_000;
    let seq = 0;
    const bulkySteps = Array.from({ length: 15 }, (_, s) => ({
      id: `s-${s}`,
      kind: 'shell' as const,
      label: `Run step ${s}`,
      status: 'done' as const,
      detail: 'D'.repeat(120),
    }));

    for (let c = 0; c < CHANNEL_COUNT; c++) {
      const chId = channelIds[c]!;
      for (let r = 0; r < HISTORY_ROOTS_PER_CHANNEL; r++) {
        const rootId = randomUUID();
        if (r === 0 && c < 10) sampleMessageIds.push(rootId);
        const sender = users[(c * HISTORY_ROOTS_PER_CHANNEL + r) % USER_COUNT]!;
        msgBatch.push({
          id: rootId,
          channelId: chId,
          senderUserId: sender.id,
          content: r % 10 === 0
            ? `Root #${r} in ch-${c} @all ` + 'R'.repeat(300)
            : `Root #${r} in ch-${c} ` + 'R'.repeat(300),
          createdAt: new Date(baseTs + seq++ * 1000),
        });
        for (let k = 0; k < REPLIES_PER_ROOT; k++) {
          const replySender = users[(r + k + 1) % USER_COUNT]!;
          msgBatch.push({
            id: randomUUID(),
            channelId: chId,
            threadId: rootId,
            senderUserId: k === 0 ? null : replySender.id,
            senderAgentId: k === 0 ? 'stress-bot' : null,
            content: `Reply ${k} on root #${r} ` + 'L'.repeat(800),
            card: k === 0
              ? {
                  title: 'StressBot',
                  status: 'completed',
                  summary: 'done',
                  progress: { activeLabel: 'done', toolCount: bulkySteps.length, steps: bulkySteps },
                }
              : Prisma.DbNull,
            adapterMeta: k === 0 ? { trace: 'T'.repeat(1000) } : Prisma.DbNull,
            createdAt: new Date(baseTs + seq++ * 1000),
          });
        }
      }
    }

    // Insert messages in chunks of 250
    for (let i = 0; i < msgBatch.length; i += 250) {
      await handle.prisma.message.createMany({ data: msgBatch.slice(i, i + 250) });
    }

    await handle.close();

    // 4. Boot real server against the seeded DB
    serverProc = spawn(SERVER_CMD.command, SERVER_CMD.args, {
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
        BUBAI_BOT_TOKEN: 'stress-bot-token',
        BUBAI_AUTH_REQUIRED: 'true',
        BUBAI_DB_METRICS: '1',
        BUBAI_API_RATE_LIMIT_MAX: '5000',
        BUBAI_AUTH_RATE_LIMIT_MAX: '500',
        BETTER_AUTH_URL: baseUrl,
        BETTER_AUTH_TRUSTED_ORIGINS: 'http://localhost:5173',
        BETTER_AUTH_SECRET: AUTH_SECRET,
        CLOUDFLARE_ACCOUNT_ID: '',
        CLOUDFLARE_EMAIL_API_TOKEN: '',
        EMAIL_FROM: '',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    serverProc.stderr?.on('data', (chunk) => {
      serverStderr += chunk.toString();
    });

    await waitForServerReady(baseUrl);
  });

  after(async () => {
    if (serverProc && serverProc.exitCode == null) {
      serverProc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
    }
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('survives 200 concurrent users reading, chatting over WS, and marking channels read across 12 busy channels', async () => {
    const stats = new Map<string, EndpointStats>();
    const record = (name: string, ms: number, queries: number, ok: boolean) => {
      let s = stats.get(name);
      if (!s) {
        s = { latencies: [], queries: [], errors: 0 };
        stats.set(name, s);
      }
      s.latencies.push(ms);
      s.queries.push(queries);
      if (!ok) s.errors += 1;
    };

    const timedApi = async (
      name: string,
      token: string,
      pathname: string,
      init: RequestInit = {},
    ) => {
      const headers = new Headers(init.headers);
      headers.set('Authorization', `Bearer ${token}`);
      headers.set('Accept-Encoding', 'gzip');
      headers.set('Origin', 'http://localhost:5173');
      const t0 = performance.now();
      const res = await fetch(`${baseUrl}${pathname}`, { ...init, headers });
      const buf = await res.arrayBuffer();
      const ms = performance.now() - t0;
      const q = Number(res.headers.get('x-bubai-db-queries') || 0);
      record(name, ms, q, res.ok);
      return { res, buf, ms, q };
    };

    // Verify gzip compression and org-scoping on a single user first
    const probeBoot = await timedApi('probe:bootstrap', users[0]!.token, '/api/bootstrap');
    assert.equal(probeBoot.res.status, 200, `bootstrap probe failed: ${serverStderr}`);
    assert.equal(probeBoot.res.headers.get('content-encoding'), 'gzip', 'Expected gzip compression on /api/bootstrap');
    const bootJson = JSON.parse(new TextDecoder().decode(probeBoot.buf)) as {
      participants: Array<{ id: string }>;
      channels: Array<{ id: string }>;
    };
    assert.equal(bootJson.participants.length, USER_COUNT, 'listParticipants must be strictly scoped to mainOrg (200 users, excluding 100 otherOrg users)');
    assert.equal(bootJson.channels.length, CHANNEL_COUNT);

    // Phase A: Connect 50 concurrent WebSocket users
    const sockets: WebSocket[] = [];
    let wsReceivedBroadcasts = 0;
    const wsConnectStart = performance.now();
    await Promise.all(
      users.slice(0, WS_CONCURRENT_USERS).map(
        (u) =>
          new Promise<void>((resolve, reject) => {
            const ws = new WebSocket(`${wsUrl}?token=${encodeURIComponent(u.token)}`);
            const timer = setTimeout(() => reject(new Error(`WS timeout for ${u.id}`)), 15_000);
            ws.onopen = () => {
              clearTimeout(timer);
              sockets.push(ws);
              resolve();
            };
            ws.onmessage = (evt) => {
              try {
                const parsed = JSON.parse(String(evt.data)) as { type?: string };
                if (parsed.type === 'message.created') wsReceivedBroadcasts += 1;
              } catch {
                // ignore
              }
            };
            ws.onerror = () => {
              clearTimeout(timer);
              reject(new Error(`WS error for ${u.id}`));
            };
          }),
      ),
    );
    const wsConnectMs = performance.now() - wsConnectStart;

    try {
      // Phase B: Fire 50 live WS messages across channels while 200 users hammer HTTP endpoints in parallel waves
      const stressStart = performance.now();

      for (let i = 0; i < sockets.length; i++) {
        const chId = channelIds[i % 10]!;
        sockets[i]!.send(
          JSON.stringify({
            type: 'message.send',
            payload: {
              channelId: chId,
              content: `Live stress message from ${users[i]!.name} in ch ${i % 10}`,
              clientMessageId: randomUUID(),
            },
          }),
        );
      }

      // Run 200 users in parallel waves of HTTP_WAVE_CONCURRENCY
      for (let waveStart = 0; waveStart < USER_COUNT; waveStart += HTTP_WAVE_CONCURRENCY) {
        const wave = users.slice(waveStart, waveStart + HTTP_WAVE_CONCURRENCY);
        await Promise.all(
          wave.map(async (u, offset) => {
            const idx = waveStart + offset;
            const chId = channelIds[idx % 10]!;
            await timedApi('GET /api/bootstrap', u.token, '/api/bootstrap');
            await timedApi('GET /api/channels/:id/messages', u.token, `/api/channels/${chId}/messages?limit=50`);
            if (idx % 4 === 0) {
              await timedApi('POST /api/channels/:id/read', u.token, `/api/channels/${chId}/read`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ includeThreads: false }),
              });
            } else if (idx % 4 === 1) {
              await timedApi('GET /api/unread', u.token, '/api/unread');
            } else if (idx % 4 === 2) {
              await timedApi('GET /api/activity', u.token, '/api/activity');
            } else {
              const targetMsg = sampleMessageIds[idx % sampleMessageIds.length]!;
              await timedApi('POST /api/messages/:id/reactions', u.token, `/api/messages/${targetMsg}/reactions`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ emoji: '⚡' }),
              });
            }
          }),
        );
      }

      // Allow WS fan-out deliveries to settle briefly
      const settleDeadline = Date.now() + 3000;
      while (Date.now() < settleDeadline && wsReceivedBroadcasts < sockets.length * 10) {
        await new Promise((r) => setTimeout(r, 50));
      }

      const totalStressMs = performance.now() - stressStart;
      let totalRequests = 0;
      let totalErrors = 0;

      console.info(`\n[200-User Stress Test Summary]`);
      console.info(`  Dataset: ${USER_COUNT} org users (+${OTHER_ORG_USERS} other-org), ${CHANNEL_COUNT} channels, ${CHANNEL_COUNT * HISTORY_ROOTS_PER_CHANNEL * (1 + REPLIES_PER_ROOT)} historical messages`);
      console.info(`  WS: ${sockets.length} concurrent connections opened in ${wsConnectMs.toFixed(0)}ms, ${wsReceivedBroadcasts} message.created broadcasts received`);
      for (const [endpoint, s] of stats) {
        if (endpoint.startsWith('probe:')) continue;
        totalRequests += s.latencies.length;
        totalErrors += s.errors;
        const avgQ = s.queries.reduce((a, b) => a + b, 0) / Math.max(1, s.queries.length);
        console.info(
          `  ${endpoint.padEnd(32)} n=${String(s.latencies.length).padStart(3)} err=${s.errors} ` +
          `p50=${percentile(s.latencies, 50).toFixed(0).padStart(4)}ms ` +
          `p95=${percentile(s.latencies, 95).toFixed(0).padStart(4)}ms ` +
          `max=${Math.max(...s.latencies).toFixed(0).padStart(4)}ms ` +
          `avgSQL=${avgQ.toFixed(1)}`,
        );
      }
      console.info(`  Total HTTP: ${totalRequests} requests in ${(totalStressMs / 1000).toFixed(2)}s (${(totalRequests / (totalStressMs / 1000)).toFixed(1)} req/s), errors=${totalErrors}`);

      assert.equal(totalErrors, 0, `Stress test encountered ${totalErrors} HTTP errors. stderr=${serverStderr.slice(-1000)}`);
      assert.ok(wsReceivedBroadcasts > 0, 'Expected WS clients to receive live message.created broadcasts');
    } finally {
      for (const ws of sockets) {
        try { ws.close(); } catch { /* ignore */ }
      }
    }
  });
});
