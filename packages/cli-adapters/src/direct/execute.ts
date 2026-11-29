import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { normalizeProgressSnapshot, type AgentProgressStep } from '../progress/index.js';
import type { CliAgent, CliExecutionOptions, CliProgress } from './types.js';
import { validateDirectRuntime } from './options.js';
import type { CliFiles } from './attachments.js';
import { claude } from './adapters/claude.js';
import { codex } from './adapters/codex.js';
import { createGrokAdapter } from './adapters/grok/index.js';
import { GrokSessionNotFoundError, grokInteractiveArgs, runGrokInteractive } from './adapters/grok/interactive.js';

export { initialCliInstructions, type CliFiles } from './attachments.js';
export { claude, codex, createGrokAdapter };
export { superviseDirectCli } from './worker.js';
export { directRuntimeValues, isDirectEnvKey, isDirectLocalEnvKey, validateDirectRuntime, type DirectRuntimeOptions } from './options.js';
export { supportedCliIds } from './types.js';
export type {
  CliAdapter, CliAgent, CliExecutionOptions, CliId, CliProgress, GrokPermissionRequest,
  PermissionMode, StreamEvent,
} from './types.js';

export function supportsPermissionRequests(agent: CliAgent) {
  return agent.cliId === 'grok' && agent.permissionMode === 'workspace-write';
}

export function isMissingCliSession(agent: CliAgent, error: unknown) {
  if (supportsPermissionRequests(agent)) return error instanceof GrokSessionNotFoundError;
  return error instanceof Error &&
    /(no conversation found with session id|(?:session|thread|rollout)[^\n]{0,100}(?:not found|does not exist)|no rollout found for thread)/i.test(error.message);
}

export async function executeCli(
  agent: CliAgent,
  prompt: string,
  session: string | undefined,
  signal: AbortSignal,
  progress: CliProgress,
  files?: CliFiles,
  options: CliExecutionOptions = {},
) {
  signal.throwIfAborted();
  validateDirectRuntime(agent.cliId, agent.runtime);
  const adapter = agent.cliId === 'grok' ? createGrokAdapter() : { claude, codex }[agent.cliId];
  const interactive = supportsPermissionRequests(agent);
  const args = interactive ? grokInteractiveArgs(agent.runtime) : adapter.args(agent.permissionMode, session, agent.runtime);
  const workerCommand = options.workerCommand ?? [
    fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './worker-entry.ts' : './worker-entry.js', import.meta.url)),
  ];
  const env = { ...process.env };
  for (const key of ['BUBAI_TOKEN', 'BUBAI_BOT_TOKEN', 'BUZZ_BOT_TOKEN', 'BOTMUX_TOKEN', 'BUBAI_LLM_API_KEY']) delete env[key];
  if (files) {
    env.BUBAI_OUTPUT_DIR = files.output;
    env.BUBAI_INPUT_FILES = JSON.stringify(files.inputs);
  }
  const cliEnv = agent.runtime?.env;
  const withEnv = cliEnv && Object.keys(cliEnv).length > 0;
  const child = spawn(
    process.execPath,
    [...workerCommand, ...(withEnv ? ['--with-env'] : []), agent.cliId, agent.executable ?? agent.cliId, ...args],
    {
      cwd: agent.workingDir,
      env,
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    },
  );
  if (withEnv) {
    // Keep per-bot values out of argv and out of the Node supervisor's own environment.
    child.send({ runtimeEnv: cliEnv }, error => { if (error && child.connected) child.disconnect(); });
  }
  const exit = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    // stdout is drained below. Node may omit 'close' after the parent disconnects IPC.
    child.once('exit', resolve);
  });
  void exit.catch(() => {});
  let stderr = '';
  child.stderr!.setEncoding('utf8').on('data', (data) => {
    stderr = (stderr + data).slice(-4000);
  });
  child.stdin!.on('error', () => {});
  const abort = () => {
    if (child.connected) child.disconnect();
  };
  signal.addEventListener('abort', abort, { once: true });
  const steps = new Map<string, AgentProgressStep>();
  let sessionId = session;
  let result: string | undefined;
  let error: string | undefined;
  try {
    if (interactive) {
      try {
        return await runGrokInteractive({
          stdin: child.stdin!, stdout: child.stdout!, cwd: agent.workingDir, prompt, session, signal, progress, runtime: agent.runtime,
          requestPermission: options.requestPermission ?? (async () => false),
          onSession: options.onSession,
        });
      } catch (err) {
        signal.throwIfAborted();
        if (child.exitCode && stderr.trim()) throw new Error(stderr.trim(), { cause: err });
        throw err;
      }
    }
    child.stdin!.end(prompt);
    for await (const line of createInterface({ input: child.stdout!, crlfDelay: Infinity })) {
      if (!line.trim()) continue;
      const event = adapter.parse(JSON.parse(line), agent.runtime);
      if (event.session) sessionId = event.session;
      if (event.result !== undefined) result = event.result;
      if (event.error) error = event.error;
      for (const step of event.steps ?? []) {
        if (!step.id) continue;
        const previous = steps.get(step.id);
        if (!previous && !step.label) continue;
        steps.set(step.id, {
          kind: 'tool',
          label: 'Tool',
          status: 'running',
          ...previous,
          ...step,
          id: step.id,
        });
      }
      if (event.steps?.length) {
        const snapshot = normalizeProgressSnapshot({ steps: [...steps.values()], toolCount: steps.size });
        if (snapshot) await progress(snapshot);
      }
    }
    const code = await exit;
    signal.throwIfAborted();
    if (code !== 0 || error)
      throw new Error(error || stderr.trim() || `${agent.cliId} exited with code ${code}`);
    if (!result?.trim()) throw new Error(`${agent.cliId} returned no final reply`);
    return { content: result, sessionId };
  } finally {
    abort();
    signal.removeEventListener('abort', abort);
    await exit.catch(() => {});
  }
}
