import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AUTH_DDL, createAuth } from '../../packages/auth/src';
import { openChatDatabase } from '../../packages/db/src';
import { resolveServerCommand } from '../helpers/spawn-server';

const secret = 'isolated-visible-receipts-test-secret';
const SERVER_CMD = resolveServerCommand();

async function seed(directory: string, baseURL: string) {
  const { prisma, close } = await openChatDatabase({
    dataDir: join(directory, '.data/pglite'), databaseUrl: '', beforeDdl: AUTH_DDL,
  });
  try {
    let otp = '';
    const auth = createAuth({ prisma, baseURL, secret, sendVerificationOTP: async message => { otp = message.otp; } });
    async function signIn(email: string) {
      await auth.api.sendVerificationOTP({ body: { email, type: 'sign-in' } });
      const login = await auth.api.signInEmailOTP({ body: { email, otp }, returnHeaders: true });
      const token = login.headers.get('set-auth-token');
      if (!token) throw new Error('Missing test session');
      return { id: login.response.user.id, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' } };
    }
    const reader = await signIn('reader@example.test');
    const peer = await signIn('peer@example.test');
    const revoked = await signIn('revoked@example.test');
    const workspace = await auth.api.createOrganization({ headers: reader.headers, body: { name: 'A', slug: 'a' } });
    const other = await auth.api.createOrganization({ headers: peer.headers, body: { name: 'B', slug: 'b' } });
    if (!workspace || !other) throw new Error('Could not seed workspaces');
    const memberships = await prisma.member.createManyAndReturn({
      data: [peer, revoked].map(user => ({
        id: crypto.randomUUID(), organizationId: workspace.id, userId: user.id, role: 'member', createdAt: new Date(),
      })),
    });
    for (const user of [reader, peer, revoked]) {
      await auth.api.setActiveOrganization({ headers: user.headers, body: { organizationId: workspace.id } });
    }
    // The session still identifies the old workspace after membership is revoked.
    await prisma.member.delete({ where: { id: memberships.find(m => m.userId === revoked.id)!.id } });

    const [room, sibling, foreign, dm] = await prisma.channel.createManyAndReturn({
      data: [
        { name: 'chat', organizationId: workspace.id }, { name: 'other-room', organizationId: workspace.id },
        { name: 'private-to-B', organizationId: other.id },
        { name: 'peer DM', kind: 'dm', dmKey: 'a:bot|u:' + peer.id, organizationId: workspace.id },
      ],
    });
    const epoch = Date.now() - 60_000;
    const rows = await prisma.message.createManyAndReturn({
      data: Array.from({ length: 100 }, (_, i) => ({
        channelId: room!.id, content: '@all ' + i, createdAt: new Date(epoch + i),
      })),
    });
    const [reply, unrelated] = await prisma.message.createManyAndReturn({
      data: [
        { channelId: room!.id, threadId: rows[0]!.id, content: '@all thread' },
        { channelId: sibling!.id, content: 'In another channel' },
      ],
    });
    const receipt = (row: typeof rows[number]) => ({ id: row.id, activityAt: row.createdAt.getTime() });
    return {
      reader, peer, revoked, dm: dm!.id, workspace: workspace.id, room: room!.id, sibling: sibling!.id, foreign: foreign!.id, first: rows[0]!.id,
      visible: rows.slice(-5).map(receipt), outside: [receipt(reply!), receipt(unrelated!)],
      stale: { id: rows[0]!.id, activityAt: epoch - 1 },
    };
  } finally {
    await close();
  }
}

test('visible HTTP receipts acknowledge only displayed versions for the current reader, channel and workspace', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'bubai-read-receipts-'));
  let server: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const socket = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
    const port = socket.port;
    socket.stop();
    const baseURL = 'http://127.0.0.1:' + port;
    const f = await seed(directory, baseURL);
    server = Bun.spawn([SERVER_CMD.command, ...SERVER_CMD.args], {
      cwd: directory, stdout: 'ignore', stderr: 'inherit',
      env: { ...process.env, PORT: String(port), DATABASE_URL: '', BOTMUX_DISABLED: 'true',
        BUBAI_AUTH_REQUIRED: 'true', BETTER_AUTH_URL: baseURL, BETTER_AUTH_SECRET: secret },
    });
    const deadline = Date.now() + 75_000;
    while (!(await fetch(baseURL + '/healthz').then(r => r.ok).catch(() => false))) {
      if (server.exitCode != null || Date.now() >= deadline) throw new Error('Receipt test server failed to start');
      await Bun.sleep(100);
    }
    const request = (path: string, body?: object, user = f.reader) => fetch(baseURL + path, {
      headers: user.headers, method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
    });
    async function json(path: string, body?: object, user = f.reader) {
      const response = await request(path, body, user);
      expect(response.status).toBe(200);
      return response.json();
    }
    const roomPath = '/api/channels/' + f.room;
    const startupPath = '/api/startup?channelId=';
    const fast = await request(startupPath + f.room + '&userId=' + f.peer.id);
    expect(fast.headers.get('cache-control')).toContain('no-store');
    expect(await fast.json()).toMatchObject({
      userId: f.reader.id, organizationId: f.workspace, channel: { id: f.room, name: 'chat' },
    });
    expect((await fetch(baseURL + startupPath + f.room)).status).toBe(401);
    for (const id of [f.foreign, f.dm, 'invalid', crypto.randomUUID()]) {
      expect((await json(startupPath + id + '&userId=' + f.peer.id)).channel).toBeNull();
    }
    expect((await json(startupPath + f.dm, undefined, f.peer)).channel.id).toBe(f.dm);
    expect((await request('/api/channels/' + f.dm + '/messages?userId=' + f.peer.id)).status).toBe(404);
    expect((await json(startupPath + f.room, undefined, f.revoked)).channel).toBeNull();
    expect((await request('/api/bootstrap', undefined, f.revoked)).status).toBe(403);
    expect((await request(roomPath + '/messages', undefined, f.revoked)).status).toBe(403);
    expect((await request('/api/messages/' + f.first, undefined, f.revoked)).status).toBe(403);
    const summaries = '/api/unread?channelId=' + f.room;
    const baseline = { unreadCount: 100, threadUnreadCount: 1, mentionCount: 101, firstUnreadMessageId: f.first };
    expect((await json(summaries)).channels[0]).toMatchObject(baseline);
    expect((await json(roomPath + '/messages?limit=50')).messages).toHaveLength(50);
    expect((await json(summaries)).channels[0]).toMatchObject(baseline);

    const receipt = { userId: f.peer.id, messages: [...f.visible, ...f.outside, f.stale, f.visible[0]] };
    for (let i = 0; i < 2; i++) {
      const result = await json(roomPath + '/read-visible', receipt);
      expect(result.acknowledgedIds.sort()).toEqual(f.visible.map(r => r.id).sort());
      expect(result).toMatchObject({ unreadCount: 95, mentionCount: 96, firstUnreadMessageId: f.first });
    }
    expect((await json(summaries, undefined, f.peer)).channels[0]).toMatchObject(baseline);
    for (const path of ['/api/bootstrap', '/api/unread']) {
      const data: { channels: Array<{ id: string; unreadCount: number }> } = await json(path);
      expect(data.channels.find(c => c.id === f.room)).toMatchObject({ ...baseline, unreadCount: 95, mentionCount: 96 });
      expect(data.channels.find(c => c.id === f.sibling)?.unreadCount).toBe(1);
      expect(data.channels.some(c => c.id === f.foreign)).toBe(false);
    }
    expect((await json('/api/unread?channelId=' + f.foreign)).channels).toEqual([]);
    expect((await request('/api/channels/' + f.foreign + '/read-visible', receipt)).status).toBe(403);
    expect((await json('/api/activity')).totalUnread).toBe(97);

    await json(roomPath + '/read', { includeThreads: false });
    expect((await json(summaries)).channels[0]).toMatchObject({ unreadCount: 0, threadUnreadCount: 1 });
    await json(roomPath + '/read', { includeThreads: true });
    expect((await json(summaries)).channels[0]).toMatchObject({ unreadCount: 0, threadUnreadCount: 0, mentionCount: 0 });

    await json(roomPath + '/hide', { hidden: true });
    expect((await json(startupPath + f.room)).channel).toBeNull();
    expect((await request(roomPath + '/messages')).status).toBe(404);
    expect((await request('/api/messages/' + f.first)).status).toBe(404);
    expect((await json(startupPath + f.room, undefined, f.peer)).channel.id).toBe(f.room);
  } finally {
    server?.kill();
    if (server) await server.exited;
    rmSync(directory, { recursive: true, force: true });
  }
}, 150_000);
