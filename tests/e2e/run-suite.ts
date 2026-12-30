import { freePort, viteCommand } from './local-services';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { resolveServerCommand } from '../helpers/spawn-server';
import { BubaiClient } from '../../packages/chat-client/src';

// Four browser suites use a shared, anonymous community with an agent and a message.
// Start a disposable copy for this run, including the loopback webhook used by the unread test.
const root = resolve(import.meta.dir, '../..');
const directory = mkdtempSync(join(tmpdir(), 'bubai-web-e2e-'));
const processes: ReturnType<typeof Bun.spawn>[] = [];
async function start(name: string, url: string, cmd: string[], cwd: string, env: Record<string, string>) {
  const file = join(directory, name + '.log');
  const log = openSync(file, 'w');
  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn(cmd, { cwd, env: { ...process.env, ...env }, stdout: log, stderr: log });
    processes.push(child);
  } finally {
    closeSync(log);
  }
  const deadline = Date.now() + 90_000;
  while (child.exitCode == null && Date.now() < deadline) {
    if (await fetch(url, { signal: AbortSignal.timeout(1000) }).then(r => r.ok).catch(() => false)) return;
    await Bun.sleep(150);
  }
  throw new Error(name + ' did not start. ' + readFileSync(file, 'utf8').slice(-3000));
}
function stop() {
  for (const child of [...processes].reverse()) if (child.exitCode == null) child.kill();
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
try {
  const port = freePort();
  let api = process.env.E2E_API_URL;
  let web = process.env.E2E_WEB_URL;
  if (!api && !web) {
    api = 'http://127.0.0.1:' + port;
    const webPort = freePort();
    web = 'http://127.0.0.1:' + webPort;
    const serverCmd = resolveServerCommand();
    await start('server', api + '/healthz', [serverCmd.command, ...serverCmd.args], directory, {
      PORT: String(port), NODE_ENV: 'test', BUBAI_BIND_HOST: '127.0.0.1', DATABASE_URL: '', UPLOAD_DIR: join(directory, 'uploads'),
      S3_BUCKET: '', BOTMUX_DISABLED: 'true', BUBAI_BOT_TOKEN: '', BUBAI_AUTH_REQUIRED: 'false',
      BUBAI_ALLOW_LOCAL_WEBHOOKS: 'true', BETTER_AUTH_URL: api, BETTER_AUTH_TRUSTED_ORIGINS: web,
      BETTER_AUTH_SECRET: crypto.randomUUID(), CLOUDFLARE_ACCOUNT_ID: '', EMAIL_FROM: '', CLOUDFLARE_EMAIL_API_TOKEN: '',
    });
    const client = new BubaiClient({ baseUrl: api });
    const { agent } = await client.provisionAgent({ name: 'Local Browser Fixture', adapterType: 'gateway', channelName: 'general', autoReply: false });
    await client.sendBotMessage({ botId: agent.id, channelName: 'general', content: 'General discussion' });
    await start('web', web, viteCommand(webPort, join(directory, 'vite-cache')),
      join(root, 'apps/web'), { VITE_SERVER_URL: api, VITE_CDN_BASE: '' });
  }
  const targets = process.argv.slice(2);
  const suiteEnv: Record<string, string | undefined> = {
    ...process.env,
    NODE_ENV: 'test',
    VITE_CDN_BASE: '',
    ...(api && { E2E_API_URL: api }),
    ...(web && { E2E_WEB_URL: web }),
  };
  delete suiteEnv.BUBAI_TURN_CONTEXT_FILE;
  delete suiteEnv.BUBAI_POST_TOKEN;
  delete suiteEnv.BUBAI_IPC_SOCKET;
  const suite = Bun.spawn([process.execPath, 'test', '--parallel=1', '--timeout', '95000', ...(targets.length ? targets : ['./tests/e2e'])], {
    cwd: root, env: suiteEnv, stdout: 'inherit', stderr: 'inherit',
  });
  processes.push(suite);
  process.exitCode = await suite.exited;
} finally {
  stop();
  await Promise.all(processes.map(child => child.exited));
  rmSync(directory, { recursive: true, force: true });
}
