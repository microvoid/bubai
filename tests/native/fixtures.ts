// Starts disposable HTTP/WS backends for the iOS Maestro suite.
import { mkdtempSync, mkdirSync, openSync, closeSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolveServerCommand } from '../helpers/spawn-server';
import { join, resolve } from 'node:path';
import { registerTestUser } from '../e2e/account-mailbox';
import { networkFixture } from './network-fixture';
import { seedNativeWorkspace } from './seed-workspace';
import type { ParityContext } from './parity-context';
import { startParityTerminal } from './parity-terminal';

const root = mkdtempSync(join(tmpdir(), 'bubai-native-fixtures-'));
const children: ReturnType<typeof Bun.spawn>[] = [];
const openPort = Number(process.env.NATIVE_OPEN_PORT || 4291);
const authPort = Number(process.env.NATIVE_AUTH_PORT || 4292);
let strictProxy: ReturnType<typeof networkFixture> | undefined;
let faultProxy: ReturnType<typeof networkFixture> | undefined;
const parityPlatform = process.env.NATIVE_PARITY_PLATFORM;
const terminal = parityPlatform === 'ios' || parityPlatform === 'android'
  ? startParityTerminal({ ['native-terminal-' + parityPlatform]: 'parity-' + parityPlatform + '-assistant' })
  : undefined;
