import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('separate add processes preserve both edits when the previous lock holder is killed', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bub-add-lock-'));
  const script = `
    import { withAgentAddLock } from ${JSON.stringify(path.join(import.meta.dir, 'agent-add-lock.ts'))};
    import { readFileSync, writeFileSync, existsSync } from 'node:fs';
    const name = process.env.AGENT_NAME;
    writeFileSync(name + '.ready', '');
    await withAgentAddLock(async () => {
      writeFileSync(name + '.entered', '');
      if (name === 'holder') await new Promise(() => {});
      const agents = existsSync('agents.json') ? JSON.parse(readFileSync('agents.json', 'utf8')) : [];
      await Bun.sleep(80);
      writeFileSync('agents.json', JSON.stringify([...agents, name]));
    });
  `;
  const launch = (name: string) => Bun.spawn([process.execPath, '-e', script], {
    cwd: dir, env: { ...process.env, BUBAI_CONFIG_DIR: dir, AGENT_NAME: name }, stdout: 'ignore', stderr: 'inherit',
  });
  async function waitFor(file: string) {
    const deadline = Date.now() + 3000;
    while (!existsSync(path.join(dir, file))) {
      if (Date.now() >= deadline) throw new Error('Timed out waiting for ' + file);
      await Bun.sleep(10);
    }
  }
  const holder = launch('holder');
  const children = [holder];
  try {
    await waitFor('holder.entered');
    const writers = ['alpha', 'bravo'].map(launch);
    children.push(...writers);
    await Promise.all([waitFor('alpha.ready'), waitFor('bravo.ready')]);
    expect(existsSync(path.join(dir, 'alpha.entered')) || existsSync(path.join(dir, 'bravo.entered'))).toBe(false);
    holder.kill('SIGKILL');
    expect(await Promise.all(writers.map(writer => writer.exited))).toEqual([0, 0]);
    expect(JSON.parse(readFileSync(path.join(dir, 'agents.json'), 'utf8')).sort()).toEqual(['alpha', 'bravo']);
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
    await Promise.all(children.map(child => child.exited));
    rmSync(dir, { recursive: true, force: true });
  }
}, 10000);
