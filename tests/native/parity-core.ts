import assert from 'node:assert/strict';
import { BubaiClient } from '../../packages/chat-client/src';
import { mobileInviteMember, mobileInviteDecision, mobileSetActiveOrganization } from '../../apps/mobile/src/services/auth';
import { registerTestUser } from '../e2e/account-mailbox';
import type { ParityContext } from './parity-context';

async function preparePeer(ctx: ParityContext, name: string) {
  const email = name.toLowerCase() + '-' + crypto.randomUUID() + '@example.test';
  const login = await registerTestUser(ctx.strictUrl, email, name, crypto.randomUUID() + 'a1!', ctx.readMail);
  assert.ok(login.ok);
  const token = login.headers.get('set-auth-token')!;
  const { user } = await login.json();
  const invite = await mobileInviteMember(ctx.strictUrl, ctx.owner.token, ctx.owner.organizationId, email);
  await mobileInviteDecision(ctx.strictUrl, token, invite.id, true);
  await mobileSetActiveOrganization(ctx.strictUrl, token, ctx.owner.organizationId);
  return { id: String(user.id), client: new BubaiClient({ baseUrl: ctx.strictUrl, token }) };
}

async function waitForReady(check: () => boolean, label: string) {
  const deadline = Date.now() + 15000;
  while (!check() && Date.now() < deadline) await Bun.sleep(50);
  assert.ok(check(), label + ' did not connect');
}

async function seedHumanMessages(sender: Awaited<ReturnType<typeof preparePeer>>,
  entries: Array<{ channelId: string; messageId: string; content: string; threadId?: string }>) {
  let ready = false;
  const socket = sender.client.connectWebSocket({ userId: sender.id, onEvent() {},
    onStateChange(state) { ready = state === 'open'; } });
  try {
    await waitForReady(() => ready, 'human fixture');
    for (const entry of entries) await socket.sendMessage({ senderId: sender.id, ...entry });
  } finally {
    socket.close();
  }
}

export async function prepareCore(ctx: ParityContext) {
  assert.equal(new URL(ctx.strictUrl).hostname, '127.0.0.1', 'Only seed local disposable test instances');
  const owner = new BubaiClient({ baseUrl: ctx.strictUrl, token: ctx.owner.token });
  const initial = await owner.bootstrap(ctx.owner.userId);
  if (!initial.channels.some(ch => ch.name === 'general')) {
    await owner.createChannel({ name: 'general', userId: ctx.owner.userId });
  }
  const peer = await preparePeer(ctx, 'Mira');
  // Alphabetical order and recent activity must put these two channels in opposite order.
  await owner.createChannel({ name: 'archive-notes', userId: ctx.owner.userId });
  const discussion = (await owner.createChannel({ name: 'design-review', userId: ctx.owner.userId })).channel;
  await owner.upsertChannelMember(discussion.id, { userId: peer.id });
  const directory = (await peer.client.createChannel({ name: 'release-notes', userId: peer.id })).channel;
  const dm = (await owner.openDm({ userId: ctx.owner.userId, targetId: peer.id, targetName: 'Mira', targetRole: 'human' })).channel;
  const root = crypto.randomUUID(), activity = crypto.randomUUID();
  await seedHumanMessages(peer, [
    { channelId: discussion.id, messageId: root, content: 'Design review starts here' },
    { channelId: discussion.id, threadId: root, messageId: crypto.randomUUID(), content: 'Preview from Mira' },
    { channelId: directory.id, messageId: crypto.randomUUID(), content: 'Release notes are ready' },
    { channelId: dm.id, messageId: activity, content: 'Review the trip receipts' },
  ]);

  const provision = await owner.provisionAgent({ agentId: 'parity-' + ctx.platform + '-assistant',
    name: 'Test Assistant', adapterType: 'gateway', channelId: discussion.id, issueKey: true, autoReply: false });
  assert.ok(provision.apiKey);
  const agentId = provision.agent.id;
  const bot = new BubaiClient({ baseUrl: ctx.strictUrl, token: provision.apiKey });
  let online = false;
  const gateway = bot.connectBotGateway({ agents: [{ id: agentId, name: 'Test Assistant' }],
    onWelcome() { online = true; },
    onTurnRequested(turn) {
      gateway.sendTurnProgress(turn.turnId, { activeLabel: 'Reading message', toolCount: 1, updatedAt: Date.now(),
        steps: [{ id: 'read-input', kind: 'read', status: 'done', label: 'Read the first message' }] });
      gateway.sendTurnComplete({ botId: agentId, messageId: turn.turnId, content: 'Your review was received', status: 'completed' });
    } });
  ctx.onCleanup(() => gateway.close());
  await waitForReady(() => online, 'agent gateway');
  // The activity log remains independently runnable when a developer selects only group 18.
  const sample = await owner.createSoloChat({ id: crypto.randomUUID(), organizationId: ctx.owner.organizationId,
    agentId, content: 'Reference activity' });
  contexts.set(ctx.owner.organizationId, { owner, peer, agentId, discussionId: discussion.id });
  return { CORE_ORG: ctx.owner.organizationId, CORE_AGENT: agentId, CORE_DISCUSSION: discussion.id, CORE_DIRECTORY: directory.id,
    CORE_ROOT: root, CORE_DM: dm.id, CORE_PEER: peer.id, CORE_ACTIVITY: activity,
    CORE_ACTIVITY_CHAT: sample.channel.id };
}

