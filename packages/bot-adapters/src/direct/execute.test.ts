import { test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claude, codex, executeCli } from '@bubx/bot-adapters';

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
