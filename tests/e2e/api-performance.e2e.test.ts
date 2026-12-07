import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { registerTestUser } from './account-mailbox';
import { freePort } from './local-services';
import { resolveServerCommand } from '../helpers/spawn-server';

const SERVER_CMD = resolveServerCommand();
const BOT_TOKEN = 'e2e-perf-bot-token';
const AUTH_SECRET = 'e2e-api-perf-secret-0123456789abcdef0123456789';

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

  has(prefix: string): boolean {
    return [...this.cookies.keys()].some((k) => k.includes(prefix));
  }
}

async function waitForServerReady(url: string, timeoutMs = 75_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/healthz`);
      if (res.ok) return;
    } catch {
      // still booting
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Isolated server did not become ready at ${url}`);
}

describe('API Performance & Query Optimization E2E', () => {
  const port = freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  let tempDir = '';
  let mailLogPath = '';
  let serverProc: ChildProcess | null = null;
  let serverStderr = '';
  let orgId = '';
  let userToken = '';
  let userId = '';
  let userName = 'PerfOwner';
  const jar = new CookieJar();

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
    return (await res.json()) as { message: { id: string; channelId: string; threadId?: string } };
  }

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-api-perf-e2e-'));
    mailLogPath = path.join(tempDir, 'account-mail.log');
    serverProc = spawn('sh', ['-c', 'exec "$1" "$2" > "$3"', 'perf-server', SERVER_CMD.command, SERVER_CMD.args[0]!, mailLogPath], {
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

    const signUpRes = await registerTestUser(
      baseUrl,
      'perf-owner@example.com',
      userName,
      'perf-password-123456',
      () => fs.readFileSync(mailLogPath, 'utf8'),
    );
    assert.equal(signUpRes.status, 200, `sign-up failed: ${await signUpRes.clone().text()}`);
    jar.updateFrom(signUpRes);
    userToken = signUpRes.headers.get('set-auth-token') || '';
    const signUpData = (await signUpRes.json()) as { user: { id: string } };
    userId = signUpData.user.id;
    assert.ok(userToken, 'Expected bearer session token');

    const createOrgRes = await apiFetch('/api/auth/organization/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Perf Org', slug: 'perf-org' }),
    });
    assert.equal(createOrgRes.status, 200, `create org failed: ${await createOrgRes.clone().text()}`);
    const org = (await createOrgRes.json()) as { id: string };
    orgId = org.id;

    const setActiveRes = await apiFetch('/api/auth/organization/set-active', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ organizationId: orgId }),
    });
    assert.equal(setActiveRes.status, 200, `set-active failed: ${await setActiveRes.clone().text()}`);
  });

  after(async () => {
    if (serverProc && serverProc.exitCode == null) {
      serverProc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
    }
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('slims replyPreviews payload and computes SQL unread reply counts accurately', async () => {
    const createCh = await apiFetch('/api/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'perf-opt', topic: 'Reply preview slimming' }),
    });
    assert.equal(createCh.status, 201, `create channel failed: ${await createCh.clone().text()}`);
    const { channel } = (await createCh.json()) as { channel: { id: string } };

    // Post a root message from a bot with long content and adapterMeta
    const { message: root } = await postBotMessage({
      channelId: channel.id,
      botId: 'bot-perf',
      content: 'Root message with full content ' + 'R'.repeat(600),
      adapterMeta: { rootMeta: 'kept-on-root' },
    });

    // Post 3 long thread replies with bulky adapterMeta
    const replyIds: string[] = [];
    for (let i = 0; i < 3; i++) {
      const { message: reply } = await postBotMessage({
        channelId: channel.id,
        threadId: root.id,
        botId: 'bot-perf',
        content: `Reply #${i} ` + 'L'.repeat(2000),
        adapterMeta: { hugeBlob: 'M'.repeat(4000) },
      });
      replyIds.push(reply.id);
    }

    const res = await apiFetch(`/api/channels/${channel.id}/messages?limit=50`);
    assert.equal(res.status, 200, `get messages failed: ${await res.clone().text()}`);
    const data = (await res.json()) as {
      messages: Array<{
        id: string;
        content: string;
        adapterMeta?: { rootMeta?: string };
        replyCount: number;
        unreadReplyCount?: number;
        firstUnreadReplyId?: string;
        replyPreviews?: Array<{
          id: string;
          content: string;
          adapterMeta?: unknown;
        }>;
      }>;
    };

    const rootRow = data.messages.find((m) => m.id === root.id);
    assert.ok(rootRow, 'Expected root message in timeline');
    // Root retains full content and adapterMeta
    assert.ok(rootRow.content.length > 600, 'Root message content must not be truncated');
    assert.equal(rootRow.adapterMeta?.rootMeta, 'kept-on-root', 'Root adapterMeta must be preserved');

    // Thread unread aggregation pushed to SQL
    assert.equal(rootRow.replyCount, 3);
    assert.equal(rootRow.unreadReplyCount, 3);
    assert.equal(rootRow.firstUnreadReplyId, replyIds[0]);

    // Reply previews are slimmed down
    assert.equal(rootRow.replyPreviews?.length, 3);
    for (const preview of rootRow.replyPreviews!) {
      assert.ok(preview.content.length <= 281, `Preview content should be truncated, got ${preview.content.length}`);
      assert.ok(preview.content.endsWith('…'), 'Truncated preview content should end with ellipsis');
      assert.equal(preview.adapterMeta, undefined, 'Preview should omit adapterMeta');
    }

    // Mark the thread read and verify SQL unread count drops to 0
    const markThreadRes = await apiFetch(`/api/channels/${channel.id}/threads/${root.id}/read`, {
      method: 'POST',
    });
    assert.equal(markThreadRes.status, 200);

    const afterReadRes = await apiFetch(`/api/channels/${channel.id}/messages?limit=50`);
    assert.equal(afterReadRes.status, 200);
    const afterRead = (await afterReadRes.json()) as { messages: Array<{ id: string; unreadReplyCount?: number }> };
    const updatedRoot = afterRead.messages.find((m) => m.id === root.id);
    assert.equal(updatedRoot?.unreadReplyCount, undefined, 'Thread unread count should clear after marking thread read');
  });

  it('batches unread counts accurately across many channels in /api/bootstrap', async () => {
    const channelIds: string[] = [];
    for (let i = 0; i < 8; i++) {
      const res = await apiFetch('/api/channels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: `batch-ch-${i}` }),
      });
      assert.equal(res.status, 201);
      const { channel } = (await res.json()) as { channel: { id: string } };
      channelIds.push(channel.id);
    }

    // Channel 0: 2 unread roots (one mentioning @PerfOwner) + 1 unread thread reply
    const { message: ch0Root1 } = await postBotMessage({
      channelId: channelIds[0],
      botId: 'bot-perf',
      content: `Hello @${userName} check this`,
    });
    await postBotMessage({
      channelId: channelIds[0],
      botId: 'bot-perf',
      content: 'Second root',
    });
    await postBotMessage({
      channelId: channelIds[0],
      threadId: ch0Root1.id,
      botId: 'bot-perf',
      content: 'Thread reply 1',
    });

    // Channel 1: 1 unread root, then marked read
    await postBotMessage({
      channelId: channelIds[1],
      botId: 'bot-perf',
      content: 'Already read message',
    });
    const markRes = await apiFetch(`/api/channels/${channelIds[1]}/read`, { method: 'POST' });
    assert.equal(markRes.status, 200);

    const t0 = performance.now();
    const bootRes = await apiFetch('/api/bootstrap');
    const elapsedMs = performance.now() - t0;
    assert.equal(bootRes.status, 200, `bootstrap failed: ${await bootRes.clone().text()}`);
    assert.ok(elapsedMs < 3000, `bootstrap took too long: ${elapsedMs.toFixed(1)}ms`);

    const boot = (await bootRes.json()) as {
      channels: Array<{
        id: string;
        unreadCount: number;
        firstUnreadMessageId?: string;
        threadUnreadCount?: number;
        mentionCount?: number;
        lastMessageAt: number | null;
      }>;
    };

    const ch0 = boot.channels.find((c) => c.id === channelIds[0]);
    const ch1 = boot.channels.find((c) => c.id === channelIds[1]);
    const ch2 = boot.channels.find((c) => c.id === channelIds[2]);
    assert.ok(ch0 && ch1 && ch2);

    assert.equal(ch0.unreadCount, 2);
    assert.equal(ch0.firstUnreadMessageId, ch0Root1.id);
    assert.equal(ch0.threadUnreadCount, 1);
    assert.equal(ch0.mentionCount, 1);
    assert.ok(typeof ch0.lastMessageAt === 'number');

    assert.equal(ch1.unreadCount, 0);
    assert.equal(ch1.threadUnreadCount, 0);
    assert.equal(ch2.unreadCount, 0);
    assert.equal(ch2.lastMessageAt, null);

    // /api/unread shares the same batched unread aggregation path
    const unreadRes = await apiFetch('/api/unread');
    assert.equal(unreadRes.status, 200);
    const unreadData = (await unreadRes.json()) as {
      channels: Array<{ id: string; unreadCount: number; threadUnreadCount: number; mentionCount: number; firstUnreadMessageId?: string }>;
    };
    const unreadCh0 = unreadData.channels.find((c) => c.id === channelIds[0]);
    const unreadCh1 = unreadData.channels.find((c) => c.id === channelIds[1]);
    assert.equal(unreadCh0?.unreadCount, 2);
    assert.equal(unreadCh0?.firstUnreadMessageId, ch0Root1.id);
    assert.equal(unreadCh0?.threadUnreadCount, 1);
    assert.equal(unreadCh0?.mentionCount, 1);
    assert.equal(unreadCh1?.unreadCount, 0);
  });

  it('invites and updates channel agent members quickly with async WS broadcast', async () => {
    const createCh = await apiFetch('/api/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'perf-members' }),
    });
    assert.equal(createCh.status, 201);
    const { channel } = (await createCh.json()) as { channel: { id: string } };

    // Connect a WS client to confirm async broadcast still fires
    const ws = new WebSocket(`${wsUrl}?token=${encodeURIComponent(userToken)}`);
    const memberEvents: Array<{ channelId: string; members: Array<{ agentId: string | null; autoReply: boolean }> }> = [];
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WS open timeout')), 5000);
      ws.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error('WS error'));
      };
    });
    ws.onmessage = (evt) => {
      try {
        const msg = JSON.parse(String(evt.data)) as { type: string; payload: any };
        if (msg.type === 'channel.members.updated' && msg.payload?.channelId === channel.id) {
          memberEvents.push(msg.payload);
        }
      } catch {
        // ignore
      }
    };

    try {
      // 1. Invite agent
      const addRes = await apiFetch(`/api/channels/${channel.id}/members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: 'agent-gemini-4', autoReply: false }),
      });
      assert.equal(addRes.status, 200, `invite agent failed: ${await addRes.clone().text()}`);
      const added = (await addRes.json()) as { member: { agentId: string; autoReply: boolean } };
      assert.equal(added.member.agentId, 'agent-gemini-4');
      assert.equal(added.member.autoReply, false);

      // 2. Upsert same agent to enable autoReply
      const upsertRes = await apiFetch(`/api/channels/${channel.id}/members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: 'agent-gemini-4', autoReply: true }),
      });
      assert.equal(upsertRes.status, 200);
      const upserted = (await upsertRes.json()) as { member: { agentId: string; autoReply: boolean } };
      assert.equal(upserted.member.autoReply, true);

      // 3. Verify GET /members reflects the single upserted row
      const listRes = await apiFetch(`/api/channels/${channel.id}/members`);
      assert.equal(listRes.status, 200);
      const roster = (await listRes.json()) as { members: Array<{ agentId: string | null; autoReply: boolean }> };
      const agentRows = roster.members.filter((m) => m.agentId === 'agent-gemini-4');
      assert.equal(agentRows.length, 1);
      assert.equal(agentRows[0].autoReply, true);

      // 4. Verify async WS broadcast arrived
      const deadline = Date.now() + 3000;
      while (
        Date.now() < deadline &&
        !memberEvents.some((e) => e.members.some((m) => m.agentId === 'agent-gemini-4' && m.autoReply))
      ) {
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.ok(
        memberEvents.some((e) => e.members.some((m) => m.agentId === 'agent-gemini-4' && m.autoReply)),
        'Expected async channel.members.updated WS broadcast',
      );

      // 5. Remove agent
      const delRes = await apiFetch(`/api/channels/${channel.id}/members`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: 'agent-gemini-4' }),
      });
      assert.equal(delRes.status, 200);
    } finally {
      ws.close();
    }
  });

  it('uses Better Auth session cookieCache across API requests and invalidates on sign-out', async () => {
    // Verify cookieCache session_data cookie was issued and works on repeated API requests
    const res1 = await apiFetch('/api/bootstrap');
    assert.equal(res1.status, 200);
    const res2 = await apiFetch('/api/bootstrap');
    assert.equal(res2.status, 200);
    assert.ok(jar.has('session_token'), 'Expected session_token cookie in jar');

    // Sign out must invalidate the cached session immediately
    const signOutRes = await apiFetch('/api/auth/sign-out', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(signOutRes.status, 200, `sign-out failed: ${await signOutRes.clone().text()}`);

    const afterSignOut = await apiFetch('/api/bootstrap');
    assert.equal(afterSignOut.status, 401, `Expected 401 after sign-out, stderr=${serverStderr}`);
  });
});
