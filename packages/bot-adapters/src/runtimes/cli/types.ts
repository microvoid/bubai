import type { Readable, Writable } from 'node:stream';
import type {
  AgentProgressNarrativeItem,
  AgentProgressSnapshot,
  AgentProgressStep,
} from '../../core/progress/index.js';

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

/** Tier-1 CLI runtimes with full release-gate coverage; all other CLI IDs are community/best-effort. */
export const tier1CliIds = ['antigravity', 'codex-app', 'claude'] as const;
export type CliSupportTier = 'tier1' | 'community';

export function getCliSupportTier(cliId: CliId): CliSupportTier {
  return (tier1CliIds as readonly string[]).includes(cliId) ? 'tier1' : 'community';
}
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

export interface CliDiagnosticEvent {
  code: string;
  level: 'info' | 'warn' | 'error';
  message: string;
  method?: string;
  timestamp: number;
}

export interface CliUserQuestionOption {
  key: string;
  label: string;
}

export interface CliUserQuestion {
  question: string;
  options: CliUserQuestionOption[];
}

export interface CliInteractionBridge {
  askPermission(
    request: { question: string; detail?: string },
    signal: AbortSignal,
  ): Promise<'allow_once' | 'reject'>;
  askUser(
    request: { title?: string; prompt?: string; questions: CliUserQuestion[] },
    signal: AbortSignal,
  ): Promise<string[][]>;
}

export interface CliExecutionOptions {
  /** Arguments after process.execPath for a host that bundles its own worker entry. */
  workerCommand?: readonly string[];
  /** Arguments after process.execPath to execute each turn in a fresh child process from disk. */
  turnWorkerCommand?: readonly string[];
  /** Turn-scoped environment variables injected into the CLI child process (e.g. BUBAI_POST_TOKEN). */
  turnEnv?: Record<string, string>;
  /** Invoked whenever the CLI child process produces real output (stdout/stderr) to prove liveness. */
  onActivity?: () => void;
  /** Optional polling interval (ms) for adapter-level activity monitors (default 15_000ms). */
  activityPollIntervalMs?: number;
  /** Optional IPC throttle interval (ms) for worker-to-host activity pings (default 5_000ms). */
  activityThrottleMs?: number;
  /** Structured diagnostic events emitted when server-initiated requests are rejected or unsupported. */
  onDiagnostic?: (event: CliDiagnosticEvent) => void;
  /** Interactive human-in-the-loop bridge for approvals and user input requests. */
  interaction?: CliInteractionBridge;
  /** Optional persistent session pool key (enables process reuse for stateful JSON-RPC adapters). */
  sessionPoolKey?: string;
  /** Optional persistent session pool instance. */
  sessionPool?: import('./session-pool.js').DirectSessionPool;
}

export interface StreamEvent {
  session?: string;
  result?: string;
  /** Candidate prose segment from an intermediate assistant turn; promoted to narrative commentary if followed by a tool step. */
  segmentResult?: string;
  /** Explicit pre-tool transition text (routed to narrative progress and fallback only, never final prose when post-tool prose exists). */
  commentary?: string;
  delta?: string;
  error?: string;
  steps?: Partial<AgentProgressStep>[];
  narrative?: Partial<AgentProgressNarrativeItem>[];
}

export interface CliRunContext {
  agent: CliAgent;
  prompt: string;
  session?: string;
  stdin: Writable;
  stdout: Readable;
  signal: AbortSignal;
  progress: CliProgress;
  onDiagnostic?: (event: CliDiagnosticEvent) => void;
  interaction?: CliInteractionBridge;
}

export interface CliActivityMonitor {
  /** Bind or switch the monitored session ID once discovered (snapshots disk baseline without firing activity). */
  setSession(sessionId: string | undefined): void;
  /** Advance baseline snapshot after stdout/stderr already proved activity (throttled internally). */
  syncBaseline(): void;
  /** Stop polling timers and release resources. */
  stop(): void;
}

export interface CliAdapter {
  /** How the prompt is delivered: via stdin (default) or CLI args. */
  promptMode?: 'stdin' | 'arg';
  /** How stdout is parsed: NDJSON events (default) or plain text. */
  outputMode?: 'json-stream' | 'text';
  args(permission: PermissionMode, session?: string, prompt?: string, runtime?: DirectRuntimeOptions): string[];
  parse(record: Record<string, any>, runtime?: DirectRuntimeOptions): StreamEvent;
  /** Optional adapter-level liveness monitor for CLIs whose stdout can be head-of-line blocked during long background tools. */
  createActivityMonitor?: (options: {
    session?: string;
    pollIntervalMs: number;
    onActivity: () => void;
  }) => CliActivityMonitor;
  /** Optional custom stdio runner (e.g. JSON-RPC / ACP servers). */
  run?: (ctx: CliRunContext) => Promise<{ content: string; sessionId?: string }>;
}
