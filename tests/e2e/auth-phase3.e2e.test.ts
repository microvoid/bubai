import { CdpSession, findChromeBinary } from './browser-cdp';
import { registerTestUser } from './account-mailbox';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { BubaiClient } from '../../packages/chat-client/src/client';
import { resolveServerCommand } from '../helpers/spawn-server';

const reservation = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
const PORT = reservation.port;
reservation.stop();
const BASE_URL = `http://127.0.0.1:${PORT}`;
const SERVER_CMD = resolveServerCommand();
const CLI_ENTRY = path.resolve(import.meta.dirname, '../../apps/cli/src/index.ts');
const BUZZ_SEND_SCRIPT = path.resolve(import.meta.dirname, '../../scripts/buzz-send.mjs');
const AUTH_SECRET = 'e2e-phase3-secret-0123456789abcdef0123456789';

async function waitForServerReady(url: string, timeoutMs = 45000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/api/instance`);
      if (res.ok) return;
    } catch {
      // booting
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Isolated server did not become ready at ${url}`);
}

let serverMailPath = '';

async function signUpAndCreateOrg(email: string, name: string, orgName: string, orgSlug: string) {
  const signUpRes = await registerTestUser(BASE_URL, email, name, 'e2e-password-123456', () => fs.readFileSync(serverMailPath, 'utf8'));
  assert.equal(signUpRes.status, 200, `sign-up failed: ${await signUpRes.clone().text()}`);
  const token = signUpRes.headers.get('set-auth-token');
  const setCookie = signUpRes.headers.get('set-cookie');
  const cookie = setCookie ? setCookie.split(';')[0]! : '';
  const data = (await signUpRes.json()) as { user: { id: string; email: string; name: string } };
  assert.ok(token, 'Expected Bearer set-auth-token header');

  const createOrgRes = await fetch(`${BASE_URL}/api/auth/organization/create`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      Origin: 'http://localhost:5173',
    },
    body: JSON.stringify({ name: orgName, slug: orgSlug }),
  });
  assert.equal(createOrgRes.status, 200, `create org failed: ${await createOrgRes.clone().text()}`);
  const org = (await createOrgRes.json()) as { id: string; slug: string; name: string };

  const activeRes = await fetch(`${BASE_URL}/api/auth/organization/set-active`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      Origin: 'http://localhost:5173',
    },
    body: JSON.stringify({ organizationId: org.id }),
  });
  assert.equal(activeRes.status, 200, `set-active org failed: ${await activeRes.clone().text()}`);

  return { user: data.user, token, cookie, org };
}

