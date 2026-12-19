import type {
  AgentRuntimeConfig,
  AgentRuntimeSchema,
} from '@bubx/bot-adapters/runtimes/cli/schema';
import type { MessageAttachment } from '@bubai/db';
import type {
  BotGatewayWsData,
  GatewaySocket,
} from '../../../realtime/interfaces/gateway-socket.interface.js';
import type { AgentRegistrationInput } from './agent-adapter.interface.js';

export interface ConnectedAgentState {
  ws: GatewaySocket<BotGatewayWsData>;
  connectionId: string;
  externalId?: string | null;
  capabilities: string[];
  cliId?: string | null;
  workingDir?: string | null;
  defaultName?: string | null;
  runtime?: AgentRuntimeConfig;
  runtimeSchema?: AgentRuntimeSchema;
  online: boolean;
  lastHeartbeatAt: number;
  activeTurnIds?: Set<string>;
}

export interface GatewayTurnHooks {
  onAgentsRegistered(agents: AgentRegistrationInput[]): Promise<void>;
  onTurnProgress(botId: string, messageId: string, progress: unknown): Promise<void>;
  onTurnComplete(payload: {
    botId: string;
    messageId: string;
    content: string;
    status?: 'completed' | 'failed' | 'interrupted' | 'timeout';
    adapterMeta?: Record<string, unknown>;
    attachments?: MessageAttachment[];
  }): Promise<void>;
}

export class BotGatewayProtocol {
  static parseActiveTurnIds(raw: unknown): Set<string> | undefined {
    if (!Array.isArray(raw)) return undefined;
    const out = new Set<string>();
    for (const item of raw) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed) continue;
      out.add(trimmed);
      if (out.size >= 128) break;
    }
    return out;
  }

  static parseTurnAttachments(raw: unknown): MessageAttachment[] | undefined | null {
    if (raw === undefined) return undefined;
    if (!Array.isArray(raw) || raw.length > 16) return null;
    const out: MessageAttachment[] = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') return null;
      const a = item as Record<string, unknown>;
      const url = typeof a.url === 'string' ? a.url : '';
      if (
        typeof a.id !== 'string' ||
        typeof a.name !== 'string' ||
        typeof a.mimeType !== 'string' ||
        typeof a.size !== 'number' ||
        !Number.isInteger(a.size) ||
        a.size < 0 ||
        (!/^https?:\/\//i.test(url) && !url.startsWith('/api/uploads/'))
      ) {
        return null;
      }
      out.push({
        id: a.id,
        name: a.name,
        mimeType: a.mimeType,
        size: a.size,
        url,
        ...(typeof a.width === 'number' && a.width > 0 ? { width: Math.floor(a.width) } : {}),
        ...(typeof a.height === 'number' && a.height > 0 ? { height: Math.floor(a.height) } : {}),
        ...(typeof a.durationMs === 'number' && a.durationMs > 0
          ? { durationMs: Math.floor(a.durationMs) }
          : {}),
      });
    }
    return out;
  }
}
