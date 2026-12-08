import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { registerTestUser } from './account-mailbox';
import { freePort } from './local-services';

import { resolveServerCommand } from '../helpers/spawn-server';

const REPO_ROOT = path.resolve(import.meta.dir, '../..');
const SERVER_CMD = resolveServerCommand();
const DESKTOP_TAURI_DIR = path.join(REPO_ROOT, 'apps/desktop/src-tauri');
const AUTH_SECRET = 'e2e-desktop-secret-0123456789abcdef0123456789';

function resolveCommonRepoRoot(): string | null {
  try {
    const raw = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!raw) return null;
    const commonGitDir = path.resolve(REPO_ROOT, raw);
    const parent = path.dirname(commonGitDir);
    return parent !== REPO_ROOT ? parent : null;
  } catch {
    return null;
  }
}

function findBuiltAppBundle(): string | null {
  const explicit = process.env.BUBAI_DESKTOP_APP_PATH?.trim();
  if (explicit && fs.existsSync(explicit)) return explicit;

  const tauriDirs = [DESKTOP_TAURI_DIR];
  const commonRoot = resolveCommonRepoRoot();
  if (commonRoot) {
    tauriDirs.push(path.join(commonRoot, 'apps/desktop/src-tauri'));
  }

  for (const tauriDir of tauriDirs) {
    for (const profile of ['release', 'debug']) {
      const candidate = path.join(tauriDir, 'target', profile, 'bundle/macos/BubAI.app');
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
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
  throw new Error(`Desktop E2E server did not become ready at ${url}`);
}

describe('BubAI Desktop (Tauri v2 · macOS) E2E', () => {
  const port = freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  let tempDir = '';
  let mailLogPath = '';
  let serverProc: ChildProcess | null = null;

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-desktop-e2e-'));
    mailLogPath = path.join(tempDir, 'account-mail.log');
    serverProc = spawn('sh', ['-c', 'exec "$1" "$2" > "$3"', 'desktop-e2e-server', SERVER_CMD.command, SERVER_CMD.args[0]!, mailLogPath], {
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
        BUBAI_BOT_TOKEN: 'desktop-e2e-bot-token',
        BUBAI_AUTH_REQUIRED: 'true',
        BUBAI_EMAIL_PASSWORD_ENABLED: 'true',
        BETTER_AUTH_URL: baseUrl,
        BETTER_AUTH_SECRET: AUTH_SECRET,
        CLOUDFLARE_ACCOUNT_ID: '',
        CLOUDFLARE_EMAIL_API_TOKEN: '',
        EMAIL_FROM: '',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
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

  it('allows tauri://localhost CORS, Bearer Token auth, and ?token= WebSocket handshake', async () => {
    // 1. CORS preflight from macOS WKWebView origin `tauri://localhost`
    const preflight = await fetch(`${baseUrl}/api/bootstrap`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'tauri://localhost',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'Authorization, Content-Type',
      },
    });
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'tauri://localhost');
    assert.equal(preflight.headers.get('access-control-allow-credentials'), 'true');

    // 2. Sign up & obtain Better Auth bearer token
    const signUpRes = await registerTestUser(
      baseUrl,
      'desktop-owner@example.com',
      'DesktopOwner',
      'desktop-password-123456',
      () => fs.readFileSync(mailLogPath, 'utf8'),
    );
    assert.equal(signUpRes.status, 200);
    const token = signUpRes.headers.get('set-auth-token');
    assert.ok(token, 'Expected set-auth-token header for WKWebView Bearer auth');

    // 3. Create & activate org using ONLY Bearer token (no cookies, matching WKWebView ITP)
    const createOrg = await fetch(`${baseUrl}/api/auth/organization/create`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'tauri://localhost',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ name: 'Desktop Org', slug: 'desktop-org' }),
    });
    assert.equal(createOrg.status, 200);
    const org = (await createOrg.json()) as { id: string };

    const setActive = await fetch(`${baseUrl}/api/auth/organization/set-active`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'tauri://localhost',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ organizationId: org.id }),
    });
    assert.equal(setActive.status, 200);

    // 4. Call /api/bootstrap from tauri://localhost with Bearer token only
    const bootRes = await fetch(`${baseUrl}/api/bootstrap`, {
      headers: {
        Origin: 'tauri://localhost',
        Authorization: `Bearer ${token}`,
      },
    });
    assert.equal(bootRes.status, 200);
    assert.equal(bootRes.headers.get('access-control-allow-origin'), 'tauri://localhost');
    const boot = (await bootRes.json()) as { channels: Array<{ id: string }> };
    assert.ok(boot.channels.length >= 1, 'Expected at least 1 default channel in org');

    // 5. Open WebSocket with ?token= query parameter (no cookies)
    const ws = new WebSocket(`${wsUrl}?token=${encodeURIComponent(token)}`);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Desktop WS open timeout')), 5000);
      ws.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error('Desktop WS error'));
      };
    });
    ws.close();
  });

  it('produces a valid BubAI.app macOS bundle with embedded sidecar and bubai:// URL scheme', () => {
    const appBundle = findBuiltAppBundle();
    assert.ok(appBundle, 'Expected built BubAI.app bundle under apps/desktop/src-tauri/target/*/bundle/macos');

    const mainBin = path.join(appBundle, 'Contents/MacOS/bubai-desktop');
    const sidecarBin = path.join(appBundle, 'Contents/MacOS/bub');
    const infoPlist = path.join(appBundle, 'Contents/Info.plist');

    assert.ok(fs.existsSync(mainBin), `Missing main binary: ${mainBin}`);
    assert.ok(fs.existsSync(sidecarBin), `Missing embedded sidecar binary: ${sidecarBin}`);
    assert.ok(fs.existsSync(infoPlist), `Missing Info.plist: ${infoPlist}`);

    const plistText = fs.readFileSync(infoPlist, 'utf8');
    assert.ok(plistText.includes('<string>bubai</string>'), 'Info.plist must register bubai:// URL scheme');

    // Execute embedded sidecar binary directly from inside BubAI.app
    const helpOut = execFileSync(sidecarBin, ['--help'], { encoding: 'utf8', timeout: 10_000 });
    assert.ok(helpOut.toLowerCase().includes('bub'), 'Embedded sidecar binary should respond to --help');
  });

  it('launches BubAI.app natively on macOS and stays healthy without crashing', async () => {
    const appBundle = findBuiltAppBundle();
    assert.ok(appBundle, 'Expected built BubAI.app bundle');
    const mainBin = path.join(appBundle, 'Contents/MacOS/bubai-desktop');

    let existingInstanceRunning = false;
    try {
      execFileSync('pgrep', ['-x', 'bubai-desktop'], { stdio: 'ignore' });
      existingInstanceRunning = true;
    } catch {
      existingInstanceRunning = false;
    }

    const child = spawn(mainBin, [], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env },
    });
    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    try {
      // Wait 2.5s to confirm the Tauri host + WKWebView + menu + tray initialize cleanly without panicking
      await new Promise((r) => setTimeout(r, 2500));
      if (existingInstanceRunning) {
        // tauri-plugin-single-instance cleanly hands off to the running primary instance and exits 0.
        assert.ok(
          child.exitCode === null || child.exitCode === 0,
          `BubAI.app crashed during single-instance handoff with code=${child.exitCode}. stderr=${stderr}`,
        );
      } else {
        assert.equal(child.exitCode, null, `BubAI.app exited early with code=${child.exitCode}. stderr=${stderr}`);
      }
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise((r) => setTimeout(r, 300));
      }
    }
  });
});
