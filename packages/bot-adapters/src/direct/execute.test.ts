import { test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { claude, codex, createGrokAdapter, executeCli } from '@bubx/bot-adapters';
import { codexSpawnOptions } from './adapters/codex.js';

test('Codex uses physical workspace and temporary roots, including the parents of missing paths', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'direct-codex-paths-')));
  try {
    const work = path.join(dir, 'work');
    const temp = path.join(dir, 'temp');
    fs.mkdirSync(work);
    fs.mkdirSync(temp);
    const alias = path.join(dir, 'alias');
    const tempLink = path.join(work, 'temp-link');
    fs.symlinkSync(work, alias, 'dir');
    fs.symlinkSync(temp, tempLink, 'dir');
    const linkedParent = tempLink + path.sep + '..';
    expect(codexSpawnOptions(linkedParent, {}).cwd).toBe(dir);
    const env = { TMPDIR: path.join(alias, 'temp-link'), TMP: 'temp-link/a/b', TEMP: temp };
    const launch = codexSpawnOptions(alias, env);
    expect(launch.cwd).toBe(work);
    expect(launch.env).toEqual({ TMPDIR: temp, TMP: path.join(temp, 'a/b'), TEMP: temp });
    expect(codexSpawnOptions(alias, { TMPDIR: 'temp-link/../missing' }).env.TMPDIR).toBe(path.join(dir, 'missing'));
    expect(env.TMPDIR).toBe(path.join(alias, 'temp-link'));
    expect(codexSpawnOptions(path.join(alias, 'new'), {}).cwd).toBe(path.join(work, 'new'));
    expect(fs.existsSync(path.join(work, 'new'))).toBe(false);
    expect(fs.existsSync(path.join(temp, 'a'))).toBe(false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resume retains chosen permission settings and reads prompt from stdin', () => {
  expect(codex.args('workspace-write', 'abc')).toContain('workspace-write');
  expect(codex.args('read-only', 'abc')).toContain('read-only');
  expect(claude.args('workspace-write', 'abc')).toContain('acceptEdits');
  expect(claude.args('read-only', 'abc')).toContain('Read,Glob,Grep');
});

test('the adapter streams native events, resumes a session and reports a CLI exit error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'direct-cli-test-'));
  const executable = path.join(dir, 'codex');
  try {
    fs.writeFileSync(
      executable,
      `#!/usr/bin/env node
const fs = require('node:fs');
const prompt = fs.readFileSync(0, 'utf8');
if (prompt === 'fail') { console.error('sign in first'); process.exit(7); }
console.log(JSON.stringify({type:'thread.started', thread_id:'unit-session'}));
console.log(JSON.stringify({type:'item.started',item:{id:'cmd',type:'command_execution',command:'pwd'}}));
const resumed = process.argv.includes('unit-session');
console.log(JSON.stringify({type:'item.completed',item:{id:'msg',type:'agent_message',text:resumed ? 'continued' : 'first'}}));
`,
      { mode: 0o700 },
    );
    const agent = {
      executable,
      cliId: 'codex',
      workingDir: dir,
      permissionMode: 'read-only',
    } as const;
    const steps: string[] = [];
    const invoke = (prompt: string, session?: string) =>
      executeCli(agent, prompt, session, AbortSignal.timeout(5000), async (snapshot) => {
        steps.push(snapshot.steps[0].label);
      });
    const first = await invoke('begin');
    expect(first).toEqual({ sessionId: 'unit-session', content: 'first' });
    expect(steps).toEqual(['pwd']);
    expect((await invoke('continue', first.sessionId)).content).toBe('continued');
    await expect(invoke('fail')).rejects.toThrow('sign in first');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Direct passes explicit native runtime options on new and resumed turns', () => {
  for (const session of [undefined, 'existing-session']) {
    const runtime = { model: 'chosen-model', reasoningEffort: 'high' };
    const args = codex.args('read-only', session, undefined, { ...runtime, serviceTier: 'priority' });
    expect(args).toEqual([
      'exec', '--json', '--skip-git-repo-check', '--sandbox', 'read-only', ...(session ? ['resume'] : []),
      '--model', 'chosen-model', '-c', 'model_reasoning_effort="high"', '-c', 'service_tier="priority"',
      ...(session ? [session] : []), '-',
    ]);
    expect(claude.args('read-only', session, undefined, runtime).join(' ')).toContain('--model chosen-model --effort high');
    expect(createGrokAdapter().args('read-only', session, undefined, runtime).join(' ')).toContain('--model chosen-model --reasoning-effort high');
  }
  const warning = 'Configured service tier `priority` is not advertised as supported for model `example` and will be omitted from requests.';
  const item = { type: 'item.completed', item: { type: 'error', message: warning } };
  expect(codex.parse(item, { serviceTier: 'priority' })).toEqual({ error: warning });
  expect(codex.parse(item).error).toBeUndefined();
});

