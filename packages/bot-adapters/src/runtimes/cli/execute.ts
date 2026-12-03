import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { normalizeProgressSnapshot, type AgentProgressStep } from '../../core/progress/index.js';
import type { CliAgent, CliExecutionOptions, CliProgress } from './types.js';
import { validateDirectRuntime } from './options.js';
import type { CliFiles } from './attachments.js';
import { codexSpawnOptions } from './adapters/codex.js';
import { cliExecutable, createCliAdapter } from './adapters/registry.js';

export { initialCliInstructions, type CliFiles } from './attachments.js';
export { buildHydrationPrompt } from './hydration.js';
export * from './adapters/registry.js';
export { superviseDirectCli } from './worker.js';
export { directRuntimeValues, isDirectEnvKey, isDirectLocalEnvKey, validateDirectRuntime, type DirectRuntimeOptions } from './options.js';
export { supportedCliIds } from './types.js';
export type {
  CliAdapter, CliAgent, CliExecutionOptions, CliId, CliProgress,
  PermissionMode, StreamEvent, ToolHydrationSpec, TurnMode,
} from './types.js';

export function isMissingCliSession(_agent: CliAgent, error: unknown) {
  return error instanceof Error &&
    /(no conversation found with session id|(?:session|thread|rollout|conversation)[^\n]{0,100}(?:not found|does not exist)|no rollout found for thread)/i.test(error.message);
}

export function isBusyCliSession(_agent: CliAgent, error: unknown) {
  return error instanceof Error &&
    /(?:thread|session)[^\n]{0,100}already has an active writer/i.test(error.message);
}

interface DirectTurnWorkerRequest {
  agent: CliAgent;
  prompt: string;
  session?: string;
  files?: CliFiles;
  workerCommand?: readonly string[];
  turnEnv?: Record<string, string>;
}

type DirectTurnWorkerMessage =
  | { type: 'progress'; snapshot: Parameters<CliProgress>[0] }
  | { type: 'activity' }
  | { type: 'result'; result: { content: string; sessionId?: string } }
  | { type: 'error'; message: string };

async function executeCliViaTurnWorker(
  agent: CliAgent,
  prompt: string,
  session: string | undefined,
  signal: AbortSignal,
  progress: CliProgress,
  files: CliFiles | undefined,
  options: CliExecutionOptions,
): Promise<{ content: string; sessionId?: string }> {
  signal.throwIfAborted();
  const child = spawn(process.execPath, [...options.turnWorkerCommand!], {
    cwd: agent.workingDir,
    env: process.env,
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '';
  child.stderr!.setEncoding('utf8').on('data', (data) => {
    stderr = (stderr + data).slice(-4000);
    options.onActivity?.();
  });
  const abort = () => {
    if (child.connected) child.disconnect();
  };
  signal.addEventListener('abort', abort, { once: true });

  return await new Promise<{ content: string; sessionId?: string }>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      abort();
      fn();
    };
    child.on('message', (msg: DirectTurnWorkerMessage) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'activity') {
        options.onActivity?.();
        return;
      }
      if (msg.type === 'progress') {
        options.onActivity?.();
        void Promise.resolve(progress(msg.snapshot)).catch(() => {});
        return;
      }
      if (msg.type === 'result') {
        finish(() => resolve(msg.result));
        return;
      }
      if (msg.type === 'error') {
        finish(() => reject(new Error(msg.message)));
      }
    });
    child.once('error', (err) => finish(() => reject(err)));
    child.once('exit', (code) => {
      if (settled) return;
      if (signal.aborted) {
        finish(() => reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted')));
        return;
      }
      finish(() => reject(new Error(stderr.trim() || `Direct turn worker exited with code ${code}`)));
    });
    const payload: DirectTurnWorkerRequest = {
      agent,
      prompt,
      session,
      files,
      workerCommand: options.workerCommand,
      turnEnv: options.turnEnv,
    };
    child.send(payload, (err) => {
      if (err) finish(() => reject(err));
    });
  });
}