const contexts = new Map<string, {
  owner: BubaiClient; peer: Awaited<ReturnType<typeof preparePeer>>;
  agentId: string; discussionId: string;
}>();

export async function observeCreation(request: Request, ctx: Pick<ParityContext, 'strictUrl' | 'owner'>,
  owner: BubaiClient, peer: { id: string; client: BubaiClient }, agentId: string) {
  const url = new URL(request.url), path = url.pathname;
  const attempt = url.searchParams.get('attempt');
  assert.match(attempt ?? '', /^\d{13}$/, 'A unique creation attempt is required');
  const boot = await owner.bootstrap(ctx.owner.userId);
  if (path === '/core/creation') {
    const workspace = (await owner.getSolo()).workspaces.find(row => row.name === 'Plan ' + attempt);
    const solo = boot.channels.find(row => row.soloWorkspaceId === workspace?.id && row.name === 'First ' + attempt);
    const room = boot.channels.find(row => row.name === 'private-' + attempt);
    assert.ok(workspace && solo && room, 'Workspace, Solo conversation and temporary channel must be saved');
    assert.equal(room.visibility, 'private');
    assert.equal(room.ttlSeconds, 1800);
    const outsider = await peer.client.bootstrap(peer.id);
    assert.ok(!outsider.channels.some(ch => ch.id === room.id || ch.id === solo.id));
    await assert.rejects(peer.client.getChannelMessages(room.id));
    const messages = (await owner.getChannelMessages(solo.id)).messages;
    assert.equal(messages.filter(m => m.senderId === ctx.owner.userId && m.content === 'First ' + attempt).length, 1);
    assert.ok(messages.some(m => m.senderId === agentId && m.content === 'Your review was received'));
  } else if (path === '/core/attachment') {
    for (const ch of boot.channels.filter(c => c.soloAgentId === agentId && c.createdAt >= Number(attempt))) {
      const messages = (await owner.getChannelMessages(ch.id)).messages;
      const mine = messages.filter(m => m.senderId === ctx.owner.userId);
      if (mine.length !== 1 || mine[0].content !== '' || mine[0].attachments?.length !== 1) continue;
      const file = mine[0].attachments[0];
      assert.ok(file.size > 0);
      const url = new URL(file.url, ctx.strictUrl);
      assert.equal(url.origin, ctx.strictUrl);
      const read = await fetch(url, { headers: { Authorization: 'Bearer ' + ctx.owner.token } });
      assert.equal(read.status, 200);
      assert.equal((await read.arrayBuffer()).byteLength, file.size);
      await assert.rejects(peer.client.getChannelMessages(ch.id));
      return Response.json({ id: ch.id });
    }
    throw Error('Missing attachment-only first message');
  }
  return Response.json({ ok: true });
}

