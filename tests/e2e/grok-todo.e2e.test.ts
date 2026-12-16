import { resolveServerCommand } from '../helpers/spawn-server';
import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BubaiClient } from '../../packages/chat-client/src';
import { registerTestUser } from './account-mailbox';
import { applyBrowserLocale, CHROME_HEADLESS_ISOLATION_ARGS, CHROME_NO_KEYCHAIN_ARGS, chromeLangArg, CdpSession, findChromeBinary } from './browser-cdp';
import { runGrokTodoUi, verifyTodoPage } from './grok-todo-ui-flow';

const root = path.resolve(import.meta.dir, '../..');
const fixtures = path.join(import.meta.dir, 'fixtures');
const snapshot = path.join(fixtures, 'grok-todo.snapshot.json');
const title = 'Orchard Desk';
const seed = 'Water the basil';
const brief = `# Todo project brief

Project title: ${title}
Initial task: ${seed}

A standalone, offline HTML todo app. Start with adding and completing tasks.
Then add deletion and persist the list after a refresh. No external assets or dependencies.
`;
const prompts = [
  'Read the attached project brief with your built-in file reader. Reply with the exact project title and initial task from the brief. We will build it in the next message; please only summarize for now.',
  'Build the first version we just discussed. In this workspace create todo/index.html as a self-contained HTML/CSS/JS app with that exact visible title and initial task. Add tasks with a textbox #new-todo labeled New task and a button #add-todo labeled Add. Each task should be an li with a completion checkbox. Leave deletion and refresh persistence for the next step. Use built-in file tools, no shell or external dependencies. Reply with TODO-CREATED when saved.',
  'Update the same todo/index.html. Add a Delete button to each task and persist additions, checked state and deletions in localStorage across reloads. Keep the title, seed and previous controls. Use built-in file tools, no shell or external dependencies. Reply with TODO-UPDATED when saved.',
] as const;

function freePort() {
  const socket = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const port = socket.port;
  socket.stop(true);
  return port;
}

function runNode(args: string[], cwd: string, env: Record<string, string>) {
  const p = spawnSync(Bun.which('node')!, args, { cwd, env, encoding: 'utf8', timeout: 60_000 });
  if (p.error) throw p.error;
  if (p.status !== 0) throw new Error((p.stderr || p.stdout).trim() || 'Node process failed');
  return p.stdout;
}

async function ready(url: string, process: ReturnType<typeof Bun.spawn>) {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    if (process.exitCode !== null) throw new Error('Service exited before it was ready at ' + url);
    if (await fetch(url).then(r => r.ok, () => false)) return;
    await Bun.sleep(200);
  }
  throw new Error('Service did not become ready at ' + url);
}

