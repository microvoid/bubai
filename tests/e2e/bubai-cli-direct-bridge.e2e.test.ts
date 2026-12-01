import { expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { BubaiClient, type ChatMessage } from '../../packages/chat-client/src';
import { registerTestUser } from './account-mailbox';

const root = path.resolve(import.meta.dir, '../..');
async function until<T>(fn: () => Promise<T | undefined | false>, label: string, timeout = 12_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await Bun.sleep(40);
  }
  throw new Error('Timed out: ' + label);
}

// The executable fixtures consume stdin and emit their native event format.
// A lock in the fixture detects overlapping calls to the same conversation.
const fixture = `#!/usr/bin/env node
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const args = process.argv.slice(2);
const codex = process.argv[1].endsWith('codex');
const prompt = fs.readFileSync(0, 'utf8');
const message = prompt.trim().split('\\n').at(-1);
const resume = args.includes(codex ? 'resume' : '--resume');
if (resume && message.includes('expire') && !fs.existsSync('expired')) {
  fs.writeFileSync('expired', '1');
  console.error('session not found'); process.exit(1);
}
fs.writeFileSync('busy', message, { flag: 'wx' });
fs.appendFileSync('calls', JSON.stringify({args, prompt, locale: process.env.LANG}) + '\\n');
const emit = value => console.log(JSON.stringify(value));
emit(codex ? {type:'thread.started',thread_id:'session-1'} : {type:'system',session_id:'session-1'});
emit(codex ? {type:'item.started',item:{id:'x',type:'command_execution',command:'fixture'}}
  : {type:'assistant',message:{content:[{type:'tool_use',id:'x',name:'Read'}]}});
if (message.includes('hang')) {
  const proc = spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{});setInterval(()=>{},500)'], {stdio:'ignore'});
  fs.writeFileSync('descendant', String(proc.pid));
  setInterval(()=>{}, 500);
} else {
  setTimeout(() => {
    fs.unlinkSync('busy');
    if (message.includes('fail-me')) { console.error('fixture failure'); process.exit(2); }
    emit(codex ? {type:'item.completed',item:{id:'x',type:'command_execution',command:'fixture',exit_code:0}}
      : {type:'user',message:{content:[{type:'tool_result',tool_use_id:'x'}]}});
    emit(codex ? {type:'item.completed',item:{id:'reply',type:'agent_message',text:'reply '+message}}
      : {type:'result',subtype:'success',result:'reply '+message,session_id:'session-1'});
  }, 350);
}
`;

