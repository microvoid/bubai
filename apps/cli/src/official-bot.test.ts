import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BotTurnRequestedEvent } from '@bubai/chat-client';
import { loadCliConfig, saveCliConfig } from './config';
import { ensureOfficialBot } from './official-bot';
import { runSetup } from './setup';

function sseToolCall(callId: string, name: string, args: Record<string, unknown>) {
  const delta = {
    role: 'assistant',
    tool_calls: [
      {
        index: 0,
        id: callId,
        type: 'function',
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  };
  return new Response(
    'data: ' +
      JSON.stringify({ choices: [{ index: 0, delta, finish_reason: 'tool_calls' }] }) +
      '\n\ndata: [DONE]\n\n',
    { headers: { 'Content-Type': 'text/event-stream' } },
  );
}

function sseText(text: string) {
  return new Response(
    'data: ' +
      JSON.stringify({
        choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      }) +
      '\n\ndata: [DONE]\n\n',
    { headers: { 'Content-Type': 'text/event-stream' } },
  );
}

describe('ensureOfficialBot & official DeepSeek bot lifecycle', () => {
  test('skips quietly when server disables officialLlm, preserves BYOK piModel, and honors opt-out across server switches', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-official-unit-'));
    const workDir = path.join(dir, 'work');
    fs.mkdirSync(workDir, { recursive: true });

    let officialEnabled = false;
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        if (new URL(req.url).pathname === '/api/instance') {
          return Response.json({
            name: 'SelfHost Test',
            authRequired: true,
            officialLlm: {
              enabled: officialEnabled,
              provider: 'bubai',
              defaultModel: 'bubai-default',
              displayName: 'BubAI Assistant',
              baseUrl: '/api/auth/llm/v1',
              vision: false,
            },
          });
        }
        return Response.json({}, { status: 404 });
      },
    });

    const prevConfigDir = process.env.BUBAI_CONFIG_DIR;
    process.env.BUBAI_CONFIG_DIR = dir;
    try {
      // 1) Self-host with officialLlm.enabled = false -> silently skipped, no piAgents created
      const skipped = await ensureOfficialBot({
        serverUrl: server.url.origin,
        token: 'tok-1',
        cwd: workDir,
        source: 'cli',
        configDir: dir,
      });
      expect(skipped).toEqual({ action: 'skipped', reason: 'official_llm_disabled' });
      expect(loadCliConfig(dir).piAgents).toBeUndefined();

      // 2) Enable officialLlm + seed an existing BYOK piModel -> creates official bot WITHOUT overwriting BYOK key!
      officialEnabled = true;
      saveCliConfig(
        {
          serverUrl: server.url.origin,
          token: 'tok-1',
          piModel: {
            auth: 'byok',
            provider: 'openai',
            model: 'gpt-4o',
            apiKey: 'sk-user-byok-secret',
          },
        },
        dir,
      );

      const created = await ensureOfficialBot({
        serverUrl: server.url.origin,
        token: 'tok-1',
        cwd: workDir,
        source: 'cli',
        configDir: dir,
      });
      expect(created.action).toBe('created');
      if (created.action !== 'created') throw new Error('expected created');
      expect(created.agent.origin).toBe('official-default');
      expect(created.agent.permissionMode).toBe('workspace-write');
      expect(created.agent.externalId.startsWith('pi-official-')).toBe(true);
      expect(loadCliConfig(dir).piModel).toEqual({
        auth: 'byok',
        provider: 'openai',
        model: 'gpt-4o',
        apiKey: 'sk-user-byok-secret',
      });

      // 3) Repeat call from Desktop reuses exact same official bot (zero duplicates)
      const reused = await ensureOfficialBot({
        serverUrl: server.url.origin,
        token: 'tok-1',
        source: 'desktop',
        configDir: dir,
      });
      expect(reused.action).toBe('reused');
      expect(loadCliConfig(dir).piAgents).toHaveLength(1);

      // 4) --no-default-bot optOutFlag skips cleanly
      const optedOutFlag = await ensureOfficialBot({
        serverUrl: server.url.origin,
        token: 'tok-1',
        source: 'cli',
        optOutFlag: true,
        configDir: dir,
      });
      expect(optedOutFlag).toEqual({ action: 'skipped', reason: 'opted_out' });

      // 5) officialBotOptOut is scoped per server in serverProfiles
      saveCliConfig({ officialBotOptOut: true, piAgents: [] }, dir);
      expect(
        await ensureOfficialBot({
          serverUrl: server.url.origin,
          token: 'tok-1',
          source: 'cli',
          configDir: dir,
        }),
      ).toEqual({ action: 'skipped', reason: 'opted_out' });

      // Switching to another server clears opt-out; switching back restores it
      saveCliConfig(
        { serverUrl: 'https://other.bubai.test', token: 'tok-2' },
        dir,
        { clearTokenOnServerChange: true },
      );
      expect(loadCliConfig(dir).officialBotOptOut).toBeUndefined();
      saveCliConfig(
        { serverUrl: server.url.origin, token: 'tok-1' },
        dir,
        { clearTokenOnServerChange: true },
      );
      expect(loadCliConfig(dir).officialBotOptOut).toBe(true);
    } finally {
      if (prevConfigDir === undefined) delete process.env.BUBAI_CONFIG_DIR;
      else process.env.BUBAI_CONFIG_DIR = prevConfigDir;
      server.stop(true);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('bub setup with zero local CLIs succeeds when server enables officialLlm', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-setup-official-'));
    const workDir = path.join(dir, 'work');
    const emptyBin = path.join(dir, 'empty-bin');
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(emptyBin, { recursive: true });

    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        if (new URL(req.url).pathname === '/api/instance') {
          return Response.json({
            name: 'Cloud Official',
            authRequired: false,
            officialLlm: {
              enabled: true,
              provider: 'bubai',
              defaultModel: 'bubai-default',
              displayName: 'BubAI Assistant',
              baseUrl: '/api/auth/llm/v1',
              vision: false,
            },
          });
        }
        return Response.json({});
      },
    });

    const prevConfigDir = process.env.BUBAI_CONFIG_DIR;
    const prevPath = process.env.PATH;
    process.env.BUBAI_CONFIG_DIR = dir;
    process.env.PATH = emptyBin;
    try {
      const outcome = await runSetup(
        { server: server.url.origin, cwd: workDir, yes: true, 'no-start': true, json: true },
        { log: () => {}, detectClis: () => [] },
      );
      expect(outcome.exitCode).toBe(0);
      expect(outcome.result.ok).toBe(true);
      expect(outcome.result.configured).toHaveLength(1);
      expect(outcome.result.configured[0]).toMatchObject({
        cliId: 'pi',
        displayName: 'BubAI Official',
        name: 'BubAI Assistant',
        permissionMode: 'workspace-write',
        action: 'created',
      });
      const cfg = loadCliConfig(dir);
      expect(cfg.piAgents).toHaveLength(1);
      expect(cfg.piModel).toMatchObject({
        auth: 'bub-login',
        provider: 'bubai',
        model: 'bubai-default',
        baseUrl: `${server.url.origin}/api/auth/llm/v1`,
      });
    } finally {
      if (prevConfigDir === undefined) delete process.env.BUBAI_CONFIG_DIR;
      else process.env.BUBAI_CONFIG_DIR = prevConfigDir;
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      server.stop(true);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('packaged CLI E2E: bub login + setup -> real bot_ key & X-Bubai-Turn-Id tool turn -> _desktop start reuse -> list/remove opt-out -> no resurrection', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bub-official-e2e-')));
    const workDir = path.join(dir, 'workspace');
    const emptyBin = path.join(dir, 'empty-bin');
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(emptyBin, { recursive: true });
    fs.writeFileSync(path.join(workDir, 'README.txt'), 'BubAI Official DeepSeek E2E Marker\n');

    const entry = path.join(dir, 'bub.mjs');
    const build = Bun.spawn(['npm', 'run', 'build', '--', '--outfile=' + entry], {
      cwd: path.resolve(import.meta.dir, '..'),
      stdout: 'ignore',
      stderr: 'inherit',
    });
    expect(await build.exited).toBe(0);

    const node = Bun.which('node')!;
    const provisions: Array<Record<string, unknown>> = [];
    const llmRequests: Array<{ auth: string | null; turnId: string | null; body: Record<string, unknown> }> = [];
    let llmCallIdx = 0;
    const completedTurn = Promise.withResolvers<Record<string, unknown>>();
    let dispatchedTurn = false;

    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req, srv) {
        const url = new URL(req.url);
        if (url.pathname === '/ws/bot' && srv.upgrade(req)) return;

        if (url.pathname === '/api/instance') {
          return Response.json({
            name: 'BubAI Official E2E',
            authRequired: true,
            officialLlm: {
              enabled: true,
              provider: 'bubai',
              defaultModel: 'bubai-default',
              displayName: 'BubAI Assistant',
              baseUrl: '/api/auth/llm/v1',
              vision: false,
            },
          });
        }
        if (url.pathname === '/api/auth/device/code' && req.method === 'POST') {
          return Response.json({
            device_code: 'dev-code-official',
            user_code: 'OFF-1234',
            verification_uri: `${url.origin}/device`,
            expires_in: 300,
            interval: 1,
          });
        }
        if (url.pathname === '/api/auth/device/token' && req.method === 'POST') {
          return Response.json({ access_token: 'human-session-token-e2e' });
        }
        if (url.pathname === '/api/auth/organization/list') {
          return Response.json([{ id: 'org-e2e', name: 'E2E Org', slug: 'e2e-org' }]);
        }
        if (url.pathname === '/api/auth/organization/set-active') {
          return Response.json({ ok: true });
        }
        if (url.pathname === '/api/agents/provision' && req.method === 'POST') {
          const body = (await req.json()) as Record<string, unknown>;
          provisions.push(body);
          return Response.json({
            ok: true,
            created: true,
            agent: { id: 'ag_org_e2e_official', name: body.name },
            organizationId: 'org-e2e',
            apiKey: 'bot_official_e2e_key',
          });
        }
        if (url.pathname === '/api/auth/llm/v1/chat/completions' && req.method === 'POST') {
          const body = (await req.json()) as Record<string, unknown>;
          llmRequests.push({
            auth: req.headers.get('authorization'),
            turnId: req.headers.get('x-bubai-turn-id'),
            body,
          });
          llmCallIdx += 1;
          if (llmCallIdx === 1) {
            return sseToolCall('call_read_1', 'read_file', { path: 'README.txt' });
          }
          return sseText('Read README.txt successfully via official bot!');
        }
        if (url.pathname.endsWith('/complete') && req.method === 'POST') {
          completedTurn.resolve((await req.json()) as Record<string, unknown>);
          return Response.json({ ok: true, settled: true });
        }
        return Response.json({ ok: true });
      },
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw)) as {
            type: string;
            payload?: { agents?: Array<{ id: string; externalId?: string }> };
          };
          if (msg.type === 'bot.hello') {
            const first = msg.payload?.agents?.[0];
            if (!first) return;
            ws.send(
              JSON.stringify({
                type: 'bot.welcome',
                payload: { connectionId: 'conn-official', agentIds: [first.id] },
              }),
            );
            if (!dispatchedTurn) {
              dispatchedTurn = true;
              const event: BotTurnRequestedEvent = {
                eventId: 'evt-official-1',
                type: 'turn.requested',
                botId: first.id,
                externalId: first.externalId ?? null,
                turnId: '11111111-1111-4111-8111-111111111111',
                channel: {
                  id: 'ch-official',
                  name: 'general',
                  kind: 'channel',
                  topic: '',
                  replyMode: 'follow_source',
                },
                triggerMessage: {
                  id: 'msg-official-1',
                  senderId: 'u-1',
                  senderName: 'Alice',
                  content: 'Read README.txt and summarize it.',
                  attachments: [],
                },
                replyTarget: {
                  channelId: 'ch-official',
                  messageId: '11111111-1111-4111-8111-111111111111',
                },
                history: [],
                outboundApi: {
                  endpoint: `${server.url.origin}/api/bot/messages`,
                  progressEndpoint: `${server.url.origin}/api/bot/turns/11111111-1111-4111-8111-111111111111/progress`,
                  botId: first.id,
                  channelId: 'ch-official',
                  placeholderMessageId: '11111111-1111-4111-8111-111111111111',
                },
              };
              ws.send(JSON.stringify(event));
            }
          }
        },
      },
    });

    const env = {
      ...process.env,
      PATH: emptyBin,
      BUBAI_CONFIG_DIR: dir,
      BUBAI_URL: '',
      BUBAI_TOKEN: '',
      BUBAI_BOT_TOKEN: '',
      BUBAI_LLM_API_KEY: '',
      BUBAI_LLM_BASE_URL: '',
      BUBAI_LLM_PROVIDER: '',
      BUBAI_LLM_MODEL: '',
    };

    const runCli = async (...args: string[]) => {
      const proc = Bun.spawn([node, entry, ...args], {
        cwd: workDir,
        env,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(code, `bub ${args.join(' ')} failed:\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`).toBe(0);
      return stdout;
    };

    try {
      // 1) `bub login` with ZERO local CLIs creates official bot, starts daemon, and completes a real tool-calling turn via /api/auth/llm/v1/chat/completions
      const loginOut = await runCli('login', '--server', server.url.origin, '--json');
      expect(loginOut).toContain('"event":"official_bot"');

      const completion = await completedTurn.promise;
      expect(completion).toMatchObject({
        status: 'completed',
        content: 'Read README.txt successfully via official bot!',
      });

      // Provision omitted explicit agentId and passed externalId starting with pi-official-
      expect(provisions.length).toBeGreaterThanOrEqual(1);
      expect(provisions[0]?.agentId).toBeUndefined();
      expect(String(provisions[0]?.externalId)).toMatch(/^pi-official-[0-9a-f]{8}$/);

      // Both LLM calls used scoped bot_ key (NOT human token) and exact X-Bubai-Turn-Id, and round 2 received README.txt contents from read_file
      expect(llmRequests).toHaveLength(2);
      for (const req of llmRequests) {
        expect(req.auth).toBe('Bearer bot_official_e2e_key');
        expect(req.turnId).toBe('11111111-1111-4111-8111-111111111111');
      }
      expect(JSON.stringify(llmRequests[1]?.body.messages)).toContain(
        'BubAI Official DeepSeek E2E Marker',
      );

      // 2) Same machine running `_desktop start` strictly reuses the SAME 1 official bot (zero duplicates!)
      const desktopStartRaw = await runCli('_desktop', 'start');
      const desktopStart = JSON.parse(desktopStartRaw) as { state: string };
      expect(desktopStart.state).toBe('online');
      expect(loadCliConfig(dir).piAgents).toHaveLength(1);

      // 3) `_desktop list` surfaces the official Pi bot with kind/origin/provider metadata
      const listRaw = await runCli('_desktop', 'list');
      const list = JSON.parse(listRaw) as Array<Record<string, unknown>>;
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({
        cli: 'pi',
        name: 'BubAI Assistant',
        kind: 'pi',
        origin: 'official-default',
        provider: 'bubai',
        model: 'bubai-default',
        permission: 'workspace-write',
      });
      const officialId = String(list[0]!.id);

      // 4) `_desktop remove <id>` deletes the official bot and persists officialBotOptOut=true
      const removedRaw = await runCli('_desktop', 'remove', officialId);
      expect(JSON.parse(removedRaw)).toBe(true);
      const afterRemove = loadCliConfig(dir);
      expect(afterRemove.piAgents).toEqual([]);
      expect(afterRemove.officialBotOptOut).toBe(true);

      // 5) Logging in again or calling `_desktop ensure-official-bot` must NOT resurrect the deleted official bot
      const ensureAgainRaw = await runCli('_desktop', 'ensure-official-bot');
      expect(JSON.parse(ensureAgainRaw)).toEqual({ action: 'skipped', reason: 'opted_out' });
      await runCli('login', '--server', server.url.origin, '--no-start', '--json');
      expect(loadCliConfig(dir).piAgents).toEqual([]);

      // 6) Explicit `bub agent add --profile official` re-enables and clears officialBotOptOut
      await runCli('agent', 'add', '--profile', 'official', '--cwd', workDir, '--json');
      const afterReAdd = loadCliConfig(dir);
      expect(afterReAdd.officialBotOptOut).toBeUndefined();
      expect(afterReAdd.piAgents).toHaveLength(1);
      expect(afterReAdd.piAgents?.[0]?.origin).toBe('official-default');
    } finally {
      await runCli('stop').catch(() => {});
      server.stop(true);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
