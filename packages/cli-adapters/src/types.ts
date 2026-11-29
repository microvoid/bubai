import type { AgentProgressSnapshot, AgentProgressStep } from '@buzz-botmux/botmux-client';

export const supportedCliIds = ['claude', 'codex', 'grok'] as const;
export type CliId = (typeof supportedCliIds)[number];
export type PermissionMode = 'read-only' | 'workspace-write' | 'full-access';

export interface CliAgent {
  cliId: CliId;
  executable?: string;
  workingDir: string;
  permissionMode: PermissionMode;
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
  args(permission: PermissionMode, session?: string): string[];
  parse(record: Record<string, any>): StreamEvent;
}
