import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DirectSessionPool, executeCli } from './execute.js';
import type { CliDiagnosticEvent } from './types.js';

function withTempDir(fn: (dir: string) => Promise<void>) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-session-pool-'));
    try {
      await fn(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

function writeFakeCodexAppBin(dir: string): string {
  const bin = path.join(dir, 'codex');
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
let initCount = 0;
let startCount = 0;
let resumeCount = 0;
let turnCount = 0;
let activeThreadId = 'thr-session-pool-1';
rl.on('line', (line) => {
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
    const text = msg.params.input[0].text;
    const outDir = process.env.BUBAI_OUTPUT_DIR || '';
    if (outDir && text.includes('write-file:')) {
      const fileName = text.split('write-file:')[1].trim().split(/\\s+/)[0];
      fs.writeFileSync(path.join(outDir, fileName), 'payload:' + fileName + ':' + process.pid);
    }
    send({ id: msg.id, result: { turnId: 't-' + turnCount } });
    send({
      method: 'item/completed',
      params: {
        item: {
          id: 'm-' + turnCount,
          type: 'agentMessage',
          phase: 'final_answer',
          text: JSON.stringify({
            pid: process.pid,
            initCount,
            startCount,
            resumeCount,
            turnCount,
            threadId: activeThreadId,
            outputDir: outDir,
            text,
          }),
        },
      },
    });
    send({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
  }
});
`,
    { mode: 0o700 },
  );
  return bin;
}

describe('DirectSessionPool cross-platform output links & Windows EPERM fallback', () => {
  test(
    'Windows mode uses NTFS junction on create and rmdirSync (not unlinkSync) on repoint & cleanup',
    withTempDir(async (dir) => {
      const codexBin = writeFakeCodexAppBin(dir);
      const out1 = path.join(dir, 'out1');
      const out2 = path.join(dir, 'out2');
      fs.mkdirSync(out1);
      fs.mkdirSync(out2);

      const symlinkCalls: Array<{ target: string; linkPath: string; type?: string }> = [];
      const rmdirCalls: string[] = [];
      const unlinkCalls: string[] = [];
      const createdLinks = new Set<string>();

      const pool = new DirectSessionPool({
        idleTimeoutMs: 60_000,
        fsOps: {
          platform: 'win32',
          symlinkSync(target, linkPath, type) {
            symlinkCalls.push({
              target: String(target),
              linkPath: String(linkPath),
              type: type ? String(type) : undefined,
            });
            // On Windows, bare symlinks without 'junction' fail with EPERM for non-admin users.
            if (type !== 'junction') {
              throw Object.assign(
                new Error(`EPERM: operation not permitted, symlink '${String(target)}' -> '${String(linkPath)}'`),
                { code: 'EPERM' },
              );
            }
            createdLinks.add(String(linkPath));
            // Create a real POSIX symlink on the host so the child process can write through it.
            fs.symlinkSync(String(target), String(linkPath));
          },
          unlinkSync(linkPath) {
            unlinkCalls.push(String(linkPath));
            // Simulate Windows DeleteFileW failing with EPERM on directory junctions.
            throw Object.assign(new Error(`EPERM: operation not permitted, unlink '${String(linkPath)}'`), {
              code: 'EPERM',
            });
          },
          rmdirSync(linkPath) {
            rmdirCalls.push(String(linkPath));
            // On POSIX host, remove the backing symlink without touching the target directory.
            fs.unlinkSync(String(linkPath));
          },
        },
      });

      const agent = {
        cliId: 'codex-app' as const,
        executable: codexBin,
        workingDir: dir,
        permissionMode: 'full-access' as const,
      };

      try {
        const r1 = await executeCli(
          agent,
          'write-file:win-turn1.txt',
          undefined,
          AbortSignal.timeout(5_000),
          () => {},
          { output: out1, inputs: [] },
          { sessionPool: pool, sessionPoolKey: 'win-key' },
        );
        const r2 = await executeCli(
          agent,
          'write-file:win-turn2.txt',
          r1.sessionId,
          AbortSignal.timeout(5_000),
          () => {},
          { output: out2, inputs: [] },
          { sessionPool: pool, sessionPoolKey: 'win-key' },
        );

        const p1 = JSON.parse(r1.content);
        const p2 = JSON.parse(r2.content);
        expect(p2.pid).toBe(p1.pid);
        expect(p2.initCount).toBe(1);
        expect(p2.turnCount).toBe(2);

        expect(symlinkCalls).toHaveLength(2);
        expect(symlinkCalls[0]!.type).toBe('junction');
        expect(symlinkCalls[0]!.target).toBe(path.resolve(out1));
        expect(symlinkCalls[1]!.type).toBe('junction');
        expect(symlinkCalls[1]!.target).toBe(path.resolve(out2));
        expect(symlinkCalls[1]!.linkPath).toBe(symlinkCalls[0]!.linkPath);

        // Repoint must have removed the junction via rmdirSync (never unlinkSync).
        expect(rmdirCalls).toEqual([symlinkCalls[0]!.linkPath]);
        expect(unlinkCalls).toEqual([]);

        expect(fs.readFileSync(path.join(out1, 'win-turn1.txt'), 'utf8')).toBe(`payload:win-turn1.txt:${p1.pid}`);
        expect(fs.readFileSync(path.join(out2, 'win-turn2.txt'), 'utf8')).toBe(`payload:win-turn2.txt:${p2.pid}`);
        expect(fs.existsSync(path.join(out1, 'win-turn2.txt'))).toBe(false);
        expect(pool.size).toBe(1);
      } finally {
        pool.closeAll();
      }

      // Disposal must clean up the junction via rmdirSync with zero leftovers.
      expect(pool.size).toBe(0);
      expect(rmdirCalls).toHaveLength(2);
      for (const link of createdLinks) {
        expect(fs.existsSync(link)).toBe(false);
      }
    }),
  );

  test(
    'falls back cleanly to one-shot execution (plain text, attachments, session resume, turnWorker IPC) when symlink/junction throws EPERM',
    withTempDir(async (dir) => {
      const codexBin = writeFakeCodexAppBin(dir);
      const out1 = path.join(dir, 'out1');
      const out2 = path.join(dir, 'out2');
      fs.mkdirSync(out1);
      fs.mkdirSync(out2);

      let symlinkAttempts = 0;
      const diagnostics: CliDiagnosticEvent[] = [];

      const pool = new DirectSessionPool({
        idleTimeoutMs: 60_000,
        fsOps: {
          platform: 'win32',
          symlinkSync(target, linkPath) {
            symlinkAttempts += 1;
            throw Object.assign(
              new Error(`EPERM: operation not permitted, symlink '${String(target)}' -> '${String(linkPath)}'`),
              { code: 'EPERM' },
            );
          },
        },
      });

      const executeModule = path.resolve(import.meta.dir, './execute.ts');
      const turnEntry = path.join(dir, 'turn-entry.ts');
      fs.writeFileSync(
        turnEntry,
        `import { runDirectTurnWorker } from ${JSON.stringify(executeModule)};\nrunDirectTurnWorker();\n`,
      );

      const agent = {
        cliId: 'codex-app' as const,
        executable: codexBin,
        workingDir: dir,
        permissionMode: 'full-access' as const,
      };

      try {
        // Turn 1: plain text reply without attachments (mirrors the 00:11 Windows production failure)
        const r1 = await executeCli(
          agent,
          'plain hello without attachments',
          undefined,
          AbortSignal.timeout(8_000),
          () => {},
          { output: out1, inputs: [] },
          {
            sessionPool: pool,
            sessionPoolKey: 'eperm-key',
            turnWorkerCommand: [turnEntry],
            onDiagnostic: (ev) => diagnostics.push(ev),
          },
        );
        const p1 = JSON.parse(r1.content);
        expect(p1.text).toBe('plain hello without attachments');
        expect(p1.outputDir).toBe(out1);
        expect(r1.sessionId).toBe('thr-session-pool-1');
        expect(pool.size).toBe(0);

        // Turn 2: attachment creation + session resume through fallback path
        const r2 = await executeCli(
          agent,
          'write-file:fallback-report.txt',
          r1.sessionId,
          AbortSignal.timeout(8_000),
          () => {},
          { output: out2, inputs: [] },
          {
            sessionPool: pool,
            sessionPoolKey: 'eperm-key',
            turnWorkerCommand: [turnEntry],
            onDiagnostic: (ev) => diagnostics.push(ev),
          },
        );
        const p2 = JSON.parse(r2.content);
        expect(p2.resumeCount).toBe(1);
        expect(p2.threadId).toBe(r1.sessionId);
        expect(p2.outputDir).toBe(out2);
        expect(fs.readFileSync(path.join(out2, 'fallback-report.txt'), 'utf8')).toBe(
          `payload:fallback-report.txt:${p2.pid}`,
        );
        expect(fs.readdirSync(out1)).toEqual([]);

        expect(symlinkAttempts).toBe(2);
        expect(diagnostics.filter((d) => d.code === 'session_pool.output_link_fallback')).toHaveLength(2);
      } finally {
        pool.closeAll();
      }
    }),
  );

  test(
    'evicts stale pooled entry and falls back safely when Turn 2 repoint fails with EBUSY/EPERM',
    withTempDir(async (dir) => {
      const codexBin = writeFakeCodexAppBin(dir);
      const out1 = path.join(dir, 'out1');
      const out2 = path.join(dir, 'out2');
      fs.mkdirSync(out1);
      fs.mkdirSync(out2);

      let symlinkCount = 0;
      const diagnostics: CliDiagnosticEvent[] = [];

      const pool = new DirectSessionPool({
        idleTimeoutMs: 60_000,
        fsOps: {
          symlinkSync(target, linkPath) {
            symlinkCount += 1;
            if (symlinkCount >= 2) {
              throw Object.assign(
                new Error(`EPERM: operation not permitted, symlink '${String(target)}' -> '${String(linkPath)}'`),
                { code: 'EPERM' },
              );
            }
            fs.symlinkSync(String(target), String(linkPath));
          },
        },
      });

      const agent = {
        cliId: 'codex-app' as const,
        executable: codexBin,
        workingDir: dir,
        permissionMode: 'full-access' as const,
      };

      try {
        const r1 = await executeCli(
          agent,
          'write-file:turn1.txt',
          undefined,
          AbortSignal.timeout(5_000),
          () => {},
          { output: out1, inputs: [] },
          {
            sessionPool: pool,
            sessionPoolKey: 'repoint-key',
            onDiagnostic: (ev) => diagnostics.push(ev),
          },
        );
        expect(pool.size).toBe(1);
        const p1 = JSON.parse(r1.content);

        const r2 = await executeCli(
          agent,
          'write-file:turn2.txt',
          r1.sessionId,
          AbortSignal.timeout(5_000),
          () => {},
          { output: out2, inputs: [] },
          {
            sessionPool: pool,
            sessionPoolKey: 'repoint-key',
            onDiagnostic: (ev) => diagnostics.push(ev),
          },
        );
        const p2 = JSON.parse(r2.content);

        // Stale pooled entry must have been evicted and Turn 2 executed in one-shot with direct out2.
        expect(pool.size).toBe(0);
        expect(p2.pid).not.toBe(p1.pid);
        expect(p2.resumeCount).toBe(1);
        expect(p2.outputDir).toBe(out2);
        expect(fs.existsSync(path.join(out1, 'turn1.txt'))).toBe(true);
        expect(fs.existsSync(path.join(out1, 'turn2.txt'))).toBe(false);
        expect(fs.readFileSync(path.join(out2, 'turn2.txt'), 'utf8')).toBe(`payload:turn2.txt:${p2.pid}`);
        expect(diagnostics.some((d) => d.code === 'session_pool.output_link_fallback')).toBe(true);
      } finally {
        pool.closeAll();
      }
    }),
  );

  test(
    'propagates non-fallback fs errors and respawns if a pooled entry previously had no output link',
    withTempDir(async (dir) => {
      const codexBin = writeFakeCodexAppBin(dir);
      const out1 = path.join(dir, 'out1');
      const out2 = path.join(dir, 'out2');
      fs.mkdirSync(out1);
      fs.mkdirSync(out2);

      // 1. Unexpected ENOENT (not a permission/unsupported link error) must still propagate.
      const failingPool = new DirectSessionPool({
        idleTimeoutMs: 60_000,
        fsOps: {
          symlinkSync() {
            throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
          },
        },
      });
      await expect(
        executeCli(
          { cliId: 'codex-app', executable: codexBin, workingDir: dir, permissionMode: 'full-access' },
          'unexpected enoent',
          undefined,
          AbortSignal.timeout(5_000),
          () => {},
          { output: out1, inputs: [] },
          { sessionPool: failingPool, sessionPoolKey: 'enoent-key' },
        ),
      ).rejects.toThrow('ENOENT');
      expect(failingPool.size).toBe(0);

      // 2. Turn 1 without files followed by Turn 2 with files must respawn so BUBAI_OUTPUT_DIR is set.
      const pool = new DirectSessionPool({ idleTimeoutMs: 60_000 });
      const agent = {
        cliId: 'codex-app' as const,
        executable: codexBin,
        workingDir: dir,
        permissionMode: 'full-access' as const,
      };
      try {
        const r1 = await executeCli(
          agent,
          'no-files-turn',
          undefined,
          AbortSignal.timeout(5_000),
          () => {},
          undefined,
          { sessionPool: pool, sessionPoolKey: 'upgrade-files-key' },
        );
        const p1 = JSON.parse(r1.content);
        expect(p1.outputDir).toBe('');

        const r2 = await executeCli(
          agent,
          'write-file:after-upgrade.txt',
          r1.sessionId,
          AbortSignal.timeout(5_000),
          () => {},
          { output: out2, inputs: [] },
          { sessionPool: pool, sessionPoolKey: 'upgrade-files-key' },
        );
        const p2 = JSON.parse(r2.content);
        expect(p2.pid).not.toBe(p1.pid);
        expect(fs.readFileSync(path.join(out2, 'after-upgrade.txt'), 'utf8')).toBe(
          `payload:after-upgrade.txt:${p2.pid}`,
        );
      } finally {
        pool.closeAll();
      }
    }),
  );
});

describe('DirectSessionPool codex-app live turn/steer protocol & safety guards', () => {
  function writeSteerableCodexAppBin(
    dir: string,
    mode: 'expectedTurnId' | 'legacyTurnId',
  ): string {
    const bin = path.join(dir, `codex-steer-${mode}`);
    fs.writeFileSync(
      bin,
      `#!/usr/bin/env node
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
let turnCount = 0;
let activeTurnId = null;
const steered = [];
const mode = ${JSON.stringify(mode)};
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return send({ id: msg.id, result: { ok: true } });
  if (msg.method === 'thread/start') return send({ id: msg.id, result: { thread: { id: 'thr-steer-1' } } });
  if (msg.method === 'turn/start') {
    turnCount += 1;
    activeTurnId = 'turn-' + turnCount;
    send({ id: msg.id, result: { turn: { id: activeTurnId } } });
    // Notify progress so host knows turn/start has begun and waits for steer or timer
    send({ method: 'item/started', params: { item: { id: 'cmd-1', type: 'commandExecution', command: 'echo waiting' } } });
    const text = msg.params.input[0].text;
    if (text.includes('no-wait')) {
      send({ method: 'item/completed', params: { item: { id: 'm-' + turnCount, type: 'agentMessage', phase: 'final_answer', text: JSON.stringify({ steered }) } } });
      send({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
      activeTurnId = null;
    }
    return;
  }
  if (msg.method === 'turn/steer') {
    if (mode === 'legacyTurnId' && msg.params.expectedTurnId && !msg.params.turnId) {
      return send({ id: msg.id, error: { code: -32602, message: "missing field 'turnId', unknown field 'expectedTurnId'" } });
    }
    const receivedId = mode === 'legacyTurnId' ? msg.params.turnId : msg.params.expectedTurnId;
    if (!activeTurnId || receivedId !== activeTurnId) {
      return send({ id: msg.id, error: { code: -32000, message: 'turn already completed' } });
    }
    steered.push({ paramField: msg.params.expectedTurnId ? 'expectedTurnId' : 'turnId', text: msg.params.input[0].text });
    send({ id: msg.id, result: { accepted: true } });
    send({ method: 'item/completed', params: { item: { id: 'm-' + turnCount, type: 'agentMessage', phase: 'final_answer', text: JSON.stringify({ steered }) } } });
    send({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
    activeTurnId = null;
  }
});
`,
      { mode: 0o700 },
    );
    return bin;
  }

  test(
    'sends expectedTurnId by default, falls back to legacy turnId on schema error, and rejects steer after completion or retireAfterTurn',
    withTempDir(async (dir) => {
      // 1. Primary expectedTurnId protocol
      const modernBin = writeSteerableCodexAppBin(dir, 'expectedTurnId');
      const pool = new DirectSessionPool({ idleTimeoutMs: 60_000 });
      try {
        const modernAgent = {
          cliId: 'codex-app' as const,
          executable: modernBin,
          workingDir: dir,
          permissionMode: 'full-access' as const,
        };
        const turnStarted = Promise.withResolvers<void>();
        const runP = executeCli(
          modernAgent,
          'wait-for-steer',
          undefined,
          AbortSignal.timeout(8_000),
          () => turnStarted.resolve(),
          undefined,
          { sessionPool: pool, sessionPoolKey: 'steer-modern' },
        );
        await turnStarted.promise;

        const steerRes = await pool.steerDetailed('steer-modern', 'hot injected follow-up');
        expect(steerRes).toEqual({ accepted: true });

        const out = await runP;
        expect(JSON.parse(out.content)).toEqual({
          steered: [{ paramField: 'expectedTurnId', text: 'hot injected follow-up' }],
        });

        // After turn/completed, steer must be rejected with window_closed (never accepted).
        const afterClose = await pool.steerDetailed('steer-modern', 'too late');
        expect(afterClose).toEqual({ accepted: false, reason: 'window_closed' });

        // 2. Legacy turnId fallback when server rejects expectedTurnId with -32602
        const legacyBin = writeSteerableCodexAppBin(dir, 'legacyTurnId');
        const legacyAgent = { ...modernAgent, executable: legacyBin };
        const legacyStarted = Promise.withResolvers<void>();
        const legacyP = executeCli(
          legacyAgent,
          'wait-for-steer',
          undefined,
          AbortSignal.timeout(8_000),
          () => legacyStarted.resolve(),
          undefined,
          { sessionPool: pool, sessionPoolKey: 'steer-legacy' },
        );
        await legacyStarted.promise;

        const legacyRes = await pool.steerDetailed('steer-legacy', 'legacy steer payload');
        expect(legacyRes).toEqual({ accepted: true });
        const legacyOut = await legacyP;
        expect(JSON.parse(legacyOut.content)).toEqual({
          steered: [{ paramField: 'turnId', text: 'legacy steer payload' }],
        });

        // 3. Reject steer when pooled entry is deferred for retirement (retireAfterTurn)
        const retiringStarted = Promise.withResolvers<void>();
        const retiringP = executeCli(
          modernAgent,
          'wait-for-steer',
          undefined,
          AbortSignal.timeout(8_000),
          () => retiringStarted.resolve(),
          undefined,
          { sessionPool: pool, sessionPoolKey: 'steer-retiring' },
        );
        await retiringStarted.promise;
        pool.evictMatching((k) => k === 'steer-retiring', { deferInFlight: true });
        const retiringRes = await pool.steerDetailed('steer-retiring', 'should reject retiring');
        expect(retiringRes.accepted).toBe(false);
        pool.closeAll();
        await retiringP.catch(() => {});
      } finally {
        pool.closeAll();
      }
    }),
  );
});
