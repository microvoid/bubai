import { resolveServerCommand } from '../helpers/spawn-server';
import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BubaiClient, type ChatMessage } from '../../packages/chat-client/src';
import { freePort } from './local-services';

const root = path.resolve(import.meta.dir, '../..');

async function until<T>(fn: () => Promise<T | undefined | false>, label: string, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await Bun.sleep(50);
  }
  throw new Error('Timed out: ' + label);
}

// 1x1 transparent PNG bytes so uploaded image attachments exercise real binary MIME handling.
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function writeCodexAppFixture(dir: string, traceFile: string): string {
  const executable = path.join(dir, 'codex');
  fs.writeFileSync(
    executable,
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
const traceFile = ${JSON.stringify(traceFile)};
const pngBytes = Buffer.from(${JSON.stringify(PNG_BASE64)}, 'base64');

let initCount = 0;
let startCount = 0;
let resumeCount = 0;
let turnCount = 0;
let activeThreadId = 'thr-codex-app-win-e2e';

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    initCount += 1;
    return send({ id: msg.id, result: { ok: true } });
  }
  if (msg.method === 'thread/start') {
    startCount += 1;
    return send({ id: msg.id, result: { thread: { id: activeThreadId } } });
  }
  if (msg.method === 'thread/resume') {
    resumeCount += 1;
    activeThreadId = msg.params.threadId || activeThreadId;
    return send({ id: msg.id, result: { thread: { id: activeThreadId } } });
  }
  if (msg.method === 'turn/start') {
    turnCount += 1;
    const prompt = String(msg.params?.input?.[0]?.text ?? '');
    const outputDir = process.env.BUBAI_OUTPUT_DIR || '';
    const writtenFiles = [];

    if (outputDir && prompt.includes('generate-artifacts')) {
      const reportPath = path.join(outputDir, 'win-report.txt');
      const pngPath = path.join(outputDir, 'preview.png');
      fs.writeFileSync(reportPath, 'windows-fallback-report:turn-' + turnCount + ':pid-' + process.pid, 'utf8');
      fs.writeFileSync(pngPath, pngBytes);
      writtenFiles.push('win-report.txt', 'preview.png');
    } else if (outputDir && prompt.includes('second-turn-artifact')) {
      const secondPath = path.join(outputDir, 'turn2-only.txt');
      fs.writeFileSync(secondPath, 'pooled-turn2-only:pid-' + process.pid, 'utf8');
      writtenFiles.push('turn2-only.txt');
    }

    fs.appendFileSync(
      traceFile,
      JSON.stringify({
        pid: process.pid,
        initCount,
        startCount,
        resumeCount,
        turnCount,
        threadId: activeThreadId,
        outputDir,
        writtenFiles,
        promptTail: prompt.trim().split('\\n').at(-1),
      }) + '\\n',
    );

    const replyText = prompt.includes('generate-artifacts')
      ? 'artifacts-ready: win-report.txt preview.png'
      : prompt.includes('second-turn-artifact')
        ? 'second-artifact-ready: turn2-only.txt'
        : 'plain-reply-ok:' + prompt.trim().split('\\n').at(-1);

    send({ id: msg.id, result: { turnId: 'turn-' + turnCount } });
    send({
      method: 'item/completed',
      params: {
        item: {
          id: 'msg-' + turnCount,
          type: 'agentMessage',
          phase: 'final_answer',
          text: replyText,
        },
      },
    });
    send({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
  }
});
`,
    { mode: 0o700 },
  );
  return executable;
}

function writeDenySymlinkPreload(dir: string, logFile: string): string {
  const preload = path.join(dir, 'deny-symlink-eperm.cjs');
  fs.writeFileSync(
    preload,
    `'use strict';
const fs = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');
const logFile = ${JSON.stringify(logFile)};

function makeEperm(target, linkPath, type) {
  const err = new Error(
    "EPERM: operation not permitted, symlink '" + String(target) + "' -> '" + String(linkPath) + "'",
  );
  err.code = 'EPERM';
  err.syscall = 'symlink';
  err.path = String(target);
  err.dest = String(linkPath);
  try {
    fs.appendFileSync(
      logFile,
      JSON.stringify({ target: String(target), linkPath: String(linkPath), type: type ?? null }) + '\\n',
    );
  } catch {}
  return err;
}

fs.symlinkSync = function blockedSymlinkSync(target, linkPath, type) {
  throw makeEperm(target, linkPath, type);
};
fs.symlink = function blockedSymlink(target, linkPath, type, cb) {
  const callback = typeof type === 'function' ? type : cb;
  const err = makeEperm(target, linkPath, typeof type === 'string' ? type : undefined);
  if (typeof callback === 'function') queueMicrotask(() => callback(err));
};
if (fs.promises && typeof fs.promises.symlink === 'function') {
  fs.promises.symlink = async function blockedPromisesSymlink(target, linkPath, type) {
    throw makeEperm(target, linkPath, type);
  };
}
syncBuiltinESMExports();
`,
    { mode: 0o600 },
  );
  return preload;
}

function readJsonl<T>(filePath: string): T[] {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return [];
  return raw.split('\n').map((line) => JSON.parse(line) as T);
}

test(
  'codex-app direct bridge degrades gracefully on unprivileged symlink EPERM (plain text, attachments, upload, resume) and reuses pooled output link when permitted',
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-codex-app-outlink-'));
    const bundle = path.join(dir, 'bub.mjs');
    execFileSync(path.join(root, 'apps/cli/node_modules/.bin/esbuild'), [
      path.join(root, 'apps/cli/src/index.ts'),
      '--bundle',
      '--platform=node',
      '--format=esm',
      '--target=node22',
      '--outfile=' + bundle,
    ]);

    const binDir = path.join(dir, 'bin');
    fs.mkdirSync(binDir);
    const traceFile = path.join(dir, 'codex-turns.jsonl');
    const symlinkLogFile = path.join(dir, 'symlink-eperm.jsonl');
    writeCodexAppFixture(binDir, traceFile);
    const denyPreload = writeDenySymlinkPreload(dir, symlinkLogFile);

    const port = freePort();
    const serverUrl = `http://127.0.0.1:${port}`;
    const uploadDir = path.join(dir, 'uploads');
    fs.mkdirSync(uploadDir);

    const serverCmd = resolveServerCommand();
    const server = Bun.spawn([serverCmd.command, ...serverCmd.args], {
      cwd: dir,
      env: {
        ...process.env,
        PORT: String(port),
        BUBAI_BIND_HOST: '127.0.0.1',
        DATABASE_URL: '',
        UPLOAD_DIR: uploadDir,
        S3_BUCKET: '',
        BOTMUX_DISABLED: 'true',
        BUBAI_AUTH_REQUIRED: 'false',
        BETTER_AUTH_URL: serverUrl,
        BETTER_AUTH_SECRET: 'local-codex-app-output-link-e2e-secret-40chars',
        NODE_ENV: 'test',
        CLOUDFLARE_ACCOUNT_ID: '',
        CLOUDFLARE_EMAIL_API_TOKEN: '',
        EMAIL_FROM: '',
        BUBAI_BOT_TOKEN: 'fixture-token',
      },
      stdout: Bun.file(path.join(dir, 'server.log')),
      stderr: Bun.file(path.join(dir, 'server.stderr')),
    });

    const sdk = new BubaiClient({ baseUrl: serverUrl });
    let ws: ReturnType<typeof sdk.connectWebSocket> | undefined;

    const runBub = async (configDir: string, extraEnv: Record<string, string>, ...args: string[]) => {
      const id = crypto.randomUUID();
      const outFile = path.join(dir, `${id}.stdout`);
      const errFile = path.join(dir, `${id}.stderr`);
      const proc = Bun.spawn(['node', bundle, ...args], {
        env: {
          ...process.env,
          PATH: binDir + path.delimiter + process.env.PATH,
          BUBAI_URL: serverUrl,
          BUBAI_TOKEN: 'fixture-token',
          BUBAI_CONFIG_DIR: configDir,
          BOTMUX_ENDPOINT: 'http://127.0.0.1:1',
          ...extraEnv,
        },
        stdout: Bun.file(outFile),
        stderr: Bun.file(errFile),
      });
      const code = await proc.exited;
      const out = fs.readFileSync(outFile, 'utf8');
      const err = fs.readFileSync(errFile, 'utf8');
      if (code !== 0) throw new Error(err || out || `bub ${args.join(' ')} exited with ${code}`);
      return out;
    };

    const epermConfigDir = path.join(dir, 'cfg-eperm');
    const pooledConfigDir = path.join(dir, 'cfg-pooled');
    fs.mkdirSync(epermConfigDir);
    fs.mkdirSync(pooledConfigDir);

    try {
      await until(
        () => {
          if (server.exitCode !== null) {
            throw new Error(fs.readFileSync(path.join(dir, 'server.stderr'), 'utf8'));
          }
          return fetch(serverUrl + '/healthz').then(
            (r) => r.ok,
            () => false,
          );
        },
        'server startup',
        75_000,
      );

      const userId = 'u-owner';
      const { channel } = await sdk.createChannel({ name: 'win-symlink-e2e', userId });
      await sdk.updateChannelSettings(channel.id, { userId, replyMode: 'always_channel' });

      let wsOpen = false;
      ws = sdk.connectWebSocket({
        userId,
        onStateChange: (state) => {
          wsOpen = state === 'open';
        },
      });
      await until(async () => wsOpen, 'user websocket connected');

      const sendTo = (botName: string, text: string) =>
        ws!.send({
          type: 'message.send',
          payload: {
            senderId: userId,
            channelId: channel.id,
            content: `@${botName} ${text}`,
          },
        });

      const waitCard = (label: string, pred: (m: ChatMessage) => boolean) =>
        until(
          async () => (await sdk.getChannelMessages(channel.id)).messages.find((m) => m.card && pred(m)),
          label,
          25_000,
        );

      // -----------------------------------------------------------------------
      // Scenario A: Unprivileged Windows host where fs.symlinkSync throws EPERM
      // -----------------------------------------------------------------------
      const epermEnv = {
        NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require ${denyPreload}`].filter(Boolean).join(' '),
      };

      await runBub(
        epermConfigDir,
        epermEnv,
        'start',
        '--cli',
        'codex-app',
        '--cwd',
        dir,
        '--name',
        'WinCodexEperm',
        '--channel',
        channel.id,
        '--turn-mode',
        'serial',
      );

      // Turn 1: plain text reply, NO attachments (reproduces exact 00:11 Windows failure)
      sendTo('WinCodexEperm', 'plain-check 你现在是开机自动启动吗？');
      const epermTurn1 = await waitCard(
        'eperm turn 1 plain reply',
        (m) => m.card?.title === 'WinCodexEperm' && m.card.status !== 'running',
      );
      expect(epermTurn1.card?.status).toBe('completed');
      expect(epermTurn1.content).toContain('plain-reply-ok:');
      expect(epermTurn1.content).not.toContain('EPERM');
      expect(epermTurn1.attachments ?? []).toHaveLength(0);

      // Confirm DirectSessionPool genuinely attempted symlinkSync and hit EPERM.
      const blockedCallsAfterTurn1 = readJsonl<{ target: string; linkPath: string }>(symlinkLogFile);
      expect(blockedCallsAfterTurn1.length).toBeGreaterThanOrEqual(1);
      expect(path.basename(blockedCallsAfterTurn1[0]!.linkPath)).toStartWith('bubai-out-');
      expect(blockedCallsAfterTurn1[0]!.target).toContain('bub-turn-');

      // Turn 2: attachment generation, real upload, HTTP download verification, and thread/resume
      sendTo('WinCodexEperm', 'generate-artifacts');
      const epermTurn2 = await waitCard(
        'eperm turn 2 artifact upload',
        (m) =>
          m.card?.title === 'WinCodexEperm' &&
          m.id !== epermTurn1.id &&
          m.card.status !== 'running',
      );
      expect(epermTurn2.card?.status).toBe('completed');
      expect(epermTurn2.content).toContain('artifacts-ready');
      const turn2Attachments = epermTurn2.attachments ?? [];
      expect(turn2Attachments.map((a) => a.name).sort()).toEqual(['preview.png', 'win-report.txt']);

      const reportAtt = turn2Attachments.find((a) => a.name === 'win-report.txt')!;
      const pngAtt = turn2Attachments.find((a) => a.name === 'preview.png')!;
      const reportRes = await fetch(new URL(reportAtt.url, serverUrl));
      expect(reportRes.ok).toBe(true);
      const reportBody = await reportRes.text();
      expect(reportBody).toStartWith('windows-fallback-report:turn-1:pid-');

      const pngRes = await fetch(new URL(pngAtt.url, serverUrl));
      expect(pngRes.ok).toBe(true);
      const pngBytes = Buffer.from(await pngRes.arrayBuffer());
      expect(pngBytes.equals(Buffer.from(PNG_BASE64, 'base64'))).toBe(true);

      // Turn 3: counterexample — plain follow-up must carry 0 attachments (no cross-turn leakage)
      sendTo('WinCodexEperm', 'plain-check follow-up');
      const epermTurn3 = await waitCard(
        'eperm turn 3 zero leakage',
        (m) =>
          m.card?.title === 'WinCodexEperm' &&
          m.id !== epermTurn1.id &&
          m.id !== epermTurn2.id &&
          m.card.status !== 'running',
      );
      expect(epermTurn3.card?.status).toBe('completed');
      expect(epermTurn3.attachments ?? []).toHaveLength(0);

      const epermTraces = readJsonl<{
        pid: number;
        startCount: number;
        resumeCount: number;
        threadId: string;
        outputDir: string;
      }>(traceFile);
      expect(epermTraces).toHaveLength(3);
      // One-shot fallback passes real per-turn bub-turn-*/output directories (no bubai-out-* symlink)
      for (const tr of epermTraces) {
        expect(tr.outputDir).toContain('bub-turn-');
        expect(path.basename(tr.outputDir)).toBe('output');
        expect(tr.outputDir).not.toContain('bubai-out-');
      }
      // Every turn gets an isolated output directory and previous per-turn temp dirs are cleaned up.
      expect(new Set(epermTraces.map((t) => t.outputDir)).size).toBe(3);
      expect(fs.existsSync(epermTraces[0]!.outputDir)).toBe(false);
      expect(fs.existsSync(epermTraces[1]!.outputDir)).toBe(false);
      // Session continuity via thread/resume works even across one-shot fallback processes.
      expect(epermTraces[1]!.resumeCount).toBe(1);
      expect(epermTraces[1]!.threadId).toBe(epermTraces[0]!.threadId);
      expect(epermTraces[2]!.resumeCount).toBe(1);

      // Verify diagnostic fallback warning was logged by the real bridge daemon.
      const bridgeLog = fs.readFileSync(path.join(epermConfigDir, 'bridge.log'), 'utf8');
      expect(bridgeLog).toContain('Could not create persistent session output link (EPERM');

      // Zero leaked bubai-out-* paths exist on disk.
      for (const attempt of readJsonl<{ linkPath: string }>(symlinkLogFile)) {
        expect(fs.existsSync(attempt.linkPath)).toBe(false);
      }

      await runBub(epermConfigDir, epermEnv, 'stop');

      // -----------------------------------------------------------------------
      // Scenario B: Permitted output links reuse warm codex-app process & repoint
      // -----------------------------------------------------------------------
      fs.writeFileSync(traceFile, '');
      await runBub(
        pooledConfigDir,
        {},
        'start',
        '--cli',
        'codex-app',
        '--cwd',
        dir,
        '--name',
        'PooledCodex',
        '--channel',
        channel.id,
        '--turn-mode',
        'serial',
      );

      sendTo('PooledCodex', 'generate-artifacts');
      const pooledTurn1 = await waitCard(
        'pooled turn 1 artifacts',
        (m) => m.card?.title === 'PooledCodex' && m.card.status !== 'running',
      );
      expect(pooledTurn1.card?.status).toBe('completed');
      expect((pooledTurn1.attachments ?? []).map((a) => a.name).sort()).toEqual([
        'preview.png',
        'win-report.txt',
      ]);

      sendTo('PooledCodex', 'second-turn-artifact');
      const pooledTurn2 = await waitCard(
        'pooled turn 2 repointed artifact',
        (m) =>
          m.card?.title === 'PooledCodex' &&
          m.id !== pooledTurn1.id &&
          m.card.status !== 'running',
      );
      expect(pooledTurn2.card?.status).toBe('completed');
      expect((pooledTurn2.attachments ?? []).map((a) => a.name)).toEqual(['turn2-only.txt']);

      const turn2Att = pooledTurn2.attachments![0]!;
      const turn2Res = await fetch(new URL(turn2Att.url, serverUrl));
      expect(turn2Res.ok).toBe(true);
      expect(await turn2Res.text()).toStartWith('pooled-turn2-only:pid-');

      const pooledTraces = readJsonl<{
        pid: number;
        initCount: number;
        turnCount: number;
        outputDir: string;
      }>(traceFile);
      expect(pooledTraces).toHaveLength(2);
      expect(pooledTraces[1]!.pid).toBe(pooledTraces[0]!.pid);
      expect(pooledTraces[1]!.initCount).toBe(1);
      expect(pooledTraces[1]!.turnCount).toBe(2);
      expect(path.basename(pooledTraces[0]!.outputDir)).toStartWith('bubai-out-');
      expect(pooledTraces[1]!.outputDir).toBe(pooledTraces[0]!.outputDir);

      await runBub(pooledConfigDir, {}, 'stop');
      // Stopping the bridge must dispose the session pool and unlink/rmdir the stable output link.
      await until(async () => !fs.existsSync(pooledTraces[0]!.outputDir), 'pooled output link cleaned up');
    } finally {
      ws?.close();
      await runBub(epermConfigDir, {}, 'stop').catch(() => {});
      await runBub(pooledConfigDir, {}, 'stop').catch(() => {});
      server.kill();
      await server.exited;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
  150_000,
);
