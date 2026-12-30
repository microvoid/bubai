import fs from 'node:fs';
import path from 'node:path';
import type { BotTurnAttachment, BotTurnHistoryItem, BotTurnReplyTo, MessageAttachment } from '@bubai/chat-client';

export interface ContextTraceRecord {
  ts: string;
  botId: string;
  botName: string;
  cliId: string;
  channelId: string;
  threadId: string | null;
  turnId: string;
  triggerMessageId: string;
  replyTargetMessageId: string;
  resume: boolean;
  sessionId: string | null;
  lastSeenMessageId: string | null;
  seenMessageIdsCount: number;
  rawHistoryCount: number;
  injectedHistoryCount: number;
  injectedHistory: Array<
    Pick<
      BotTurnHistoryItem,
      | 'id'
      | 'sender'
      | 'senderId'
      | 'role'
      | 'status'
      | 'scope'
      | 'triggerMessageId'
      | 'replyToId'
      | 'threadReplyCount'
      | 'threadSummary'
      | 'content'
    > & {
      createdAt?: string;
      completedAt?: string;
      threadLastActiveAt?: string;
      attachments?: Array<{
        id: string;
        name: string;
        mimeType: string;
        localPath?: string;
        readHint?: string;
        previewKind?: string;
        previewUrl?: string;
      }>;
    }
  >;
  historyChars?: number;
  historyTruncatedCount?: number;
  replyToInHistory?: boolean;
  channelContextInjected?: boolean;
  handoffInjected?: boolean;
  softUpdateInjected?: boolean;
  replyTo: BotTurnReplyTo | null;
  triggerAttachments: BotTurnAttachment[];
  localInputPaths: string[];
  prompt: string;
  outboundMode: 'auto' | 'suppressed_by_ledger' | 'failed';
  suppressedByLedger: boolean;
  ledgerKind: 'progress' | 'auxiliary' | 'final' | null;
  finalContent: string;
  uploadedAttachments: MessageAttachment[];
  persistedOutputPaths: string[];
}

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]'],
  [/\b(?:bot-server|bot)_[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_BOT_KEY]'],
  [/\b(BUBAI_(?:POST_TOKEN|TOKEN|BOT_TOKEN|LLM_API_KEY)|BOTMUX_TOKEN)=([^\s'"]+)/g, '$1=[REDACTED]'],
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_API_KEY]'],
];

function redactString(value: string): string {
  let out = value;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

function sanitizeValue(value: unknown): unknown {
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) return value.map(sanitizeValue);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (/^(?:token|secret|apiKey|authorization|password|cookie)$/i.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeValue(v);
      }
    }
    return out;
  }
  return value;
}

export function resolveContextTracePath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const file = env.BUBAI_CONTEXT_TRACE_FILE?.trim();
  if (file) return path.resolve(file);
  const dir = env.BUBAI_CONTEXT_TRACE_DIR?.trim();
  if (dir) return path.join(path.resolve(dir), 'context-trace.ndjson');
  return undefined;
}

/**
 * Appends a single sanitized NDJSON audit record when BUBAI_CONTEXT_TRACE_FILE
 * or BUBAI_CONTEXT_TRACE_DIR is configured. Performs zero I/O when unset.
 */
export function appendContextTrace(
  record: ContextTraceRecord,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const tracePath = resolveContextTracePath(env);
  if (!tracePath) return undefined;
  try {
    fs.mkdirSync(path.dirname(tracePath), { recursive: true, mode: 0o700 });
    const sanitized = sanitizeValue(record);
    fs.appendFileSync(tracePath, JSON.stringify(sanitized) + '\n', { encoding: 'utf8', mode: 0o600 });
    return tracePath;
  } catch {
    // Best-effort diagnostics; never fail a turn due to trace logging.
    return undefined;
  }
}
