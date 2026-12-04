import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BubaiClient } from '../../packages/chat-client/src';
import { resolveServerCommand } from '../helpers/spawn-server';
import { registerTestUser } from './account-mailbox';
import { openBrowser } from './channel-history-fixture';
import { freePort } from './local-services';

const root = path.resolve(import.meta.dir, '../..');

async function until<T>(fn: () => Promise<T | undefined | false>, label: string, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await Bun.sleep(60);
  }
  throw new Error('Timed out: ' + label);
}

test('Real Web + API + CLI E2E: bub restart drains active turn cleanly from Web chat, respawns new PID, and force bub stop reports interrupted immediately', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-graceful-restart-e2e-'));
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

  const bubBin = path.join(dir, 'bub');
  fs.writeFileSync(bubBin, `#!/bin/sh\nexec "${process.execPath}" "${bundle}" "$@"\n`, { mode: 0o700 });

  const restartOutputFile = path.join(dir, 'restart-output.json');
  const longTaskStartedFile = path.join(dir, 'long-task.started');

  // Direct CLI fixture simulating an agent running inside a real Web-initiated turn:
  // 1) "升级并重启" -> executes `bub restart --json` mid-turn, waits briefly, then delivers final reply.
  // 2) "重启后验证" -> confirms the new daemon PID is alive and serving turns.
  // 3) "长任务强停" -> signals started and sleeps so the test can invoke force `bub stop`.
  const claudeFixture = `#!/usr/bin/env node
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const prompt = fs.readFileSync(0, 'utf8');
const latest = prompt.split('发送了消息：').pop() || prompt;

if (latest.includes('长任务强停')) {
  if (fs.existsSync(${JSON.stringify(longTaskStartedFile)})) {
    setTimeout(() => {
      console.log(JSON.stringify({ type: 'system', session_id: 'restart-session-3-retry' }));
      console.log(JSON.stringify({
        type: 'result',
        subtype: 'success',
        result: '重试成功，原气泡已原地更新！',
        session_id: 'restart-session-3-retry',
      }));
      process.exit(0);
    }, 250);
  } else {
    fs.writeFileSync(${JSON.stringify(longTaskStartedFile)}, String(process.pid));
    console.log(JSON.stringify({ type: 'system', session_id: 'restart-session-3' }));
    setTimeout(() => process.exit(0), 60_000);
  }
} else if (latest.includes('重启后验证')) {
  console.log(JSON.stringify({ type: 'system', session_id: 'restart-session-2' }));
  console.log(JSON.stringify({
    type: 'result',
    subtype: 'success',
    result: '新进程在线，重启验证通过！',
    session_id: 'restart-session-2',
  }));
  process.exit(0);
} else if (latest.includes('升级并重启')) {
  const out = execFileSync('bub', ['restart', '--json'], { encoding: 'utf8', env: process.env });
  fs.writeFileSync(${JSON.stringify(restartOutputFile)}, out);
  setTimeout(() => {
    console.log(JSON.stringify({ type: 'system', session_id: 'restart-session-1' }));
    console.log(JSON.stringify({
      type: 'result',
      subtype: 'success',
      result: '优雅重启已预约，本轮回复已完整送达！',
      session_id: 'restart-session-1',
    }));
    process.exit(0);
  }, 350);
} else {
  console.log(JSON.stringify({ type: 'system', session_id: 'restart-session-default' }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'ok', session_id: 'restart-session-default' }));
  process.exit(0);
}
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

  let browser: Awaited<ReturnType<typeof openBrowser>> | undefined;
  browser = await openBrowser(serverUrl);
  const webOrigin = new URL(browser.url).origin;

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
      BETTER_AUTH_TRUSTED_ORIGINS: webOrigin,
      BETTER_AUTH_SECRET: 'graceful-restart-e2e-secret-forty-characters',
      BUBAI_EMAIL_PASSWORD_ENABLED: 'true',
      CLOUDFLARE_ACCOUNT_ID: '',
      CLOUDFLARE_EMAIL_API_TOKEN: '',
      EMAIL_FROM: '',
      NODE_ENV: 'test',
      BUZZ_BOT_TOKEN: '',
    },
    stdout: Bun.file(path.join(dir, 'server.log')),
    stderr: Bun.file(path.join(dir, 'server.stderr')),
  });

  async function runBub(args: string[]) {
    const invocation = crypto.randomUUID();
    const outFile = path.join(dir, invocation + '.stdout');
    const errFile = path.join(dir, invocation + '.stderr');
    const proc = Bun.spawn([process.execPath, bundle, ...args], {
      env,
      stdout: Bun.file(outFile),
      stderr: Bun.file(errFile),
    });
    const code = await proc.exited;
    return {
      code,
      out: fs.readFileSync(outFile, 'utf8'),
      err: fs.readFileSync(errFile, 'utf8'),
    };
  }

  try {
    await until(
      () => {
        if (server.exitCode !== null) throw new Error(fs.readFileSync(path.join(dir, 'server.stderr'), 'utf8'));
        return fetch(serverUrl + '/healthz').then((r) => r.ok, () => false);
      },
      'real API server startup',
      75_000,
    );

    // Register real test user + workspace org, then configure local bub + Direct agent "Restart Bot"
    const email = `restart-e2e-${Date.now()}@example.test`;
    const password = 'RestartE2ePassword123!';
    const signup = await registerTestUser(
      serverUrl,
      email,
      'Restart Tester',
      password,
      () => fs.readFileSync(path.join(dir, 'server.log'), 'utf8'),
    );
    expect(signup.status).toBe(200);
    const identity = (await signup.json()) as { token?: string; user: { id: string } };
    const token = signup.headers.get('set-auth-token') ?? identity.token;
    expect(token).toBeTruthy();
    env.BUBAI_TOKEN = token!;

    const authHeaders = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token, Origin: serverUrl };
    const createdOrg = await fetch(serverUrl + '/api/auth/organization/create', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ name: 'Restart E2E Org', slug: `restart-e2e-${Date.now()}` }),
    });
    expect(createdOrg.status).toBe(200);
    const org = (await createdOrg.json()) as { id: string };
    await fetch(serverUrl + '/api/auth/organization/set-active', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ organizationId: org.id }),
    });

    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ serverUrl, token }));
    const addRes = await runBub([
      'agent', 'add', '--cli', 'claude',
      '--name', 'Restart Bot',
      '--cwd', dir,
      '--permission', 'full-access',
      '--json',
    ]);
    if (addRes.code !== 0) throw new Error(`bub agent add failed: ${addRes.err || addRes.out}`);

    // Wait for daemon to be online and capture its initial PID
    const initialStatus = await until(async () => {
      const res = await runBub(['status', '--json']);
      if (res.code !== 0) return false;
      try {
        const parsed = JSON.parse(res.out);
        return parsed.bridge?.state === 'online' && parsed.bridge?.pid ? parsed.bridge : false;
      } catch {
        return false;
      }
    }, 'initial bub daemon online', 20_000);
    const oldPid = Number(initialStatus.pid);
    expect(oldPid).toBeGreaterThan(0);

    // Ensure a channel exists and Restart Bot is a member
    const apiClient = new BubaiClient({ baseUrl: serverUrl, token });
    const boot = await apiClient.bootstrap();
    const bot = boot.participants.find((p) => p.role === 'agent' && p.name === 'Restart Bot');
    expect(bot).toBeTruthy();
    const channel = boot.channels.find((c) => c.kind === 'channel') ?? (await apiClient.createChannel({ name: 'restart-e2e' })).channel;
    await apiClient.upsertChannelMember(channel.id, { agentId: bot!.id, autoReply: false });

    // Sign in inside the real Chrome Web UI using real email/password
    const { page } = browser;
    const screenshotDir = process.env.BUBAI_E2E_SCREENSHOT_DIR;
    if (screenshotDir) {
      fs.mkdirSync(screenshotDir, { recursive: true });
    }
    async function captureScreenshot(filename: string) {
      if (!screenshotDir) return;
      await Bun.sleep(300);
      const { data } = (await page.send('Page.captureScreenshot', { format: 'png' })) as { data: string };
      fs.writeFileSync(path.join(screenshotDir, filename), Buffer.from(data, 'base64'));
    }
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 820,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await page.send('Page.navigate', { url: browser.url });
    await until(() => page.eval<boolean>(`document.readyState === 'complete'`), 'Web initial document load', 20_000);
    const signedIn = await page.eval<boolean>(`(async () => {
      const res = await fetch(${JSON.stringify(`${serverUrl}/api/auth/sign-in/email`)}, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ email: ${JSON.stringify(email)}, password: ${JSON.stringify(password)} }),
      });
      return res.ok;
    })()`);
    expect(signedIn).toBe(true);
    await page.send('Page.navigate', { url: `${browser.url}#channel=${channel.id}` });
    await page.send('Page.reload');

    // Wait for composer to be mounted in the real Web UI (click channel if needed)
    try {
      await until(
        () =>
          page.eval<boolean>(`(() => {
            if (document.querySelector('[data-composer-dock] [contenteditable="true"]')) return true;
            const ch = [...document.querySelectorAll('button, a')].find(el => el.textContent?.includes(${JSON.stringify(channel.name)}));
            if (ch) ch.click();
            return false;
          })()`),
        'Web composer visible',
        25_000,
      );
    } catch (err) {
      const diag = await page.eval(`({ hash: location.hash, text: document.body.innerText.slice(0, 400) })`);
      console.error('WEB E2E DIAG:', JSON.stringify(diag));
      throw err;
    }

    async function sendFromWebComposer(text: string) {
      await page.eval(`(() => {
        const el = document.querySelector('[data-composer-dock] [contenteditable="true"]');
        el?.focus();
      })()`);
      await page.send('Input.insertText', { text });
      await Bun.sleep(120);
      // Dismiss any @mention autocomplete menu so Enter submits the message
      await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      await Bun.sleep(50);
      await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    }

    // === Scenario 1: Send from Web UI -> Agent invokes `bub restart --json` mid-turn -> reply still arrives cleanly ===
    await sendFromWebComposer('@Restart Bot 升级并重启 bub');

    // Verify in REAL Web UI DOM that the full final reply arrived (not "等待回复超时", not interrupted)
    await until(
      () => page.eval<boolean>(`document.body.innerText.includes('优雅重启已预约，本轮回复已完整送达！')`),
      'Turn 1 final reply rendered in Web UI',
      25_000,
    );
    const webTextAfterTurn1 = await page.eval<string>(`document.body.innerText`);
    expect(webTextAfterTurn1).toContain('优雅重启已预约，本轮回复已完整送达！');
    expect(webTextAfterTurn1).not.toContain('等待回复超时');
    await captureScreenshot('01-graceful-restart-turn1.png');

    // Verify `bub restart --json` inside the turn reported draining + restartScheduled
    const restartJson = JSON.parse(fs.readFileSync(restartOutputFile, 'utf8'));
    expect(restartJson.ok).toBe(true);
    expect(restartJson.draining).toBe(true);
    expect(restartJson.restartScheduled).toBe(true);
    expect(restartJson.previousPid).toBe(oldPid);

    // Verify the daemon ACTUALLY respawned with a new PID and came back online
    const nextStatus = await until(async () => {
      const res = await runBub(['status', '--json']);
      if (res.code !== 0) return false;
      try {
        const parsed = JSON.parse(res.out);
        return parsed.bridge?.state === 'online' && parsed.bridge?.pid && parsed.bridge.pid !== oldPid
          ? parsed.bridge
          : false;
      } catch {
        return false;
      }
    }, 'new bub daemon PID online after drain restart', 25_000);
    expect(nextStatus.pid).not.toBe(oldPid);

    // === Scenario 2: Send follow-up from Web UI -> handled by the NEW daemon PID ===
    await sendFromWebComposer('@Restart Bot 重启后验证在线');
    await until(
      () => page.eval<boolean>(`document.body.innerText.includes('新进程在线，重启验证通过！')`),
      'Turn 2 reply from respawned daemon rendered in Web UI',
      25_000,
    );
    await captureScreenshot('02-new-pid-online-turn2.png');

    // === Scenario 3: Force `bub stop` during an active turn -> Web UI immediately shows interrupted ===
    await sendFromWebComposer('@Restart Bot 长任务强停');
    await until(() => Promise.resolve(fs.existsSync(longTaskStartedFile)), 'Long task started', 15_000);

    const stopRes = await runBub(['stop', '--json']);
    if (stopRes.code !== 0) {
      throw new Error(`bub stop failed (code=${stopRes.code}): stdout=${stopRes.out} stderr=${stopRes.err}`);
    }
    expect(stopRes.code).toBe(0);

    await until(
      () => page.eval<boolean>(`document.body.innerText.includes('本地 bub 已停止/重启，本次回复已中断')`),
      'Force-stopped turn settled immediately as interrupted in Web UI',
      10_000,
    );
    await until(
      () => page.eval<boolean>(`Boolean(document.querySelector('[data-retry-agent-turn]'))`),
      'Retry button rendered beneath interrupted bot message',
      5_000,
    );
    await captureScreenshot('03-force-stop-interrupted-turn3.png');

    // === Scenario 4: Bring daemon back online and click Retry button in Web UI -> in-place reset & completion ===
    const startAgain = await runBub(['start', '--json']);
    expect(startAgain.code).toBe(0);
    await until(async () => {
      const res = await runBub(['status', '--json']);
      if (res.code !== 0) return false;
      try {
        const parsed = JSON.parse(res.out);
        return parsed.bridge?.state === 'online';
      } catch {
        return false;
      }
    }, 'bub daemon back online before retry', 20_000);

    const beforeRetryMessages = (await apiClient.getChannelMessages(channel.id)).messages;
    const interruptedMsg = beforeRetryMessages.find(
      (m) => m.senderRole === 'agent' && m.card?.status === 'interrupted',
    );
    expect(interruptedMsg).toBeTruthy();

    await page.eval(`(() => {
      const btn = document.querySelector('[data-retry-agent-turn]');
      if (!btn) throw new Error('Retry button not found');
      btn.click();
    })()`);

    await until(
      () => page.eval<boolean>(`document.body.innerText.includes('重试成功，原气泡已原地更新！')`),
      'Retried turn completed in-place in Web UI',
      25_000,
    );
    const hasOldError = await page.eval<boolean>(
      `document.body.innerText.includes('本地 bub 已停止/重启，本次回复已中断')`,
    );
    expect(hasOldError).toBe(false);
    const hasRetryButtonAfter = await page.eval<boolean>(
      `Boolean(document.querySelector('[data-retry-agent-turn]'))`,
    );
    expect(hasRetryButtonAfter).toBe(false);

    const afterRetryMessages = (await apiClient.getChannelMessages(channel.id)).messages;
    expect(afterRetryMessages.length).toBe(beforeRetryMessages.length);
    const updatedMsg = afterRetryMessages.find((m) => m.id === interruptedMsg!.id);
    expect(updatedMsg?.card?.status).toBe('completed');
    expect(updatedMsg?.content).toContain('重试成功，原气泡已原地更新！');
    await captureScreenshot('04-retry-in-place-completed.png');
  } finally {
    await runBub(['stop']).catch(() => {});
    await browser?.close().catch(() => {});
    server.kill();
    await server.exited.catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);
