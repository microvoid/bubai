import { afterAll, beforeAll, describe, test } from 'bun:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AUTH_DDL, createAuth } from '../../packages/auth/src/index';
import {
  BubaiClient,
  WorkspaceQuotaError,
  isWorkspaceQuotaError,
} from '../../packages/chat-client/src/index';
import { openChatDatabase } from '../../packages/db/src/index';
import { resolveServerCommand } from '../helpers/spawn-server';
import { registerTestUser } from './account-mailbox';
import {
  CHROME_HEADLESS_ISOLATION_ARGS,
  CHROME_NO_KEYCHAIN_ARGS,
  CdpSession,
  applyBrowserLocale,
  chromeLangArg,
  findChromeBinary,
} from './browser-cdp';

const AUTH_SECRET = 'e2e-workspace-quota-secret-0123456789abcdef0123456789';
const SERVER_CMD = resolveServerCommand();
const WEB_DIST_DIR = path.resolve(import.meta.dirname, '../../apps/web/dist');

function reservePort(): number {
  const srv = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const port = srv.port;
  srv.stop();
  return port;
}

async function waitForServerReady(url: string, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/healthz`);
      if (res.ok) return;
    } catch {
      // booting
    }
    await Bun.sleep(120);
  }
  throw new Error(`Isolated server did not become ready at ${url}`);
}

interface StartedServer {
  port: number;
  baseUrl: string;
  proc: ChildProcess;
  dataDir: string;
  uploadDir: string;
  logPath: string;
  readLogs: () => string;
  stop: () => Promise<void>;
}

async function startQuotaServer(opts: {
  tempDir: string;
  label: string;
  quotaMode: 'off' | 'shadow' | 'enforce';
  seedPlatformAdmin?: { email: string; password: string; name: string };
}): Promise<StartedServer> {
  const port = reservePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const dataDir = path.join(opts.tempDir, `pglite-${opts.label}`);
  const uploadDir = path.join(opts.tempDir, `uploads-${opts.label}`);
  const logPath = path.join(opts.tempDir, `server-${opts.label}.log`);
  fs.mkdirSync(uploadDir, { recursive: true });

  if (opts.seedPlatformAdmin) {
    const db = await openChatDatabase({
      dataDir,
      databaseUrl: '',
      beforeDdl: AUTH_DDL,
    });
    try {
      const auth = createAuth({
        prisma: db.prisma,
        secret: AUTH_SECRET,
        baseURL: baseUrl,
        emailAndPassword: true,
      });
      await auth.api.signUpEmail({
        body: {
          email: opts.seedPlatformAdmin.email,
          password: opts.seedPlatformAdmin.password,
          name: opts.seedPlatformAdmin.name,
        },
      });
      await db.prisma.user.update({
        where: { email: opts.seedPlatformAdmin.email },
        data: { role: 'admin', emailVerified: true },
      });
    } finally {
      await db.close();
    }
  }

  const proc = spawn(
    'sh',
    ['-c', 'exec "$1" "$2" > "$3" 2>&1', `quota-${opts.label}`, SERVER_CMD.command, SERVER_CMD.args[0]!, logPath],
    {
      cwd: opts.tempDir,
      env: {
        ...process.env,
        NODE_ENV: 'test',
        PORT: String(port),
        BUBAI_BIND_HOST: '127.0.0.1',
        DATA_DIR: dataDir,
        UPLOAD_DIR: uploadDir,
        STATIC_DIR: WEB_DIST_DIR,
        DATABASE_URL: '',
        S3_BUCKET: '',
        CLOUDFLARE_ACCOUNT_ID: '',
        CLOUDFLARE_EMAIL_API_TOKEN: '',
        EMAIL_FROM: '',
        BUBAI_AUTH_REQUIRED: 'true',
        BUBAI_EMAIL_PASSWORD_ENABLED: 'true',
        BUBAI_HOME_ENABLED: 'false',
        BUBAI_QUOTA_MODE: opts.quotaMode,
        BUBAI_API_RATE_LIMIT_MAX: '5000',
        BUBAI_AUTH_RATE_LIMIT_MAX: '500',
        BETTER_AUTH_SECRET: AUTH_SECRET,
        BETTER_AUTH_URL: baseUrl,
        PUBLIC_URL: baseUrl,
        BUBAI_BOT_TOKEN: '',
        BOTMUX_DISABLED: 'true',
      },
      stdio: ['ignore', 'ignore', 'ignore'],
    },
  );

  await waitForServerReady(baseUrl);

  return {
    port,
    baseUrl,
    proc,
    dataDir,
    uploadDir,
    logPath,
    readLogs: () => (fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : ''),
    stop: async () => {
      if (!proc.killed) {
        proc.kill('SIGTERM');
        await new Promise((resolve) => {
          proc.once('exit', () => resolve(undefined));
          setTimeout(() => {
            if (!proc.killed) proc.kill('SIGKILL');
            resolve(undefined);
          }, 3000);
        });
      }
    },
  };
}

async function signUpUser(
  server: StartedServer,
  email: string,
  name: string,
  password = 'e2e-password-123456',
) {
  const res = await registerTestUser(server.baseUrl, email, name, password, server.readLogs);
  assert.equal(res.status, 200, `sign-up failed for ${email}: ${await res.clone().text()}`);
  const token = res.headers.get('set-auth-token');
  const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  const sessionCookieRaw =
    setCookies.find((c) => c.startsWith('better-auth.session_token=')) ??
    res.headers.get('set-cookie') ??
    '';
  const cookie = sessionCookieRaw ? sessionCookieRaw.split(';')[0]! : '';
  const data = (await res.json()) as { user: { id: string; email: string; name: string } };
  assert.ok(token, 'Expected Bearer set-auth-token');
  return { user: data.user, token, cookie };
}

async function signInUser(server: StartedServer, email: string, password: string) {
  const res = await fetch(`${server.baseUrl}/api/auth/sign-in/email`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: server.baseUrl,
    },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(res.status, 200, `sign-in failed for ${email}: ${await res.clone().text()}`);
  const token = res.headers.get('set-auth-token');
  const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  const sessionCookieRaw =
    setCookies.find((c) => c.startsWith('better-auth.session_token=')) ??
    res.headers.get('set-cookie') ??
    '';
  const cookie = sessionCookieRaw ? sessionCookieRaw.split(';')[0]! : '';
  const data = (await res.json()) as { user: { id: string; email: string; name: string } };
  assert.ok(token, 'Expected Bearer token on sign-in');
  return { user: data.user, token, cookie };
}

async function createOrgAndActivate(
  server: StartedServer,
  token: string,
  name: string,
  slug: string,
) {
  const createRes = await fetch(`${server.baseUrl}/api/auth/organization/create`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      Origin: server.baseUrl,
    },
    body: JSON.stringify({ name, slug }),
  });
  assert.equal(createRes.status, 200, `create org failed: ${await createRes.clone().text()}`);
  const org = (await createRes.json()) as { id: string; name: string; slug: string };

  const activeRes = await fetch(`${server.baseUrl}/api/auth/organization/set-active`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      Origin: server.baseUrl,
    },
    body: JSON.stringify({ organizationId: org.id }),
  });
  assert.equal(activeRes.status, 200, `set-active failed: ${await activeRes.clone().text()}`);
  return org;
}

async function signUpAndCreateOrg(
  server: StartedServer,
  email: string,
  name: string,
  orgName: string,
  orgSlug: string,
) {
  const account = await signUpUser(server, email, name);
  const org = await createOrgAndActivate(server, account.token, orgName, orgSlug);
  return { ...account, org };
}

async function setInputValue(browser: CdpSession, selector: string, value: string): Promise<void> {
  const ok = await browser.eval<boolean>(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    proto?.set?.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  assert.ok(ok, `Failed to set input value on ${selector}`);
}

async function pressEscape(browser: CdpSession): Promise<void> {
  await browser.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'Escape',
    code: 'Escape',
    windowsVirtualKeyCode: 27,
    nativeVirtualKeyCode: 27,
  });
  await browser.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Escape',
    code: 'Escape',
    windowsVirtualKeyCode: 27,
    nativeVirtualKeyCode: 27,
  });
}

describe('Workspace Quotas full-checklist E2E (unified members, unlimited channels, Settings Plan & Usage)', () => {
  let tempDir = '';
  let enforceServer: StartedServer;
  let adminToken = '';

  beforeAll(async () => {
    assert.ok(
      fs.existsSync(path.join(WEB_DIST_DIR, 'index.html')),
      `Expected built web assets at ${WEB_DIST_DIR}. Run pnpm --filter @bubai/web build first.`,
    );
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-quota-e2e-'));
    enforceServer = await startQuotaServer({
      tempDir,
      label: 'enforce',
      quotaMode: 'enforce',
      seedPlatformAdmin: {
        email: 'platform-admin@example.test',
        password: 'admin-password-123456',
        name: 'Platform Admin',
      },
    });
    const adminSession = await signInUser(
      enforceServer,
      'platform-admin@example.test',
      'admin-password-123456',
    );
    adminToken = adminSession.token;
  }, 60_000);

  afterAll(async () => {
    await enforceServer?.stop();
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }, 30_000);

  test('1. Anti-escalation: workspace owner gets 403 on admin plan API and cannot elevate via organization.metadata', async () => {
    const owner = await signUpAndCreateOrg(
      enforceServer,
      'q-esc-owner@example.test',
      'Escalation Owner',
      'Escalation Org',
      'q-esc-org',
    );

    const ownerPatchRes = await fetch(
      `${enforceServer.baseUrl}/api/admin/workspaces/${encodeURIComponent(owner.org.id)}/plan`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${owner.token}`,
        },
        body: JSON.stringify({ plan: 'ultra' }),
      },
    );
    assert.equal(ownerPatchRes.status, 403, 'Workspace owner must get 403 on admin plan endpoint');

    const metaRes = await fetch(`${enforceServer.baseUrl}/api/auth/organization/update`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${owner.token}`,
        Origin: enforceServer.baseUrl,
      },
      body: JSON.stringify({
        organizationId: owner.org.id,
        data: { metadata: { plan: 'ultra', maxMembers: 500 } },
      }),
    });
    assert.equal(metaRes.status, 200, `organization/update failed: ${await metaRes.clone().text()}`);

    const ownerClient = new BubaiClient({ baseUrl: enforceServer.baseUrl, token: owner.token });
    const quota = await ownerClient.getWorkspaceQuota();
    assert.equal(quota.plan, 'free');
    assert.equal(quota.limits.maxMembers, 10);
    assert.equal(quota.limits.maxSchedules, 2);
    assert.equal('maxChannels' in quota.limits, false);
    assert.equal('maxAgents' in quota.limits, false);
    assert.equal('maxHumanMembers' in quota.limits, false);
  }, 30_000);

  test('2. Unified member seats (1 human + 8 active Agents + 1 pending invite = 10/10): blocks invite/agent/Workshop 402 with zero orphans, archive frees seat, accept avoids double-count, active edit allowed, free workspace cap enforced', async () => {
    const owner = await signUpAndCreateOrg(
      enforceServer,
      'q-seat-owner@example.test',
      'Seat Owner',
      'Seat Org',
      'q-seat-org',
    );
    const human2 = await signUpUser(enforceServer, 'q-seat-h2@example.test', 'Seat Human 2');
    const ownerClient = new BubaiClient({ baseUrl: enforceServer.baseUrl, token: owner.token });
    const boot = await ownerClient.bootstrap(owner.user.id);
    const general = boot.channels[0]!;

    // 1 human (owner) + 8 active agents = 9/10 members
    const ag1 = await ownerClient.provisionAgent({
      agentId: 'seat_ag_1',
      name: 'Seat Agent 1',
      channelId: general.id,
    });
    for (let i = 2; i <= 8; i += 1) {
      await ownerClient.provisionAgent({
        agentId: `seat_ag_fill_${i}`,
        name: `Seat Agent Fill ${i}`,
        channelId: general.id,
      });
    }

    // + 1 pending invite -> 1 human + 8 active agents + 1 pending = 10/10
    const inv2Res = await fetch(`${enforceServer.baseUrl}/api/auth/organization/invite-member`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${owner.token}`,
        Origin: enforceServer.baseUrl,
      },
      body: JSON.stringify({ organizationId: owner.org.id, email: human2.user.email, role: 'member' }),
    });
    assert.equal(inv2Res.status, 200);
    const inv2 = (await inv2Res.json()) as { id: string };

    const snapAtCap = await ownerClient.getWorkspaceQuota();
    assert.equal(snapAtCap.usage.members, 9);
    assert.equal(snapAtCap.usage.pendingInvitations, 1);
    assert.equal(snapAtCap.limits.maxMembers, 10);

    // Next human invite -> 402 (resource: 'members', localized zh-CN)
    const invBlockedRes = await fetch(`${enforceServer.baseUrl}/api/auth/organization/invite-member`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${owner.token}`,
        Origin: enforceServer.baseUrl,
        'X-Bubai-Locale': 'zh-CN',
      },
      body: JSON.stringify({ organizationId: owner.org.id, email: 'q-seat-overflow@example.test', role: 'member' }),
    });
    assert.equal(invBlockedRes.status, 402);
    const invBlockedBody = (await invBlockedRes.json()) as Record<string, unknown>;
    assert.equal(invBlockedBody.statusCode, 402);
    assert.equal(invBlockedBody.code, 'WORKSPACE_QUOTA_EXCEEDED');
    assert.equal(invBlockedBody.resource, 'members');
    assert.equal(invBlockedBody.used, 10);
    assert.equal(invBlockedBody.limit, 10);
    assert.ok(String(invBlockedBody.message).includes('成员席位'), `Expected zh-CN message, got: ${invBlockedBody.message}`);

    // Provisioning another agent -> 402 (resource: 'members')
    let ag2Err: unknown;
    try {
      await ownerClient.provisionAgent({ agentId: 'seat_ag_2', name: 'Seat Agent 2' });
    } catch (err) {
      ag2Err = err;
    }
    assert.ok(isWorkspaceQuotaError(ag2Err), `Expected WorkspaceQuotaError, got: ${String(ag2Err)}`);
    assert.equal((ag2Err as WorkspaceQuotaError).resource, 'members');
    assert.equal((ag2Err as WorkspaceQuotaError).used, 10);
    assert.equal((ag2Err as WorkspaceQuotaError).limit, 10);

    // Workshop standalone remote-bot -> 402 (resource: 'members') AND zero orphan installation
    const overflowWorkshopRes = await fetch(`${enforceServer.baseUrl}/api/workshop/installations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${owner.token}` },
      body: JSON.stringify({
        pluginId: 'bub.remote-vps',
        name: 'Overflow Remote Bot',
        config: {},
        transportMode: 'gateway_ws',
      }),
    });
    assert.equal(overflowWorkshopRes.status, 402);
    const overflowWorkshopBody = (await overflowWorkshopRes.json()) as { code: string; resource: string };
    assert.equal(overflowWorkshopBody.code, 'WORKSPACE_QUOTA_EXCEEDED');
    assert.equal(overflowWorkshopBody.resource, 'members');

    const instListRes = await fetch(`${enforceServer.baseUrl}/api/workshop/installations`, {
      headers: { Authorization: `Bearer ${owner.token}` },
    });
    assert.equal(instListRes.status, 200);
    const instList = (await instListRes.json()) as { installations: unknown[] };
    assert.equal(instList.installations.length, 0, 'Rejected 402 Workshop installation must leave zero orphan records');

    // Updating the ALREADY ACTIVE agent MUST succeed even at 3/3
    const patchedActive = await ownerClient.updateAgent(
      ag1.agent.id,
      { displayName: 'Seat Agent 1 Edited' },
      owner.user.id,
    );
    assert.equal(patchedActive.agent.name, 'Seat Agent 1 Edited');

    // Accepting the pending invitation MUST succeed (2 members + 1 = 3 <= 3, no double counting!)
    const acc2Res = await fetch(`${enforceServer.baseUrl}/api/auth/organization/accept-invitation`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${human2.token}`,
        Origin: enforceServer.baseUrl,
      },
      body: JSON.stringify({ invitationId: inv2.id }),
    });
    assert.equal(acc2Res.status, 200, `accept-invitation must not self-lock: ${await acc2Res.clone().text()}`);

    const snapAfterAccept = await ownerClient.getWorkspaceQuota();
    assert.equal(snapAfterAccept.usage.members, 10);
    assert.equal(snapAfterAccept.usage.pendingInvitations, 0);

    // Archiving ag1 immediately releases 1 seat -> provisioning seat_ag_2 succeeds!
    await ownerClient.updateAgent(ag1.agent.id, { archived: true }, owner.user.id);
    assert.equal((await ownerClient.getWorkspaceQuota()).usage.members, 9);

    const ag2 = await ownerClient.provisionAgent({ agentId: 'seat_ag_2', name: 'Seat Agent 2' });
    assert.equal(ag2.agent.id, 'seat_ag_2');
    assert.equal((await ownerClient.getWorkspaceQuota()).usage.members, 10);

    // Unarchiving ag1 now that seats are 3/3 -> 402 (resource: 'members')
    await assert.rejects(
      () => ownerClient.updateAgent(ag1.agent.id, { archived: false }, owner.user.id),
      (err: unknown) => isWorkspaceQuotaError(err) && err.resource === 'members',
    );

    // Free workspace cap (2 per owner): create 2nd Free org succeeds, 3rd returns 402
    const org2 = await createOrgAndActivate(enforceServer, owner.token, 'Seat Org 2', 'q-seat-org-2');
    const org3Blocked = await fetch(`${enforceServer.baseUrl}/api/auth/organization/create`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${owner.token}`,
        Origin: enforceServer.baseUrl,
      },
      body: JSON.stringify({ name: 'Seat Org 3', slug: 'q-seat-org-3' }),
    });
    assert.equal(org3Blocked.status, 402);
    const org3Body = (await org3Blocked.json()) as { code: string; resource: string };
    assert.equal(org3Body.code, 'WORKSPACE_QUOTA_EXCEEDED');
    assert.equal(org3Body.resource, 'free_workspaces');

    // Upgrade org2 to Pro -> frees Free slot -> creating 3rd org succeeds
    const upgRes = await fetch(
      `${enforceServer.baseUrl}/api/admin/workspaces/${encodeURIComponent(org2.id)}/plan`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ plan: 'pro' }),
      },
    );
    assert.equal(upgRes.status, 200);
    const org3Allowed = await createOrgAndActivate(enforceServer, owner.token, 'Seat Org 3', 'q-seat-org-3');
    assert.ok(org3Allowed.id);
  }, 45_000);

  test('3. Unlimited channels (7+ channels, unarchive, Workshop shadow_channel) + DST Cron spring/fall bypass 402 + schedule cap', async () => {
    const owner = await signUpAndCreateOrg(
      enforceServer,
      'q-ch-sched@example.test',
      'Channel Schedule Owner',
      'Channel Schedule Org',
      'q-ch-sched-org',
    );
    const client = new BubaiClient({ baseUrl: enforceServer.baseUrl, token: owner.token, locale: 'en' });

    // Free workspace: #general + 6 more channels = 7 active channels, all succeed!
    const boot = await client.bootstrap(owner.user.id);
    const general = boot.channels[0]!;
    const createdChannels = [general];
    for (let i = 2; i <= 7; i += 1) {
      const { channel } = await client.createChannel({ name: `free-unlimited-${i}` });
      createdChannels.push(channel);
    }
    assert.equal(createdChannels.length, 7);

    // Archive and unarchive channel -> succeeds with zero quota restriction
    await client.archiveChannel(createdChannels[1]!.id, { userId: owner.user.id, archived: true });
    const unarchived = await client.archiveChannel(createdChannels[1]!.id, { userId: owner.user.id, archived: false });
    assert.equal(unarchived.channel.archived, false);

    // Provision 1 agent & install Feishu bridge bound to existing agent (no targetChannelId) -> shadow_channel succeeds!
    const ag1 = await client.provisionAgent({ agentId: 'ch_sched_ag_1', name: 'Schedule Agent 1', channelId: general.id });
    const feishuShadowRes = await fetch(`${enforceServer.baseUrl}/api/workshop/installations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${owner.token}` },
      body: JSON.stringify({
        pluginId: 'bub.feishu-bridge',
        name: 'Feishu Shadow Unlimited',
        botId: ag1.agent.id,
        config: { connectionMode: 'webhook' },
        transportMode: 'webhook',
      }),
    });
    assert.equal(feishuShadowRes.status, 201, `Feishu bridge install failed: ${await feishuShadowRes.clone().text()}`);
    const feishuShadow = (await feishuShadowRes.json()) as { installation: { id: string } };

    const shadowMsgRes = await fetch(`${enforceServer.baseUrl}/api/workshop/bridge/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${owner.token}` },
      body: JSON.stringify({
        installationId: feishuShadow.installation.id,
        provider: 'feishu',
        externalChatId: 'oc_unlimited_shadow_1',
        externalMessageId: 'om_unlimited_shadow_1',
        senderName: 'Feishu User',
        content: 'Shadow channel creation is unlimited on Free',
        chatType: 'group',
      }),
    });
    assert.ok(
      shadowMsgRes.status === 200 || shadowMsgRes.status === 201,
      `Shadow channel ingest failed: ${shadowMsgRes.status} ${await shadowMsgRes.clone().text()}`,
    );
    const shadowMsgBody = (await shadowMsgRes.json()) as { ok: boolean; channelId: string };
    assert.equal(shadowMsgBody.ok, true);
    assert.ok(shadowMsgBody.channelId);

    // DST Cron bypass checks (America/New_York spring-forward 15m & fall-back 10m -> 402)
    const springDstRes = await fetch(
      `${enforceServer.baseUrl}/api/channels/${encodeURIComponent(general.id)}/schedules`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${owner.token}` },
        body: JSON.stringify({
          botId: ag1.agent.id,
          prompt: 'Spring DST 15m bypass',
          scheduleKind: 'cron',
          cronExpr: '0,45 1,3 * * *',
          timezone: 'America/New_York',
        }),
      },
    );
    assert.equal(springDstRes.status, 402);
    const springDstBody = (await springDstRes.json()) as { code: string; resource: string; used: number; limit: number };
    assert.equal(springDstBody.code, 'WORKSPACE_QUOTA_EXCEEDED');
    assert.equal(springDstBody.resource, 'schedule_interval_sec');
    assert.equal(springDstBody.used, 900);
    assert.equal(springDstBody.limit, 1800);

    const fallDstRes = await fetch(
      `${enforceServer.baseUrl}/api/channels/${encodeURIComponent(general.id)}/schedules`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${owner.token}` },
        body: JSON.stringify({
          botId: ag1.agent.id,
          prompt: 'Fall DST 10m bypass',
          scheduleKind: 'cron',
          cronExpr: '0,50 1 * * *',
          timezone: 'America/New_York',
        }),
      },
    );
    assert.equal(fallDstRes.status, 402);
    const fallDstBody = (await fallDstRes.json()) as { code: string; resource: string; used: number; limit: number };
    assert.equal(fallDstBody.code, 'WORKSPACE_QUOTA_EXCEEDED');
    assert.equal(fallDstBody.resource, 'schedule_interval_sec');
    assert.equal(fallDstBody.used, 600);
    assert.equal(fallDstBody.limit, 1800);

    // Standard frequent cron */10 -> 402
    const fastCronRes = await fetch(
      `${enforceServer.baseUrl}/api/channels/${encodeURIComponent(general.id)}/schedules`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${owner.token}` },
        body: JSON.stringify({
          botId: ag1.agent.id,
          prompt: 'Every 10 min',
          scheduleKind: 'cron',
          cronExpr: '*/10 * * * *',
        }),
      },
    );
    assert.equal(fastCronRes.status, 402);

    // Valid schedules (2/2 on Free): NY hourly + Shanghai 45m -> both 201
    const nyValidRes = await fetch(
      `${enforceServer.baseUrl}/api/channels/${encodeURIComponent(general.id)}/schedules`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${owner.token}` },
        body: JSON.stringify({
          botId: ag1.agent.id,
          prompt: 'NY hourly valid',
          scheduleKind: 'cron',
          cronExpr: '0 * * * *',
          timezone: 'America/New_York',
        }),
      },
    );
    assert.equal(nyValidRes.status, 201);

    const shValidRes = await fetch(
      `${enforceServer.baseUrl}/api/channels/${encodeURIComponent(general.id)}/schedules`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${owner.token}` },
        body: JSON.stringify({
          botId: ag1.agent.id,
          prompt: 'Shanghai 45m valid',
          scheduleKind: 'cron',
          cronExpr: '0,45 1,3 * * *',
          timezone: 'Asia/Shanghai',
        }),
      },
    );
    assert.equal(shValidRes.status, 201);

    // 3rd schedule -> 402 (resource: 'schedules')
    const thirdSchedRes = await fetch(
      `${enforceServer.baseUrl}/api/channels/${encodeURIComponent(general.id)}/schedules`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${owner.token}` },
        body: JSON.stringify({
          botId: ag1.agent.id,
          prompt: 'Third schedule',
          scheduleKind: 'interval',
          intervalSec: 3600,
        }),
      },
    );
    assert.equal(thirdSchedRes.status, 402);
    const thirdSchedBody = (await thirdSchedRes.json()) as { code: string; resource: string };
    assert.equal(thirdSchedBody.code, 'WORKSPACE_QUOTA_EXCEEDED');
    assert.equal(thirdSchedBody.resource, 'schedules');
  }, 45_000);

  test('4. Upload anti-bomb (>10MiB returns 402 with zero files/DB rows) + lossless downgrade keeps reading/sending messages working', async () => {
    const owner = await signUpAndCreateOrg(
      enforceServer,
      'q-up-owner@example.test',
      'Upload Owner',
      'Upload Org',
      'q-up-org',
    );
    const client = new BubaiClient({ baseUrl: enforceServer.baseUrl, token: owner.token });
    const boot = await client.bootstrap(owner.user.id);
    const general = boot.channels[0]!;

    // Upload an 11 MiB file (> Free 10 MiB limit) -> 402, ZERO files written to uploadDir, storageBytes === 0
    const beforeFiles = fs.readdirSync(enforceServer.uploadDir);
    const bigForm = new FormData();
    bigForm.append('channelId', general.id);
    bigForm.append('file', new Blob([new Uint8Array(11 * 1024 * 1024)]), 'too-large.bin');
    const upRes = await fetch(`${enforceServer.baseUrl}/api/uploads`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${owner.token}` },
      body: bigForm,
    });
    assert.equal(upRes.status, 402);
    const upBody = (await upRes.json()) as { code: string; resource: string };
    assert.equal(upBody.code, 'WORKSPACE_QUOTA_EXCEEDED');
    assert.equal(upBody.resource, 'upload_bytes');
    const afterFiles = fs.readdirSync(enforceServer.uploadDir);
    assert.deepEqual(afterFiles, beforeFiles, 'Rejected upload must leave zero stored files on disk');
    const snapAfterFail = await client.getWorkspaceQuota();
    assert.equal(snapAfterFail.usage.storageBytes, 0, 'Rejected upload must leave zero DB upload records');

    // Upgrade to Pro, add 10 active agents (1 human + 10 agents = 11 > Free limit 10), then expire plan -> lossless downgrade
    const upgRes = await fetch(
      `${enforceServer.baseUrl}/api/admin/workspaces/${encodeURIComponent(owner.org.id)}/plan`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ plan: 'pro' }),
      },
    );
    assert.equal(upgRes.status, 200);
    for (let i = 1; i <= 10; i += 1) {
      await client.provisionAgent({ agentId: `pro_up_ag_${i}`, name: `Pro Agent ${i}` });
    }

    const expireRes = await fetch(
      `${enforceServer.baseUrl}/api/admin/workspaces/${encodeURIComponent(owner.org.id)}/plan`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ plan: 'pro', expiresAt: new Date(Date.now() - 60_000).toISOString() }),
      },
    );
    assert.equal(expireRes.status, 200);

    const downgraded = await client.getWorkspaceQuota();
    assert.equal(downgraded.plan, 'free');
    assert.equal(downgraded.status, 'expired');
    assert.equal(downgraded.usage.members, 11);

    // Adding a 12th member blocked (402)
    await assert.rejects(
      () => client.provisionAgent({ agentId: 'blocked_after_downgrade', name: 'Blocked Agent' }),
      (err: unknown) => isWorkspaceQuotaError(err) && err.resource === 'members',
    );

    // Existing over-quota workspace STILL allows sending & reading messages normally!
    let wsReady = false;
    const socket = client.connectWebSocket({
      userId: owner.user.id,
      onEvent: () => {},
      onStateChange: (state) => {
        wsReady = state === 'open';
      },
    });
    try {
      for (let i = 0; i < 120 && !wsReady; i += 1) await Bun.sleep(25);
      assert.ok(wsReady, 'WebSocket must connect after lossless downgrade');
      const msgId = crypto.randomUUID();
      await socket.sendMessage({
        messageId: msgId,
        channelId: general.id,
        senderId: owner.user.id,
        content: 'Lossless downgrade message works',
      });
      const history = await client.getChannelMessages(general.id);
      assert.ok(
        history.messages.some((m) => m.id === msgId && m.content === 'Lossless downgrade message works'),
        'Expected sent message to be readable after downgrade',
      );
    } finally {
      socket.close();
    }
  }, 45_000);

  test('5. Cross-tenant isolation (Org A full does not affect Org B and cannot read Org B quota) + shadow/off modes', async () => {
    const orgAOwner = await signUpAndCreateOrg(
      enforceServer,
      'q-iso-a@example.test',
      'Iso A',
      'Iso Org A',
      'q-iso-org-a',
    );
    const orgBOwner = await signUpAndCreateOrg(
      enforceServer,
      'q-iso-b@example.test',
      'Iso B',
      'Iso Org B',
      'q-iso-org-b',
    );
    const clientA = new BubaiClient({ baseUrl: enforceServer.baseUrl, token: orgAOwner.token });
    const clientB = new BubaiClient({ baseUrl: enforceServer.baseUrl, token: orgBOwner.token });

    // Fill Org A to 10/10 members (1 human + 9 agents)
    await clientA.bootstrap(orgAOwner.user.id);
    for (let i = 1; i <= 9; i += 1) {
      await clientA.provisionAgent({ agentId: `iso_a_ag_${i}`, name: `Iso A Bot ${i}` });
    }
    await assert.rejects(
      () => clientA.provisionAgent({ agentId: 'iso_a_ag_10', name: 'Iso A Bot 10' }),
      (err: unknown) => isWorkspaceQuotaError(err) && err.resource === 'members',
    );

    // Org B is completely unaffected
    const orgBAg = await clientB.provisionAgent({ agentId: 'iso_b_ag_1', name: 'Iso B Bot 1' });
    assert.equal(orgBAg.agent.id, 'iso_b_ag_1');

    // Org A cannot read Org B's quota even if passing organizationId query param or attempting set-active
    const spoofedQuotaRes = await fetch(
      `${enforceServer.baseUrl}/api/workspaces/quota?organizationId=${encodeURIComponent(orgBOwner.org.id)}`,
      { headers: { Authorization: `Bearer ${orgAOwner.token}` } },
    );
    assert.equal(spoofedQuotaRes.status, 200);
    const spoofedQuota = (await spoofedQuotaRes.json()) as { organizationId: string; usage: { members: number } };
    assert.equal(spoofedQuota.organizationId, orgAOwner.org.id);
    assert.equal(spoofedQuota.usage.members, 10);

    const setActiveForbidden = await fetch(`${enforceServer.baseUrl}/api/auth/organization/set-active`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${orgAOwner.token}`,
        Origin: enforceServer.baseUrl,
      },
      body: JSON.stringify({ organizationId: orgBOwner.org.id }),
    });
    assert.ok(setActiveForbidden.status >= 400, 'Org A user must not switch active org to Org B');

    // Verify shadow mode: allows 11th member AND writes structured `workspace_quota_shadow_exceeded` log
    const shadowServer = await startQuotaServer({ tempDir, label: 'shadow', quotaMode: 'shadow' });
    try {
      const shUser = await signUpAndCreateOrg(shadowServer, 'shadow@example.test', 'Shadow', 'Shadow Org', 'shadow-org');
      const shClient = new BubaiClient({ baseUrl: shadowServer.baseUrl, token: shUser.token });
      await shClient.bootstrap(shUser.user.id);
      for (let i = 1; i <= 10; i += 1) {
        await shClient.provisionAgent({ agentId: `shadow_ag_${i}`, name: `Shadow Bot ${i}` });
      }
      await Bun.sleep(200);
      const logs = shadowServer.readLogs();
      assert.ok(
        logs.includes('workspace_quota_shadow_exceeded'),
        `Expected workspace_quota_shadow_exceeded in shadow logs, got:\n${logs.slice(-800)}`,
      );
    } finally {
      await shadowServer.stop();
    }

    // Verify off mode (default self-host): allows 11th member AND emits ZERO shadow logs
    const offServer = await startQuotaServer({ tempDir, label: 'off', quotaMode: 'off' });
    try {
      const offUser = await signUpAndCreateOrg(offServer, 'off@example.test', 'Off', 'Off Org', 'off-org');
      const offClient = new BubaiClient({ baseUrl: offServer.baseUrl, token: offUser.token });
      await offClient.bootstrap(offUser.user.id);
      for (let i = 1; i <= 10; i += 1) {
        await offClient.provisionAgent({ agentId: `off_ag_${i}`, name: `Off Bot ${i}` });
      }
      await Bun.sleep(150);
      assert.ok(!offServer.readLogs().includes('workspace_quota_shadow_exceeded'));
    } finally {
      await offServer.stop();
    }
  }, 60_000);

  test('6. Real Chrome UI closed loop: Members & Invites hides Plan tab -> Settings Plan & Usage shows Free + exact 3 rows -> Invite 402 banner -> Admin upgrades to Pro -> Settings shows Pro (50 / 20 / 10 GiB) & invite succeeds', async () => {
    const chromeBin = findChromeBinary();
    assert.ok(chromeBin, 'Chrome binary is required for real Chrome E2E verification');

    const uiOwner = await signUpAndCreateOrg(
      enforceServer,
      'q-ui-owner@example.test',
      'UI Quota Owner',
      'UI Quota Lab',
      'q-ui-quota-lab',
    );
    const client = new BubaiClient({ baseUrl: enforceServer.baseUrl, token: uiOwner.token });

    // Seed Free workspace: 1 human (owner) + 8 active Agents + 1 pending invite (= 10/10 members), 1/2 schedule
    const boot = await client.bootstrap(uiOwner.user.id);
    const general = boot.channels[0]!;
    const ag1 = await client.provisionAgent({ agentId: 'ui_ag_1', name: 'UI Agent 1', channelId: general.id });
    for (let i = 2; i <= 8; i += 1) {
      await client.provisionAgent({ agentId: `ui_ag_${i}`, name: `UI Agent ${i}`, channelId: general.id });
    }
    await client.createChannelSchedule(general.id, {
      botId: ag1.agent.id,
      prompt: 'Hourly check',
      scheduleKind: 'cron',
      cronExpr: '0 * * * *',
    });
    const invPendingRes = await fetch(`${enforceServer.baseUrl}/api/auth/organization/invite-member`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${uiOwner.token}`,
        Origin: enforceServer.baseUrl,
      },
      body: JSON.stringify({ organizationId: uiOwner.org.id, email: 'q-ui-pending@example.test', role: 'member' }),
    });
    assert.equal(invPendingRes.status, 200);

    const profileDir = path.join(tempDir, 'chrome-quota-ui');
    let chrome: ChildProcess | undefined;
    let browser: CdpSession | undefined;
    try {
      chrome = spawn(
        chromeBin,
        [
          '--headless=new',
          '--remote-debugging-port=0',
          '--no-first-run',
          '--window-size=1280,900',
          chromeLangArg('en'),
          ...CHROME_NO_KEYCHAIN_ARGS,
          ...CHROME_HEADLESS_ISOLATION_ARGS,
          '--user-data-dir=' + profileDir,
          'about:blank',
        ],
        { stdio: 'ignore' },
      );

      const portFile = path.join(profileDir, 'DevToolsActivePort');
      for (let i = 0; i < 120 && !fs.existsSync(portFile); i += 1) await Bun.sleep(100);
      assert.ok(fs.existsSync(portFile), 'Chrome DevToolsActivePort file did not appear');
      const cdpPort = Number(fs.readFileSync(portFile, 'utf8').split('\n')[0]);
      browser = await CdpSession.connect(cdpPort);
      await browser.send('Page.enable');
      await browser.send('Runtime.enable');
      await applyBrowserLocale(browser, 'en');

      const eqIdx = uiOwner.cookie.indexOf('=');
      const installed = await browser.send('Network.setCookie', {
        url: enforceServer.baseUrl,
        name: uiOwner.cookie.slice(0, eqIdx),
        value: uiOwner.cookie.slice(eqIdx + 1),
        path: '/',
      });
      assert.ok(installed.success, 'Failed to set Chrome auth cookie');

      await browser.send('Page.navigate', { url: `${enforceServer.baseUrl}/app` });
      await browser.waitFor(
        () => browser!.eval<boolean>(`Boolean(document.querySelector('[data-profile-trigger]'))`),
        20_000,
      );

      // Step A: Open Members & Invites dialog -> verify NO [data-community-tab="plan"] & NO [data-workspace-quota-panel]
      await browser.clickElement('[data-profile-trigger]');
      await browser.waitFor(() =>
        browser!.eval<boolean>(`Boolean(document.querySelector('[data-profile-action="open-community-members"]'))`),
      );
      await browser.clickElement('[data-profile-action="open-community-members"]');
      await browser.waitFor(() =>
        browser!.eval<boolean>(`Boolean(document.querySelector('[data-community-members-dialog]'))`),
      );

      const membersDialogAudit = await browser.eval<{
        hasPlanTab: boolean;
        hasQuotaPanel: boolean;
        tabs: string[];
      }>(`(() => {
        const dlg = document.querySelector('[data-community-members-dialog]');
        return {
          hasPlanTab: Boolean(dlg?.querySelector('[data-community-tab="plan"]')),
          hasQuotaPanel: Boolean(document.querySelector('[data-workspace-quota-panel]')),
          tabs: Array.from(dlg?.querySelectorAll('[data-community-tab]') || []).map((el) => el.getAttribute('data-community-tab') || ''),
        };
      })()`);
      assert.equal(membersDialogAudit.hasPlanTab, false, 'Members & Invites must NOT render Plan & Usage tab');
      assert.equal(membersDialogAudit.hasQuotaPanel, false, 'Members & Invites must NOT render WorkspaceQuotaPanel');
      assert.deepEqual(membersDialogAudit.tabs, ['members', 'invites']);

      // Trigger real HTTP 402 banner in Members & Invites (3/3 seats full)
      await setInputValue(browser, '[data-auth-input="invite-email"]', 'q-ui-blocked@example.test');
      await browser.clickElement('[data-auth-action="send-invite"]');
      const bannerInfo = await browser.waitFor(() =>
        browser!.eval<{ text: string; resource: string } | false>(`(() => {
          const el = document.querySelector('[data-quota-error-banner]');
          if (!el) return false;
          const text = (el.textContent || '').trim();
          if (!text) return false;
          return { text, resource: el.getAttribute('data-quota-resource') || '' };
        })()`),
      );
      assert.equal(bannerInfo.resource, 'members');
      assert.ok(
        bannerInfo.text.includes('10/10') || bannerInfo.text.toLowerCase().includes('limit'),
        `Expected quota explanation in banner, got: ${bannerInfo.text}`,
      );

      await browser.clickElement('[data-auth-action="close-community-members"]');
      await browser.waitFor(() =>
        browser!.eval<boolean>(`!document.querySelector('[data-community-members-dialog]')`),
      );

      // Step B: Open Settings dialog -> switch to [data-settings-tab="plan"] -> verify Free badge & EXACTLY 3 rows
      await browser.clickElement('[data-profile-trigger]');
      await browser.waitFor(() =>
        browser!.eval<boolean>(`Boolean(document.querySelector('[data-profile-action="settings"]'))`),
      );
      await browser.clickElement('[data-profile-action="settings"]');
      await browser.waitFor(() =>
        browser!.eval<boolean>(`Boolean(document.querySelector('[data-settings-tab="plan"]'))`),
      );
      await browser.clickElement('[data-settings-tab="plan"]');
      await browser.waitFor(() =>
        browser!.eval<boolean>(`Boolean(document.querySelector('[data-workspace-quota-panel] [data-quota-plan-badge]'))`),
      );

      const planInfo = await browser.eval<{
        badgeAttr: string | null;
        badgeText: string;
        rowKeys: string[];
        rows: Record<string, string>;
        panelText: string;
      }>(`(() => {
        const panel = document.querySelector('[data-workspace-quota-panel]');
        const badge = panel?.querySelector('[data-quota-plan-badge]');
        const rowEls = Array.from(panel?.querySelectorAll('[data-quota-row]') || []);
        const rows = {};
        const rowKeys = [];
        for (const el of rowEls) {
          const key = el.getAttribute('data-quota-row') || '';
          rowKeys.push(key);
          rows[key] = (el.textContent || '').trim();
        }
        return {
          badgeAttr: badge?.getAttribute('data-quota-plan-badge') || null,
          badgeText: (badge?.textContent || '').trim(),
          rowKeys,
          rows,
          panelText: (panel?.textContent || '').trim(),
        };
      })()`);

      assert.equal(planInfo.badgeAttr, 'free');
      assert.ok(planInfo.badgeText.includes('Free'), `Expected Free badge, got: ${planInfo.badgeText}`);
      assert.deepEqual(planInfo.rowKeys, ['members', 'schedules', 'storage_bytes']);
      assert.ok(planInfo.rows.members.includes('9 / 10'), `Unexpected members row: ${planInfo.rows.members}`);
      assert.ok(planInfo.rows.members.includes('+1 pending'), `Expected pending hint in members row: ${planInfo.rows.members}`);
      assert.ok(planInfo.rows.schedules.includes('1 / 2'), `Unexpected schedules row: ${planInfo.rows.schedules}`);
      assert.ok(planInfo.rows.schedules.includes('30m'), `Expected min interval 30m in schedules row: ${planInfo.rows.schedules}`);
      assert.ok(planInfo.rows.storage_bytes.includes('500 MiB'), `Unexpected storage_bytes row: ${planInfo.rows.storage_bytes}`);
      assert.ok(planInfo.rows.storage_bytes.includes('10 MiB'), `Expected max upload 10 MiB: ${planInfo.rows.storage_bytes}`);
      assert.ok(planInfo.panelText.includes('Channels'), `Expected unlimited channels note in panel: ${planInfo.panelText}`);

      // Step C: Platform Admin upgrades workspace to Pro
      const upgradeRes = await fetch(
        `${enforceServer.baseUrl}/api/admin/workspaces/${encodeURIComponent(uiOwner.org.id)}/plan`,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${adminToken}`,
          },
          body: JSON.stringify({ plan: 'pro' }),
        },
      );
      assert.equal(upgradeRes.status, 200);

      // Reload Chrome -> open Settings -> Plan & Usage -> verify Pro (15 / 20 / 10 GiB)
      await browser.send('Page.reload', { ignoreCache: true });
      await browser.waitFor(
        () => browser!.eval<boolean>(`Boolean(document.querySelector('[data-profile-trigger]'))`),
        20_000,
      );
      await browser.clickElement('[data-profile-trigger]');
      await browser.waitFor(() =>
        browser!.eval<boolean>(`Boolean(document.querySelector('[data-profile-action="settings"]'))`),
      );
      await browser.clickElement('[data-profile-action="settings"]');
      await browser.waitFor(() =>
        browser!.eval<boolean>(`Boolean(document.querySelector('[data-settings-tab="plan"]'))`),
      );
      await browser.clickElement('[data-settings-tab="plan"]');
      await browser.waitFor(() =>
        browser!.eval<boolean>(
          `document.querySelector('[data-workspace-quota-panel] [data-quota-plan-badge]')?.getAttribute('data-quota-plan-badge') === 'pro'`,
        ),
      );

      const upgradedInfo = await browser.eval<{
        badgeText: string;
        rowKeys: string[];
        membersRow: string;
        schedulesRow: string;
        storageRow: string;
      }>(`(() => {
        const panel = document.querySelector('[data-workspace-quota-panel]');
        const rowKeys = Array.from(panel?.querySelectorAll('[data-quota-row]') || []).map((el) => el.getAttribute('data-quota-row') || '');
        return {
          badgeText: (panel?.querySelector('[data-quota-plan-badge]')?.textContent || '').trim(),
          rowKeys,
          membersRow: panel?.querySelector('[data-quota-row="members"]')?.textContent || '',
          schedulesRow: panel?.querySelector('[data-quota-row="schedules"]')?.textContent || '',
          storageRow: panel?.querySelector('[data-quota-row="storage_bytes"]')?.textContent || '',
        };
      })()`);
      assert.ok(upgradedInfo.badgeText.includes('Pro'), `Expected Pro badge, got: ${upgradedInfo.badgeText}`);
      assert.deepEqual(upgradedInfo.rowKeys, ['members', 'schedules', 'storage_bytes']);
      assert.ok(upgradedInfo.membersRow.includes('9 / 50'), `Expected 9 / 50 on Pro, got: ${upgradedInfo.membersRow}`);
      assert.ok(upgradedInfo.schedulesRow.includes('1 / 20'), `Expected 1 / 20 on Pro, got: ${upgradedInfo.schedulesRow}`);
      assert.ok(upgradedInfo.storageRow.includes('10 GiB'), `Expected 10 GiB on Pro, got: ${upgradedInfo.storageRow}`);

      // Step D: Close Settings -> open Members & Invites -> retry previously blocked invite -> succeeds!
      await pressEscape(browser);
      await browser.waitFor(() =>
        browser!.eval<boolean>(`!document.querySelector('[data-settings-tab="plan"]')`),
      );
      await browser.clickElement('[data-profile-trigger]');
      await browser.waitFor(() =>
        browser!.eval<boolean>(`Boolean(document.querySelector('[data-profile-action="open-community-members"]'))`),
      );
      await browser.clickElement('[data-profile-action="open-community-members"]');
      await browser.waitFor(() =>
        browser!.eval<boolean>(`Boolean(document.querySelector('[data-community-members-dialog]'))`),
      );
      await setInputValue(browser, '[data-auth-input="invite-email"]', 'q-ui-blocked@example.test');
      await browser.clickElement('[data-auth-action="send-invite"]');
      const createdInviteLink = await browser.waitFor(() =>
        browser!.eval<string>(
          `document.querySelector('[data-invite-link]')?.getAttribute('data-invite-link') || ''`,
        ),
      );
      assert.ok(createdInviteLink.includes('/invite/'), `Expected invite link after Pro upgrade, got: ${createdInviteLink}`);
      const bannerStillPresent = await browser.eval<boolean>(
        `Boolean(document.querySelector('[data-quota-error-banner]'))`,
      );
      assert.equal(bannerStillPresent, false, 'Quota error banner should clear once action succeeds');
    } finally {
      browser?.close();
      if (chrome && !chrome.killed) chrome.kill('SIGKILL');
    }
  }, 90_000);
});
