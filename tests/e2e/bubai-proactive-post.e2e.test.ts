import { resolveServerCommand } from '../helpers/spawn-server';
import { expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { BubaiClient } from '../../packages/chat-client/src';
import { registerTestUser } from './account-mailbox';
import { freePort } from './local-services';

const root = path.resolve(import.meta.dir, '../..');

async function until<T>(fn: () => Promise<T | undefined | false>, label: string, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await Bun.sleep(50);
  }
  throw new Error('Timed out: ' + label);
}

test('Direct agent can proactively post mid-turn with attachments, post after turn & daemon restart, and rejects tampered tokens', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-proactive-post-'));
  const bundle = path.join(dir, 'bub.mjs');
  execFileSync(path.join(root, 'apps/cli/node_modules/.bin/esbuild'), [
    path.join(root, 'apps/cli/src/index.ts'),
    '--bundle',
    '--platform=node',
    '--format=esm',
    '--target=node22',
    '--outfile=' + bundle,
    '--banner:js=import { createRequire as __bubRequire } from "node:module"; const require = __bubRequire(import.meta.url);',
  ]);

  // Put a `bub` wrapper in PATH so the CLI fixture can invoke `bub chat post` directly.
  const bubBin = path.join(dir, 'bub');
  fs.writeFileSync(bubBin, `#!/bin/sh\nexec "${process.execPath}" "${bundle}" "$@"\n`, { mode: 0o700 });

  const capturedEnvFile = path.join(dir, 'captured-turn-env.json');
  const reportFile = path.join(dir, 'report.txt');
  fs.writeFileSync(reportFile, 'CI green: desktop-v0.1.0 verified');

  const claudeFixture = `#!/usr/bin/env node
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
fs.readFileSync(0, 'utf8');
const envSnapshot = {
  BUBAI_BOT_ID: process.env.BUBAI_BOT_ID,
  BUBAI_CHANNEL_ID: process.env.BUBAI_CHANNEL_ID,
  BUBAI_THREAD_ID: process.env.BUBAI_THREAD_ID,
  BUBAI_TURN_ID: process.env.BUBAI_TURN_ID,
  BUBAI_IPC_SOCKET: process.env.BUBAI_IPC_SOCKET,
  BUBAI_POST_TOKEN: process.env.BUBAI_POST_TOKEN,
  BUBAI_TOKEN: process.env.BUBAI_TOKEN,
  BUBAI_BOT_TOKEN: process.env.BUBAI_BOT_TOKEN,
  BUZZ_BOT_TOKEN: process.env.BUZZ_BOT_TOKEN,
};
fs.writeFileSync(${JSON.stringify(capturedEnvFile)}, JSON.stringify(envSnapshot));
execFileSync('bub', ['chat', 'post', '--text', 'Mid-turn progress update', '--file', ${JSON.stringify(reportFile)}, '--json'], {
  stdio: 'inherit',
  env: process.env,
});
console.log(JSON.stringify({ type: 'system', session_id: 'proactive-session-1' }));
console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'Turn completed cleanly', session_id: 'proactive-session-1' }));
`;
  const claudeBin = path.join(dir, 'claude');
  fs.writeFileSync(claudeBin, claudeFixture, { mode: 0o700 });

  const port = freePort();
  const serverUrl = `http://127.0.0.1:${port}`;
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    PATH: dir + path.delimiter + (process.env.PATH || ''),
    BUBAI_URL: serverUrl,
    BUBAI_CONFIG_DIR: dir,
    BOTMUX_ENDPOINT: 'http://127.0.0.1:1',
    S3_BUCKET: '',
    S3_ACCESS_KEY_ID: '',
    S3_SECRET_ACCESS_KEY: '',
  };

  const serverCmd = resolveServerCommand();
  const server = Bun.spawn([serverCmd.command, ...serverCmd.args], {
    cwd: dir,
    env: {
      ...env,
      PORT: String(port),
      BUBAI_BIND_HOST: '127.0.0.1',
      DATABASE_URL: '',
      BOTMUX_DISABLED: 'true',
      BUBAI_AUTH_REQUIRED: 'true',
      BETTER_AUTH_URL: serverUrl,
      BETTER_AUTH_SECRET: 'proactive-post-e2e-secret-forty-characters',
      NODE_ENV: 'test',
      BUBAI_EMAIL_PASSWORD_ENABLED: 'true',
      CLOUDFLARE_ACCOUNT_ID: '',
      CLOUDFLARE_EMAIL_API_TOKEN: '',
      EMAIL_FROM: '',
      BUZZ_BOT_TOKEN: '',
    },
    stdout: Bun.file(path.join(dir, 'server.log')),
    stderr: Bun.file(path.join(dir, 'server.stderr')),
  });

  async function runBub(args: string[], extraEnv?: Record<string, string>) {
    const invocation = crypto.randomUUID();
    const outFile = path.join(dir, invocation + '.stdout');
    const errFile = path.join(dir, invocation + '.stderr');
    const proc = Bun.spawn([process.execPath, bundle, ...args], {
      env: { ...env, ...extraEnv },
      stdout: Bun.file(outFile),
      stderr: Bun.file(errFile),
    });
    const code = await proc.exited;
    const out = fs.readFileSync(outFile, 'utf8');
    const err = fs.readFileSync(errFile, 'utf8');
    return { code, out, err };
  }

  let ws: ReturnType<BubaiClient['connectWebSocket']> | undefined;
  try {
    await until(
      () => {
        if (server.exitCode !== null) throw new Error(fs.readFileSync(path.join(dir, 'server.stderr'), 'utf8'));
        return fetch(serverUrl + '/healthz').then((r) => r.ok, () => false);
      },
      'server startup',
      75_000,
    );

    const signup = await registerTestUser(
      serverUrl,
      'proactive@example.test',
      'Proactive Owner',
      'Password123!',
      () => fs.readFileSync(path.join(dir, 'server.log'), 'utf8'),
    );
    expect(signup.status).toBe(200);
    const identity = (await signup.json()) as { token?: string; user: { id: string } };
    const token = signup.headers.get('set-auth-token') ?? identity.token;
    expect(token).toBeTruthy();
    env.BUBAI_TOKEN = token!;
    const userId = identity.user.id;

    const authHeaders = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token, Origin: serverUrl };
    const createdOrg = await fetch(serverUrl + '/api/auth/organization/create', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ name: 'Proactive E2E', slug: 'proactive-e2e' }),
    });
    expect(createdOrg.status).toBe(200);
    const orgId = ((await createdOrg.json()) as { id: string }).id;
    const setActive = await fetch(serverUrl + '/api/auth/organization/set-active', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ organizationId: orgId }),
    });
    expect(setActive.status).toBe(200);

    const owner = new BubaiClient({ baseUrl: serverUrl, token });
    const channel = (await owner.createChannel({ name: 'proactive-room', createdByUserId: userId })).channel;

    // Save CLI config and register Direct agent
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ serverUrl, token, userId }));
    const addRes = await runBub([
      'agent', 'add', '--cli', 'claude',
      '--name', 'Proactive Bot',
      '--cwd', dir,
      '--channel', channel.id,
      '--permission', 'full-access',
    ]);
    if (addRes.code !== 0) throw new Error(addRes.err || addRes.out);

    // Wait for bridge online
    await until(async () => {
      const st = await runBub(['status', '--json']);
      if (st.code !== 0) return false;
      const parsed = JSON.parse(st.out);
      return parsed.bridge?.state === 'online';
    }, 'bridge online', 20_000);

    let wsOpen = false;
    ws = owner.connectWebSocket({
      userId,
      onStateChange: (s) => { if (s === 'open') wsOpen = true; },
      onEvent: () => {},
    });
    await until(async () => wsOpen, 'ws open');

    // Trigger turn
    ws.send({
      type: 'message.send',
      payload: {
        messageId: crypto.randomUUID(),
        channelId: channel.id,
        senderId: userId,
        content: '@Proactive Bot run monitor',
      },
    });

    // Wait for both mid-turn proactive message AND final turn reply
    const messagesAfterTurn = await until(async () => {
      const { messages } = await owner.getChannelMessages(channel.id, userId);
      const hasMid = messages.some((m) => m.content === 'Mid-turn progress update');
      const hasFinal = messages.some((m) => m.content === 'Turn completed cleanly');
      return hasMid && hasFinal ? messages : false;
    }, 'mid-turn post and final turn reply', 25_000);

    const midMsg = messagesAfterTurn.find((m) => m.content === 'Mid-turn progress update')!;
    expect(midMsg.attachments?.length).toBe(1);
    expect(midMsg.attachments?.[0]?.name).toBe('report.txt');

    // Verify turn env isolation (post token present, global secrets stripped)
    const captured = JSON.parse(fs.readFileSync(capturedEnvFile, 'utf8'));
    expect(captured.BUBAI_CHANNEL_ID).toBe(channel.id);
    expect(captured.BUBAI_POST_TOKEN).toBeTruthy();
    expect(captured.BUBAI_IPC_SOCKET).toBeTruthy();
    expect(captured.BUBAI_TOKEN).toBeUndefined();
    expect(captured.BUBAI_BOT_TOKEN).toBeUndefined();
    expect(captured.BUZZ_BOT_TOKEN).toBeUndefined();

    // 1. Post-turn follow-up message using the same unexpired BUBAI_POST_TOKEN
    const postTurnRes = await runBub(
      ['chat', 'post', '--text', 'Background job finished!', '--json'],
      { BUBAI_POST_TOKEN: captured.BUBAI_POST_TOKEN, BUBAI_IPC_SOCKET: captured.BUBAI_IPC_SOCKET },
    );
    expect(postTurnRes.code).toBe(0);
    expect(JSON.parse(postTurnRes.out).ok).toBe(true);

    // 2. Restart daemon -> persisted ipc-secret keeps valid BUBAI_POST_TOKEN working (no stale binding)
    const stopRes = await runBub(['stop']);
    expect(stopRes.code).toBe(0);
    const startRes = await runBub(['start', '--mode', 'direct']);
    if (startRes.code !== 0) throw new Error(startRes.err || startRes.out);
    await until(async () => {
      const st = await runBub(['status', '--json']);
      if (st.code !== 0) return false;
      const parsed = JSON.parse(st.out);
      return parsed.bridge?.state === 'online';
    }, 'bridge online after restart', 20_000);

    const afterRestartRes = await runBub(
      ['chat', 'post', '--text', 'After daemon restart!', '--json'],
      { BUBAI_POST_TOKEN: captured.BUBAI_POST_TOKEN, BUBAI_IPC_SOCKET: captured.BUBAI_IPC_SOCKET },
    );
    expect(afterRestartRes.code).toBe(0);

    // 3. Security: tampered token & stdin alias attachment are rejected
    const [tokBody] = String(captured.BUBAI_POST_TOKEN).split('.');
    const tamperedRes = await runBub(
      ['chat', 'post', '--text', 'Should fail'],
      { BUBAI_POST_TOKEN: `${tokBody}.tampered`, BUBAI_IPC_SOCKET: captured.BUBAI_IPC_SOCKET },
    );
    expect(tamperedRes.code).not.toBe(0);
    expect(tamperedRes.err).toContain('Invalid BUBAI_POST_TOKEN signature');

    const stdinAliasRes = await runBub(
      ['chat', 'post', '--text', 'Bad file', '--file', '-'],
      { BUBAI_POST_TOKEN: captured.BUBAI_POST_TOKEN, BUBAI_IPC_SOCKET: captured.BUBAI_IPC_SOCKET },
    );
    expect(stdinAliasRes.code).not.toBe(0);
    expect(stdinAliasRes.err).toContain('stdin alias');

    // Verify all proactive messages landed in the channel
    const finalMessages = (await owner.getChannelMessages(channel.id, userId)).messages;
    expect(finalMessages.some((m) => m.content === 'Background job finished!')).toBe(true);
    expect(finalMessages.some((m) => m.content === 'After daemon restart!')).toBe(true);
  } finally {
    await runBub(['stop']).catch(() => {});
    ws?.close();
    server.kill();
    await server.exited;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);
