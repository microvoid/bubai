import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const cliDir = path.resolve(import.meta.dir, '../../apps/cli');

test.each(['stopped', 'botmux'] as const)(
  'agent add activates Grok and Pi with the bridge %s',
  async (initial) => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'bub-agent-add-')));
    const bundle = path.join(dir, 'bub.mjs');
    const profiles = new Map<string, { id: string; name: string }>();
    const welcomes: string[] = [];
    const sendTurn = new Map<string, (message: string) => void>();
    const completed = Promise.withResolvers<{ status: string; content: string }>();
    let rejectName = '';
    let disconnects = 0;
    const botmuxId = 'existing-botmux';
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req, srv) {
        const route = new URL(req.url).pathname;
        if (route === '/api/bots' && initial === 'botmux') {
          return Response.json({
            bots: [{ larkAppId: botmuxId, botName: 'Existing bot', cliId: 'codex', online: true }],
          });
        }
        if (route === '/api/agents/provision') {
          const { agentId, name } = await req.json();
          if (name === rejectName)
            return Response.json({ error: 'fixture refused registration' }, { status: 403 });
          const agent = { id: agentId === botmuxId ? agentId : 'remote-' + agentId, name };
          profiles.set(agent.id, agent);
          return Response.json({ agent, apiKey: 'bot_' + agentId });
        }
        if (route.endsWith('/progress')) return Response.json({ ok: true });
        if (route.endsWith('/complete')) {
          completed.resolve(await req.json());
          return Response.json({ ok: true });
        }
        if (route === '/ws/bot' && srv.upgrade(req)) return;
        if (route === '/api/agents') return Response.json({ agents: [...profiles.values()] });
        if (route === '/api/instance') return Response.json({});
        return new Response(null, { status: 404 });
      },
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw));
          if (msg.type !== 'bot.hello') return;
          const ids = msg.payload.agents.map((a: { id: string }) => a.id);
          welcomes.push(...ids);
          for (const agent of msg.payload.agents) {
            sendTurn.set(agent.id, (content) =>
              ws.send(
                JSON.stringify({
                  type: 'turn.requested',
                  botId: agent.id,
                  externalId: agent.externalId,
                  channel: { id: 'test-room' },
                  triggerMessage: { id: 'user-message', content, attachments: [] },
                  replyTarget: { messageId: 'fixture-reply', channelId: 'test-room' },
                  history: [],
                }),
              ),
            );
          }
          ws.send(
            JSON.stringify({
              type: 'bot.welcome',
              payload: { agentIds: ids, connectionId: crypto.randomUUID() },
            }),
          );
        },
        close() {
          disconnects++;
        },
      },
    });
    const env = {
      ...process.env,
      PATH: dir + path.delimiter + process.env.PATH,
      BUBAI_CONFIG_DIR: dir,
      BUBAI_URL: server.url.href,
      BOTMUX_ENDPOINT: server.url.href,
      BUBAI_TOKEN: 'test-user',
      BUBAI_BOT_TOKEN: '',
      BUZZ_BOT_TOKEN: '',
      BUBAI_LLM_MODEL: 'test-model',
      BUBAI_LLM_API_KEY: 'test-key',
      BUBAI_LLM_BASE_URL: server.url.href,
    };
    const call = async (...args: string[]) => {
      const child = Bun.spawn([Bun.which('node')!, bundle, ...args], {
        cwd: dir,
        env,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      if (code !== 0) throw new Error(`bub ${args.join(' ')} exited ${code}\n${stderr}\n${stdout}`);
      return stdout;
    };
    const status = async () => JSON.parse(await call('status', '--json')).bridge;
    try {
      const build = Bun.spawn(['npm', 'run', 'build', '--', '--outfile=' + bundle], {
        cwd: cliDir,
        stdout: 'ignore',
        stderr: 'inherit',
      });
      expect(await build.exited).toBe(0);
      writeFileSync(
        path.join(dir, 'grok'),
        [
          '#!' + Bun.which('node'),
          "const prompt = require('node:fs').readFileSync(0, 'utf8').trim().split('\\n').at(-1);",
          "console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'Grok received ' + prompt }));",
        ].join('\n'),
        { mode: 0o700 },
      );
      expect(await status()).toBeNull();
      let pid: number | undefined;
      if (initial === 'botmux') {
        await call('start', '--mode', 'botmux');
        const running = await status();
        expect(running.mode).toBe('botmux');
        expect(welcomes).toEqual([botmuxId]);
        pid = running.pid;
      }
      const addGrok = () => call('agent', 'add', '--cli', 'grok', '--name', 'Fixture Grok');
      if (initial === 'botmux') await Promise.all([addGrok(), addGrok()]);
      else await addGrok();
      const grok = [...profiles.values()].find((a) => a.name === 'Fixture Grok');
      expect(grok).toBeDefined();
      sendTurn.get(grok!.id)!('hello');
      const result = await Promise.race([completed.promise, Bun.sleep(10_000).then(() => null)]);
      expect(result).toMatchObject({ status: 'completed', content: 'Grok received hello' });
      const active = await status();
      expect(active.directAgents).toEqual([grok!.id]);
      expect(active.state).toBe('online');
      if (pid !== undefined) expect(active.pid).toBe(pid);
      await addGrok();
      await call('agent', 'add', '--profile', 'default', '--name', 'Fixture Pi');
      const pi = [...profiles.values()].find((a) => a.name === 'Fixture Pi');
      expect(pi).toBeDefined();
      const final = await status();
      expect(final.pid).toBe(active.pid);
      expect(final.directAgents).toEqual([grok!.id]);
      expect(final.piAgents).toEqual([pi!.id]);
      expect(welcomes).toEqual([...(initial === 'botmux' ? [botmuxId] : []), grok!.id, pi!.id]);
      expect(disconnects).toBe(0);
      if (initial === 'botmux') {
        rejectName = 'Retry Grok';
        const retryArgs = ['agent', 'add', '--cli', 'grok', '--name', rejectName];
        await expect(call(...retryArgs)).rejects.toThrow(/activation failed/i);
        const saved = JSON.parse(readFileSync(path.join(dir, 'config.json'), 'utf8'));
        const retryId = saved.localAgents.find((a: { name: string }) => a.name === rejectName).externalId;
        expect((await status()).directAgents).toEqual([grok!.id]);
        rejectName = '';
        await call(...retryArgs);
        expect(welcomes.at(-1)).toBe('remote-' + retryId);
        expect(disconnects).toBe(0);
      }
    } finally {
      await call('stop').catch(() => {});
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  },
  60_000,
);
