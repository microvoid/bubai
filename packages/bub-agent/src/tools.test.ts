import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveProfile } from './profiles.js';
import { piTools } from './tools.js';

function createTempWorkspace() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bub-agent-tools-')));
  const workspace = path.join(root, 'workspace');
  const outside = path.join(root, 'outside');
  const output = path.join(root, 'turn-output');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.mkdirSync(output, { recursive: true });
  return {
    root,
    workspace,
    outside,
    output,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

describe('default profile local agent tools & permission guardrails', () => {
  test('supports read_file, list_dir, grep_search, write_file, edit_file, shell_exec, and collab tools in workspace-write mode', async () => {
    const box = createTempWorkspace();
    try {
      fs.mkdirSync(path.join(box.workspace, '.git'), { recursive: true });
      fs.writeFileSync(path.join(box.workspace, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      fs.mkdirSync(path.join(box.workspace, 'node_modules', 'pkg'), { recursive: true });
      fs.writeFileSync(path.join(box.workspace, 'node_modules', 'pkg', 'index.js'), 'secret-needle');
      fs.writeFileSync(path.join(box.workspace, 'bin.dat'), Buffer.from([0, 1, 2, 3, 4]));
      fs.writeFileSync(path.join(box.workspace, 'hello.txt'), 'line1\nneedle here\nline3\n');

      const profile = resolveProfile({
        externalId: 'pi-official-1',
        name: 'BubAI Assistant',
        profile: 'default',
        permissionMode: 'workspace-write',
      });
      expect(profile.enableLocalTools).toBe(true);
      expect(profile.permissionMode).toBe('workspace-write');

      const emitted: string[] = [];
      const notices: string[] = [];
      const controller = new AbortController();
      const tools = piTools(
        profile,
        { inputs: [], output: box.output },
        box.workspace,
        controller.signal,
        {
          emitArtifact: async (art) => {
            emitted.push(art.path);
          },
          sendNotice: async (text) => {
            notices.push(text);
          },
        },
      );
      const names = tools.map((t) => t.name);
      expect(names).toEqual(
        expect.arrayContaining([
          'read_file',
          'list_dir',
          'grep_search',
          'write_file',
          'edit_file',
          'shell_exec',
          'artifact_emit',
          'send_notice',
          'ask_user',
        ]),
      );

      const call = async (name: string, args: Record<string, unknown>) => {
        const res = await tools.find((t) => t.name === name)!.execute('c1', args);
        return (res.content[0] as { text: string }).text;
      };

      // list_dir filters .git and node_modules
      const listing = await call('list_dir', {});
      expect(listing).toContain('hello.txt');
      expect(listing).not.toContain('.git');
      expect(listing).not.toContain('node_modules');

      // read_file with line range
      const readRange = await call('read_file', { path: 'hello.txt', startLine: 2, endLine: 2 });
      expect(readRange).toBe('2: needle here');

      // grep_search skips node_modules and binary files
      const grep = await call('grep_search', { pattern: 'needle' });
      expect(grep).toContain('hello.txt:2: needle here');
      expect(grep).not.toContain('node_modules');

      // write_file + edit_file atomically modify files
      await call('write_file', { path: 'nested/demo.txt', content: 'alpha\nbeta\ngamma\n' });
      expect(fs.readFileSync(path.join(box.workspace, 'nested/demo.txt'), 'utf8')).toBe(
        'alpha\nbeta\ngamma\n',
      );
      await call('edit_file', { path: 'nested/demo.txt', oldText: 'beta', newText: 'BETA' });
      expect(fs.readFileSync(path.join(box.workspace, 'nested/demo.txt'), 'utf8')).toBe(
        'alpha\nBETA\ngamma\n',
      );

      // write_file also allows writing deliverables into BUBAI_OUTPUT_DIR
      await call('write_file', { path: path.join(box.output, 'report.md'), content: '# Done' });
      await call('artifact_emit', { path: 'report.md' });
      await call('send_notice', { text: 'progress note' });
      expect(emitted).toEqual(['report.md']);
      expect(notices).toEqual(['progress note']);
    } finally {
      box.cleanup();
    }
  });

  test('enforces read-only blocks, rejects symlink/traversal write escapes, and allows full-access outside cwd', async () => {
    const box = createTempWorkspace();
    try {
      const outsideTarget = path.join(box.outside, 'secret.txt');
      fs.writeFileSync(outsideTarget, 'original');
      const symlinkPath = path.join(box.workspace, 'escape-link.txt');
      fs.symlinkSync(outsideTarget, symlinkPath);
      fs.writeFileSync(path.join(box.workspace, 'note.txt'), 'hello');

      const controller = new AbortController();

      // 1) read-only mode forbids write_file, edit_file, and shell_exec
      const roProfile = resolveProfile({
        externalId: 'ro-1',
        name: 'RO Bot',
        profile: 'default',
        permissionMode: 'read-only',
      });
      const roTools = piTools(roProfile, { inputs: [], output: box.output }, box.workspace, controller.signal, {});
      const callRo = (name: string, args: Record<string, unknown>) =>
        roTools.find((t) => t.name === name)!.execute('c', args);
      await expect(callRo('write_file', { path: 'x.txt', content: 'hi' })).rejects.toThrow('read-only');
      await expect(
        callRo('edit_file', { path: 'note.txt', oldText: 'hello', newText: 'bye' }),
      ).rejects.toThrow('read-only');
      await expect(callRo('shell_exec', { command: 'echo hi' })).rejects.toThrow('read-only');
      const roRead = await callRo('read_file', { path: 'note.txt' });
      expect((roRead.content[0] as { text: string }).text).toContain('hello');

      // 2) workspace-write blocks symlink escape and ../ traversal
      const wwProfile = resolveProfile({
        externalId: 'ww-1',
        name: 'WW Bot',
        profile: 'default',
        permissionMode: 'workspace-write',
      });
      const wwTools = piTools(wwProfile, { inputs: [], output: box.output }, box.workspace, controller.signal, {});
      const callWw = (name: string, args: Record<string, unknown>) =>
        wwTools.find((t) => t.name === name)!.execute('c', args);
      await expect(callWw('write_file', { path: 'escape-link.txt', content: 'pwned' })).rejects.toThrow(
        'outside workspace',
      );
      await expect(
        callWw('edit_file', { path: 'escape-link.txt', oldText: 'original', newText: 'pwned' }),
      ).rejects.toThrow('outside workspace');
      await expect(callWw('write_file', { path: '../outside/new.txt', content: 'pwned' })).rejects.toThrow(
        'outside workspace',
      );
      await expect(callWw('shell_exec', { command: 'pwd', cwd: box.outside })).rejects.toThrow(
        'outside workspace',
      );
      expect(fs.readFileSync(outsideTarget, 'utf8')).toBe('original');

      // 3) full-access permits writing outside workspace
      const faProfile = resolveProfile({
        externalId: 'fa-1',
        name: 'FA Bot',
        profile: 'default',
        permissionMode: 'full-access',
      });
      const faTools = piTools(faProfile, { inputs: [], output: box.output }, box.workspace, controller.signal, {});
      const faOutside = path.join(box.outside, 'allowed.txt');
      await faTools
        .find((t) => t.name === 'write_file')!
        .execute('c', { path: faOutside, content: 'full access ok' });
      expect(fs.readFileSync(faOutside, 'utf8')).toBe('full access ok');
    } finally {
      box.cleanup();
    }
  });

  test('shell_exec strips secret env vars, permanently blocks OS keychain commands, and gates high-risk commands', async () => {
    const box = createTempWorkspace();
    const prevEnv = {
      BUBAI_TOKEN: process.env.BUBAI_TOKEN,
      BUBAI_BOT_TOKEN: process.env.BUBAI_BOT_TOKEN,
      BOTMUX_TOKEN: process.env.BOTMUX_TOKEN,
      BUBAI_LLM_API_KEY: process.env.BUBAI_LLM_API_KEY,
    };
    process.env.BUBAI_TOKEN = 'secret-human-tok';
    process.env.BUBAI_BOT_TOKEN = 'secret-bot-tok';
    process.env.BOTMUX_TOKEN = 'secret-botmux-tok';
    process.env.BUBAI_LLM_API_KEY = 'secret-llm-key';

    try {
      const controller = new AbortController();
      const asked: string[] = [];
      let nextDecision = '拒绝';
      const wwProfile = resolveProfile({
        externalId: 'ww-sec',
        name: 'Sec Bot',
        profile: 'default',
        permissionMode: 'workspace-write',
      });
      const tools = piTools(wwProfile, { inputs: [], output: box.output }, box.workspace, controller.signal, {
        askUser: async (req) => {
          asked.push(req.question);
          return [[nextDecision]];
        },
      });
      const execShell = async (command: string) => {
        const res = await tools.find((t) => t.name === 'shell_exec')!.execute('c', { command });
        return (res.content[0] as { text: string }).text;
      };

      // 1) Zero secret leakage inside child process environment
      const envOut = await execShell(
        'printf "T=%s|B=%s|M=%s|L=%s|O=%s" "$BUBAI_TOKEN" "$BUBAI_BOT_TOKEN" "$BOTMUX_TOKEN" "$BUBAI_LLM_API_KEY" "$BUBAI_OUTPUT_DIR"',
      );
      expect(envOut).toBe(`T=|B=|M=|L=|O=${box.output}`);

      // 2) Permanent block on OS keychain commands (even in full-access!)
      const keychainCmd = ['security', 'find-generic' + '-password', '-s', 'BubAI'].join(' ');
      await expect(execShell(keychainCmd)).rejects.toThrow('Keychain access is permanently forbidden');

      const faProfile = resolveProfile({
        externalId: 'fa-sec',
        name: 'FA Sec',
        profile: 'default',
        permissionMode: 'full-access',
      });
      const faShell = piTools(faProfile, { inputs: [], output: box.output }, box.workspace, controller.signal, {})
        .find((t) => t.name === 'shell_exec')!;
      await expect(faShell.execute('c', { command: keychainCmd })).rejects.toThrow(
        'Keychain access is permanently forbidden',
      );

      // 3) High-risk commands in workspace-write ask user & reject when declined
      await expect(execShell('rm -rf ~')).rejects.toThrow('User declined');
      await expect(execShell('cat ~/.bubai/config.json')).rejects.toThrow('User declined');
      await expect(execShell('ls ~/.ssh')).rejects.toThrow('User declined');
      expect(asked.length).toBe(3);

      // When user explicitly approves, benign echo referencing path executes
      nextDecision = '允许';
      const approvedOut = await execShell('echo "checked ~/.bubai/config.json"');
      expect(approvedOut).toContain('checked');

      // Without askUser host, high-risk commands fail closed
      const noAskShell = piTools(wwProfile, { inputs: [], output: box.output }, box.workspace, controller.signal, {})
        .find((t) => t.name === 'shell_exec')!;
      await expect(noAskShell.execute('c', { command: 'rm -rf /' })).rejects.toThrow('High-risk command blocked');
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      box.cleanup();
    }
  });
});