const cleanup: Array<() => void | Promise<void>> = [];
let stopping: Promise<void> | undefined;
function stop() {
  return stopping ??= stopServices();
}
async function stopServices() {
  for (const callback of cleanup.reverse()) await callback();
  await terminal?.stop(true);
  await strictProxy?.stop(true);
  await faultProxy?.stop(true);
  for (const child of children) child.kill();
  await Promise.all(children.map((child) => child.exited));
  rmSync(root, { recursive: true, force: true });
}
// Startup can also be interrupted, before the fixture manifest has been written.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => { void stop().finally(() => process.exit(0)); });
}
async function start(port: number, authRequired: boolean) {
  const url = `http://127.0.0.1:${port}`;
  const cwd = join(root, String(port));
  mkdirSync(cwd);
  const logPath = join(cwd, 'server.log');
  const log = openSync(logPath, 'w');
  const serverCmd = resolveServerCommand();
  const child = Bun.spawn([serverCmd.command, ...serverCmd.args], {
    cwd,
    stdout: log,
    stderr: 'inherit',
    env: {
      ...process.env,
      PORT: String(port),
      BUBAI_BIND_HOST: '127.0.0.1',
      DATABASE_URL: '',
      BUZZ_BOT_TOKEN: '',
      S3_BUCKET: '',
      UPLOAD_DIR: join(cwd, 'uploads'),
      BETTER_AUTH_URL: url,
      BETTER_AUTH_SECRET: crypto.randomUUID(),
      BUBAI_AUTH_REQUIRED: String(authRequired),
      BUBAI_EMAIL_PASSWORD_ENABLED: 'true',
      BOTMUX_ENDPOINT: terminal?.url.origin ?? 'http://127.0.0.1:19998',
      EMAIL_FROM: '',
      CLOUDFLARE_ACCOUNT_ID: '',
      CLOUDFLARE_EMAIL_API_TOKEN: '',
    },
  });
  closeSync(log);
  children.push(child);
  // Read the child's own startup line before sending any requests to this port.
  for (let n = 0; n < 900; n++) {
    if (child.exitCode !== null) throw new Error(`Fixture server exited on port ${port}`);
    if (readFileSync(logPath, 'utf8').includes('server listening on')) return { url, logPath };
    await Bun.sleep(100);
  }
  throw new Error('Fixture startup timed out');
}
try {
  const open = await start(openPort, false);
  const strict = await start(authPort, true);
  const workspace = await seedNativeWorkspace(open.url);
  faultProxy = networkFixture(open.url, workspace.DISCUSSION, workspace.ROOT_MESSAGE);
  strictProxy = networkFixture(strict.url, workspace.DISCUSSION, workspace.ROOT_MESSAGE);
  console.log('AUTH_FAULT_SERVER=' + strictProxy.url.origin);
  console.log('FAULT_SERVER=' + faultProxy.url.origin);
  for (const [key, value] of Object.entries(workspace)) console.log(key + '=' + value);
  const response = await registerTestUser(
    strict.url,
    'native-ui@example.test',
    'Native Test',
    'Demo-password-1234',
    () => readFileSync(strict.logPath, 'utf8'),
  );
  if (!response.ok) throw new Error('Fixture sign-in failed');
  for (const who of ['owner', 'guest']) {
    const email = `roster-${who}@example.test`;
    const account = await registerTestUser(strict.url, email, 'Roster ' + who, 'Demo-password-1234',
      () => readFileSync(strict.logPath, 'utf8'));
    const org = await fetch(strict.url + '/api/auth/organization/create', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: strict.url,
        Authorization: 'Bearer ' + account.headers.get('set-auth-token') },
      body: JSON.stringify({ name: 'Roster ' + who, slug: 'roster-' + who }),
    });
    if (!org.ok) throw new Error('Could not prepare roster account ' + who);
  }
  console.log(
    `OPEN_SERVER=${open.url}\nAUTH_SERVER=${strict.url}\nTEST_EMAIL=native-ui@example.test\nTEST_PASSWORD=Demo-password-1234`,
  );
  const platform = process.env.NATIVE_PARITY_PLATFORM;
  if (platform === 'ios' || platform === 'android') {
    const { prepareAuth, handleAuth } = await import('./parity-auth');
    const core = await import('./parity-core');
    const token = response.headers.get('set-auth-token');
    if (!token) throw new Error('Expected a signed-in native fixture owner');
    const { user } = await response.json();
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Origin: strict.url };
    const org = await fetch(strict.url + '/api/auth/organization/create', {
      method: 'POST', headers, body: JSON.stringify({ name: 'Native Workspace', slug: 'native-parity' }),
    });
    if (!org.ok) throw new Error('Could not create the native acceptance workspace: ' + org.status);
    const { id: organizationId } = await org.json();
    const active = await fetch(strict.url + '/api/auth/organization/set-active', {
      method: 'POST', headers, body: JSON.stringify({ organizationId }),
    });
    if (!active.ok) throw new Error('Could not select the native acceptance workspace');
    const ctx: ParityContext = {
      platform, strictUrl: strict.url, openUrl: open.url,
      owner: { userId: user.id, token, email: user.email, organizationId },
      readMail: () => readFileSync(strict.logPath, 'utf8'),
      onCleanup: callback => { cleanup.push(callback); },
    };
    const controller = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path.startsWith('/auth/')) return (await handleAuth(request, ctx)) ?? new Response(null, { status: 404 });
        if (path.startsWith('/core/') && core.handleCore) return (await core.handleCore(request, ctx)) ?? new Response(null, { status: 404 });
        return new Response(null, { status: 404 });
      },
    });
    cleanup.push(() => { controller.stop(true); });
    const values = {
      ...workspace, OPEN_SERVER: open.url, AUTH_SERVER: strict.url, TEST_EMAIL: user.email,
      TEST_PASSWORD: 'Demo-password-1234', FAULT_SERVER: faultProxy.url.origin,
      AUTH_FAULT_SERVER: strictProxy.url.origin, CONTROL_URL: controller.url.origin,
      ...await prepareAuth(ctx), ...await core.prepareCore(ctx),
    };
    const envFile = process.env.NATIVE_PARITY_ENV;
    if (!envFile) throw new Error('Set NATIVE_PARITY_ENV to a temporary file path');
    writeFileSync(envFile + '.tmp', JSON.stringify(values), { mode: 0o600 });
    renameSync(envFile + '.tmp', envFile);
  }
  await new Promise<void>(() => {});
} finally {
  await stop();
}
