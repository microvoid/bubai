import { stopProcessGroup } from '../../core/process/index.js';
import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { cliExecutable } from './adapters/registry.js';
import { validateDirectRuntime } from './options.js';
import { supportedCliIds, type CliId } from './types.js';

// This process holds the daemon IPC pipe. Even SIGKILL of the daemon closes
// the pipe, giving the worker a chance to reap the CLI's process group.
export function superviseDirectCli(command: string[]) {
  const withEnv = command[0] === '--with-env';
  const [cli, executable, ...args] = withEnv ? command.slice(1) : command;
  if (!process.connected || !supportedCliIds.some((id) => id === cli))
    throw new Error('Invalid internal CLI worker');
  const expectedBin = cliExecutable(cli as CliId);
  if (!executable || (executable !== cli && executable !== expectedBin && !isAbsolute(executable)))
    throw new Error('Invalid CLI executable');
  if (withEnv) {
    const beforeStart = () => process.exit(1);
    process.once('disconnect', beforeStart);
    process.once('message', message => {
      if (!message || typeof message !== 'object' || !('runtimeEnv' in message)) throw new Error('Invalid Direct worker environment');
      const env = message.runtimeEnv as Record<string, string>;
      validateDirectRuntime(cli as CliId, { env });
      process.removeListener('disconnect', beforeStart);
      supervise(executable, args, { ...process.env, ...env });
    });
    return;
  }
  supervise(executable, args, process.env);
}

function supervise(executable: string, args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(executable, args, { env, detached: process.platform !== 'win32', stdio: 'inherit' });
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    if (!child.pid) process.exit(1);
    void stopProcessGroup(child.pid).finally(() => process.exit(1));
  };
  process.on('disconnect', stop);
  process.on('SIGTERM', stop);
  child.on('error', (err) => {
    console.error(err.message);
    process.exit(1);
  });
  child.on('exit', (code) => {
    if (!stopping) process.exit(code ?? 1);
  });
}
