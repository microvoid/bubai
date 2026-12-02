import type { AgentProgressSnapshot } from '../../../core/progress/index.js';

export interface TurnProgressQuery {
  cliId?: string;
  triggerId: string;
  botId: string;
  channelId: string;
  sessionId?: string;
  createdAt: Date;
  roots?: {
    antigravity?: string;
    codex?: string;
    claude?: string;
  };
}

export interface TurnProgressAdapter {
  readonly id: string;
  supports(cliId?: string): boolean;
  readProgress(query: TurnProgressQuery): Promise<AgentProgressSnapshot | undefined>;
}
