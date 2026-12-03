import type { Readable, Writable } from 'node:stream';
import type { AgentProgressSnapshot, AgentProgressStep } from '../../core/progress/index.js';

import type { DirectRuntimeOptions } from './options.js';

export const supportedCliIds = [
  'claude',
  'codex',
  'codex-app',
  'grok',
  'antigravity',
  'opencode',
  'opencode2',
  'mimocode',
  'cursor',
  'kimi',
  'copilot',
  'pi',
  'oh-my-pi',
  'kiro-cli',
  'hermes',
  'minimax',
  'dsh',
] as const;

export type CliId = (typeof supportedCliIds)[number];
export type PermissionMode = 'read-only' | 'workspace-write' | 'full-access';
export type TurnMode = 'serial' | 'parallel';

export interface ToolHydrationSpec {
  bin: string;
  skills?: string[];
  instructions?: string;
}

export interface CliAgent {
  cliId: CliId;
  executable?: string;
  workingDir: string;
  permissionMode: PermissionMode;
  turnMode?: TurnMode;
  concurrency?: number;
  runtime?: DirectRuntimeOptions;
  agent?: { description?: string; systemPrompt?: string; skills?: string[] };
  timeoutMs?: number;
  hydration?: ToolHydrationSpec;
}

export type CliProgress = (snapshot: AgentProgressSnapshot) => void | Promise<void>;

export interface CliExecutionOptions {
  /** Arguments after process.execPath for a host that bundles its own worker entry. */
  workerCommand?: readonly string[];
  /** Arguments after process.execPath to execute each turn in a fresh child process from disk. */
  turnWorkerCommand?: readonly string[];
  /** Turn-scoped environment variables injected into the CLI child process (e.g. BUBAI_POST_TOKEN). */
  turnEnv?: Record<string, string>;
  /** Invoked whenever the CLI child process produces real output (stdout/stderr) to prove liveness. */
  onActivity?: () => void;
}

export interface StreamEvent {
  session?: string;
  result?: string;
  delta?: string;
  error?: string;
  steps?: Partial<AgentProgressStep>[];
}

export interface CliRunContext {
  agent: CliAgent;
  prompt: string;
  session?: string;
  stdin: Writable;
  stdout: Readable;
  signal: AbortSignal;
  progress: CliProgress;
}

export interface CliAdapter {
  /** How the prompt is delivered: via stdin (default) or CLI args. */
  promptMode?: 'stdin' | 'arg';
  /** How stdout is parsed: NDJSON events (default) or plain text. */
  outputMode?: 'json-stream' | 'text';
  args(permission: PermissionMode, session?: string, prompt?: string, runtime?: DirectRuntimeOptions): string[];
  parse(record: Record<string, any>, runtime?: DirectRuntimeOptions): StreamEvent;
  /** Optional custom stdio runner (e.g. JSON-RPC / ACP servers). */
  run?: (ctx: CliRunContext) => Promise<{ content: string; sessionId?: string }>;
}