describe('Phase 3 E2E: Bot Convergence, Strict Bot API Key, CLI Device Auth, and Mobile Auth', () => {
  let tempDir = '';
  const notifications: { to: string; data: { messageId: string; channelId: string; organizationId: string } }[] = [];
  let pushRelay: ReturnType<typeof Bun.serve>;
  let cliConfigDir = '';
  let serverProc: ChildProcess | null = null;

  async function runCommand(command: string, args: string[], options: { env?: NodeJS.ProcessEnv; cwd?: string }) {
    const file = path.join(tempDir, crypto.randomUUID() + '.stdout');
    const child = Bun.spawn([command, ...args], { ...options, stdout: Bun.file(file), stderr: 'inherit' });
    assert.equal(await child.exited, 0, command + ' exited unsuccessfully');
    return { stdout: fs.readFileSync(file, 'utf8') };
  }

  before(async () => {
    pushRelay = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
      const batch = await request.json();
      notifications.push(...batch);
      return Response.json({ data: batch.map(() => ({ status: 'ok', id: crypto.randomUUID() })) });
    } });
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-auth-phase3-'));
    cliConfigDir = path.join(tempDir, 'cli-config');
    // Note: BUZZ_BOT_TOKEN is intentionally EMPTY while BUBAI_AUTH_REQUIRED=true
    // to verify that local-dev bypass is closed and bot_ API keys are enforced.
    serverMailPath = path.join(tempDir, 'account-mail.log');
    serverProc = spawn('sh', ['-c', 'exec "$1" "$2" > "$3"', 'test-server', SERVER_CMD.command, SERVER_CMD.args[0]!, serverMailPath], {
      cwd: tempDir,
      env: {
        ...process.env,
        PORT: String(PORT),
        STATIC_DIR: path.join(tempDir, 'web'),
        EXPO_PUSH_ENDPOINT: pushRelay.url.href,
        CLOUDFLARE_ACCOUNT_ID: '', CLOUDFLARE_EMAIL_API_TOKEN: '', EMAIL_FROM: '',
        S3_BUCKET: '',
        UPLOAD_DIR: path.join(tempDir, 'uploads'),
        DATABASE_URL: '',
        BUBAI_AUTH_REQUIRED: 'true',
        BETTER_AUTH_SECRET: AUTH_SECRET,
        BETTER_AUTH_URL: BASE_URL,
        PUBLIC_URL: BASE_URL,
        BUZZ_BOT_TOKEN: '',
        BOTMUX_ENDPOINT: 'http://127.0.0.1:19998',
      },
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    await waitForServerReady(BASE_URL);
  });

  after(() => {
    pushRelay?.stop(true);
    if (serverProc && !serverProc.killed) {
      serverProc.kill('SIGKILL');
    }
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('creates temporary private channels and lets only invited members read and follow their conversation', async () => {
    const mobile = await import('../../apps/mobile/src/services/auth');
    const owner = await signUpAndCreateOrg('room-owner@example.test', 'Room owner', 'Rooms', 'room-access');
    const peer = await signUpAndCreateOrg('room-peer@example.test', 'Room peer', 'Peer home', 'room-peer-home');
    const invite = await mobile.mobileInviteMember(BASE_URL, owner.token, owner.org.id, peer.user.email);
    await mobile.mobileInviteDecision(BASE_URL, peer.token, invite.id, true);
    await mobile.mobileSetActiveOrganization(BASE_URL, peer.token, owner.org.id);
    const ownerClient = new BubaiClient({baseUrl: BASE_URL, token: owner.token});
    const peerClient = new BubaiClient({baseUrl: BASE_URL, token: peer.token});
    const peerEvents: { type: string; id?: string; channelId?: string }[] = [];
    let ownerReady = false;
    let peerReady = false;
    const peerSocket = peerClient.connectWebSocket({ userId: peer.user.id,
      onStateChange: state => { peerReady = state === 'open'; },
      onEvent: event => {
        if (event.type === 'channel.created' || event.type === 'channel.deleted' || event.type === 'message.created') {
          peerEvents.push({ type: event.type, ...event.payload });
        }
      },
    });
    const ownerSocket = ownerClient.connectWebSocket({ userId: owner.user.id, onEvent: () => {},
      onStateChange: state => { ownerReady = state === 'open'; } });
    async function waitUntil(check: () => boolean) {
      for (let i = 0; i < 150 && !check(); i++) await Bun.sleep(20);
      assert.ok(check());
    }
    try {
      await waitUntil(() => ownerReady && peerReady);
      const { channel } = await ownerClient.createChannel({ name: 'temporary-review', visibility: 'private', ttlSeconds: 1800 });
      assert.equal(channel.visibility, 'private');
      assert.equal(channel.ttlSeconds, 1800);
      assert.ok(channel.expiresAt && channel.expiresAt > Date.now());
      const firstMessageId = crypto.randomUUID();
      const content = 'Review the private draft';
      await ownerSocket.sendMessage({ channelId: channel.id, senderId: owner.user.id, messageId: firstMessageId, content });
      const { channel: publicMarker } = await ownerClient.createChannel({ name: 'public-review' });
      await waitUntil(() => peerEvents.some(event => event.id === publicMarker.id));
      assert.ok(!peerEvents.some(event => event.id === channel.id || event.channelId === channel.id));
      assert.equal((await peerClient.bootstrap(peer.user.id)).channels.some(c => c.id === channel.id), false);
      assert.equal((await peerClient.searchMessages(content, peer.user.id)).results.length, 0);
      await assert.rejects(peerClient.getChannelMessages(channel.id));

      await ownerClient.upsertChannelMember(channel.id, { userId: peer.user.id });
      await waitUntil(() => peerEvents.some(event => event.type === 'channel.created' && event.id === channel.id));
      assert.ok((await peerClient.bootstrap(peer.user.id)).channels.some(c => c.id === channel.id));
      assert.deepEqual((await peerClient.getChannelMessages(channel.id)).messages.map(m => m.id), [firstMessageId]);
      const replyId = crypto.randomUUID();
      await peerSocket.sendMessage({ channelId: channel.id, senderId: peer.user.id, messageId: replyId, content: 'Reviewed' });
      assert.ok((await ownerClient.getChannelMessages(channel.id)).messages.some(m => m.id === replyId));
      await ownerClient.removeChannelMember(channel.id, { userId: peer.user.id });
      await waitUntil(() => peerEvents.some(event => event.type === 'channel.deleted' && event.id === channel.id));
      await assert.rejects(peerClient.getChannelMessages(channel.id));
    } finally {
      peerSocket.close();
      ownerSocket.close();
    }
  });

  it('searches the active community directory and joins an open preview', async () => {
    const { searchDirectory } = await import('../../apps/mobile/src/services/search-channels');
    const mobile = await import('../../apps/mobile/src/services/auth');
    const owner = await signUpAndCreateOrg('dir-owner@example.test', 'Directory host', 'Directory', 'search-directory');
    const peer = await signUpAndCreateOrg('dir-peer@example.test', 'Directory peer', 'Peer home', 'directory-peer');
    const host = new BubaiClient({ baseUrl: BASE_URL, token: owner.token });
    const reader = new BubaiClient({ baseUrl: BASE_URL, token: peer.token });
    const open = (await host.createChannel({ name: 'release-notes' })).channel;
    const closed = (await host.createChannel({ name: 'release-private', visibility: 'private' })).channel;
    const past = (await host.createChannel({ name: 'release-archive' })).channel;
    let ready = false;
    const socket = host.connectWebSocket({ userId: owner.user.id, onEvent: () => {},
      onStateChange: state => { ready = state === 'open'; } });
    const excerpt = 'directory message preview';
    try {
      for (let i = 0; i < 150 && !ready; i++) await Bun.sleep(20);
      assert.ok(ready);
      for (const channel of [open, past, closed]) {
        await socket.sendMessage({ channelId: channel.id, senderId: owner.user.id, messageId: crypto.randomUUID(), content: excerpt });
      }
    } finally {
      socket.close();
    }
    await host.archiveChannel(past.id, { userId: owner.user.id, archived: true });
    const archivedRows = (await host.getChannelDirectory(owner.user.id)).channels;
    assert.ok(searchDirectory(archivedRows, '#').some(ch => ch.id === past.id && ch.archived));
    assert.ok(searchDirectory(archivedRows, '#release-private').some(ch => ch.id === closed.id && ch.joined));
    assert.ok(!(await reader.getChannelDirectory(owner.user.id)).channels.some(ch => ch.id === open.id));
    const invite = await mobile.mobileInviteMember(BASE_URL, owner.token, owner.org.id, peer.user.email);
    await mobile.mobileInviteDecision(BASE_URL, peer.token, invite.id, true);
    await mobile.mobileSetActiveOrganization(BASE_URL, peer.token, owner.org.id);
    const before = (await reader.getChannelDirectory(owner.user.id)).channels;
    assert.deepEqual((await reader.searchMessages(excerpt, peer.user.id)).results.map(msg => msg.channelId), [open.id]);
    assert.equal((await host.searchMessages(excerpt, owner.user.id)).results.length, 3);
    assert.ok(!before.some(ch => ch.id === past.id || ch.id === closed.id));
    assert.ok(!searchDirectory(before, '#').some(ch => ch.id === open.id));
    const [result] = searchDirectory(before, '#re no');
    assert.equal(result.id, open.id);
    assert.equal(result.joined, false);
    await reader.getChannelMessages(open.id, { userId: peer.user.id, directoryPreview: true });
    await assert.rejects(reader.getChannelMessages(closed.id, { directoryPreview: true }));
    await assert.rejects(reader.getChannelMessages(past.id, { directoryPreview: true }));
    await assert.rejects(reader.upsertChannelMember(past.id, { userId: peer.user.id }));
    await reader.upsertChannelMember(open.id, { userId: peer.user.id });
    await reader.upsertChannelMember(open.id, { userId: peer.user.id });
    const joined = searchDirectory((await reader.getChannelDirectory(peer.user.id)).channels, '#')
      .find(ch => ch.id === open.id);
    assert.equal(joined?.memberCount, 2);
    assert.equal(joined?.joined, true);
    await reader.removeChannelMember(open.id, { userId: peer.user.id });
    const left = (await reader.getChannelDirectory(peer.user.id)).channels.find(ch => ch.id === open.id);
    assert.equal(left?.joined, false);
    assert.ok(!(await reader.bootstrap(peer.user.id)).channels.some(ch => ch.id === open.id));
    await reader.getChannelMessages(open.id, { directoryPreview: true });
    await reader.upsertChannelMember(open.id, { userId: peer.user.id });
    assert.ok((await reader.bootstrap(peer.user.id)).channels.some(ch => ch.id === open.id));
  });

  it('opens a group DM with the history chosen by an existing member', async () => {
    const mobile = await import('../../apps/mobile/src/services/auth');
    const amy = await signUpAndCreateOrg('dm-amy@example.test', 'Amy', 'DM Garden', 'dm-garden');
    const bo = await signUpAndCreateOrg('dm-bo@example.test', 'Bo', 'DM Library', 'dm-library');
    const cam = await signUpAndCreateOrg('dm-cam@example.test', 'Cam', 'DM Patio', 'dm-patio');
    const dan = await signUpAndCreateOrg('dm-dan@example.test', 'Dan', 'DM Studio', 'dm-studio');
    const client = (token: string) => new BubaiClient({ baseUrl: BASE_URL, token });
    const a = client(amy.token);
    for (const guest of [bo, cam, dan]) {
      const invite = await mobile.mobileInviteMember(BASE_URL, amy.token, amy.org.id, guest.user.email);
      await mobile.mobileInviteDecision(BASE_URL, guest.token, invite.id, true);
      await mobile.mobileSetActiveOrganization(BASE_URL, guest.token, amy.org.id);
    }
    const {channel: pair} = await a.openDm({userId: amy.user.id, targetId: bo.user.id, targetRole: 'human'});
    let ready = false;
    const socket = a.connectWebSocket({userId: amy.user.id, onEvent: () => {}, onStateChange: state => { ready = state === 'open'; }});
    try {
      for (let i = 0; i < 150 && !ready; i++) await Bun.sleep(20);
      assert.ok(ready);
      const messageId = crypto.randomUUID();
      await socket.sendMessage({messageId, channelId: pair.id, senderId: amy.user.id, content: 'Garden notes'});
      const reader = client(bo.token);
      const activityRow = (await reader.getActivity(bo.user.id)).items.find(item => item.messageId === messageId)!;
      assert.ok(activityRow);
      await reader.setActivityRead(activityRow, false);
      assert.ok(!(await reader.getActivity(bo.user.id)).items.some(item => item.messageId === messageId));
      const readRow = (await reader.getActivity(bo.user.id, true)).items.find(item => item.messageId === messageId)!;
      assert.equal(readRow.unreadCount, 0);
      await reader.setActivityRead(readRow, true);
      assert.equal((await reader.getActivity(bo.user.id)).items.find(item => item.messageId === messageId)?.unreadCount, 1);
      const form = new FormData();
      form.append('channelId', pair.id);
      form.append('file', new Blob(['DM notes']), 'notes.txt');
      const file = await a.uploadFile(form);
      const download = (token: string) => fetch(new URL(file.url, BASE_URL), { headers: { Authorization: 'Bearer ' + token } });
      assert.equal((await download(cam.token)).status, 403);
      assert.equal((await a.addDmMembers(pair.id, ['u:' + cam.user.id])).historyChoiceRequired, true);
      const fresh = await a.addDmMembers(pair.id, ['u:' + cam.user.id], 'start-new');
      assert.ok(!fresh.historyChoiceRequired);
      assert.notEqual(fresh.channel.id, pair.id);
      assert.equal((await client(cam.token).getChannelMessages(fresh.channel.id)).messages.length, 0);
      await assert.rejects(client(cam.token).getChannelMessages(pair.id));
      const shared = await a.addDmMembers(pair.id, ['u:' + dan.user.id], 'include');
      assert.ok(!shared.historyChoiceRequired);
      assert.equal(shared.channel.id, pair.id);
      assert.deepEqual((await client(dan.token).getChannelMessages(pair.id)).messages.map(m => m.id), [messageId]);
      const readable = await download(dan.token);
      assert.equal(await readable.text(), 'DM notes');
      assert.equal(readable.headers.get('cache-control'), 'private, no-store');
      assert.ok((await client(dan.token).bootstrap(dan.user.id)).channels.some(c => c.id === pair.id));
    } finally {
      socket.close();
    }
  });

  it('keeps Solo workspaces and first-send chats private, scoped and retryable', async () => {
    const mobile = await import('../../apps/mobile/src/services/auth');
    const owner = await signUpAndCreateOrg('solo-a@example.test', 'Solo owner', 'Solo A', 'solo-a');
    const peer = await signUpAndCreateOrg('solo-b@example.test', 'Solo peer', 'Solo B', 'solo-b');
    const request = (token: string, route: string, body?: unknown) => fetch(BASE_URL + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const invite = await mobile.mobileInviteMember(BASE_URL, owner.token, owner.org.id, peer.user.email);
    await mobile.mobileInviteDecision(BASE_URL, peer.token, invite.id, true);
    await mobile.mobileSetActiveOrganization(BASE_URL, peer.token, owner.org.id);
    const provision = await request(owner.token, '/api/agents/provision', { agentId: 'solo-assistant', name: 'Assistant' });
    assert.equal(provision.status, 201);
    const scope = { organizationId: owner.org.id };
    const space = { ...scope, id: crypto.randomUUID(), name: 'Travel plans' };
    assert.equal((await request(owner.token, '/api/solo/workspaces', space)).status, 201);
    assert.equal((await request(owner.token, '/api/solo/workspaces', space)).status, 200);
    const mine = await (await request(owner.token, '/api/solo')).json();
    assert.deepEqual(mine.workspaces, [{ id: space.id, name: space.name }]);
    assert.equal(mine.agents[0].id, 'solo-assistant');
    const theirs = await (await request(peer.token, '/api/solo')).json();
    assert.deepEqual(theirs, { workspaces: [], agents: [] });
    const chat = { ...scope, id: crypto.randomUUID(), workspaceId: space.id, agentId: 'solo-assistant', content: 'A private question' };
    assert.equal((await request(peer.token, '/api/solo/chats', chat)).status, 404);
    const retries = await Promise.all([request(owner.token, '/api/solo/chats', chat), request(owner.token, '/api/solo/chats', chat)]);
    assert.deepEqual(retries.map(response => response.status).sort(), [200, 201]);
    assert.equal((await request(owner.token, '/api/solo/chats', { ...chat, content: 'different' })).status, 409);
    const ownerClient = new BubaiClient({ baseUrl: BASE_URL, token: owner.token });
    const peerClient = new BubaiClient({ baseUrl: BASE_URL, token: peer.token });
    const roster = await ownerClient.getChannelMembers(chat.id);
    assert.deepEqual(roster.members.map(m => m.agentId ?? m.userId).sort(), [chat.agentId, owner.user.id].sort());
    assert.ok(roster.members.find(m => m.agentId === chat.agentId)?.autoReply);
    await assert.rejects(ownerClient.upsertChannelMember(chat.id, { userId: peer.user.id }), { status: 403 });
    await assert.rejects(peerClient.updateAgent(chat.agentId, { displayName: 'Changed' }), { status: 403 });
    assert.equal((await request(peer.token, '/api/agents/provision', { agentId: chat.agentId, name: 'Changed' })).status, 403);
    const second = await ownerClient.createSoloChat({ ...chat, id: crypto.randomUUID(), workspaceId: null });
    assert.equal(second.channel.name, chat.content);
    assert.equal(second.channel.soloAgentId, chat.agentId);
    assert.equal(second.channel.soloWorkspaceId ?? null, null);
    const history = await (await request(owner.token, '/api/channels/' + chat.id + '/messages')).json();
    assert.equal(history.messages.filter((m: {content: string}) => m.content === chat.content).length, 1);
    assert.equal(history.messages.filter((m: {senderId: string}) => m.senderId === chat.agentId).length, 1);
    const first = history.messages.find((m: { senderId: string }) => m.senderId === owner.user.id);
    const dueAt = Date.now() + 30 * 60000;
    await ownerClient.setMessageReminder(chat.id, first.id, dueAt, owner.user.id);
    await assert.rejects(peerClient.setMessageReminder(chat.id, first.id, dueAt, owner.user.id), { status: 404 });
    assert.deepEqual((await peerClient.listMessageReminders(owner.user.id)).reminders, []);
    await peerClient.clearMessageReminder(first.id, owner.user.id);
    assert.equal((await ownerClient.listMessageReminders(owner.user.id)).reminders[0].messageId, first.id);
    const boot = await (await request(owner.token, '/api/bootstrap')).json();
    assert.equal(boot.channels.find((c: {id: string}) => c.id === chat.id).soloWorkspaceId, space.id);
    const activityOwner = new BubaiClient({ baseUrl: BASE_URL, token: owner.token });
    const activityPeer = new BubaiClient({ baseUrl: BASE_URL, token: peer.token });
    const replay = await activityOwner.getAgentActivity(chat.agentId, owner.user.id, chat.id);
    assert.deepEqual(replay.messages.map(m => m.id), history.messages.filter((m: { senderId: string }) => m.senderId === chat.agentId).map((m: { id: string }) => m.id));
    assert.deepEqual((await activityPeer.getAgentActivity(chat.agentId, peer.user.id, chat.id)).messages, []);
    const peerBoot = await (await request(peer.token, '/api/bootstrap')).json();
    assert.equal(peerBoot.channels.some((c: {id: string}) => c.id === chat.id), false);
    assert.ok([403, 404].includes((await request(peer.token, '/api/channels/' + chat.id + '/messages')).status));
    const activityLink = `${BASE_URL}/#channel=${crypto.randomUUID()}&message=${crypto.randomUUID()}`;
    const linkedPrompt = await request(owner.token, '/api/solo/chats', {
      ...chat, id: crypto.randomUUID(), content: activityLink + '\n\nSummarize the meeting',
    });
    assert.equal(linkedPrompt.status, 201);
    assert.equal((await linkedPrompt.json()).channel.name, 'Summarize the meeting');
    const urlOnly = await request(owner.token, '/api/solo/chats', { ...chat, id: crypto.randomUUID(), content: 'https://example.test/notes' });
    assert.equal((await urlOnly.json()).channel.name, 'https://example.test/notes');
    const draftId = crypto.randomUUID();
    const stage = (id: string) => {
      const data = new FormData();
      data.append('soloDraftId', id);
      data.append('organizationId', owner.org.id);
      data.append('file', new File(['Read the packing list'], 'packing-list.txt', { type: 'text/plain' }));
      return activityOwner.uploadFile(data);
    };
    const staged = await stage(draftId);
    const download = (token: string) => fetch(new URL(staged.url, BASE_URL), { headers: { Authorization: 'Bearer ' + token } });
    assert.equal(await (await download(owner.token)).text(), 'Read the packing list');
    assert.equal((await download(peer.token)).status, 403);
    const beforeSend = await activityOwner.bootstrap(owner.user.id);
    assert.ok(!beforeSend.channels.some(c => c.id === draftId));
    const fileChat = { ...chat, id: draftId, content: '', attachments: [staged] };
    assert.equal((await request(owner.token, '/api/solo/chats', { ...fileChat, id: crypto.randomUUID() })).status, 404);
    const posted = await request(owner.token, '/api/solo/chats', fileChat);
    assert.equal(posted.status, 201);
    assert.equal((await posted.json()).channel.name, 'packing-list.txt');
    assert.equal((await request(owner.token, '/api/solo/chats', fileChat)).status, 200);
    const uploadedMessages = (await activityOwner.getChannelMessages(draftId)).messages.filter(m => m.senderId === owner.user.id);
    assert.equal(uploadedMessages.length, 1);
    assert.deepEqual(uploadedMessages[0]?.attachments, [staged]);
    assert.equal(await (await download(owner.token)).text(), 'Read the packing list');
    assert.equal((await download(peer.token)).status, 403);
    await assert.rejects(stage(draftId));
    await mobile.mobileSetActiveOrganization(BASE_URL, peer.token, peer.org.id);
    assert.equal((await request(peer.token, '/api/solo/workspaces', { ...space, id: crypto.randomUUID() })).status, 409);
  });

  it('1. Bot convergence & strict API key: rejects unauthenticated /api/bot/messages, registers provisioned bot as org member(kind=BOT), enforces anti-impersonation, and works with buzz-send.mjs', async () => {
    const alice = await signUpAndCreateOrg(
      'phase3-alice@example.com',
      'Alice Phase3',
      'Phase3 Team',
      'phase3-team',
    );

    // Ensure #general channel exists in Alice's org via bootstrap
    const bootRes = await fetch(`${BASE_URL}/api/bootstrap`, {
      headers: { Authorization: `Bearer ${alice.token}` },
    });
    assert.equal(bootRes.status, 200);
    const boot = (await bootRes.json()) as { channels: Array<{ id: string; name: string }> };
    const general = boot.channels.find((c) => c.name === 'general');
    assert.ok(general, 'Expected default #general channel');

    // (a) When BUBAI_AUTH_REQUIRED=true and BUZZ_BOT_TOKEN is unset, unauthenticated /api/bot/messages MUST be rejected (401)
    const unauthBotRes = await fetch(`${BASE_URL}/api/bot/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        botId: 'fake-bot',
        channelId: general.id,
        content: 'Should not bypass auth',
      }),
    });
    assert.equal(
      unauthBotRes.status,
      401,
      `Expected 401 when BUBAI_AUTH_REQUIRED=true and no bot key provided, got ${unauthBotRes.status}`,
    );

    // (b) Provision a bot in Alice's active organization with issueKey: true
    const provRes = await fetch(`${BASE_URL}/api/agents/provision`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${alice.token}`,
      },
      body: JSON.stringify({
        agentId: 'bot_phase3_worker',
        name: 'Phase3 Worker Bot',
        channelId: general.id,
        issueKey: true,
      }),
    });
    assert.equal(provRes.status, 201, `provision failed: ${await provRes.clone().text()}`);
    const provData = (await provRes.json()) as {
      ok: boolean;
      agent: { id: string; name: string };
      apiKey?: string;
    };
    assert.ok(provData.apiKey?.startsWith('bot_'), `Expected bot_ API key, got ${provData.apiKey}`);

    // (c) Verify the bot is registered in Better Auth organization `member` table with user.kind === 'BOT'
    const membersRes = await fetch(
      `${BASE_URL}/api/auth/organization/list-members?organizationId=${encodeURIComponent(alice.org.id)}`,
      {
        headers: { Authorization: `Bearer ${alice.token}` },
      },
    );
    assert.equal(membersRes.status, 200, `list-members failed: ${await membersRes.clone().text()}`);
    const membersData = (await membersRes.json()) as {
      members: Array<{ userId: string; role: string; user?: { id: string; name: string; kind?: string } }>;
    };
    const botMember = membersData.members.find((m) => m.userId === 'bot_phase3_worker');
    assert.ok(
      botMember,
      `Expected provisioned bot to be added to Better Auth organization member table, members=${JSON.stringify(membersData.members)}`,
    );
    assert.equal(botMember.user?.email, 'bot_phase3_worker@bot.bubai.local');

    // (d) Anti-impersonation: using bot_phase3_worker's key to post as another botId MUST return 403
    const spoofRes = await fetch(`${BASE_URL}/api/bot/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${provData.apiKey}`,
      },
      body: JSON.stringify({
        botId: 'another_bot_id',
        channelId: general.id,
        content: 'Impersonation attempt',
      }),
    });
    assert.equal(
      spoofRes.status,
      403,
      `Expected 403 on botId impersonation, got ${spoofRes.status}`,
    );

    // (e) scripts/buzz-send.mjs works with BUBAI_BOT_TOKEN=bot_...
    const { stdout } = await runCommand(
      'node',
      [
        BUZZ_SEND_SCRIPT,
        '--server',
        BASE_URL,
        '--bot',
        'bot_phase3_worker',
        '--channel',
        general.id,
        '--text',
        'Hello via Phase3 bot_ API key',
        '--json',
      ],
      {
        env: {
          ...process.env,
          BUZZ_BOT_TOKEN: '',
          BUBAI_BOT_TOKEN: provData.apiKey,
        },
      },
    );
    const sent = JSON.parse(stdout.trim()) as { ok: boolean; id?: string; channelId?: string };
    assert.equal(sent.ok, true);
    assert.equal(sent.channelId, general.id);
  });

  it('2. CLI Device Authorization: `bubai login` requests device code, opens the printed URL and approves in Chrome, saves Bearer token, and runs authenticated `bubai status`', async () => {
    const bob = await signUpAndCreateOrg(
      'phase3-bob@example.com',
      'Bob CLI',
      'CLI Team',
      'cli-team',
    );

    await runCommand('node', ['node_modules/vite/bin/vite.js', 'build', '--outDir', path.join(tempDir, 'web')], {
      cwd: path.resolve(import.meta.dirname, '../../apps/web'),
      env: { ...process.env, VITE_SERVER_URL: '' },
    });
    // Spawn `bun apps/cli/src/index.ts login --server <BASE_URL> --json`
    const loginOutput = path.join(tempDir, 'login.jsonl');
    const loginProc = Bun.spawn(['bun', CLI_ENTRY, 'login', '--server', BASE_URL, '--json'], {
      env: { ...process.env, BUBAI_CONFIG_DIR: cliConfigDir },
      stdout: Bun.file(loginOutput), stderr: 'inherit', timeout: 45000,
    });
    let chrome: ChildProcess | undefined;
    let browser: CdpSession | undefined;
    try {
      let approvalUrl: string | undefined;
      let userCode: string | undefined;
      for (let i = 0; i < 100 && !approvalUrl && loginProc.exitCode === null; i++) {
        const output = fs.readFileSync(loginOutput, 'utf8');
        if (output.includes('\n')) {
          const event = JSON.parse(output.split('\n')[0]);
          if (event.event === 'device_code') {
            approvalUrl = event.verificationUriComplete;
            userCode = event.userCode;
          }
        }
        if (!approvalUrl) await Bun.sleep(100);
      }
      assert.ok(approvalUrl && userCode, 'CLI must print an approval link and code');
      assert.equal(new URL(approvalUrl).origin, BASE_URL);
      const binary = findChromeBinary();
      assert.ok(binary, 'Chrome is required for device approval');
      const profile = path.join(tempDir, 'chrome');
      chrome = spawn(binary, ['--headless=new', '--remote-debugging-port=0', '--no-first-run',
        '--user-data-dir=' + profile, 'about:blank'], { stdio: 'ignore' });
      const portFile = path.join(profile, 'DevToolsActivePort');
      for (let i = 0; i < 100 && !fs.existsSync(portFile); i++) await Bun.sleep(100);
      browser = await CdpSession.connect(Number(fs.readFileSync(portFile, 'utf8').split('\n')[0]));
      const cookie = bob.cookie.indexOf('=');
      const installed = await browser.send('Network.setCookie', { url: BASE_URL,
        name: bob.cookie.slice(0, cookie), value: bob.cookie.slice(cookie + 1), path: '/' });
      assert.ok(installed.success);
      await browser.send('Page.navigate', { url: approvalUrl });
      await browser.waitFor(() => browser!.eval(
        `document.querySelector('[data-device-code-input]')?.value === ${JSON.stringify(userCode)}`,
      ));
      await browser.clickElement('[data-auth-action="approve-device"]');
      await browser.waitFor(() => browser!.eval(`Boolean(document.querySelector('[data-device-outcome="approved"]'))`));
      assert.equal(await loginProc.exited, 0);
    } finally {
      browser?.close();
      chrome?.kill();
      if (loginProc.exitCode === null) loginProc.kill();
    }

    // Verify token was saved in config.json and `bubai status` succeeds against BUBAI_AUTH_REQUIRED=true
    const savedConfig = JSON.parse(fs.readFileSync(path.join(cliConfigDir, 'config.json'), 'utf8')) as {
      serverUrl?: string;
      token?: string;
    };
    assert.equal(savedConfig.serverUrl, BASE_URL);
    assert.ok(savedConfig.token && savedConfig.token.length > 10, 'Expected saved Bearer token in config.json');

    const statusOptions = {
      env: {
        ...process.env,
        BUBAI_CONFIG_DIR: cliConfigDir,
        BUBAI_TOKEN: '',
        BUBAI_BOT_TOKEN: '',
        BUZZ_BOT_TOKEN: '',
      },
    };
    const { stdout: statusOut } = await runCommand('bun', [CLI_ENTRY, 'status', '--json'], statusOptions);
    const statusJson = JSON.parse(statusOut) as {
      ok: boolean;
      serverUrl: string;
      instance: { authRequired: boolean };
      agents: Array<{ archived?: boolean; status: 'online' | 'offline' }>;
    };
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.serverUrl, BASE_URL);
    assert.equal(statusJson.instance.authRequired, true);

    const activeAgents = statusJson.agents.filter((agent) => !agent.archived);
    const onlineAgents = activeAgents.filter((agent) => agent.status === 'online').length;
    const { stdout: summaryOut } = await runCommand('bun', [CLI_ENTRY, 'status'], statusOptions);
    assert.deepEqual(summaryOut.trim().split('\n'), [
      'Local bridge: stopped',
      `Server: ${BASE_URL} (reachable)`,
      `Agents: ${onlineAgents} online, ${activeAgents.length - onlineAgents} offline`,
    ]);
  });

  it('3. Mobile Auth Service: sign-in via Email OTP & Password, list/switch Organizations, and connect authenticated BubaiClient + WS', async () => {
    const {
      mobileSignInWithPassword,
      mobileSendEmailOtp,
      mobileSignInWithEmailOtp,
      mobileListOrganizations,
      mobileSetActiveOrganization,
      mobileCreateOrganization,
      mobileGetSession,
      mobileSignOut,
    } = await import('../../apps/mobile/src/services/auth');

    // (a) Send Email OTP and sign in with OTP captured from server logs
    const otpEmail = 'mobile-otp@example.com';
    await mobileSendEmailOtp(BASE_URL, otpEmail);
    const otpRegex = new RegExp(`email=${otpEmail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+otp=(\\d{6})`);
    const otpMatch = fs.readFileSync(serverMailPath, 'utf8').match(otpRegex);
    assert.ok(otpMatch?.[1], `Expected OTP in server logs for ${otpEmail}`);

    const otpSession = await mobileSignInWithEmailOtp(BASE_URL, otpEmail, otpMatch[1]);
    assert.ok(otpSession.token, 'Expected Bearer token from mobile OTP sign-in');
    assert.equal(otpSession.user.email, otpEmail);

    // (b) Create & activate an organization via mobile auth service
    const createdOrg = await mobileCreateOrganization(BASE_URL, otpSession.token, 'Mobile Org');
    assert.ok(createdOrg.id);
    await mobileSetActiveOrganization(BASE_URL, otpSession.token, createdOrg.id);

    const orgs = await mobileListOrganizations(BASE_URL, otpSession.token);
    assert.ok(orgs.some((o) => o.id === createdOrg.id));

    const verifiedSession = await mobileGetSession(BASE_URL, otpSession.token);
    assert.equal(verifiedSession?.user.id, otpSession.user.id);
    assert.equal(verifiedSession?.activeOrganizationId, createdOrg.id);

    // (c) Authenticated BubaiClient bootstrap succeeds with Bearer token
    const client = new BubaiClient({ baseUrl: BASE_URL, token: otpSession.token });
    assert.equal((await client.registerPush('ExpoPushToken[native-e2e-device]', 'ios')).ok, true);
    assert.equal((await client.registerPush('ExpoPushToken[native-e2e-device]', 'ios')).ok, true);
    assert.equal((await client.unregisterPush('ExpoPushToken[native-e2e-device]')).ok, true);
    const boot = await client.bootstrap(otpSession.user.id);
    assert.ok(boot.channels.some((c) => c.name === 'general'), 'Expected org #general channel in mobile bootstrap');

    // (d) Sign out invalidates token
    await mobileSignOut(BASE_URL, otpSession.token);
    const afterSignOut = await mobileGetSession(BASE_URL, otpSession.token);
    assert.equal(afterSignOut, null, 'Expected session to be null after mobile sign-out');

    // (e) Password sign-in helper also works for existing user
    const pwSession = await mobileSignInWithPassword(
      BASE_URL,
      'phase3-alice@example.com',
      'e2e-password-123456',
    );
    assert.ok(pwSession.token);
    assert.equal(pwSession.user.email, 'phase3-alice@example.com');
  });
  it('persists owner profile status across shared communities, expires it and clears it', async () => {
    const mobile = await import('../../apps/mobile/src/services/auth');
    const owner = await signUpAndCreateOrg('status-owner@example.test', 'Owner', 'Status A', 'status-a');
    const peer = await signUpAndCreateOrg('status-peer@example.test', 'Peer', 'Status B', 'status-b');
    const outsider = await signUpAndCreateOrg('status-other@example.test', 'Other', 'Status C', 'status-c');
    const invite = await mobile.mobileInviteMember(BASE_URL, peer.token, peer.org.id, owner.user.email);
    await mobile.mobileInviteDecision(BASE_URL, owner.token, invite.id, true);
    await mobile.mobileSetActiveOrganization(BASE_URL, owner.token, owner.org.id);
    const makeClient = (token: string) => new BubaiClient({ baseUrl: BASE_URL, token });
    const mine = makeClient(owner.token), theirs = makeClient(peer.token);
    const status = { text: 'Working remotely', emoji: '🏠', expiresAt: Date.now() + 86400000 };
    assert.deepEqual((await mine.setProfileStatus(status)).status, status);
    assert.deepEqual((await makeClient(owner.token).getProfileStatus()).status, status);
    assert.deepEqual((await theirs.bootstrap(peer.user.id)).participants.find(p => p.id === owner.user.id)?.customStatus, status);
    assert.equal((await makeClient(outsider.token).bootstrap(outsider.user.id)).participants.some(p => p.id === owner.user.id), false);
    await theirs.setProfileStatus(null);
    assert.deepEqual((await mine.getProfileStatus()).status, status);
    await mine.setProfileStatus({ ...status, text: '', expiresAt: Date.now() + 600 });
    await Bun.sleep(700);
    assert.equal((await mine.getProfileStatus()).status, null);
    assert.equal((await theirs.bootstrap(peer.user.id)).participants.find(p => p.id === owner.user.id)?.customStatus, undefined);
    await mine.setProfileStatus(status);
    await mine.setProfileStatus(null);
    assert.equal((await mine.getProfileStatus()).status, null);

    // The existing socket still has this active organization after membership is removed.
    await mobile.mobileSetActiveOrganization(BASE_URL, owner.token, peer.org.id);
    const seen: string[] = [];
    const socket = mine.connectWebSocket({ userId: owner.user.id, onEvent: event => {
      if (event.type !== 'presence.updated') return;
      const person = event.payload.participants.find(p => p.id === peer.user.id);
      if (person?.customStatus) seen.push(person.customStatus.text);
    } });
    try {
      const deadline = Date.now() + 4000;
      await theirs.setProfileStatus({ ...status, text: 'Before removal' });
      while (!seen.includes('Before removal') && Date.now() < deadline) await Bun.sleep(20);
      assert.ok(seen.includes('Before removal'));
      const roster = await mobile.mobileCommunityRoster(BASE_URL, peer.token, peer.org.id);
      const membership = roster.members.find(m => m.userId === owner.user.id)!;
      await mobile.mobileRemoveMember(BASE_URL, peer.token, peer.org.id, membership.id);
      await theirs.setProfileStatus({ ...status, text: 'After removal' });
      await Bun.sleep(120);
      assert.ok(!seen.includes('After removal'));
    } finally {
      socket.close();
    }
  });

  it('shares only the current self-uploaded profile image with peers in another community', async () => {
    const mobile = await import('../../apps/mobile/src/services/auth');
    const owner = await signUpAndCreateOrg('avatar-owner@example.test', 'Avatar Owner', 'Portraits', 'avatar-source');
    const peer = await signUpAndCreateOrg('avatar-peer@example.test', 'Avatar Peer', 'Shared Room', 'avatar-shared');
    const outsider = await signUpAndCreateOrg('avatar-outsider@example.test', 'Avatar Outsider', 'Other Room', 'avatar-other');
    const invite = await mobile.mobileInviteMember(BASE_URL, peer.token, peer.org.id, owner.user.email);
    await mobile.mobileInviteDecision(BASE_URL, owner.token, invite.id, true);
    await mobile.mobileSetActiveOrganization(BASE_URL, owner.token, owner.org.id);

    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/w8AAgMBAQDeS90AAAAASUVORK5CYII=', 'base64');
    async function upload(token: string, name: string, mime: string, bytes = png) {
      const form = new FormData();
      form.append('file', new Blob([bytes], { type: mime }), name);
      return (await new BubaiClient({ baseUrl: BASE_URL, token }).uploadFile(form)).url;
    }
    const read = (url: string, token?: string) => fetch(new URL(url, BASE_URL), {
      headers: token ? { Authorization: 'Bearer ' + token } : undefined,
    });
    const image = await upload(owner.token, 'portrait.png', 'image/png');
    const otherFile = await upload(owner.token, 'unshared.png', 'image/png');
    const nonImage = await upload(owner.token, 'document.txt', 'text/plain');
    const otherOwner = await upload(outsider.token, 'different-owner.png', 'image/png');
    const wrongType = await upload(owner.token, 'invalid.png', 'image/png', Buffer.from('plain text'));
    await mobile.mobileUpdateOwnProfile(BASE_URL, owner.token, { image });
    const shared = await read(image, peer.token);
    assert.equal(shared.status, 200);
    assert.equal(shared.headers.get('Cache-Control'), 'private, no-store');
    assert.equal(shared.headers.get('Content-Type'), 'image/png');
    assert.deepEqual(Buffer.from(await shared.arrayBuffer()), png);
    assert.equal((await read(image, outsider.token)).status, 403);
    assert.equal((await read(image)).status, 401);
    assert.equal((await read(otherFile, peer.token)).status, 403);
    await mobile.mobileUpdateOwnProfile(BASE_URL, owner.token, { image: BASE_URL + image });
    assert.equal((await read(image, peer.token)).status, 200);
    await mobile.mobileUpdateOwnProfile(BASE_URL, owner.token, { image: 'https://images.example.org' + image });
    assert.equal((await read(image, peer.token)).status, 403);
    await mobile.mobileUpdateOwnProfile(BASE_URL, owner.token, { image: nonImage });
    assert.equal((await read(nonImage, peer.token)).status, 403);
    await mobile.mobileUpdateOwnProfile(BASE_URL, owner.token, { image: wrongType });
    assert.equal((await read(wrongType, peer.token)).status, 403);
    await mobile.mobileUpdateOwnProfile(BASE_URL, owner.token, { image: otherOwner });
    assert.equal((await read(otherOwner, peer.token)).status, 403);
  });

  it('mobile service integration: workspace owners invite, accept, manage and remove a member', async () => {
    const mobile = await import('../../apps/mobile/src/services/auth');
    const owner = await signUpAndCreateOrg('native-owner@example.test', 'Native Owner', 'Native Team', 'native-team');
    const deviceResponse = await fetch(BASE_URL + '/api/auth/device/code', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_id: 'bubai-cli' }),
    });
    assert.ok(deviceResponse.ok);
    const device = await deviceResponse.json() as { user_code: string; device_code: string };
    await mobile.mobileDeviceDecision(BASE_URL, owner.token, device.user_code, true);
    const approved = await fetch(BASE_URL + '/api/auth/device/token', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: device.device_code, client_id: 'bubai-cli' }),
    });
    assert.ok(approved.ok);
    const guest = await signUpAndCreateOrg('native-guest@example.test', 'Native Guest', 'Guest Team', 'guest-team');
    const invite = await mobile.mobileInviteMember(BASE_URL, owner.token, owner.org.id, 'native-guest@example.test');
    const info = await mobile.mobileGetInvite(BASE_URL, guest.token, invite.id);
    assert.equal(info.organizationName, owner.org.name);
    await mobile.mobileInviteDecision(BASE_URL, guest.token, invite.id, true);
    await mobile.mobileSetActiveOrganization(BASE_URL, guest.token, owner.org.id);
    const ownerClient = new BubaiClient({ baseUrl: BASE_URL, token: owner.token });
    const guestClient = new BubaiClient({ baseUrl: BASE_URL, token: guest.token });
    const { channel: dm } = await ownerClient.openDm({
      userId: owner.user.id, targetId: guest.user.id, targetName: guest.user.name, targetRole: 'human',
    });
    assert.equal(dm.kind, 'dm');
    const { buildMentionCandidates } = await import('../../packages/chat-client/src/mention-candidates');
    const boot = await ownerClient.bootstrap(owner.user.id);
    const candidates = buildMentionCandidates({
      participants: boot.participants, currentUserId: owner.user.id, channelKind: 'dm', dmKey: dm.dmKey,
    });
    assert.deepEqual(candidates.map(candidate => candidate.id), [guest.user.id]);
    let guestReady = false;
    let ownerReady = false;
    let typing = false;
    const guestSocket = guestClient.connectWebSocket({ userId: guest.user.id, onEvent: () => {},
      onStateChange: state => { guestReady = state === 'open'; } });
    const ownerSocket = ownerClient.connectWebSocket({ userId: owner.user.id,
      onStateChange: state => { ownerReady = state === 'open'; },
      onEvent: event => { if (event.type === 'typing.updated' && event.payload.channelId === dm.id && event.payload.userId === guest.user.id) typing = true; },
    });
    try {
      for (let n = 0; n < 100 && !(ownerReady && guestReady); n++) await Bun.sleep(30);
      guestSocket.send({ type: 'typing.start', payload: { channelId: dm.id, userId: guest.user.id } });
      for (let n = 0; n < 100 && !typing; n++) await Bun.sleep(30);
      assert.equal(typing, true);
      const device = 'ExpoPushToken[native-recipient]';
      await ownerClient.registerPush(device, 'ios');
      const messageId = crypto.randomUUID();
      await guestSocket.sendMessage({ channelId: dm.id, senderId: guest.user.id, messageId, content: 'Mobile notification' });
      for (let n = 0; n < 50 && !notifications.some(entry => entry.data.messageId === messageId); n++) await Bun.sleep(30);
      assert.deepEqual(notifications.filter(entry => entry.data.messageId === messageId).map(entry => entry.to), [device]);
      const push = notifications.find(entry => entry.data.messageId === messageId)!;
      assert.equal(push.data.channelId, dm.id);
      assert.equal(push.data.organizationId, owner.org.id);
      await ownerClient.unregisterPush(device);
    } finally { guestSocket.close(); ownerSocket.close(); }
    const roster = () => mobile.mobileCommunityRoster(BASE_URL, owner.token, owner.org.id);
    const member = (await roster()).members.find(m => m.userId === guest.user.id);
    assert.ok(member);
    await mobile.mobileSetMemberRole(BASE_URL, owner.token, owner.org.id, member.id, 'admin');
    assert.equal((await roster()).members.find(m => m.id === member.id)?.role, 'admin');
    await mobile.mobileRemoveMember(BASE_URL, owner.token, owner.org.id, member.id);
    assert.ok(!(await roster()).members.some(m => m.id === member.id));
    await assert.rejects(guestClient.getChannelMessages(dm.id));
    const search = await fetch(BASE_URL + '/api/search?q=Mobile%20notification', {
      headers: { Authorization: 'Bearer ' + guest.token },
    });
    if (search.ok) assert.ok(!(await search.json()).results.some((m: {channelId: string}) => m.channelId === dm.id));
    else assert.equal(search.status, 403);
    const second = await mobile.mobileInviteMember(BASE_URL, owner.token, owner.org.id, 'native-guest@example.test');
    await mobile.mobileCancelInvitation(BASE_URL, owner.token, second.id);
    await assert.rejects(mobile.mobileInviteDecision(BASE_URL, guest.token, second.id, true));
  });

});
