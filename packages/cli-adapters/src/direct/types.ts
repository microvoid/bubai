import type { AgentProgressSnapshot, AgentProgressStep } from '../progress/index.js';

import type { DirectRuntimeOptions } from './options.js';

export const supportedCliIds = ['claude', 'codex', 'grok'] as const;
export type CliId = (typeof supportedCliIds)[number];
export type PermissionMode = 'read-only' | 'workspace-write' | 'full-access';

export interface CliAgent {
  cliId: CliId;
  executable?: string;
  workingDir: string;
  permissionMode: PermissionMode;
  runtime?: DirectRuntimeOptions;
  agent?: { description?: string; systemPrompt?: string; skills?: string[] };
}

export type CliProgress = (snapshot: AgentProgressSnapshot) => void | Promise<void>;
export type GrokPermissionRequest = { title: string; input: unknown };

export interface GrokSessionHooks {
  requestPermission(request: GrokPermissionRequest, signal: AbortSignal): Promise<boolean>;
  onSession?(sessionId: string): void;
}

export interface CliExecutionOptions extends Partial<GrokSessionHooks> {
  /** Arguments after process.execPath for a host that bundles its own worker entry. */
  workerCommand?: readonly string[];
}

export interface StreamEvent {
  session?: string;
  result?: string;
  error?: string;
  steps?: Partial<AgentProgressStep>[];
}
export interface CliAdapter {
  args(permission: PermissionMode, session?: string, runtime?: DirectRuntimeOptions): string[];
  parse(record: Record<string, any>, runtime?: DirectRuntimeOptions): StreamEvent;
}