// Each attempt exercises a new roster, including when a previous test already converted its DM into a group.
const groupAttempts = new Map<string, { id: string; originalId: string; member: Awaited<ReturnType<typeof preparePeer>>; name: string }>();
export async function observeGroup(request: Request, ctx: ParityContext, owner: BubaiClient) {
  const url = new URL(request.url);
  const attempt = url.searchParams.get('attempt');
  assert.match(attempt ?? '', /^\d{13}$/);
  const mode = url.searchParams.get('history');
  assert.ok(mode === 'share' || mode === 'separate', 'Expected an explicit group history choice');
  const key = ctx.owner.organizationId + '/' + attempt + '/' + mode;
  const oldText = 'Private review ' + attempt, newText = 'Group review ' + attempt;
  if (url.pathname === '/core/group-prepare') {
    if (!groupAttempts.has(key)) {
      const name = 'Reviewer' + attempt;
      const original = await preparePeer(ctx, 'Partner' + crypto.randomUUID().slice(0, 8));
      const member = await preparePeer(ctx, name);
      const { channel } = await owner.openDm({ userId: ctx.owner.userId, targetId: original.id, targetRole: 'human' });
      await seedHumanMessages({ id: ctx.owner.userId, client: owner }, [
        { channelId: channel.id, messageId: crypto.randomUUID(), content: oldText },
      ]);
      groupAttempts.set(key, { id: channel.id, originalId: original.id, member, name });
      ctx.onCleanup(() => { groupAttempts.delete(key); });
    }
    const { id, name } = groupAttempts.get(key)!;
    return Response.json({ id, name });
  }
  const item = groupAttempts.get(key);
  assert.ok(item, 'This group attempt must be prepared first');
  const member = item.member;
  const groups = (await owner.bootstrap(ctx.owner.userId)).channels.filter(ch => ch.kind === 'dm'
    && ch.memberIds?.includes(item.originalId) && ch.memberIds.includes(member.id));
  assert.equal(groups.length, 1);
  const rows = (await member.client.getChannelMessages(groups[0].id)).messages;
  assert.equal(rows.some(m => m.content === oldText), mode === 'share');
  if (mode === 'separate') {
    assert.notEqual(groups[0].id, item.id);
    await assert.rejects(member.client.getChannelMessages(item.id));
  }
  assert.ok(rows.some(m => m.content === newText));
  return Response.json({ ok: true });
}

export async function handleCore(request: Request, ctx: ParityContext): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (!path.startsWith('/core/')) return null;
  const state = contexts.get(ctx.owner.organizationId)!;
  const { owner, peer } = state;
  if (path === '/core/creation' || path === '/core/attachment') {
    return observeCreation(request, ctx, owner, peer, state.agentId);
  } else if (path === '/core/group-prepare' || path === '/core/group') {
    return observeGroup(request, ctx, owner);
  } else if (path === '/core/canvas') {
    const boot = await owner.bootstrap(ctx.owner.userId);
    assert.ok(boot.channels.find(c => c.id === state.discussionId)?.pinned);
    const second = await peer.client.getChannelCanvas(state.discussionId, peer.id);
    assert.equal(second.content, 'Shared review checklist');
    assert.ok(!(await peer.client.bootstrap(peer.id)).channels.find(c => c.id === state.discussionId)?.pinned);
  } else return new Response('Unknown core observation', { status: 404 });
  return Response.json({ ok: true });
}