for (const cli of ['codex', 'claude', 'grok']) {
  test(`direct ${cli} executable fixture handles progress, resume, ordering, failure and restart`, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-direct-'));
    const bundle = path.join(dir, 'bub.mjs');
    execFileSync(path.join(root, 'apps/cli/node_modules/.bin/esbuild'), [
      path.join(root, 'apps/cli/src/index.ts'),
      '--bundle',
      '--platform=node',
      '--format=esm',
      '--target=node22',
      '--outfile=' + bundle,
    ]);
    const executable = path.join(dir, cli);
    fs.writeFileSync(executable, cli === 'grok'
      ? fs.readFileSync(path.join(import.meta.dir, 'fixtures/grok-acp.cjs')) : fixture, { mode: 0o700 });
    const port = 31000 + Math.floor(Math.random() * 10000);
    const serverUrl = `http://127.0.0.1:${port}`;
    const env = {
      ...process.env,
      PATH: dir + path.delimiter + process.env.PATH,
      BUBAI_URL: serverUrl,
      BUBAI_TOKEN: 'fixture-token',
      BUBAI_CONFIG_DIR: dir,
      BOTMUX_ENDPOINT: 'http://127.0.0.1:1',
    };
    const server = Bun.spawn([process.execPath, path.join(root, 'apps/server/src/main.ts')], {
      cwd: dir,
      env: {
        ...env,
        PORT: String(port),
        DATABASE_URL: '',
        BOTMUX_DISABLED: 'true',
        BUBAI_AUTH_REQUIRED: String(cli === 'grok'),
        BETTER_AUTH_URL: serverUrl,
        BETTER_AUTH_SECRET: 'local-direct-bridge-test-secret-forty-characters',
        NODE_ENV: 'test', BUBAI_EMAIL_PASSWORD_ENABLED: 'true',
        CLOUDFLARE_ACCOUNT_ID: '', CLOUDFLARE_EMAIL_API_TOKEN: '', EMAIL_FROM: '',
        BUZZ_BOT_TOKEN: 'fixture-token',
      },
      stdout: Bun.file(path.join(dir, 'server.log')),
      stderr: Bun.file(path.join(dir, 'server.stderr')),
    });
    async function bub(...args: string[]) {
      const invocation = crypto.randomUUID();
      const outFile = path.join(dir, invocation + '.stdout');
      const errFile = path.join(dir, invocation + '.stderr');
      const p = Bun.spawn(['node', bundle, ...args], {
        env,
        stdout: Bun.file(outFile),
        stderr: Bun.file(errFile),
      });
      const code = await p.exited;
      const out = fs.readFileSync(outFile, 'utf8');
      const err = fs.readFileSync(errFile, 'utf8');
      if (code) throw new Error(err || out);
      return out;
    }
    let sdk = new BubaiClient({ baseUrl: serverUrl });
    let ws: ReturnType<typeof sdk.connectWebSocket> | undefined;
    try {
      await until(
        () => {
          if (server.exitCode !== null) throw new Error(fs.readFileSync(path.join(dir, 'server.stderr'), 'utf8'));
          return fetch(serverUrl + '/healthz').then(
            (r) => r.ok,
            () => false,
          );
        },
        'server startup',
        75_000,
      );
      let userId = 'u-owner';
      let peer: { id: string; token: string } | undefined;
      if (cli === 'grok') {
        const res = await registerTestUser(serverUrl, 'owner@example.test', 'Grok Owner', 'fixture-password-123',
          () => fs.readFileSync(path.join(dir, 'server.log'), 'utf8'));
        expect(res.status).toBe(200);
        userId = (await res.json()).user.id;
        env.BUBAI_TOKEN = res.headers.get('set-auth-token')!;
        sdk = new BubaiClient({ baseUrl: serverUrl, token: env.BUBAI_TOKEN });
        const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.BUBAI_TOKEN, Origin: serverUrl };
        const org = await fetch(serverUrl + '/api/auth/organization/create', {
          method: 'POST', headers, body: JSON.stringify({ name: 'Fixture', slug: 'fixture' }),
        });
        expect(org.ok).toBe(true);
        const organizationId = (await org.json()).id;
        const authPost = (route: string, token: string, body: object) => fetch(serverUrl + '/api/auth/organization/' + route, {
          method: 'POST', headers: { ...headers, Authorization: 'Bearer ' + token }, body: JSON.stringify(body),
        });
        expect((await authPost('set-active', env.BUBAI_TOKEN, { organizationId })).ok).toBe(true);
        const email = 'channel-peer@example.test';
        const signedIn = await registerTestUser(serverUrl, email, 'Channel Peer', 'fixture-peer-password',
          () => fs.readFileSync(path.join(dir, 'server.log'), 'utf8'));
        expect(signedIn.ok).toBe(true);
        peer = { id: (await signedIn.json()).user.id, token: signedIn.headers.get('set-auth-token')! };
        const invitation = await authPost('invite-member', env.BUBAI_TOKEN, { organizationId, email, role: 'member' });
        expect(invitation.ok).toBe(true);
        expect((await authPost('accept-invitation', peer.token, { invitationId: (await invitation.json()).id })).ok).toBe(true);
        expect((await authPost('set-active', peer.token, { organizationId })).ok).toBe(true);
      }
      const { channel } = await sdk.createChannel({ name: 'direct-room', userId });
      if (peer) await sdk.upsertChannelMember(channel.id, { userId: peer.id });
      const start = ['--channel', channel.id, '--turn-timeout-ms', cli === 'grok' ? '6500' : '4000'];
      const preset = path.join(import.meta.dir, 'fixtures/codex-reviewer.botmux-preset.json');
      if (cli === 'codex') {
        await bub('agent', 'add', '--preset', preset, '--cwd', dir, ...start);
      } else {
        await bub('start', '--cli', cli, '--cwd', dir, '--name', 'LocalTest', ...start);
      }
      const status = async () => JSON.parse(await bub('status', '--json')).bridge;
      expect((await status()).mode).toBe('direct');
      expect((await status()).directAgents).toHaveLength(1);
      let open = false;
      ws = sdk.connectWebSocket({
        userId,
        onStateChange: (state) => {
          open = state === 'open';
        },
      });
      await until(async () => open, 'user connected');
      const send = (text: string) =>
        ws!.send({
          type: 'message.send',
          payload: {
            senderId: userId,
            channelId: channel.id,
            content: '@LocalTest ' + text,
          },
        });
      const card = (label: string, pred: (m: ChatMessage) => boolean) =>
        until(
          async () => (await sdk.getChannelMessages(channel.id)).messages.find((m) => m.card && pred(m)),
          label,
        );
      send('first');
      await until(async () => {
        const boot = await sdk.bootstrap(userId);
        const working = boot.activeWorkingTurns?.find(
          (t) => t.channelId === channel.id && t.progress?.steps[0]?.status === 'running',
        );
        if (working) return working;
        return (await sdk.getChannelMessages(channel.id)).messages.find(
          (m) => m.card?.status === 'running' && m.card.progress?.steps[0]?.status === 'running',
        );
      }, 'live progress');
      send('second');
      const second = await card('queued second reply', (m) => m.content === 'reply @LocalTest second');
      expect(second.card?.progress?.steps[0]?.status).toBe('done');
      const calls = () =>
        fs
          .readFileSync(path.join(dir, 'calls'), 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
      expect(calls()).toHaveLength(2);
      if (cli === 'codex') {
        const [agentId] = (await status()).directAgents;
        const { agent } = await sdk.getAgentDetail(agentId, userId);
        expect(agent.description).toBe('Repository reviewer');
        expect(agent.systemPrompt).toBe('Review the repository without changing files.');
        expect(calls()[0].prompt).toContain(agent.systemPrompt);
        expect(calls()[0].prompt).toContain('code-review, security-audit');
        expect(calls()[0].args).toContain('read-only');
        expect(calls()[0].args).toContain('gpt-6.2-astra');
        expect(calls()[0].locale).toBe('C');
      }
      if (cli === 'grok') {
        const first = calls()[0];
        expect(first.prompt).toBe('@LocalTest first');
        expect(first.args).toContain('stdio');
        expect(first.rules).toContain('$BUBAI_OUTPUT_DIR');
        expect(calls()[1].session).toBe('session-1');
        const marker = path.join(dir, 'approved-executions');
        const headers = { Authorization: 'Bearer ' + env.BUBAI_TOKEN };
        for (const key of ['reject', 'allow_once']) {
          const text = 'needs-approval-' + key;
          send(text);
          const ask = await until(async () => {
            const payload = await (await fetch(serverUrl + '/api/asks/pending', { headers })).json();
            return payload.asks?.find((entry: { permissionOwnerId?: string }) => entry.permissionOwnerId === userId);
          }, 'permission card');
          expect(ask.questions[0].question).toContain('printf approval-fixture');
          expect(fs.existsSync(marker)).toBe(false);
          if (key === 'allow_once') {
            const peerHeaders = { Authorization: 'Bearer ' + peer!.token, 'Content-Type': 'application/json' };
            const roster = await (await fetch(serverUrl + '/api/channels/' + channel.id + '/members', { headers: peerHeaders })).json();
            expect(roster.members.some((member: { userId: string }) => member.userId === peer!.id)).toBe(true);
            const pending = await fetch(serverUrl + '/api/asks/pending', { headers: peerHeaders });
            expect(pending.ok).toBe(true);
            const visible = await pending.json();
            expect(visible.asks.map((a: { askId: string }) => a.askId)).not.toContain(ask.askId);
            const spoofed = await fetch(serverUrl + '/api/asks/answer', {
              method: 'POST', headers: peerHeaders,
              body: JSON.stringify({ askId: ask.askId, larkAppId: ask.larkAppId,
                by: userId, permissionOwnerId: userId, selections: [['allow_once']] }),
            });
            expect(spoofed.status).toBe(404);
            expect(fs.existsSync(marker)).toBe(false);
          }
          await sdk.answerAsk({ askId: ask.askId, larkAppId: ask.larkAppId, selections: [[key]] });
          const result = await card('permission outcome', m => m.id === ask.sessionId && m.card?.status !== 'running');
          if (key === 'allow_once') {
            expect(result.content).toBe('reply @LocalTest ' + text);
            expect(fs.readFileSync(marker, 'utf8').trim()).toBe('@LocalTest ' + text);
          } else {
            expect(result.card?.status).toBe('failed');
            expect(result.content).toContain('拒绝');
            expect(fs.existsSync(marker)).toBe(false);
          }
        }
        fs.writeFileSync(path.join(dir, 'expire-on-load'), '');
      } else {
        expect(calls()[1].args).toContain('session-1');
      }
      expect(calls()[1].prompt).toBe('@LocalTest second');
      send('expire');
      await card('recreated session', (m) => m.content === 'reply @LocalTest expire');
      if (cli === 'grok') expect(calls().at(-1).session).toBeUndefined();
      else expect(calls().at(-1).args).not.toContain('session-1');
      if (cli === 'codex') {
        const previous = await status();
        const updated = JSON.parse(fs.readFileSync(preset, 'utf8'));
        updated.agent = { systemPrompt: 'Use the updated review rules.', description: 'Updated reviewer' };
        const localPreset = path.join(dir, 'updated.json');
        fs.writeFileSync(localPreset, JSON.stringify(updated));
        await bub('agent', 'add', '--preset', localPreset, '--model', 'other-model', '--cwd', dir, ...start);
        const [id] = previous.directAgents;
        expect((await sdk.getAgentDetail(id, userId)).agent.description).toBe('Updated reviewer');
        expect((await status()).directAgents).toEqual(previous.directAgents);
        expect((await status()).pid).toBe(previous.pid);
        send('reconfigured');
        await card('profile update', m => m.content === 'reply @LocalTest reconfigured');
        expect(calls().at(-1).args).toContain('other-model');
        expect(calls().at(-1).args).not.toContain('resume');
        expect(calls().at(-1).prompt).toContain('Use the updated review rules.');
        expect(calls().at(-1).prompt).not.toContain('code-review, security-audit');
        updated.agent = {};
        fs.writeFileSync(localPreset, JSON.stringify(updated));
        await bub('agent', 'add', '--preset', localPreset, '--cwd', dir, ...start);
        expect((await sdk.getAgentDetail(id, userId)).agent).toMatchObject({ systemPrompt: '', description: '' });
      }
      send('fail-me');
      await card('nonzero exit', (m) => m.card?.status === 'failed' && m.content.includes('fixture failure'));
      send('hang-timeout');
      await card('timeout', (m) => m.card?.status === 'timeout');
      const reap = async () => {
        const pid = Number(fs.readFileSync(path.join(dir, 'descendant'), 'utf8'));
        await until(async () => {
          try {
            process.kill(pid, 0);
            return false;
          } catch {
            return true;
          }
        }, 'process tree cleanup');
        fs.unlinkSync(path.join(dir, 'busy'));
        fs.unlinkSync(path.join(dir, 'descendant'));
      };
      await reap();
      send('hang-crash');
      await until(async () => fs.existsSync(path.join(dir, 'descendant')), 'second child spawned');
      process.kill((await status()).pid, 'SIGKILL');
      await reap();
      await bub('start', ...start);
      await card('recovered card', (m) => m.card?.status === 'failed' && m.content.includes('重启'));
      await bub('stop');
      expect(await status()).toBeNull();
    } finally {
      ws?.close();
      await bub('stop').catch(() => {});
      server.kill();
      await server.exited;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 150_000);
}