test('build a Todo app through BubAI chat and the Grok Direct bridge', async () => {
  const mode = process.env.BUBAI_GROK_TODO || 'replay';
  if (mode !== 'record' && mode !== 'replay') throw new Error('BUBAI_GROK_TODO must be record or replay');
  if (mode === 'replay' && !existsSync(snapshot)) throw new Error('The checked-in Grok Todo snapshot is missing');
  const realGrok = mode === 'record' ? Bun.which('grok') : null;
  if (mode === 'record' && !realGrok) throw new Error('Recording needs an installed, signed-in Grok CLI');
  const chrome = findChromeBinary();
  if (!chrome) throw new Error('Install Chrome/Chromium or set CHROME_PATH for this browser test');
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'bub-grok-todo-')));
  const workspace = path.join(dir, 'workspace');
  const state = path.join(dir, 'tape-state');
  const bin = path.join(dir, 'bin');
  const home = path.join(dir, 'home');
  const temp = path.join(dir, 'tmp');
  for (const folder of [workspace, state, bin, home, temp]) mkdirSync(folder);
  const attachmentPath = path.join(dir, 'todo-brief.md');
  writeFileSync(attachmentPath, brief);
  const tape = mode === 'record' ? path.join(dir, 'recorded.json') : snapshot;
  const env = {
    HOME: home, PATH: process.env.PATH!, TMPDIR: temp, LANG: 'en_US.UTF-8', NODE_ENV: 'test',
    npm_config_offline: 'true', npm_config_update_notifier: 'false',
  };
  const api = 'http://127.0.0.1:' + freePort();
  const web = 'http://127.0.0.1:' + freePort();
  const chromePort = freePort();
  const processes: ReturnType<typeof Bun.spawn>[] = [];
  let browser: CdpSession | undefined;
  let stopBridge: (() => void) | undefined;
  let preview: ReturnType<typeof Bun.serve> | undefined;
  let ok = false;
  try {
    const log = path.join(dir, 'server.log');
    const serverCmd = resolveServerCommand();
    const server = Bun.spawn([serverCmd.command, ...serverCmd.args], {
      cwd: dir, env: { ...env, PORT: new URL(api).port, BETTER_AUTH_URL: api, BETTER_AUTH_TRUSTED_ORIGINS: web,
        BETTER_AUTH_SECRET: 'grok-todo-local-test-secret-forty-characters', DATABASE_URL: '',
        BUBAI_AUTH_REQUIRED: 'true', BUBAI_EMAIL_PASSWORD_ENABLED: 'true', BOTMUX_DISABLED: 'true' },
      stdout: Bun.file(log), stderr: Bun.file(path.join(dir, 'server.stderr')),
    });
    processes.push(server);
    await ready(api + '/healthz', server);
    const login = await registerTestUser(api, 'owner@todo.example', 'Todo Owner', 'local-todo-owner-password', () => readFileSync(log, 'utf8'));
    expect(login.status).toBe(200);
    const token = login.headers.get('set-auth-token')!;
    const ownerId = (await login.json()).user.id;
    const sdk = new BubaiClient({ baseUrl: api, token });
    const org = async (route: string, body: object) => {
      const res = await fetch(api + '/api/auth/organization/' + route, {
        method: 'POST', headers: { Authorization: 'Bearer ' + token, Origin: api, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
      return res.json();
    };
    const { id } = await org('create', { name: 'Todo team', slug: 'todo-team' });
    await org('set-active', { organizationId: id });
    const { channel } = await sdk.createChannel({ name: 'todo-project', userId: ownerId });
    const bundle = path.join(dir, 'bub.mjs');
    const cliRoot = path.join(root, 'apps/cli');
    const build = Bun.spawn(['npm', 'run', 'build', '--', '--outfile=' + bundle], { cwd: cliRoot, env, stdout: 'ignore', stderr: 'inherit' });
    expect(await build.exited).toBe(0);
    copyFileSync(path.join(fixtures, 'grok-todo-acp.cjs'), path.join(bin, 'grok'));
    chmodSync(path.join(bin, 'grok'), 0o700);
    const cliEnv = {
      ...env, ...(realGrok ? { HOME: process.env.HOME!, BUBAI_TEST_GROK_BINARY: realGrok,
        ...(process.env.XAI_API_KEY ? { XAI_API_KEY: process.env.XAI_API_KEY } : {}) } : {}),
      PATH: bin + path.delimiter + env.PATH, BUBAI_URL: api, BUBAI_TOKEN: token, BUBAI_CONFIG_DIR: path.join(dir, 'config'),
      BUBAI_TEST_GROK_MODE: mode, BUBAI_TEST_GROK_TAPE: tape, BUBAI_TEST_GROK_STATE: state,
    };
    const bub = (...args: string[]) => runNode([bundle, ...args], workspace, cliEnv);
    stopBridge = () => { bub('stop'); };
    bub('start', '--mode', 'direct', '--cli', 'grok', '--name', 'TodoGrok', '--cwd', workspace,
      '--permission', 'workspace-write', '--channel', channel.id, '--turn-timeout-ms', '240000');
    const status = JSON.parse(bub('status', '--json')).bridge;
    expect(status.mode).toBe('direct');
    const agent = (await sdk.listAgents()).agents.find(a => a.name === 'TodoGrok');
    expect(agent?.id).toBeTruthy();
    const vite = Bun.spawn(['node', 'node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', new URL(web).port, '--strictPort'], {
      cwd: path.join(root, 'apps/web'), env: { ...env, VITE_SERVER_URL: api }, stdout: 'ignore', stderr: 'inherit',
    });
    processes.push(vite);
    await ready(web, vite);
    processes.push(Bun.spawn([chrome, '--headless=new', '--disable-gpu', '--no-first-run', '--no-sandbox',
      chromeLangArg('en'),
      ...CHROME_NO_KEYCHAIN_ARGS, ...CHROME_HEADLESS_ISOLATION_ARGS,
      '--window-size=1440,960', '--remote-debugging-port=' + chromePort, '--user-data-dir=' + path.join(dir, 'chrome'), 'about:blank'],
      { env, stdout: 'ignore', stderr: 'ignore' }));
    browser = await CdpSession.connect(chromePort);
    await browser.send('Page.enable');
    await applyBrowserLocale(browser, 'en');
    console.log('Connected to local Chrome; signing in to the test workspace.');
    for (const cookie of login.headers.getSetCookie()) {
      const pair = cookie.split(';')[0], equals = pair.indexOf('=');
      await browser.send('Network.setCookie', { url: api, name: pair.slice(0, equals), value: pair.slice(equals + 1), path: '/' });
    }
    console.log('Opening the Todo project channel.');
    await browser.send('Page.navigate', { url: web + '/channel/' + channel.id });
    const replies = await runGrokTodoUi({ browser, sdk, channelId: channel.id, agentId: agent!.id, ownerId,
      workspace, attachmentPath, prompts, replyMarkers: [seed, 'TODO-CREATED', 'TODO-UPDATED'] });
    expect(replies[0].content).toContain(title);
    const html = path.join(workspace, 'todo/index.html');
    expect(realpathSync(html)).toBe(html);
    preview = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(req) {
      if (new URL(req.url).pathname !== '/todo/') return new Response(null, { status: 404 });
      return new Response(Bun.file(html), { headers: { 'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'" } });
    } });
    await browser.send('Network.clearBrowserCookies');
    await verifyTodoPage(browser, preview.url.href + 'todo/', seed);
    expect(await browser.eval('document.body.innerText')).toContain(title);
    const cursor = JSON.parse(readFileSync(path.join(state, 'cursor.json'), 'utf8'));
    expect(cursor.completed).toBe(3);
    const { turns } = JSON.parse(readFileSync(tape, 'utf8')) as {
      turns: { open: string; session: string; stopReason: string }[];
    };
    expect(turns.map(t => t.stopReason)).toEqual(['end_turn', 'end_turn', 'end_turn']);
    expect(turns.map(t => t.open)).toEqual(['new', 'new', 'load']);
    expect(turns[1].session).not.toBe(turns[0].session);
    expect(turns[2].session).toBe(turns[1].session);
    const artifacts = process.env.BUBAI_GROK_TODO_ARTIFACTS;
    if (artifacts) {
      mkdirSync(artifacts, { recursive: true });
      copyFileSync(html, path.join(artifacts, 'index.html'));
      const screenshot = await browser.send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(path.join(artifacts, 'todo.png'), Buffer.from(screenshot.data, 'base64'));
    }
    if (mode === 'record') {
      const next = snapshot + '.' + crypto.randomUUID() + '.tmp';
      try { copyFileSync(tape, next); renameSync(next, snapshot); } finally { rmSync(next, { force: true }); }
    }
    console.log('Grok Todo ' + mode + ' passed: three UI turns and a working generated app.');
    ok = true;
  } finally {
    if (!ok && browser && process.env.BUBAI_GROK_TODO_KEEP_FAILED === '1') {
      const body = await browser.eval<string>('document.body.innerText').catch(() => '');
      writeFileSync(path.join(dir, 'page.txt'), body);
    }
    try { stopBridge?.(); } finally {
      browser?.close(); preview?.stop(true);
      for (const child of processes.reverse()) { child.kill(); await child.exited; }
      if (!ok && process.env.BUBAI_GROK_TODO_KEEP_FAILED === '1') console.error('Local test diagnostics:', dir);
      else rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
    }
  }
}, 900_000);
