export type AgentTurnUsageSource =
  | 'official_gateway'
  | 'pi_sdk'
  | 'cli_stream'
  | 'remote_bot';

export interface AgentTurnUsage {
  v: 1;
  provider?: string;
  model?: string;
  totalTokens: number;
  uncachedInputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cacheHitRate?: number;
  durationMs?: number;
  outputTokensPerSec?: number;
  contextWindowTokens?: number;
  contextUsageRate?: number;
  costUsd?: number;
  llmCalls?: number;
  source: AgentTurnUsageSource;
}

export interface AgentFiles {
  inputs: string[];
  output: string;
}

export type ToolStepKind = 'tool' | 'read' | 'search' | 'edit' | 'shell';

export interface ToolStep {
  id: string;
  kind: ToolStepKind;
  label: string;
  status: 'running' | 'failed' | 'done';
  detail?: string;
}

export interface ToolNarrativeItem {
  id: string;
  kind: 'thought' | 'phase' | 'action';
  text: string;
  fullText?: string;
  status: 'running' | 'failed' | 'done';
  startedAt?: number;
  finishedAt?: number;
}

export interface AgentTurnHost {
  onProgress?(snapshot: {
    activeLabel?: string;
    steps: ToolStep[];
    narrative?: ToolNarrativeItem[];
    toolCount: number;
    updatedAt: number;
  }): Promise<void>;
  /** Signal raw streaming/tool liveness without forcing a full progress card redraw. */
  onActivity?(): void;
  sendNotice?(text: string, signal: AbortSignal): Promise<void>;
  askUser?(request: { question: string; options: string[] }, signal: AbortSignal): Promise<string[][]>;
  /** Resolve the requested path inside this turn's output directory and validate it before delivery. */
  emitArtifact?(
    artifact: { path: string; name?: string; mimeType?: string },
    signal: AbortSignal,
  ): Promise<void>;
}
