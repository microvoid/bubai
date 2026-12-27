import type { AgentMessage } from '@mariozechner/pi-agent-core';
import {
  PiSessionStore,
  compactMessagesForBudget,
  piSessionIdForBindingKey,
  type PiSessionEntry,
} from './session-store.js';

export interface PiHistoryOptions {
  /** Directory for persistent Append-Only JSONL session trees (`<sessionDir>/<sessionId>.jsonl`). */
  sessionDir?: string;
}

/**
 * Append-Only JSONL Session Tree backed history manager for `@bubx/agent`.
 *
 * - Default mode (no explicit legacy byte/count cap): uses `PiSessionStore` with
 *   append-only JSONL trees (`id`/`parentId` + `CompactionEntry`), preserving Prompt
 *   Cache prefixes and surviving 30m idle eviction / daemon restarts when `sessionDir`
 *   is configured.
 * - Explicit legacy cap mode (`new PiHistory(capacity, bytes, count)`): honors
 *   caller-specified LRU capacity, byte cap, and message count cap while still
 *   keeping toolCall/toolResult pairs atomic.
 */
export class PiHistory {
  private readonly store: PiSessionStore;
  private readonly explicitCaps: { capacity: number; bytes: number; count: number } | null;
  private readonly cappedOrder: string[] = [];
  private readonly cappedStore = new Map<string, PiSessionStore>();

  constructor(
    capacity?: number,
    bytes?: number,
    count?: number,
    options: PiHistoryOptions = {},
  ) {
    const hasExplicitCaps =
      capacity !== undefined || bytes !== undefined || count !== undefined;
    this.explicitCaps = hasExplicitCaps
      ? {
          capacity: capacity ?? 128,
          bytes: bytes ?? 256 * 1024,
          count: count ?? 64,
        }
      : null;
    this.store = new PiSessionStore({
      sessionDir: options.sessionDir,
      maxLoadedTrees: capacity ?? 256,
    });
  }

  getSessionId(key: string): string {
    return piSessionIdForBindingKey(key);
  }

  getSessionFilePath(key: string): string | undefined {
    return this.store.getSessionFilePath(key);
  }

  readEntries(key: string): PiSessionEntry[] {
    return this.store.readEntries(key);
  }

  get(key: string): AgentMessage[] | undefined {
    if (this.explicitCaps) {
      const sub = this.cappedStore.get(key);
      if (!sub) return undefined;
      const idx = this.cappedOrder.indexOf(key);
      if (idx >= 0) {
        this.cappedOrder.splice(idx, 1);
        this.cappedOrder.push(key);
      }
      return sub.getMessages(key);
    }
    return this.store.getMessages(key);
  }

  set(key: string, messages: AgentMessage[]): void {
    if (!this.explicitCaps) {
      this.store.syncMessages(key, messages);
      return;
    }

    const { capacity, bytes, count } = this.explicitCaps;
    const kept: AgentMessage[][] = [];
    let remaining = bytes;
    let end = messages.length;
    for (let i = end - 1; i >= 0 && messages.length - i <= count; i -= 1) {
      if (messages[i]!.role !== 'user') continue;
      let turn = messages.slice(i, end);
      let size = Buffer.byteLength(JSON.stringify(turn));
      if (!kept.length && size > remaining) {
        const limit = Math.min(1024, Math.floor(remaining / (turn.length * 8)));
        turn = turn.map((message) => {
          if (message.role !== 'toolResult' || Buffer.byteLength(JSON.stringify(message)) <= limit) {
            return message;
          }
          const first = message.content.find((block) => block.type === 'text');
          const text = (first && first.type === 'text' ? first.text.slice(0, limit) : '') + '… [truncated]';
          return { ...message, details: undefined, content: [{ type: 'text', text }] };
        });
        size = Buffer.byteLength(JSON.stringify(turn));
      }
      if (size > remaining) break;
      kept.push(turn);
      remaining -= size;
      end = i;
    }
    if (!kept.length) return;
    const flat = kept.reverse().flat();
    const sub = new PiSessionStore();
    sub.syncMessages(key, flat);
    this.cappedStore.set(key, sub);
    const idx = this.cappedOrder.indexOf(key);
    if (idx >= 0) this.cappedOrder.splice(idx, 1);
    this.cappedOrder.push(key);
    while (this.cappedOrder.length > capacity) {
      const oldest = this.cappedOrder.shift();
      if (oldest !== undefined) this.cappedStore.delete(oldest);
    }
  }

  compact(
    key: string,
    messages: readonly AgentMessage[],
    options: {
      targetTokens: number;
      reason: 'watermark' | 'overflow' | 'manual';
      aggressive?: boolean;
    },
  ) {
    const outcome = compactMessagesForBudget(messages, {
      targetTokens: options.targetTokens,
      aggressive: options.aggressive,
      forceDropOlderTurns: options.reason === 'overflow',
    });
    if (!outcome.compacted) {
      return { ...outcome, messages: [...messages] };
    }
    const persisted = this.store.recordCompaction(key, {
      summary: outcome.summary,
      keptMessages: outcome.keptMessages,
      tokensBefore: outcome.tokensBefore,
      compactedCount: outcome.compactedCount,
      reason: options.reason,
    });
    return { ...outcome, messages: persisted };
  }
}