test('runtime env reaches only the target process, and disallowed names fail before execution', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'direct-runtime-'));
  const oldFlavor = process.env.BUILD_FLAVOR;
  try {
    process.env.BUILD_FLAVOR = 'host-default';
    const executable = path.join(dir, 'codex');
    const worker = path.join(dir, 'probe.ts');
    const snapshot = path.join(dir, 'worker.json');
    const actualWorker = fileURLToPath(new URL('./worker.ts', import.meta.url));
    fs.writeFileSync(worker, `
      import { superviseDirectCli } from ${JSON.stringify(actualWorker)};
      import { writeFileSync } from 'node:fs';
      writeFileSync(${JSON.stringify(snapshot)}, JSON.stringify({ marker: process.env.BUILD_FLAVOR, argv: process.argv }));
      superviseDirectCli(process.argv.slice(2));
    `);
    fs.writeFileSync(executable, `#!/usr/bin/env node
const fs = require('node:fs');
fs.readFileSync(0);
console.log(JSON.stringify({ type:'item.completed', item:{type:'agent_message',text:JSON.stringify({
  marker: process.env.BUILD_FLAVOR, tz: process.env.TZ, argv: process.argv
})}}));
`, { mode: 0o700 });
    const agent = { cliId: 'codex', executable, workingDir: dir, permissionMode: 'read-only' } as const;
    const invoke = (env: Record<string, string>) => executeCli(
      { ...agent, runtime: { env } }, 'check', undefined, AbortSignal.timeout(5000), () => {}, undefined, { workerCommand: [worker] },
    );
    await expect(invoke({ NODE_OPTIONS: '--no-warnings' })).rejects.toThrow(/reserved/);
    expect(fs.existsSync(snapshot)).toBe(false);
    const target = JSON.parse((await invoke({ BUILD_FLAVOR: 'sample-build-42', TZ: 'UTC' })).content);
    expect(target.marker).toBe('sample-build-42');
    expect(target.tz).toBe('UTC');
    expect(target.argv).not.toContain('sample-build-42');
    const supervisor = JSON.parse(fs.readFileSync(snapshot, 'utf8'));
    expect(supervisor.marker).toBe(process.env.BUILD_FLAVOR);
    expect(supervisor.argv).not.toContain('sample-build-42');
  } finally {
    if (oldFlavor === undefined) delete process.env.BUILD_FLAVOR;
    else process.env.BUILD_FLAVOR = oldFlavor;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('turnWorkerCommand executes each turn in a fresh child process and relays progress and results', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'direct-turn-worker-'));
  try {
    const executable = path.join(dir, 'codex');
    const turnEntry = path.join(dir, 'turn-entry.ts');
    const executeModule = fileURLToPath(new URL('./execute.ts', import.meta.url));
    fs.writeFileSync(
      turnEntry,
      `import { runDirectTurnWorker } from ${JSON.stringify(executeModule)};\nrunDirectTurnWorker();\n`,
    );
    fs.writeFileSync(
      executable,
      `#!/usr/bin/env node
const fs = require('node:fs');
const prompt = fs.readFileSync(0, 'utf8');
if (prompt === 'boom') { console.error('worker failed'); process.exit(2); }
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'turn-sess-1' }));
console.log(JSON.stringify({ type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'echo hi' } }));
console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'ok:' + prompt } }));
`,
      { mode: 0o700 },
    );
    const agent = { cliId: 'codex', executable, workingDir: dir, permissionMode: 'read-only' } as const;
    const steps: string[] = [];
    const res = await executeCli(
      agent,
      'hello',
      undefined,
      AbortSignal.timeout(5000),
      async (snapshot) => { steps.push(snapshot.steps[0].label); },
      undefined,
      { turnWorkerCommand: [turnEntry] },
    );
    expect(res).toEqual({ sessionId: 'turn-sess-1', content: 'ok:hello' });
    expect(steps).toEqual(['echo hi']);
    await expect(
      executeCli(agent, 'boom', undefined, AbortSignal.timeout(5000), () => {}, undefined, { turnWorkerCommand: [turnEntry] }),
    ).rejects.toThrow('worker failed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