export function runDirectTurnWorker() {
  if (!process.connected || !process.send) {
    throw new Error('Invalid internal Direct turn worker');
  }
  const controller = new AbortController();
  const abort = () => controller.abort(new Error('Aborted'));
  process.once('disconnect', abort);
  process.once('SIGTERM', abort);

  const send = (msg: DirectTurnWorkerMessage) =>
    new Promise<void>((resolve) => {
      if (!process.connected || !process.send) {
        resolve();
        return;
      }
      process.send(msg, () => resolve());
    });

  process.once('message', (raw: unknown) => {
    const req = raw as DirectTurnWorkerRequest | null;
    if (!req || typeof req !== 'object' || !req.agent || typeof req.prompt !== 'string') {
      void send({ type: 'error', message: 'Invalid Direct turn request' }).finally(() => process.exit(1));
      return;
    }
    let lastActivitySentAt = 0;
    const reportActivity = () => {
      const now = Date.now();
      if (now - lastActivitySentAt < 5_000) return;
      lastActivitySentAt = now;
      void send({ type: 'activity' });
    };
    void executeCli(
      req.agent,
      req.prompt,
      req.session,
      controller.signal,
      (snapshot) => {
        lastActivitySentAt = Date.now();
        return send({ type: 'progress', snapshot });
      },
      req.files,
      { workerCommand: req.workerCommand, turnEnv: req.turnEnv, onActivity: reportActivity },
    )
      .then(async (result) => {
        await send({ type: 'result', result });
        process.exit(0);
      })
      .catch(async (err) => {
        const message = err instanceof Error ? err.message : String(err);
        await send({ type: 'error', message });
        process.exit(1);
      });
  });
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
  if (options.turnWorkerCommand?.length) {
    return executeCliViaTurnWorker(agent, prompt, session, signal, progress, files, options);
  }
  signal.throwIfAborted();
  validateDirectRuntime(agent.cliId, agent.runtime);
  const adapter = createCliAdapter(agent.cliId);
  const promptMode = adapter.promptMode ?? 'stdin';
  const outputMode = adapter.outputMode ?? 'json-stream';
  const args = adapter.args(agent.permissionMode, session, promptMode === 'arg' ? prompt : undefined, agent.runtime);
  const workerCommand = options.workerCommand ?? [
    fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './worker-entry.ts' : './worker-entry.js', import.meta.url)),
  ];
  const env = { ...process.env };
  for (const key of ['BUBAI_TOKEN', 'BUBAI_BOT_TOKEN', 'BUZZ_BOT_TOKEN', 'BOTMUX_TOKEN', 'BUBAI_LLM_API_KEY']) delete env[key];
  if (files) {
    env.BUBAI_OUTPUT_DIR = files.output;
    env.BUBAI_INPUT_FILES = JSON.stringify(files.inputs);
  }
  if (options.turnEnv) {
    Object.assign(env, options.turnEnv);
  }
  const executable = agent.executable ?? cliExecutable(agent.cliId);
  const cliEnv = agent.runtime?.env;
  const withEnv = cliEnv && Object.keys(cliEnv).length > 0;
  const spawnOptions = agent.cliId === 'codex' || agent.cliId === 'codex-app'
    ? codexSpawnOptions(agent.workingDir, env)
    : { cwd: agent.workingDir, env };
  const child = spawn(
    process.execPath,
    [...workerCommand, ...(withEnv ? ['--with-env'] : []), agent.cliId, executable, ...args],
    {
      ...spawnOptions,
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
    options.onActivity?.();
  });
  child.stdin!.on('error', () => {});
  const abort = () => {
    if (child.connected) child.disconnect();
  };
  signal.addEventListener('abort', abort, { once: true });
  const steps = new Map<string, AgentProgressStep>();
  let sessionId = session;
  let result: string | undefined;
  let accumulated = '';
  let error: string | undefined;
  try {
    if (adapter.run) {
      try {
        return await adapter.run({
          agent: { ...agent, workingDir: spawnOptions.cwd },
          prompt,
          session,
          stdin: child.stdin!,
          stdout: child.stdout!,
          signal,
          progress,
        });
      } catch (err) {
        signal.throwIfAborted();
        if (child.exitCode && stderr.trim()) throw new Error(stderr.trim(), { cause: err });
        throw err;
      }
    }
    if (promptMode === 'stdin') {
      child.stdin!.end(prompt);
    } else {
      child.stdin!.end();
    }
    if (outputMode === 'text') {
      for await (const chunk of child.stdout!.setEncoding('utf8')) {
        options.onActivity?.();
        accumulated += chunk;
      }
    } else {
      for await (const line of createInterface({ input: child.stdout!, crlfDelay: Infinity })) {
        if (!line.trim()) continue;
        options.onActivity?.();
        let parsed: Record<string, any>;
        try {
          const value = JSON.parse(line);
          if (!value || typeof value !== 'object') continue;
          parsed = value as Record<string, any>;
        } catch {
          continue;
        }
        const event = adapter.parse(parsed, agent.runtime);
        if (event.session) sessionId = event.session;
        if (event.result !== undefined) result = event.result;
        if (event.delta) accumulated += event.delta;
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
    }
    const code = await exit;
    signal.throwIfAborted();
    if (code !== 0 || error)
      throw new Error(error || stderr.trim() || `${agent.cliId} exited with code ${code}`);
    const finalContent = result ?? accumulated;
    if (!finalContent.trim()) throw new Error(`${agent.cliId} returned no final reply`);
    return { content: finalContent.trim(), sessionId };
  } finally {
    abort();
    signal.removeEventListener('abort', abort);
    await exit.catch(() => {});
  }
}
