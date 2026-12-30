import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const cliRoot = path.resolve(import.meta.dir, '..');

async function until<T>(fn: () => Promise<T | undefined | false> | T | undefined | false, label: string, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await Bun.sleep(40);
  }
  throw new Error('Timed out: ' + label);
}

test('bub static expose Turn IPC E2E: auto-attaches hosted snapshot card (skipping .env), honors --no-attach, and stages --live onto --kind final', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-static-expose-ipc-e2e-'));
  const bundle = path.join(dir, 'bub.mjs');
  execFileSync(path.join(cliRoot, 'node_modules/.bin/esbuild'), [
    path.join(cliRoot, 'src/index.ts'),
    '--bundle',
    '--platform=node',
    '--format=esm',
    '--target=node22',
    '--outfile=' + bundle,
    '--banner:js=import { createRequire as __bubRequire } from "node:module"; const require = __bubRequire(import.meta.url);',
  ]);

  const bubBin = path.join(dir, 'bub');
  fs.writeFileSync(bubBin, `#!/bin/sh\nexec "${process.execPath}" "${bundle}" "$@"\n`, { mode: 0o700 });

  // Prepare multi-file interactive web app + sensitive decoy (.env) + standalone single HTML file
  const gameDir = path.join(dir, 'game-dist');
  fs.mkdirSync(path.join(gameDir, 'js'), { recursive: true });
  fs.writeFileSync(path.join(gameDir, 'index.html'), '<!doctype html><html><body><h1>Paidian</h1><script src="./js/app.js"></script></body></html>');
  fs.writeFileSync(path.join(gameDir, 'js', 'app.js'), 'window.__PAIDIAN__ = true;');
  fs.writeFileSync(path.join(gameDir, '.env'), 'SECRET_TOKEN=must-never-upload');
  const singleReportFile = path.join(dir, 'report.html');
  fs.writeFileSync(singleReportFile, '<!doctype html><html><body><h1>Single Report</h1></body></html>');

  const modeFile = path.join(dir, 'turn-mode.txt');
  const claudeFixture = `#!/usr/bin/env node
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
fs.readFileSync(0, 'utf8');
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
if (mode === 'snapshot-auto') {
  execFileSync('bub', ['static', 'expose', ${JSON.stringify(gameDir)}, '--name', '拍点·夜航', '--json'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
  });
  console.log(JSON.stringify({ type: 'system', session_id: 'sess-snap-1' }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'Snapshot ready', session_id: 'sess-snap-1' }));
} else if (mode === 'snapshot-no-attach') {
  execFileSync('bub', ['static', 'expose', ${JSON.stringify(gameDir)}, '--no-attach', '--json'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
  });
  console.log(JSON.stringify({ type: 'system', session_id: 'sess-snap-2' }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'URL only', session_id: 'sess-snap-2' }));
} else if (mode === 'live-final') {
  execFileSync('bub', ['static', 'expose', ${JSON.stringify(gameDir)}, '--live', '--name', 'Live Game', '--json'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
  });
  execFileSync('bub', ['chat', 'post', '--kind', 'final', '--text', 'Live tunnel ready', '--json'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
  });
  console.log(JSON.stringify({ type: 'system', session_id: 'sess-live-3' }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'suppressed', session_id: 'sess-live-3' }));
} else if (mode === 'single-file-unified') {
  execFileSync('bub', ['static', 'expose', ${JSON.stringify(singleReportFile)}, '--name', 'report.html', '--json'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
  });
  // Counterexample: also write identical report.html into $BUBAI_OUTPUT_DIR -> turn settlement MUST deduplicate to 1 unified card
  if (process.env.BUBAI_OUTPUT_DIR) {
    fs.copyFileSync(${JSON.stringify(singleReportFile)}, require('node:path').join(process.env.BUBAI_OUTPUT_DIR, 'report.html'));
  }
  console.log(JSON.stringify({ type: 'system', session_id: 'sess-single-4' }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'Single file ready', session_id: 'sess-single-4' }));
}
`;
  const claudeBin = path.join(dir, 'claude');
  fs.writeFileSync(claudeBin, claudeFixture, { mode: 0o700 });

  const botKey = 'bot_static_expose_key';
  const uploadedBundles: Array<{ turnId: string | null; paths: string[]; name: string; kind: string }> = [];
  const uploadedSingleFiles: Array<{ turnId: string | null; name: string; size: number }> = [];
  const completedTurns: Array<{ messageId: string; body: any }> = [];
  let gatewayWs: any;
  let gatewayWelcomed = false;
  let provisionedAgentId = '';
  let bundleSeq = 0;
  let uploadSeq = 0;

  const server = Bun.serve({
    port: 0,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === '/ws/bot') {
        if (srv.upgrade(req)) return;
        return new Response('upgrade failed', { status: 400 });
      }
      if (url.pathname === '/api/agents/provision' && req.method === 'POST') {
        return req.json().then((body: any) => {
          provisionedAgentId = body.externalId || 'bot-static-ipc-1';
          return Response.json({
            agent: { id: provisionedAgentId, name: body.name, externalId: body.externalId },
            apiKey: botKey,
          });
        });
      }
      if (url.pathname === '/api/uploads' && req.method === 'POST') {
        return req.formData().then(async (form) => {
          uploadSeq += 1;
          const file = form.get('file') as File | null;
          const name = file?.name || `upload-${uploadSeq}.bin`;
          const size = file?.size ?? 0;
          const mimeType = file?.type || 'application/octet-stream';
          const id = `00000000-0000-4000-8000-10000000000${uploadSeq}`;
          const storedName = `${id}-${name}`;
          const uploadUrl = `/api/uploads/${storedName}`;
          uploadedSingleFiles.push({
            turnId: req.headers.get('X-Bubai-Turn'),
            name,
            size,
          });
          return Response.json(
            {
              attachment: {
                id,
                name,
                mimeType,
                size,
                url: uploadUrl,
                kind: 'file',
                downloadUrl: uploadUrl,
                previewUrl: `/api/static/upload/${encodeURIComponent(storedName)}`,
                previewKind: 'static-file',
              },
            },
            { status: 201 },
          );
        });
      }
      if (url.pathname === '/api/static/bundles' && req.method === 'POST') {
        return req.formData().then(async (form) => {
          bundleSeq += 1;
          const bundleId = `00000000-0000-4000-8000-00000000000${bundleSeq}`;
          const paths = JSON.parse(String(form.get('paths') || '[]')) as string[];
          const name = String(form.get('name') || 'site');
          const kind = String(form.get('kind') || 'site');
          uploadedBundles.push({
            turnId: req.headers.get('X-Bubai-Turn'),
            paths,
            name,
            kind,
          });
          const openUrl = `/api/static/bundle/${bundleId}/index.html`;
          return Response.json(
            {
              ok: true,
              bundleId,
              entryFile: 'index.html',
              fileCount: paths.length,
              totalBytes: 256,
              openUrl,
              attachment: {
                id: bundleId,
                name,
                mimeType: 'text/html',
                size: 256,
                url: openUrl,
                previewUrl: openUrl,
                previewKind: 'static-site',
                staticMeta: {
                  bundleId,
                  botId: provisionedAgentId,
                  relPath: 'index.html',
                  entryFile: 'index.html',
                  mode: 'hosted_snapshot',
                },
              },
            },
            { status: 201 },
          );
        });
      }
      const completeMatch = /^\/api\/bot\/messages\/([^/]+)\/complete$/.exec(url.pathname);
      if (completeMatch && req.method === 'POST') {
        return req.json().then((body: any) => {
          completedTurns.push({ messageId: completeMatch[1]!, body });
          return Response.json({
            ok: true,
            settled: true,
            messageId: completeMatch[1]!,
            message: {
              id: completeMatch[1]!,
              channelId: 'ch-static-ipc',
              content: body.content,
              attachments: body.attachments ?? [],
            },
          });
        });
      }
      return Response.json({ ok: true });
    },
    websocket: {
      open(ws) {
        gatewayWs = ws;
      },
      message(ws, raw) {
        const msg = JSON.parse(String(raw));
        if (msg.type === 'bot.hello') {
          gatewayWelcomed = true;
          ws.send(JSON.stringify({ type: 'bot.welcome', payload: { connectionId: 'c-1', agentIds: [provisionedAgentId] } }));
        } else if (msg.type === 'bot.turn.complete') {
          completedTurns.push({ messageId: msg.payload.messageId, body: msg.payload });
        }
      },
    },
  });

  const serverUrl = `http://127.0.0.1:${server.port}`;
  const configDir = path.join(dir, 'state');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, 'config.json'),
    JSON.stringify({
      serverUrl,
      token: 'user_test_token',
      localAgents: [
        {
          externalId: 'bot-static-ipc-1',
          name: 'Static IPC Bot',
          cliId: 'claude',
          executable: claudeBin,
          workingDir: workDir,
          permissionMode: 'full-access',
        },
      ],
    }),
  );

  const runBub = async (args: string[], extraEnv: Record<string, string> = {}) => {
    const proc = Bun.spawn([bubBin, ...args], {
      env: {
        ...process.env,
        BUBAI_CONFIG_DIR: configDir,
        PATH: `${dir}:${process.env.PATH || ''}`,
        ...extraEnv,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, out, err };
  };

  try {
    const startRes = await runBub(['start', '--mode', 'direct']);
    if (startRes.code !== 0) throw new Error(startRes.err || startRes.out);
    await until(() => Boolean(gatewayWs && gatewayWelcomed), 'gateway welcomed', 15_000);

    const staticServeCtx = {
      enabled: true,
      installationId: 'inst-static-ipc-1',
      mode: 'gateway_tunnel',
      openBaseUrl: `${serverUrl}/api/static/open/inst-static-ipc-1`,
      autoPreviewAttachments: true,
      mounts: [
        { prefix: 'out', writable: true },
        { prefix: 'workspace', writable: false },
      ],
    };

    // 1. Default bub static expose -> uploads Hosted Snapshot (skipping .env!) & auto-attaches card on normal completion
    fs.writeFileSync(modeFile, 'snapshot-auto');
    gatewayWs.send(
      JSON.stringify({
        type: 'turn.requested',
        turnId: 'turn-snap-1',
        botId: provisionedAgentId,
        externalId: provisionedAgentId,
        channel: { id: 'ch-static-ipc', name: 'static-ipc', kind: 'channel' },
        replyTarget: { channelId: 'ch-static-ipc', messageId: 'turn-snap-1' },
        triggerMessage: { id: 'trig-1', senderId: 'u-1', senderName: 'user', content: 'build game', attachments: [] },
        history: [],
        staticServe: staticServeCtx,
      }),
    );
    await until(() => completedTurns.some((t) => t.messageId === 'turn-snap-1'), 'turn-snap-1 completed', 15_000);
    expect(uploadedBundles).toHaveLength(1);
    expect(uploadedBundles[0]!.turnId).toBe('turn-snap-1');
    expect(uploadedBundles[0]!.paths.sort()).toEqual(['index.html', 'js/app.js']);
    expect(uploadedBundles[0]!.paths).not.toContain('.env');

    const snap1 = completedTurns.find((t) => t.messageId === 'turn-snap-1')!;
    expect(snap1.body.attachments).toHaveLength(1);
    expect(snap1.body.attachments[0]).toMatchObject({
      name: '拍点·夜航',
      previewKind: 'static-site',
      url: '/api/static/bundle/00000000-0000-4000-8000-000000000001/index.html',
      staticMeta: { mode: 'hosted_snapshot' },
    });

    // 2. Counterexample: --no-attach uploads snapshot but MUST NOT attach a card to the turn
    fs.writeFileSync(modeFile, 'snapshot-no-attach');
    gatewayWs.send(
      JSON.stringify({
        type: 'turn.requested',
        turnId: 'turn-snap-2',
        botId: provisionedAgentId,
        externalId: provisionedAgentId,
        channel: { id: 'ch-static-ipc', name: 'static-ipc', kind: 'channel' },
        replyTarget: { channelId: 'ch-static-ipc', messageId: 'turn-snap-2' },
        triggerMessage: { id: 'trig-2', senderId: 'u-1', senderName: 'user', content: 'url only', attachments: [] },
        history: [],
        staticServe: staticServeCtx,
      }),
    );
    await until(() => completedTurns.some((t) => t.messageId === 'turn-snap-2'), 'turn-snap-2 completed', 15_000);
    expect(uploadedBundles).toHaveLength(2);
    const snap2 = completedTurns.find((t) => t.messageId === 'turn-snap-2')!;
    expect(snap2.body.attachments ?? []).toHaveLength(0);

    // 3. --live stages gateway_tunnel card and merges cleanly into explicit bub chat post --kind final
    fs.writeFileSync(modeFile, 'live-final');
    gatewayWs.send(
      JSON.stringify({
        type: 'turn.requested',
        turnId: 'turn-live-3',
        botId: provisionedAgentId,
        externalId: provisionedAgentId,
        channel: { id: 'ch-static-ipc', name: 'static-ipc', kind: 'channel' },
        replyTarget: { channelId: 'ch-static-ipc', messageId: 'turn-live-3' },
        triggerMessage: { id: 'trig-3', senderId: 'u-1', senderName: 'user', content: 'live preview', attachments: [] },
        history: [],
        staticServe: staticServeCtx,
      }),
    );
    await until(() => completedTurns.some((t) => t.messageId === 'turn-live-3'), 'turn-live-3 completed', 15_000);
    const live3 = completedTurns.find((t) => t.messageId === 'turn-live-3')!;
    expect(live3.body.content).toBe('Live tunnel ready');
    expect(live3.body.attachments).toHaveLength(1);
    expect(live3.body.attachments[0]).toMatchObject({
      name: 'Live Game',
      kind: 'live_mount',
      previewKind: 'static-site',
      staticMeta: { mode: 'gateway_tunnel' },
    });
    expect(live3.body.attachments[0].url).toContain('/api/static/open/inst-static-ipc-1/out/');

    // 4. Unified single-file path: bub static expose <single-file> uploads via /api/uploads (NOT /api/static/bundles)
    //    and deduplicates against an identical copy written to $BUBAI_OUTPUT_DIR.
    const bundlesBeforeSingle = uploadedBundles.length;
    fs.writeFileSync(modeFile, 'single-file-unified');
    gatewayWs.send(
      JSON.stringify({
        type: 'turn.requested',
        turnId: 'turn-single-4',
        botId: provisionedAgentId,
        externalId: provisionedAgentId,
        channel: { id: 'ch-static-ipc', name: 'static-ipc', kind: 'channel' },
        replyTarget: { channelId: 'ch-static-ipc', messageId: 'turn-single-4' },
        triggerMessage: { id: 'trig-4', senderId: 'u-1', senderName: 'user', content: 'single report', attachments: [] },
        history: [],
        staticServe: staticServeCtx,
      }),
    );
    await until(() => completedTurns.some((t) => t.messageId === 'turn-single-4'), 'turn-single-4 completed', 15_000);
    expect(uploadedBundles).toHaveLength(bundlesBeforeSingle);
    expect(uploadedSingleFiles.some((u) => u.turnId === 'turn-single-4' && u.name === 'report.html')).toBe(true);
    const single4 = completedTurns.find((t) => t.messageId === 'turn-single-4')!;
    expect(single4.body.attachments).toHaveLength(1);
    expect(single4.body.attachments[0]).toMatchObject({
      name: 'report.html',
      kind: 'file',
      previewKind: 'static-file',
      staticMeta: { mode: 'upload' },
    });
    expect(single4.body.attachments[0].url).toMatch(/^\/api\/uploads\//);
    expect(single4.body.attachments[0].downloadUrl).toBe(single4.body.attachments[0].url);
    expect(single4.body.attachments[0].previewUrl).toMatch(/^\/api\/static\/upload\//);
  } finally {
    await runBub(['stop']).catch(() => {});
    server.stop(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
