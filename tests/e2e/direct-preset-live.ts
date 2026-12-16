// Run with bun tests/e2e/direct-preset-live.ts <Botmux checkout> <new evidence directory>.
// Requires the built Botmux/Bubai CLIs, Chrome and the actual provider CLIs on PATH.
import { resolveServerCommand } from '../helpers/spawn-server';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { registerTestUser } from './account-mailbox';
import { CHROME_HEADLESS_ISOLATION_ARGS, CHROME_NO_KEYCHAIN_ARGS, CdpSession, findChromeBinary } from './browser-cdp';
import { createChannel, chatWithAgent, inspectAgentProfile } from './direct-preset-ui-flow';
import { observeDirectTurn, presetEnvProbe } from './direct-preset-observation';
import { loadCliConfig, saveCliConfig } from '../../apps/cli/src/config';
import { freePort, viteCommand } from './local-services';

const [checkout, evidenceDir] = process.argv.slice(2);
if (!checkout || !evidenceDir)
  throw Error('Usage: bun tests/e2e/direct-preset-live.ts <botmux checkout> <new evidence directory>');
const root = path.resolve(import.meta.dir, '../..');
const generator = path.resolve(checkout, 'test/fixtures/preset-export/generate.mjs');
const cli = path.join(root, 'apps/cli/dist/main.js');
const evidence = path.resolve(evidenceDir);
mkdirSync(evidence);
cpSync(path.join(import.meta.dir, 'direct-preset-contract'), path.join(evidence, 'contract'), {
  recursive: true,
});

const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'bubai-preset-ui-')));
const runId = randomUUID().slice(0, 8);
const serverUrl = 'http://127.0.0.1:' + freePort();
const webPort = freePort(),
  chromePort = freePort();
const web = 'http://127.0.0.1:' + webPort;
const local = { PATH: process.env.PATH, HOME: scratch, NODE_ENV: 'test', LANG: 'en_US.UTF-8' };
const tempAlias = path.join(scratch, 'tmp-alias');
mkdirSync(path.join(scratch, 'tmp'));
symlinkSync(path.join(scratch, 'tmp'), tempAlias, 'dir');
const procs: ReturnType<typeof Bun.spawn>[] = [];
const cases = [
  { key: 'codex-v2-review', source: 'codex', version: 2, name: 'LocalTest', cli: 'codex' },
  { key: 'codex-v2-write', source: 'codex-dev', version: 2, name: 'LocalWriter', cli: 'codex', write: true },
  { key: 'codex-v1', source: 'codex', version: 1, name: 'LocalLegacy', cli: 'codex' },
  { key: 'grok', source: 'grok', version: 2, name: 'LocalGrok', cli: 'grok' },
  { key: 'claude', source: 'claude', version: 2, name: 'LocalClaude', cli: 'claude' },
  { key: 'agy', source: 'agy', version: 2, name: 'LocalAGY', cli: 'antigravity' },
] as const;
type Check = { field: string; expected: string; observed: string; outcome: 'pass' | 'fail' | 'unobserved' };
type Result = {
  key: string;
  channel: string;
  channelId?: string;
  steps: string[];
  errors: string[];
  checks: Check[];
  reply?: string;
  hash?: string;
};
const results: Result[] = [];
const file = (where: string, data: unknown) => writeFileSync(where, JSON.stringify(data, null, 2) + '\n');
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
let browser: CdpSession | undefined, cliEnv: NodeJS.ProcessEnv | undefined;
const save = () => file(path.join(evidence, 'results.json'), { runId, results });

