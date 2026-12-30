import type {
  AgentRuntimeConfig,
  AgentRuntimeSchema,
  BotGatewayStaticServeDescriptor,
} from '@bubx/bot-adapters/runtimes/cli/schema';
import type {
  MessageAttachment,
  MessageAttachmentKind,
  MessageAttachmentPreviewKind,
  MessageAttachmentStaticMeta,
} from '@bubai/db';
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
  staticServe?: BotGatewayStaticServeDescriptor;
  online: boolean;
  lastHeartbeatAt: number;
  activeTurnIds?: Set<string>;
  reportsActiveTurnIds?: boolean;
  supportsTurnAck?: boolean;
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

const ATTACHMENT_KINDS = new Set<MessageAttachmentKind>(['file', 'bundle', 'live_mount']);
const PREVIEW_KINDS = new Set<MessageAttachmentPreviewKind>(['static-file', 'static-site', 'inline-doc']);
const STATIC_MODES = new Set(['gateway_tunnel', 'upstream_http', 'hosted_snapshot', 'upload']);

function isSafeStaticOrHttpUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('//') || trimmed.includes('\\')) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  if (
    trimmed.startsWith('/api/uploads/') ||
    trimmed.startsWith('/api/static/open/') ||
    trimmed.startsWith('/api/static/upload/') ||
    trimmed.startsWith('/api/static/bundle/')
  ) {
    try {
      const decoded = decodeURIComponent(trimmed.split(/[?#]/)[0] || trimmed);
      return !decoded.includes('..') && !decoded.includes('\\');
    } catch {
      return false;
    }
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function parseStaticMeta(raw: unknown): MessageAttachmentStaticMeta | undefined | null {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const out: MessageAttachmentStaticMeta = {};
  for (const key of ['installationId', 'bundleId', 'botId', 'mount', 'relPath', 'entryFile', 'expiresAt'] as const) {
    if (rec[key] !== undefined) {
      if (typeof rec[key] !== 'string' || rec[key].length > 1024) return null;
      out[key] = rec[key];
    }
  }
  if (rec.mode !== undefined) {
    if (typeof rec.mode !== 'string' || !STATIC_MODES.has(rec.mode)) return null;
    out.mode = rec.mode as MessageAttachmentStaticMeta['mode'];
  }
  return out;
}

export class BotGatewayProtocol {
  static parseProtocolFeatures(raw: unknown): Set<string> | undefined {
    if (!Array.isArray(raw)) return undefined;
    const out = new Set<string>();
    for (const item of raw) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed) continue;
      out.add(trimmed);
      if (out.size >= 32) break;
    }
    return out;
  }

  static parseTurnCompletePayload(
    payload: Record<string, unknown>,
    fallbackBotId: string,
  ): {
    messageId: string;
    botId: string;
    content: string;
    status: 'completed' | 'failed' | 'interrupted' | 'timeout';
    adapterMeta?: Record<string, unknown>;
    attachments?: MessageAttachment[] | null;
  } {
    const messageId = typeof payload.messageId === 'string' ? payload.messageId.trim() : '';
    const botId = typeof payload.botId === 'string' ? payload.botId.trim() : fallbackBotId;
    const content = typeof payload.content === 'string' ? payload.content : '';
    const status =
      payload.status === 'failed' ||
      payload.status === 'interrupted' ||
      payload.status === 'timeout' ||
      payload.status === 'completed'
        ? payload.status
        : 'completed';
    const adapterMeta =
      payload.adapterMeta && typeof payload.adapterMeta === 'object'
        ? (payload.adapterMeta as Record<string, unknown>)
        : undefined;
    const attachments = BotGatewayProtocol.parseTurnAttachments(payload.attachments);
    return { messageId, botId, content, status, adapterMeta, attachments };
  }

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
        !isSafeStaticOrHttpUrl(url)
      ) {
        return null;
      }
      let kind: MessageAttachmentKind | undefined;
      if (a.kind !== undefined) {
        if (typeof a.kind !== 'string' || !ATTACHMENT_KINDS.has(a.kind as MessageAttachmentKind)) {
          return null;
        }
        kind = a.kind as MessageAttachmentKind;
      }
      let downloadUrl: string | undefined;
      if (a.downloadUrl !== undefined) {
        if (!isSafeStaticOrHttpUrl(a.downloadUrl)) return null;
        downloadUrl = a.downloadUrl;
      }
      let previewUrl: string | undefined;
      if (a.previewUrl !== undefined) {
        if (!isSafeStaticOrHttpUrl(a.previewUrl)) return null;
        previewUrl = a.previewUrl;
      }
      let previewKind: MessageAttachmentPreviewKind | undefined;
      if (a.previewKind !== undefined) {
        if (typeof a.previewKind !== 'string' || !PREVIEW_KINDS.has(a.previewKind as MessageAttachmentPreviewKind)) {
          return null;
        }
        previewKind = a.previewKind as MessageAttachmentPreviewKind;
      }
      const staticMeta = parseStaticMeta(a.staticMeta);
      if (staticMeta === null) return null;

      out.push({
        id: a.id,
        name: a.name,
        mimeType: a.mimeType,
        size: a.size,
        url,
        ...(kind ? { kind } : {}),
        ...(downloadUrl ? { downloadUrl } : {}),
        ...(typeof a.width === 'number' && a.width > 0 ? { width: Math.floor(a.width) } : {}),
        ...(typeof a.height === 'number' && a.height > 0 ? { height: Math.floor(a.height) } : {}),
        ...(typeof a.durationMs === 'number' && a.durationMs > 0
          ? { durationMs: Math.floor(a.durationMs) }
          : {}),
        ...(previewUrl ? { previewUrl } : {}),
        ...(previewKind ? { previewKind } : {}),
        ...(staticMeta ? { staticMeta } : {}),
      });
    }
    return out;
  }
}
