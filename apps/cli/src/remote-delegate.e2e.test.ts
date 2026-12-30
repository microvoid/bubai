import { expect, test } from 'bun:test';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadOrCreatePostSecret, signPostToken } from '@bubx/bot-adapters/runtimes/cli';
import { REMOTE_DELEGATE_CAPABILITY } from '@bubx/bot-adapters/transports/gateway';

const cliRoot = path.resolve(import.meta.dir, '..');

async function runCli(
  bin: string,
  args: string[],
  env: Record<string, string | undefined>,
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return await new Promise((resolve, reject) => {
    const child = spawn(bin, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8').on('data', (c) => {
      stdout += c;
    });
    child.stderr?.setEncoding('utf8').on('data', (c) => {
      stderr += c;
    });
    child.once('error', reject);
    child.once('close', (code) => resolve({ stdout, stderr, code }));
  });
}

async function until<T>(
  fn: () => Promise<T | undefined | false> | T | undefined | false,
  label: () => string,
  timeout = 15_000,
) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await Bun.sleep(40);
  }
  throw new Error('Timed out: ' + label());
}

test('cross-device delegation E2E across two isolated daemons (Mac -> Server -> Win) with discovery, live progress, cross-OS workdir isolation, artifact roundtrip, cancel, and disconnect fail-fast', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-remote-delegate-e2e-'));
  const macCfgDir = path.join(root, 'mac-config');
  const winCfgDir = path.join(root, 'win-config');
  const macWorkdir = path.join(root, 'mac-repo');
  const winWorkdir = path.join(root, 'win-repo');
  const macTurnOutDir = path.join(root, 'mac-turn-output');
  for (const d of [macCfgDir, winCfgDir, macWorkdir, winWorkdir, macTurnOutDir]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }

  // Bundle real CLI binary once (matching production Node ESM bundle)
  const cliBundle = path.join(root, 'bub.mjs');
  execFileSync(path.join(cliRoot, 'node_modules/.bin/esbuild'), [
    path.join(cliRoot, 'src/index.ts'),
    '--bundle',
    '--platform=node',
    '--format=esm',
    '--target=node22',
    '--outfile=' + cliBundle,
    '--banner:js=import { createRequire as __bubRequire } from "node:module"; const require = __bubRequire(import.meta.url);',
  ]);

  // Fake CLI executable for Win worker: reads prompt from stdin (claude adapter protocol),
  // echoes actual cwd + depth, writes artifact to BUBAI_OUTPUT_DIR, or sleeps when prompted "HOLD_SLOW".
  const fakeWinCli = path.join(root, 'fake-win-claude.mjs');
  fs.writeFileSync(
    fakeWinCli,
    `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
let prompt = '';
for await (const chunk of process.stdin) {
  prompt += chunk.toString('utf8');
}
if (!prompt) prompt = process.argv.slice(2).join(' ');

if (prompt.includes('HOLD_SLOW')) {
  const marker = process.env.CANCEL_MARKER;
  process.on('SIGTERM', () => {
    if (marker) fs.writeFileSync(marker, 'sigterm');
    process.exit(143);
  });
  console.log(JSON.stringify({
    type: 'assistant',
    message: { id: 'm-slow', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'sleep 30', description: '等待远程取证' } }] },
  }));
  setTimeout(() => {
    console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'too late', session_id: 's-slow' }));
  }, 30000);
} else {
  const outDir = process.env.BUBAI_OUTPUT_DIR;
  if (outDir) {
    fs.writeFileSync(path.join(outDir, 'win-evidence.txt'), 'WIN_PROOF:' + process.cwd());
  }
  console.log(JSON.stringify({
    type: 'assistant',
    message: { id: 'm-fast', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'echo check', description: '核对 Win 安装目录' } }] },
  }));
  await new Promise((r) => setTimeout(r, 120));
  console.log(JSON.stringify({
    type: 'result',
    subtype: 'success',
    result: 'WIN_CWD=' + process.cwd() + ';DEPTH=' + (process.env.BUBAI_DELEGATE_DEPTH || ''),
    session_id: 'win-sess-1',
  }));
}
`,
    { mode: 0o755 },
  );

  // Fake CLI for Mac leader (idle placeholder; Mac invokes `bub agent delegate` via IPC)
  const fakeMacCli = path.join(root, 'fake-mac-claude.mjs');
  fs.writeFileSync(
    fakeMacCli,
    `#!/usr/bin/env node
console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'mac-ok', session_id: 'mac-sess-1' }));
`,
    { mode: 0o755 },
  );

  // Real HTTP + WS server faithfully implementing the server delegation relay contract
  const wsByAgentId = new Map<string, Bun.ServerWebSocket<{ agentIds: string[] }>>();
  const agentMeta = new Map<
    string,
    { agentId: string; externalId: string; name: string; cliId: string; capabilities: string[]; workingDir: string }
  >();
  const delegations = new Map<
    string,
    {
      delegationId: string;
      status: 'running' | 'completed' | 'failed' | 'cancelled' | 'timeout';
      parentBotId: string;
      targetAgentId: string;
      targetExternalId: string;
      targetName: string;
      targetCliId: string;
      content?: string;
      error?: string;
      sessionId?: string;
      attachments: Array<{ id: string; name: string; mimeType: string; size: number; url: string }>;
      startedAt: number;
      finishedAt?: number;
      durationMs?: number;
    }
  >();
  const artifacts = new Map<string, { name: string; mimeType: string; bytes: Uint8Array }>();
  const progressPosts: Array<{ messageId: string; progress: Record<string, unknown> }> = [];
  const relayedProgressFrames: Array<Record<string, unknown>> = [];
  let seq = 0;

  const server = Bun.serve<{ agentIds: string[] }>({
    port: 0,
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === '/ws/bot') {
        if (srv.upgrade(req, { data: { agentIds: [] } })) return undefined as unknown as Response;
        return new Response('upgrade failed', { status: 400 });
      }
      if (url.pathname === '/api/instance') return Response.json({ name: 'test' });
      if (url.pathname === '/api/agents') return Response.json({ agents: [] });
      if (url.pathname === '/api/agents/provision' && req.method === 'POST') {
        const body = (await req.json()) as {
          agentId?: string;
          externalId?: string;
          name?: string;
          cliId?: string;
          workingDir?: string;
          capabilities?: string[];
        };
        const id = body.externalId || body.agentId || `agent-${++seq}`;
        agentMeta.set(id, {
          agentId: id,
          externalId: body.externalId || id,
          name: body.name || id,
          cliId: body.cliId || 'claude',
          workingDir: body.workingDir || '',
          capabilities: body.capabilities || [],
        });
        return Response.json({
          agent: { id, externalId: body.externalId || id, name: body.name || id },
          apiKey: `bot_key_${id}`,
        });
      }
      const progMatch = url.pathname.match(/^\/api\/bot\/messages\/([^/]+)\/progress$/);
      if (progMatch && req.method === 'POST') {
        const body = (await req.json()) as { progress?: Record<string, unknown> };
        if (body.progress) {
          progressPosts.push({ messageId: decodeURIComponent(progMatch[1]!), progress: body.progress });
        }
        return Response.json({ ok: true, updated: true });
      }
      if (url.pathname === '/api/bot/agents' && req.method === 'GET') {
        const callerId = url.searchParams.get('botId') || '';
        const list = [...agentMeta.values()]
          .filter((a) => a.agentId !== callerId)
          .map((a) => ({
            agentId: a.agentId,
            externalId: a.externalId,
            name: a.name,
            cliId: a.cliId,
            adapterType: 'gateway',
            online: wsByAgentId.has(a.agentId),
            capabilities: a.capabilities,
            supportsRemoteDelegate:
              wsByAgentId.has(a.agentId) && a.capabilities.includes(REMOTE_DELEGATE_CAPABILITY),
            workingDir: a.workingDir,
          }));
        return Response.json({ ok: true, agents: list });
      }
      if (url.pathname === '/api/bot/delegations' && req.method === 'POST') {
        const body = (await req.json()) as {
          botId: string;
          targetAgentRef: string;
          prompt: string;
          title?: string;
          sessionKey?: string;
          depth?: number;
          visibility?: 'progress-only' | 'thread';
          timeoutMs?: number;
        };
        const target = [...agentMeta.values()].find(
          (a) =>
            a.agentId === body.targetAgentRef ||
            a.externalId === body.targetAgentRef ||
            a.name === body.targetAgentRef,
        );
        if (!target) {
          return Response.json({ message: `Remote agent "${body.targetAgentRef}" not found` }, { status: 404 });
        }
        const targetWs = wsByAgentId.get(target.agentId);
        if (!targetWs) {
          return Response.json({ message: `Target agent "${target.name}" is offline` }, { status: 409 });
        }
        const delegationId = `del_${++seq}`;
        const rec = {
          delegationId,
          status: 'running' as const,
          parentBotId: body.botId,
          targetAgentId: target.agentId,
          targetExternalId: target.externalId,
          targetName: target.name,
          targetCliId: target.cliId,
          attachments: [],
          startedAt: Date.now(),
        };
        delegations.set(delegationId, rec);
        targetWs.send(
          JSON.stringify({
            type: 'bot.delegate.request',
            payload: {
              delegationId,
              parentBotId: body.botId,
              targetAgentId: target.agentId,
              targetExternalId: target.externalId,
              prompt: body.prompt,
              title: body.title,
              sessionKey: body.sessionKey,
              depth: body.depth ?? 0,
              visibility: body.visibility ?? 'progress-only',
              timeoutMs: body.timeoutMs,
            },
          }),
        );
        return Response.json({ ok: true, delegation: rec });
      }
      const getMatch = url.pathname.match(/^\/api\/bot\/delegations\/([^/]+)$/);
      if (getMatch && req.method === 'GET') {
        const rec = delegations.get(getMatch[1]!);
        if (!rec) return Response.json({ message: 'Not found' }, { status: 404 });
        return Response.json({ ok: true, delegation: rec });
      }
      const cancelMatch = url.pathname.match(/^\/api\/bot\/delegations\/([^/]+)\/cancel$/);
      if (cancelMatch && req.method === 'POST') {
        const rec = delegations.get(cancelMatch[1]!);
        if (!rec) return Response.json({ message: 'Not found' }, { status: 404 });
        if (rec.status === 'running') {
          rec.status = 'cancelled';
          rec.error = 'Cancelled by caller';
          rec.finishedAt = Date.now();
          wsByAgentId.get(rec.targetAgentId)?.send(
            JSON.stringify({
              type: 'bot.delegate.cancel',
              payload: { delegationId: rec.delegationId, agentId: rec.targetAgentId, reason: 'Cancelled by caller' },
            }),
          );
        }
        return Response.json({ ok: true, delegationId: rec.delegationId, status: rec.status });
      }
      const upMatch = url.pathname.match(/^\/api\/bot\/delegations\/([^/]+)\/artifacts$/);
      if (upMatch && req.method === 'POST') {
        const rec = delegations.get(upMatch[1]!);
        if (!rec || rec.status !== 'running') {
          return Response.json({ message: 'Delegation not active' }, { status: 409 });
        }
        const form = await req.formData();
        const file = form.get('file') as File | null;
        if (!file) return Response.json({ message: 'Missing file' }, { status: 400 });
        const attId = `att_${++seq}`;
        const bytes = new Uint8Array(await file.arrayBuffer());
        artifacts.set(attId, { name: file.name, mimeType: file.type || 'application/octet-stream', bytes });
        const att = {
          id: attId,
          name: file.name,
          mimeType: file.type || 'application/octet-stream',
          size: bytes.byteLength,
          url: `/api/uploads/${attId}-${file.name}`,
        };
        rec.attachments.push(att);
        return Response.json(att, { status: 201 });
      }
      const dlMatch = url.pathname.match(/^\/api\/bot\/delegations\/([^/]+)\/artifacts\/([^/]+)$/);
      if (dlMatch && req.method === 'GET') {
        const stored = artifacts.get(dlMatch[2]!);
        if (!stored) return Response.json({ message: 'Artifact not found' }, { status: 404 });
        return new Response(Buffer.from(stored.bytes), {
          status: 200,
          headers: { 'Content-Type': stored.mimeType },
        });
      }
      return Response.json({ ok: true });
    },
    websocket: {
      message(ws, raw) {
        const msg = JSON.parse(String(raw)) as { type: string; payload: Record<string, unknown> };
        if (msg.type === 'bot.hello') {
          const agents = (msg.payload.agents as Array<{ id: string; capabilities?: string[] }>) ?? [];
          ws.data.agentIds = agents.map((a) => a.id);
          for (const a of agents) {
            wsByAgentId.set(a.id, ws);
            const existing = agentMeta.get(a.id);
            if (existing && Array.isArray(a.capabilities)) existing.capabilities = a.capabilities;
          }
          ws.send(JSON.stringify({ type: 'bot.welcome', payload: { connectionId: `c_${++seq}`, agentIds: ws.data.agentIds } }));
          return;
        }
        if (msg.type === 'bot.ping') {
          ws.send(JSON.stringify({ type: 'bot.pong', payload: {} }));
          return;
        }
        if (msg.type === 'bot.delegate.progress') {
          relayedProgressFrames.push(msg.payload);
          const rec = delegations.get(String(msg.payload.delegationId || ''));
          if (rec && rec.status === 'running') {
            wsByAgentId.get(rec.parentBotId)?.send(JSON.stringify(msg));
          }
          return;
        }
        if (msg.type === 'bot.delegate.complete') {
          const rec = delegations.get(String(msg.payload.delegationId || ''));
          if (rec && rec.status === 'running') {
            rec.status = (msg.payload.status as typeof rec.status) || 'completed';
            rec.content = typeof msg.payload.content === 'string' ? msg.payload.content : undefined;
            rec.error = typeof msg.payload.error === 'string' ? msg.payload.error : undefined;
            rec.sessionId = typeof msg.payload.sessionId === 'string' ? msg.payload.sessionId : undefined;
            rec.durationMs = typeof msg.payload.durationMs === 'number' ? msg.payload.durationMs : undefined;
            rec.finishedAt = Date.now();
            wsByAgentId.get(rec.parentBotId)?.send(
              JSON.stringify({
                type: 'bot.delegate.complete',
                payload: { ...msg.payload, attachments: rec.attachments },
              }),
            );
          }
          return;
        }
        if (msg.type === 'bot.delegate.cancel') {
          const rec = delegations.get(String(msg.payload.delegationId || ''));
          if (rec && rec.status === 'running') {
            rec.status = 'cancelled';
            rec.error = String(msg.payload.reason || 'Cancelled by caller');
            rec.finishedAt = Date.now();
            wsByAgentId.get(rec.targetAgentId)?.send(
              JSON.stringify({
                type: 'bot.delegate.cancel',
                payload: { delegationId: rec.delegationId, agentId: rec.targetAgentId, reason: rec.error },
              }),
            );
          }
        }
      },
      close(ws) {
        for (const id of ws.data.agentIds) {
          if (wsByAgentId.get(id) === ws) wsByAgentId.delete(id);
          for (const rec of delegations.values()) {
            if (rec.status === 'running' && rec.targetAgentId === id) {
              rec.status = 'failed';
              rec.error = `Target agent "${rec.targetName}" disconnected during cross-device delegation`;
              rec.finishedAt = Date.now();
              wsByAgentId.get(rec.parentBotId)?.send(
                JSON.stringify({
                  type: 'bot.delegate.complete',
                  payload: {
                    delegationId: rec.delegationId,
                    agentId: rec.targetAgentId,
                    status: 'failed',
                    error: rec.error,
                  },
                }),
              );
            }
          }
        }
      },
    },
  });

  const serverUrl = `http://127.0.0.1:${server.port}`;
  const cancelMarker = path.join(root, 'win-cancelled.marker');

  // Write two completely isolated CLI configs simulating Mac and Windows machines
  fs.writeFileSync(
    path.join(macCfgDir, 'config.json'),
    JSON.stringify({
      serverUrl,
      token: 'human-token-mac',
      localAgents: [
        {
          externalId: 'mac-leader',
          name: 'Mac Leader',
          cliId: 'claude',
          executable: fakeMacCli,
          workingDir: macWorkdir,
          permissionMode: 'full-access',
        },
      ],
    }),
    { mode: 0o600 },
  );
  fs.writeFileSync(
    path.join(winCfgDir, 'config.json'),
    JSON.stringify({
      serverUrl,
      token: 'human-token-win',
      localAgents: [
        {
          externalId: 'win-astra',
          name: 'Astra 6.3 中 win',
          cliId: 'claude',
          executable: fakeWinCli,
          workingDir: winWorkdir,
          permissionMode: 'full-access',
        },
      ],
    }),
    { mode: 0o600 },
  );

  const cleanEnv = (cfgDir: string, extra: Record<string, string> = {}) => {
    const env: Record<string, string | undefined> = { ...process.env, BUBAI_CONFIG_DIR: cfgDir, ...extra };
    delete env.BUBAI_IPC_SOCKET;
    delete env.BUBAI_POST_TOKEN;
    delete env.BUBAI_TURN_CONTEXT_FILE;
    delete env.BUBAI_DELEGATE_DEPTH;
    return env;
  };
  const macEnv = cleanEnv(macCfgDir);
  const winEnv = cleanEnv(winCfgDir, { CANCEL_MARKER: cancelMarker });
  const nodeBin = 'node';

  const macDaemon = spawn(nodeBin, [cliBundle, '_bridge-daemon', '--runtime', 'direct'], {
    env: macEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const winDaemon = spawn(nodeBin, [cliBundle, '_bridge-daemon', '--runtime', 'direct'], {
    env: winEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let macStderr = '';
  let winStderr = '';
  macDaemon.stderr?.setEncoding('utf8').on('data', (c) => { macStderr += c; });
  winDaemon.stderr?.setEncoding('utf8').on('data', (c) => { winStderr += c; });

  try {
    await until(
      () => wsByAgentId.has('mac-leader') && wsByAgentId.has('win-astra'),
      () =>
        `both isolated daemons connected to server /ws/bot (connected=[${[...wsByAgentId.keys()].join(',')}], macStderr=${macStderr.slice(-300)}, winStderr=${winStderr.slice(-300)})`,
    );
    expect(agentMeta.get('win-astra')?.capabilities).toContain(REMOTE_DELEGATE_CAPABILITY);

    const macSecret = loadOrCreatePostSecret(macCfgDir);
    const macTurnToken = signPostToken(macSecret, {
      botId: 'mac-leader',
      channelId: 'ch-cross-device',
      turnId: 'turn-mac-1',
      activeWorkdir: macWorkdir,
    });
    const macCliEnv = {
      ...macEnv,
      BUBAI_POST_TOKEN: macTurnToken,
      BUBAI_ACTIVE_WORKDIR: macWorkdir,
      BUBAI_OUTPUT_DIR: macTurnOutDir,
    };

    // 1. Unified --list from Mac Daemon sees both local Mac Leader AND remote Astra 6.3 中 win
    const listRes = await until(
      async () => {
        const res = await runCli(nodeBin, [cliBundle, 'agent', 'delegate', '--list', '--json'], macCliEnv);
        if (res.code !== 0) return undefined;
        const parsed = JSON.parse(res.stdout) as {
          ok: boolean;
          agents: Array<{ name: string; locality?: string; online: boolean; supportsRemoteDelegate?: boolean }>;
        };
        return parsed.agents.some((a) => a.name === 'Astra 6.3 中 win') ? parsed : undefined;
      },
      () => `unified delegate --list ready (macStderr=${macStderr.slice(-300)})`,
    );
    expect(listRes.agents.find((a) => a.name === 'Mac Leader')?.locality).toBe('local');
    const remoteEntry = listRes.agents.find((a) => a.name === 'Astra 6.3 中 win');
    expect(remoteEntry?.locality).toBe('remote');
    expect(remoteEntry?.online).toBe(true);
    expect(remoteEntry?.supportsRemoteDelegate).toBe(true);

    // 2. Cross-device delegate from Mac -> Server -> Win (with --copy-outputs + live progress bubbling)
    const runRes = await runCli(
      nodeBin,
      [
        cliBundle,
        'agent',
        'delegate',
        '--agent',
        'Astra 6.3 中 win',
        '--title',
        '核对 Win 6.3 环境',
        '--prompt',
        '请汇报 Win 版本并输出证据',
        '--copy-outputs',
        '--json',
      ],
      macCliEnv,
    );
    expect(runRes.code, `stdout=${runRes.stdout}\nstderr=${runRes.stderr}`).toBe(0);
    const delResult = JSON.parse(runRes.stdout) as {
      ok: boolean;
      locality?: string;
      delegationId?: string;
      content: string;
      artifacts?: string[];
      copiedArtifacts?: string[];
      runRecordPath?: string;
    };
    expect(delResult.ok).toBe(true);
    expect(delResult.locality).toBe('remote');
    expect(delResult.delegationId).toMatch(/^del_/);
    // Cross-OS safety: Win ran in winWorkdir, NOT macWorkdir, and incremented BUBAI_DELEGATE_DEPTH to 1
    expect(delResult.content).toContain(`WIN_CWD=${fs.realpathSync(winWorkdir)}`);
    expect(delResult.content).toContain('DEPTH=1');
    // Live progress streamed from Win -> Server -> Mac -> parent turn card
    expect(relayedProgressFrames.length).toBeGreaterThan(0);
    expect(progressPosts.some((p) => p.messageId === 'turn-mac-1')).toBe(true);
    // Artifact uploaded from Win -> Server -> downloaded & copied into Mac's $BUBAI_OUTPUT_DIR
    expect(delResult.copiedArtifacts).toHaveLength(1);
    const copiedContent = fs.readFileSync(delResult.copiedArtifacts![0]!, 'utf8');
    expect(copiedContent).toBe(`WIN_PROOF:${fs.realpathSync(winWorkdir)}`);
    const recordJson = JSON.parse(fs.readFileSync(delResult.runRecordPath!, 'utf8')) as { locality: string };
    expect(recordJson.locality).toBe('remote');

    // 3. Counterexample: Caller abort cancels remote target process on Win
    const progressBeforeCancel = relayedProgressFrames.length;
    const slowClient = spawn(
      nodeBin,
      [cliBundle, 'agent', 'delegate', '--agent', 'Astra 6.3 中 win', '--prompt', 'HOLD_SLOW cancel me', '--json'],
      { env: macCliEnv, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    await until(
      () => relayedProgressFrames.length > progressBeforeCancel,
      () =>
        `slow remote delegation started & emitted progress on Win (delegations=${JSON.stringify([...delegations.values()].map((d) => ({ id: d.delegationId, status: d.status })))}, winStderr=${winStderr.slice(-300)})`,
    );
    slowClient.kill('SIGTERM');
    await until(
      () => fs.existsSync(cancelMarker),
      () =>
        `Win child process received SIGTERM from bot.delegate.cancel (delegations=${JSON.stringify([...delegations.values()].map((d) => ({ id: d.delegationId, status: d.status })))}, winStderr=${winStderr.slice(-300)}, macStderr=${macStderr.slice(-300)})`,
    );

    // 4. Counterexample: Win daemon disconnects mid-delegation -> Mac client fails fast (<5s)
    const progressBeforeDrop = relayedProgressFrames.length;
    const dropPromise = runCli(
      nodeBin,
      [cliBundle, 'agent', 'delegate', '--agent', 'Astra 6.3 中 win', '--prompt', 'HOLD_SLOW drop win', '--json'],
      macCliEnv,
    );
    await until(
      () => relayedProgressFrames.length > progressBeforeDrop,
      () => `second slow delegation active on Win (winStderr=${winStderr.slice(-300)})`,
    );
    wsByAgentId.get('win-astra')?.close();
    const dropRes = await dropPromise;
    expect(dropRes.code).not.toBe(0);
    expect(dropRes.stderr).toContain('disconnected');
  } finally {
    macDaemon.kill('SIGKILL');
    winDaemon.kill('SIGKILL');
    server.stop(true);
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 45_000);