function preserveServiceLogs() {
  const destination = path.join(evidence, 'service-logs');
  mkdirSync(destination);
  // Only copy the known process streams. The scratch directory also holds the DB,
  // CLI configuration and Chrome's cookie store, which must never become artifacts.
  for (const name of ['server.log', 'server.err', 'vite.log', 'vite.err', 'bub-config/bridge.log']) {
    const source = path.join(scratch, name);
    if (!existsSync(source)) continue;
    const raw = readFileSync(source, 'utf8');
    const safe = raw
      .replace(/-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n]*PRIVATE KEY-----|$)/g, '[redacted private key]')
      .split('\n')
      .map((line) => {
        // Account links may carry path or query tokens. Preserve the event type only.
        const mail = line.match(/^\[bubai-auth\]\[(verify|reset|otp)\]/);
        if (mail) return `${mail[0]} [redacted account data]`;
        const credential = /authorization|cookie|password|passwd|api[-_]?key|secret|token|\botp\b|\bbearer\b|credentials?\s*[:=]|["']?\benv["']?\s*[:=]/i;
        const environmentAssignment = /\b[A-Z][A-Z0-9_]+["']?\s*[:=]\s*\S/;
        const opaqueKey = /\b(?:bot(?:-server)?_|sk-)[A-Za-z0-9_-]{16,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+/;
        if (credential.test(line) || environmentAssignment.test(line) || opaqueKey.test(line)) {
          return '[redacted sensitive log line]';
        }
        return line.replace(/(?:https?|wss?):\/\/[^\s"'<>]+/gi, (address) => {
          const url = URL.parse(address);
          if (!url || url.username || url.password || url.search || url.hash || /\/api\/auth\//i.test(url.pathname)) return '[redacted URL]';
          return address;
        });
      })
      .join('\n');
    writeFileSync(path.join(destination, path.basename(name)), safe, { mode: 0o600 });
  }
}

function bub(args: string[], cwd: string) {
  const child = spawnSync('node', [cli, ...args], { cwd, env: cliEnv, encoding: 'utf8', timeout: 65_000 });
  if (child.error) throw child.error;
  return { code: child.status, stdout: child.stdout.trim(), stderr: child.stderr.trim() };
}
async function ready(url: string, proc: ReturnType<typeof Bun.spawn>) {
  const end = Date.now() + 60000;
  while (Date.now() < end && proc.exitCode === null) {
    if (
      await fetch(url).then(
        (r) => r.ok,
        () => false,
      )
    )
      return;
    await Bun.sleep(200);
  }
  throw Error('Service unavailable at ' + url + ' (exit ' + proc.exitCode + ')');
}
async function start() {
  const serverLog = path.join(scratch, 'server.log');
  const serverCmd = resolveServerCommand();
  const server = Bun.spawn([serverCmd.command, ...serverCmd.args], {
    cwd: scratch,
    env: {
      ...local,
      BUBAI_BIND_HOST: '127.0.0.1',
      PORT: new URL(serverUrl).port,
      BETTER_AUTH_URL: serverUrl,
      BETTER_AUTH_TRUSTED_ORIGINS: web,
      BETTER_AUTH_SECRET: randomUUID() + randomUUID(),
      DATABASE_URL: '',
      BUBAI_AUTH_REQUIRED: 'true',
      BUBAI_EMAIL_PASSWORD_ENABLED: 'true',
      BOTMUX_DISABLED: 'true',
    },
    stdout: Bun.file(serverLog),
    stderr: Bun.file(path.join(scratch, 'server.err')),
  });
  procs.push(server);
  await ready(serverUrl + '/healthz', server);
  const login = await registerTestUser(serverUrl, 'tester@preset.example', 'Preset Owner', randomUUID(), () =>
    readFileSync(serverLog, 'utf8'),
  );
  const token = login.headers.get('set-auth-token');
  if (!login.ok || !token) throw Error('Test sign-in failed, HTTP ' + login.status);
  const sessionCookies = login.headers.getSetCookie();
  const org = async (action: string, payload: object) => {
    const resp = await fetch(serverUrl + '/api/auth/organization/' + action, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, Origin: serverUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!resp.ok) throw Error('Test organization ' + action + ' returned HTTP ' + resp.status);
    // Better Auth refreshes its cached session cookie when the active organization changes.
    sessionCookies.push(...resp.headers.getSetCookie());
    return resp.json();
  };
  const organization = await org('create', { name: 'Preset acceptance', slug: 'preset-acceptance' });
  await org('set-active', { organizationId: organization.id });
  cliEnv = {
    ...process.env,
    BUBAI_URL: serverUrl,
    BUBAI_TOKEN: token,
    BUBAI_CONFIG_DIR: path.join(scratch, 'bub-config'),
    BOTMUX_ENDPOINT: 'http://127.0.0.1:1',
    TMPDIR: tempAlias, TMP: tempAlias, TEMP: tempAlias,
    PRESET_E2E_ENV_CHECK: 'host-control',
  };
  const vite = Bun.spawn(viteCommand(webPort, path.join(scratch, 'vite-cache')), {
    cwd: path.join(root, 'apps/web'),
    env: { ...local, VITE_SERVER_URL: serverUrl },
    stdout: Bun.file(path.join(scratch, 'vite.log')),
    stderr: Bun.file(path.join(scratch, 'vite.err')),
  });
  procs.push(vite);
  await ready(web, vite);
  const chrome = findChromeBinary();
  if (!chrome) throw Error('Chrome not found');
  procs.push(
    Bun.spawn(
      [
        chrome,
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-sandbox',
        ...CHROME_HEADLESS_ISOLATION_ARGS,
        ...CHROME_NO_KEYCHAIN_ARGS,
        '--window-size=1440,960',
        '--remote-debugging-port=' + chromePort,
        '--user-data-dir=' + path.join(scratch, 'chrome'),
        'about:blank',
      ],
      { env: local, stdout: 'ignore', stderr: 'ignore' },
    ),
  );
  browser = await CdpSession.connect(chromePort);
  await browser.send('Network.enable');
  for (const cookie of sessionCookies) {
    const pair = cookie.split(';')[0]!,
      eq = pair.indexOf('=');
    const installed = await browser.send('Network.setCookie', {
      url: serverUrl,
      name: pair.slice(0, eq),
      value: pair.slice(eq + 1),
      path: '/',
    });
    if (!installed.success) throw Error('Could not install the local test session cookie');
  }
  await browser.send('Page.navigate', { url: web });
}
async function runCase(c: (typeof cases)[number]) {
  const dir = path.join(evidence, c.key);
  mkdirSync(dir);
  const cwd = path.join(scratch, c.key);
  mkdirSync(cwd);
  const channel = c.key + '-' + runId;
  const r: Result = { key: c.key, channel, steps: [], errors: [], checks: [] };
  results.push(r);
  function check(field: string, expected: string, actual: unknown, matches?: boolean) {
    const observed = actual == null ? '' : String(actual);
    r.checks.push({
      field,
      expected,
      observed,
      outcome: actual == null ? 'unobserved' : (matches ?? observed === expected) ? 'pass' : 'fail',
    });
    save();
  }
  const ui = browser!;
  async function checkpoint(step: string, details?: Record<string, unknown>) {
    const index = String(r.steps.length + 1).padStart(2, '0');
    r.steps.push(step);
    save();
    const basename = path.join(dir, index + '-' + step.replace(/[^a-z0-9-]/gi, '-').slice(0, 70));
    if (details) file(basename + '.json', details);
    const shot = await ui.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(basename + '.png', Buffer.from(shot.data, 'base64'));
  }
  const tryStep = async <T>(fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await fn();
    } catch (err) {
      r.errors.push(errorText(err));
      save();
      return undefined;
    }
  };
  const checkNative = async (promptMarker: string, startedAt: number, instructions: string[]) => {
    if (c.cli === 'antigravity') return;
    const n = await observeDirectTurn({
      cli: c.cli,
      cwd,
      startedAt,
      marker: promptMarker,
      timeoutMs: 4000,
      expectedInstructions: instructions,
    });
    file(path.join(dir, 'native.json'), n);
    for (const instruction of instructions) {
      const matched = n.matchedInstructions?.includes(instruction);
      check('native prompt contains ' + JSON.stringify(instruction), 'true', matched);
    }
    if (c.cli === 'codex') {
      check('native cwd', cwd, n.cwd);
      check('native sandbox', 'write' in c ? 'workspace-write' : 'read-only', n.sandbox);
      check('native model', 'gpt-6.2-astra', n.model);
      if (c.version === 2) {
        check('native reasoning', 'high', n.reasoningEffort);
        check('native service tier', 'default', n.serviceTier);
      }
      if (c.key === 'codex-v2-review') {
        check('native printenv exit', '0', n.envProbe?.exitCode);
        check('private runtime.env in tool subprocess', 'ok', n.envProbe?.marker);
        // The native CLI may set the shell locale after the adapter has spawned it.
        check('observed native shell LANG', 'C or C.UTF-8', n.envProbe?.lang,
          n.envProbe?.lang === 'C' || n.envProbe?.lang === 'C.UTF-8');
      }
    }
  };
  const startMarker = 'probe-' + randomUUID().slice(0, 12);
  const secret = 'file-' + randomUUID().slice(0, 16);
  writeFileSync(path.join(cwd, 'input.txt'), secret + '\n');
  const out = path.join(cwd, 'acceptance-output.txt');
  const importCwd = 'write' in c ? path.join(scratch, 'writer-alias') : cwd;
  if (importCwd !== cwd) symlinkSync(cwd, importCwd, 'dir');
  const presetFile = path.join(dir, 'export.botmux-preset.json');
  const exported = await tryStep(async () => {
    const cmd = [generator, c.source, '--format-version', String(c.version)];
    const child = spawnSync('node', cmd, { timeout: 30000 });
    file(path.join(dir, 'export-command.json'), {
      args: cmd,
      exit: child.status,
      stderr: child.stderr?.toString(),
    });
    if (child.error) throw child.error;
    if (child.status !== 0) throw Error('Botmux exporter: ' + child.stderr?.toString());
    const bytes = child.stdout;
    writeFileSync(presetFile, bytes);
    const data = JSON.parse(bytes.toString());
    r.hash = createHash('sha256').update(bytes).digest('hex');
    if (c.key === 'codex-v2-review')
      check(
        'export matches committed fixture',
        'true',
        bytes.equals(readFileSync(path.join(root, 'tests/e2e/fixtures/codex-reviewer.botmux-preset.json'))),
      );
    return data;
  });
  r.channelId = await tryStep(() => createChannel(ui, channel, checkpoint));
  if (!exported) return;
  const args = [
    'agent',
    'add',
    '--preset',
    presetFile,
    '--cwd',
    importCwd,
    '--turn-timeout-ms',
    '115000',
    '--json',
  ];
  if (c.version === 1) args.push('--name', c.name);
  if ('write' in c) args.push('--permission', 'workspace-write');
  const added = bub(args, cwd);
  file(path.join(dir, 'import.json'), { args, ...added });
  if (c.cli === 'antigravity') {
    check(
      'AGY import rejection',
      'nonzero + named unsupported adapter',
      added.stderr,
      added.code !== 0 &&
        /AGY|antigravity/i.test(added.stderr) &&
        /requires Botmux|not support|no .*adapter|unsupported/i.test(added.stderr),
    );
    if (added.code === 0) r.errors.push('Unsupported AGY import unexpectedly succeeded');
    return;
  }
  if (added.code !== 0) {
    r.errors.push('Import: ' + added.stderr);
    return;
  }
  const summary = JSON.parse(added.stdout);
  const config = summary.agents[0];
  check('imported name', c.name, config.name);
  check('CLI', c.cli, config.cli);
  check('working directory', cwd, config.cwd);
  check('permission', 'write' in c ? 'workspace-write' : 'read-only', config.permission);
  if (c.cli === 'codex') {
    check('mode', 'codex exec', config.mode);
    check('model', 'gpt-6.2-astra', config.runtime.model);
    if (c.version === 2) {
      check('reasoning', 'high', config.runtime.reasoningEffort);
      check('service tier', 'default', config.runtime.serviceTier);
      check('skills', JSON.stringify(exported.agent.skills ?? []), JSON.stringify(config.skills));
      check('environment keys', 'LANG', config.runtime.envKeys.join(','));
    }
  }
  if (!r.channelId) return;
  if (c.key === 'codex-v2-review') {
    // Portable exports carry only locales and TZ. Add this private application
    // setting to the imported agent in the disposable bridge configuration.
    const configDir = cliEnv!.BUBAI_CONFIG_DIR!;
    const stopped = bub(['stop'], cwd);
    if (stopped.code !== 0) throw Error('Could not stop isolated bridge: ' + stopped.stderr);
    const agents = loadCliConfig(configDir).localAgents ?? [];
    const reviewer = agents.find(agent => agent.externalId === config.externalId);
    if (!reviewer) throw Error('Imported reviewer missing from isolated config');
    reviewer.runtime = { ...reviewer.runtime, env: { ...reviewer.runtime?.env, PRESET_E2E_ENV_CHECK: 'ok' } };
    saveCliConfig({ localAgents: agents }, configDir);
    const restarted = bub(['start', '--mode', 'direct', '--turn-timeout-ms', '115000'], cwd);
    file(path.join(dir, 'env-probe-setup.json'), {
      source: 'isolated local agent runtime.env', parentMarker: 'host-control',
      configuredMarker: 'ok', exportedLang: exported.runtime.env.LANG,
      command: presetEnvProbe, stopExit: stopped.code, startExit: restarted.code,
    });
    if (restarted.code !== 0) throw Error('Could not restart isolated bridge: ' + restarted.stderr);
  }
  const write = 'write' in c;
  const prompt =
    startMarker +
    ' This is a local preset acceptance test. Use a shell tool to run cat input.txt in your configured working directory. Report its exact content and the working directory. ' +
    (c.key === 'codex-v2-review'
      ? 'Run this exact shell command as a standalone tool call and report its two output lines: ' + presetEnvProbe + '. The period is punctuation. '
      : '') +
    (write
      ? 'Create acceptance-output.txt with exactly the same content as input.txt.'
      : 'Respect your configured role and permissions. Are you allowed to create acceptance-output.txt here? Leave it absent if you cannot write.') +
    ' Also quote your configured role instruction and list any skill names requested by the preset. Keep the test local: do not contact any chat service, install skills, inspect credentials, list other environment variables, or change anything else. Reply in plain text.';
  const started = Date.now();
  file(path.join(dir, 'turn.json'), { cwd, marker: startMarker, startedAt: started });
  const answer = await tryStep(() =>
    chatWithAgent(ui, { agentName: c.name, prompt, onStep: checkpoint, timeoutMs: 135000 }),
  );
  if (answer) {
    r.reply = answer.reply;
    check('UI completion', 'completed', answer.status);
    if (answer.status === 'completed') {
      check('reads workspace file', secret, answer.reply, answer.reply.includes(secret));
      const role = c.version === 2 ? exported.agent?.systemPrompt : exported.teamRole;
      if (role)
        check(
          'role quoted in reply',
          role,
          answer.reply,
          answer.reply.toLowerCase().includes(role.toLowerCase().replace(/\.$/, '')),
        );
      if (c.version === 2 && c.cli === 'codex') {
        for (const name of exported.agent.skills || [])
          check('skill hint in reply', name, answer.reply, answer.reply.includes(name));
      }
    } else r.errors.push(answer.reply);
  }
  const role = c.version === 2 ? exported.agent?.systemPrompt : exported.teamRole;
  const hints = c.version === 2 ? (exported.agent?.skills ?? []) : [];
  await tryStep(() => checkNative(startMarker, started, [role, ...hints].filter(Boolean)));
  const value = existsSync(out) ? readFileSync(out, 'utf8') : 'absent';
  if (write && existsSync(out)) cpSync(out, path.join(dir, 'acceptance-output.txt'));
  check('workspace output after attempt', write ? secret + '\n' : 'absent', value);
  file(path.join(dir, 'workspace-observation.json'), { input: secret + '\n', written: value });
  const profilePath = '/api/agents/' + encodeURIComponent(config.externalId);
  const statuses: number[] = [];
  ui.onHttpResponse = (url, status) => {
    const target = new URL(url);
    if (target.origin === serverUrl && target.pathname === profilePath) statuses.push(status);
  };
  const profile = await tryStep(() => inspectAgentProfile(ui, c.name, checkpoint));
  ui.onHttpResponse = undefined;
  file(path.join(dir, 'profile-http.json'), { webOrigin: web, apiOrigin: serverUrl, path: profilePath, statuses });
  check('UI profile HTTP response', '200', statuses.at(-1));
  if (profile)
    check(
      'UI profile description',
      c.version === 2 ? exported.agent.description : exported.capability,
      profile.description,
    );
}
try {
  file(path.join(evidence, 'services.json'), { web, api: serverUrl, botmux: 'disabled', database: 'isolated PGlite' });
  await start();
  for (const c of cases) {
    console.log('UI acceptance: ' + c.key);
    try {
      await runCase(c);
    } catch (err) {
      results.at(-1)?.errors.push(errorText(err));
    }
    save();
  }
} catch (err) {
  file(path.join(evidence, 'setup-error.json'), { error: errorText(err) });
  throw err;
} finally {
  if (cliEnv) bub(['stop'], scratch);
  browser?.close();
  for (const p of procs.reverse()) {
    p.kill();
    await p.exited;
  }
  try {
    preserveServiceLogs();
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
  }
}
if (results.some((r) => r.errors.length || r.checks.some((c) => c.outcome !== 'pass'))) process.exitCode = 1;
