import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentMessage } from '@mariozechner/pi-agent-core';

export interface PiSessionHeaderEntry {
  type: 'session';
  version: 1;
  id: string;
  bindingKey: string;
  cwd?: string;
  createdAt: string;
}

export interface PiSessionMessageEntry {
  type: 'message';
  id: string;
  parentId: string | null;
  timestamp: string;
  message: AgentMessage;
}

export interface PiSessionCompactionEntry {
  type: 'compaction';
  id: string;
  parentId: string | null;
  timestamp: string;
  summary: string;
  firstKeptEntryId: string | null;
  tokensBefore: number;
  compactedCount: number;
  reason: 'watermark' | 'overflow' | 'manual';
}

export type PiSessionEntry =
  | PiSessionHeaderEntry
  | PiSessionMessageEntry
  | PiSessionCompactionEntry;

export interface PiCompactionSummaryMessage {
  role: 'compactionSummary';
  summary: string;
  tokensBefore: number;
  compactedCount: number;
  timestamp: number;
}

export function isCompactionSummaryMessage(msg: unknown): msg is PiCompactionSummaryMessage {
  return (
    Boolean(msg) &&
    typeof msg === 'object' &&
    (msg as { role?: unknown }).role === 'compactionSummary' &&
    typeof (msg as { summary?: unknown }).summary === 'string'
  );
}

/**
 * Deterministic, filesystem-safe session ID compatible with `VALID_SESSION_ID_RE`
 * (`^[A-Za-z0-9][A-Za-z0-9._-]{3,127}$`).
 */
export function piSessionIdForBindingKey(bindingKey: string): string {
  const digest = createHash('sha256').update(bindingKey, 'utf8').digest('hex').slice(0, 24);
  return `pi-${digest}`;
}

export function estimateMessageTokens(message: AgentMessage | PiCompactionSummaryMessage): number {
  if (isCompactionSummaryMessage(message)) {
    return Math.ceil(Buffer.byteLength(message.summary, 'utf8') / 3.5) + 16;
  }
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') {
    return Math.ceil(Buffer.byteLength(content, 'utf8') / 3.5) + 8;
  }
  if (Array.isArray(content)) {
    let tokens = 8;
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const rec = block as Record<string, unknown>;
      if (rec.type === 'text' && typeof rec.text === 'string') {
        tokens += Math.ceil(Buffer.byteLength(rec.text, 'utf8') / 3.5);
      } else if (rec.type === 'thinking' && typeof rec.thinking === 'string') {
        tokens += Math.ceil(Buffer.byteLength(rec.thinking, 'utf8') / 3.5);
      } else if (rec.type === 'image') {
        tokens += 1_600;
      } else if (rec.type === 'toolCall') {
        tokens += Math.ceil(Buffer.byteLength(JSON.stringify(rec.arguments ?? {}), 'utf8') / 3.5) + 20;
      } else {
        tokens += Math.ceil(Buffer.byteLength(JSON.stringify(rec), 'utf8') / 3.5);
      }
    }
    return tokens;
  }
  return Math.ceil(Buffer.byteLength(JSON.stringify(message), 'utf8') / 3.5);
}

export function estimateContextTokens(
  messages: readonly (AgentMessage | PiCompactionSummaryMessage)[],
  systemPrompt = '',
): number {
  let total = systemPrompt ? Math.ceil(Buffer.byteLength(systemPrompt, 'utf8') / 3.5) + 16 : 0;
  for (const m of messages) {
    total += estimateMessageTokens(m);
  }
  return total;
}

function extractMessageSnippet(message: AgentMessage | PiCompactionSummaryMessage, maxChars = 240): string {
  if (isCompactionSummaryMessage(message)) {
    return message.summary.slice(0, maxChars);
  }
  const content = (message as { content?: unknown }).content;
  let raw = '';
  if (typeof content === 'string') {
    raw = content;
  } else if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const rec = block as Record<string, unknown>;
      if (rec.type === 'text' && typeof rec.text === 'string') {
        parts.push(rec.text);
      } else if (rec.type === 'image') {
        parts.push('[image]');
      } else if (rec.type === 'toolCall' && typeof rec.name === 'string') {
        const argPreview = JSON.stringify(rec.arguments ?? {}).slice(0, 100);
        parts.push(`[tool:${rec.name} ${argPreview}]`);
      }
    }
    raw = parts.join(' ');
  }
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars - 1)}…`;
}

export function buildStructuredCompactionSummary(
  droppedMessages: readonly (AgentMessage | PiCompactionSummaryMessage)[],
  maxSummaryChars = 3_600,
): string {
  const previousSummaries: string[] = [];
  const userPoints: string[] = [];
  const assistantPoints: string[] = [];
  const toolHighlights: string[] = [];

  for (const msg of droppedMessages) {
    if (isCompactionSummaryMessage(msg)) {
      previousSummaries.push(msg.summary);
      continue;
    }
    const role = (msg as { role?: string }).role;
    if (role === 'user') {
      const snippet = extractMessageSnippet(msg, 220);
      if (snippet) userPoints.push(`- ${snippet}`);
    } else if (role === 'assistant') {
      const snippet = extractMessageSnippet(msg, 220);
      if (snippet) assistantPoints.push(`- ${snippet}`);
    } else if (role === 'toolResult') {
      const tr = msg as { toolName?: string; isError?: boolean };
      const snippet = extractMessageSnippet(msg, 120);
      toolHighlights.push(
        `- ${tr.toolName || 'tool'}${tr.isError ? ' (error)' : ''}: ${snippet || '(ok)'}`,
      );
    }
  }

  const sections: string[] = [
    `[Session Compaction Summary · ${droppedMessages.length} earlier messages compacted]`,
  ];
  if (previousSummaries.length > 0) {
    sections.push('Prior summary:\n' + previousSummaries.at(-1)!.slice(0, 1_000));
  }
  if (userPoints.length > 0) {
    sections.push('User goals & instructions:\n' + userPoints.slice(-8).join('\n'));
  }
  if (assistantPoints.length > 0) {
    sections.push('Assistant findings & decisions:\n' + assistantPoints.slice(-8).join('\n'));
  }
  if (toolHighlights.length > 0) {
    sections.push('Tool actions observed:\n' + toolHighlights.slice(-6).join('\n'));
  }

  const joined = sections.join('\n\n');
  if (joined.length <= maxSummaryChars) return joined;
  return `${joined.slice(0, maxSummaryChars - 16)}\n...[compacted]`;
}

/**
 * Group messages into atomic user-initiated turn slices so a `toolResult` is
 * never orphaned from its preceding `assistant` `toolCall`.
 */
function groupIntoAtomicTurns(messages: readonly AgentMessage[]): AgentMessage[][] {
  const groups: AgentMessage[][] = [];
  let current: AgentMessage[] = [];
  for (const msg of messages) {
    if (msg.role === 'user' && current.length > 0) {
      groups.push(current);
      current = [msg];
    } else {
      current.push(msg);
    }
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

function getMessagePlainText(message: AgentMessage): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .flatMap((b) =>
        b && typeof b === 'object' && (b as { type?: unknown }).type === 'text' && typeof (b as { text?: unknown }).text === 'string'
          ? [(b as { text: string }).text]
          : [],
      )
      .join('\n');
  }
  return '';
}

function isMatchingCompactionSummaryMessage(message: AgentMessage, summary: string): boolean {
  if (message.role !== 'user') return false;
  return getMessagePlainText(message).trim() === summary.trim();
}

function shrinkOversizedMessage(message: AgentMessage, maxTextChars: number): AgentMessage {
  if (message.role === 'toolResult') {
    let changed = false;
    const nextContent = message.content.map((block) => {
      if (block.type !== 'text' || block.text.length <= maxTextChars) return block;
      changed = true;
      const head = Math.floor(maxTextChars * 0.45);
      const tail = Math.floor(maxTextChars * 0.45);
      return {
        ...block,
        text: `${block.text.slice(0, head)}\n...[compacted ${block.text.length - head - tail} chars]...\n${block.text.slice(-tail)}`,
      };
    });
    return changed ? { ...message, details: undefined, content: nextContent } : message;
  }
  if (message.role === 'user') {
    if (typeof message.content === 'string' && message.content.length > maxTextChars) {
      const head = Math.floor(maxTextChars * 0.5);
      const tail = Math.floor(maxTextChars * 0.4);
      return {
        ...message,
        content: `${message.content.slice(0, head)}\n...[compacted ${message.content.length - head - tail} chars]...\n${message.content.slice(-tail)}`,
      };
    }
    if (Array.isArray(message.content)) {
      let changed = false;
      const nextContent = message.content.map((block) => {
        if (block.type !== 'text' || block.text.length <= maxTextChars) return block;
        changed = true;
        const head = Math.floor(maxTextChars * 0.5);
        const tail = Math.floor(maxTextChars * 0.4);
        return {
          ...block,
          text: `${block.text.slice(0, head)}\n...[compacted ${block.text.length - head - tail} chars]...\n${block.text.slice(-tail)}`,
        };
      });
      return changed ? { ...message, content: nextContent } : message;
    }
  }
  return message;
}

export interface CompactionOutcome {
  compacted: boolean;
  summary: string;
  compactedCount: number;
  tokensBefore: number;
  tokensAfter: number;
  keptMessages: AgentMessage[];
  /** Index into the original `messages` array of the first kept message, or -1 if none. */
  firstKeptIndex: number;
}

export function compactMessagesForBudget(
  messages: readonly AgentMessage[],
  options: {
    targetTokens: number;
    aggressive?: boolean;
    /** When true (reactive overflow recovery), guarantee dropping older turns even if tokensBefore < targetTokens. */
    forceDropOlderTurns?: boolean;
  },
): CompactionOutcome {
  const tokensBefore = estimateContextTokens(messages);
  const groups = groupIntoAtomicTurns(messages);
  if (groups.length === 0) {
    return {
      compacted: false,
      summary: '',
      compactedCount: 0,
      tokensBefore,
      tokensAfter: tokensBefore,
      keptMessages: [],
      firstKeptIndex: -1,
    };
  }

  // Keep the most recent turns that fit within ~35% of effective budget (always at least the final turn).
  // For reactive overflow recovery, cap tailBudget to at most 45% of tokensBefore so older turns are genuinely compacted.
  const effectiveTarget = options.forceDropOlderTurns
    ? Math.min(options.targetTokens, Math.max(256, Math.floor(tokensBefore * 0.45)))
    : options.targetTokens;
  const tailBudget = Math.max(
    options.forceDropOlderTurns ? 256 : 2_000,
    Math.floor(effectiveTarget * (options.aggressive ? 0.2 : 0.35)),
  );
  const keptGroups: AgentMessage[][] = [];
  let keptTokens = 0;

  for (let i = groups.length - 1; i >= 0; i -= 1) {
    const grp = groups[i]!;
    const grpTokens = estimateContextTokens(grp);
    if (keptGroups.length === 0 || (!options.aggressive && keptTokens + grpTokens <= tailBudget)) {
      keptGroups.unshift(grp);
      keptTokens += grpTokens;
    } else {
      break;
    }
  }

  const droppedGroupCount = groups.length - keptGroups.length;
  const droppedMessages = groups.slice(0, droppedGroupCount).flat();
  let keptMessages = keptGroups.flat();

  // Shrink bloated toolResults (or oversized user prompt in aggressive overflow mode) in kept turns.
  const maxKeptChars = options.aggressive ? 2_000 : 12_000;
  let shrunkAny = false;
  keptMessages = keptMessages.map((msg) => {
    const next = shrinkOversizedMessage(msg, maxKeptChars);
    if (next !== msg) shrunkAny = true;
    return next;
  });

  if (droppedMessages.length === 0 && !shrunkAny) {
    return {
      compacted: false,
      summary: '',
      compactedCount: 0,
      tokensBefore,
      tokensAfter: tokensBefore,
      keptMessages: [...messages],
      firstKeptIndex: 0,
    };
  }

  const summary =
    droppedMessages.length > 0
      ? buildStructuredCompactionSummary(droppedMessages, options.aggressive ? 1_600 : 3_600)
      : '[Session Compaction · oversized tool outputs truncated to fit model context window]';
  const summaryMsg: AgentMessage = {
    role: 'user',
    content: [{ type: 'text', text: summary }],
    timestamp: Date.now(),
  };

  const finalKept = droppedMessages.length > 0 ? [summaryMsg, ...keptMessages] : keptMessages;
  return {
    compacted: true,
    summary,
    compactedCount: droppedMessages.length,
    tokensBefore,
    tokensAfter: estimateContextTokens(finalKept),
    keptMessages: finalKept,
    firstKeptIndex: droppedMessages.length,
  };
}

interface SessionTreeState {
  sessionId: string;
  bindingKey: string;
  entries: PiSessionEntry[];
  leafId: string | null;
  /** Number of logical active messages synced into the JSONL tree after the latest compaction. */
  activeEntries: PiSessionMessageEntry[];
  latestCompaction: PiSessionCompactionEntry | null;
  headerWritten: boolean;
}

/**
 * Append-Only JSONL Session Tree for `@bubx/agent` (PiBot L3 parity):
 * - Persists every message & compaction entry as append-only JSONL (`id` / `parentId`)
 *   when `sessionDir` is provided (survives 30m idle eviction and daemon restarts).
 * - Preserves Prompt Cache prefix (never head-slices turns on every call).
 * - Supports 85%-watermark and overflow-triggered structured `CompactionEntry` nodes
 *   while retaining full uncompacted history in the JSONL file for `thread-export`.
 */
export class PiSessionStore {
  private readonly trees = new Map<string, SessionTreeState>();
  private readonly sessionDir: string | undefined;
  private readonly maxLoadedTrees: number;

  constructor(options: { sessionDir?: string; maxLoadedTrees?: number } = {}) {
    this.sessionDir = options.sessionDir;
    this.maxLoadedTrees = options.maxLoadedTrees ?? 256;
  }

  getSessionId(bindingKey: string): string {
    return piSessionIdForBindingKey(bindingKey);
  }

  getSessionFilePath(bindingKey: string): string | undefined {
    if (!this.sessionDir) return undefined;
    return path.join(this.sessionDir, `${this.getSessionId(bindingKey)}.jsonl`);
  }

  private appendEntriesToDisk(state: SessionTreeState, newEntries: readonly PiSessionEntry[]): void {
    if (!this.sessionDir || newEntries.length === 0) return;
    fs.mkdirSync(this.sessionDir, { recursive: true, mode: 0o700 });
    const filePath = path.join(this.sessionDir, `${state.sessionId}.jsonl`);
    const lines: string[] = [];
    if (!state.headerWritten) {
      if (!fs.existsSync(filePath)) {
        const header: PiSessionHeaderEntry = {
          type: 'session',
          version: 1,
          id: state.sessionId,
          bindingKey: state.bindingKey,
          createdAt: new Date().toISOString(),
        };
        state.entries.unshift(header);
        lines.push(JSON.stringify(header));
      }
      state.headerWritten = true;
    }
    for (const entry of newEntries) {
      lines.push(JSON.stringify(entry));
    }
    if (lines.length > 0) {
      fs.appendFileSync(filePath, lines.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
    }
  }

  private loadFromDisk(bindingKey: string): SessionTreeState | undefined {
    const filePath = this.getSessionFilePath(bindingKey);
    if (!filePath || !fs.existsSync(filePath)) return undefined;
    let raw: string;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch {
      return undefined;
    }
    const entries: PiSessionEntry[] = [];
    let leafId: string | null = null;
    let latestCompaction: PiSessionCompactionEntry | null = null;
    const msgEntries: PiSessionMessageEntry[] = [];

    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as PiSessionEntry;
        if (!parsed || typeof parsed !== 'object') continue;
        entries.push(parsed);
        if (parsed.type === 'message') {
          leafId = parsed.id;
          msgEntries.push(parsed);
        } else if (parsed.type === 'compaction') {
          leafId = parsed.id;
          latestCompaction = parsed;
        }
      } catch {
        // Tolerate truncated trailing JSONL line on crash recovery
      }
    }

    let activeEntries = msgEntries;
    if (latestCompaction) {
      if (latestCompaction.firstKeptEntryId) {
        const idx = msgEntries.findIndex((e) => e.id === latestCompaction!.firstKeptEntryId);
        activeEntries = idx >= 0 ? msgEntries.slice(idx) : [];
      } else {
        const compIdx = entries.lastIndexOf(latestCompaction);
        activeEntries = entries
          .slice(compIdx + 1)
          .filter((e): e is PiSessionMessageEntry => e.type === 'message');
      }
    }

    const state: SessionTreeState = {
      sessionId: this.getSessionId(bindingKey),
      bindingKey,
      entries,
      leafId,
      activeEntries,
      latestCompaction,
      headerWritten: true,
    };
    this.touchTree(bindingKey, state);
    return state;
  }

  private touchTree(bindingKey: string, state: SessionTreeState): void {
    this.trees.delete(bindingKey);
    this.trees.set(bindingKey, state);
    while (this.trees.size > this.maxLoadedTrees) {
      const oldestKey = this.trees.keys().next().value;
      if (oldestKey === undefined) break;
      this.trees.delete(oldestKey);
    }
  }

  private getOrLoadTree(bindingKey: string): SessionTreeState | undefined {
    const cached = this.trees.get(bindingKey);
    if (cached) {
      this.touchTree(bindingKey, cached);
      return cached;
    }
    return this.loadFromDisk(bindingKey);
  }

  private ensureTree(bindingKey: string): SessionTreeState {
    const existing = this.getOrLoadTree(bindingKey);
    if (existing) return existing;
    const state: SessionTreeState = {
      sessionId: this.getSessionId(bindingKey),
      bindingKey,
      entries: [],
      leafId: null,
      activeEntries: [],
      latestCompaction: null,
      headerWritten: false,
    };
    this.touchTree(bindingKey, state);
    return state;
  }

  getMessages(bindingKey: string): AgentMessage[] | undefined {
    const state = this.getOrLoadTree(bindingKey);
    if (!state) return undefined;
    if (state.activeEntries.length === 0 && !state.latestCompaction) return undefined;
    const msgs: AgentMessage[] = [];
    if (state.latestCompaction) {
      msgs.push({
        role: 'user',
        content: [{ type: 'text', text: state.latestCompaction.summary }],
        timestamp: Date.parse(state.latestCompaction.timestamp) || Date.now(),
      });
    }
    for (const entry of state.activeEntries) {
      msgs.push(entry.message);
    }
    return msgs;
  }

  /**
   * Append newly produced messages onto the session tree (preserving append-only
   * prefix invariance). Automatically compacts single bloated `toolResult` payloads
   * inside oversized tool-heavy turns without dropping any toolCall/toolResult pair.
   */
  syncMessages(bindingKey: string, messages: readonly AgentMessage[]): AgentMessage[] {
    if (messages.length === 0) return [];
    const state = this.ensureTree(bindingKey);

    // Strip leading synthetic compaction summary if already tracked by `state.latestCompaction`
    let incoming = [...messages];
    if (
      state.latestCompaction &&
      incoming.length > 0 &&
      isMatchingCompactionSummaryMessage(incoming[0]!, state.latestCompaction.summary)
    ) {
      incoming = incoming.slice(1);
    }

    // Compact individually bloated toolResult messages inside single tool-heavy turns (>256KB)
    // so toolCallId pairing stays 100% intact without ever dropping prior turns.
    const groups = groupIntoAtomicTurns(incoming);
    const normalized: AgentMessage[] = [];
    for (const grp of groups) {
      const grpBytes = Buffer.byteLength(JSON.stringify(grp), 'utf8');
      if (grpBytes > 256 * 1024 && grp.some((m) => m.role === 'toolResult')) {
        const limit = Math.min(4_096, Math.max(512, Math.floor((200 * 1024) / Math.max(1, grp.length * 2))));
        for (const msg of grp) {
          if (msg.role === 'toolResult' && Buffer.byteLength(JSON.stringify(msg), 'utf8') > limit) {
            const first = msg.content.find((block) => block.type === 'text');
            const text = (first && first.type === 'text' ? first.text.slice(0, limit) : '') + '… [truncated]';
            normalized.push({ ...msg, details: undefined, content: [{ type: 'text', text }] });
          } else {
            normalized.push(msg);
          }
        }
      } else {
        normalized.push(...grp);
      }
    }

    // Determine common prefix with existing activeEntries so we ONLY append delta entries!
    let commonLen = 0;
    const minLen = Math.min(state.activeEntries.length, normalized.length);
    while (commonLen < minLen) {
      const a = state.activeEntries[commonLen]!.message;
      const b = normalized[commonLen]!;
      if (a.role === b.role && a.timestamp === b.timestamp) {
        commonLen += 1;
      } else {
        break;
      }
    }

    const toAppend = normalized.slice(commonLen);
    if (toAppend.length === 0 && commonLen === state.activeEntries.length) {
      return this.getMessages(bindingKey) ?? [];
    }

    // If caller replaced earlier entries (e.g. compaction/rollback), branch from common ancestor!
    let parentId: string | null =
      commonLen > 0
        ? state.activeEntries[commonLen - 1]!.id
        : state.latestCompaction?.id ?? state.leafId;

    const appendedEntries: PiSessionMessageEntry[] = [];
    const nowIso = new Date().toISOString();
    for (const msg of toAppend) {
      const entry: PiSessionMessageEntry = {
        type: 'message',
        id: randomUUID().slice(0, 12),
        parentId,
        timestamp: nowIso,
        message: msg,
      };
      parentId = entry.id;
      appendedEntries.push(entry);
    }

    state.entries.push(...appendedEntries);
    state.activeEntries = [...state.activeEntries.slice(0, commonLen), ...appendedEntries];
    if (appendedEntries.length > 0) {
      state.leafId = appendedEntries.at(-1)!.id;
    }
    this.appendEntriesToDisk(state, appendedEntries);
    return this.getMessages(bindingKey) ?? [];
  }

  /**
   * Append a structured `CompactionEntry` onto the session tree without erasing
   * historical JSONL entries. Future turns start from the compaction summary + kept tail.
   */
  recordCompaction(
    bindingKey: string,
    params: {
      summary: string;
      keptMessages: readonly AgentMessage[];
      tokensBefore: number;
      compactedCount: number;
      reason: 'watermark' | 'overflow' | 'manual';
    },
  ): AgentMessage[] {
    const state = this.ensureTree(bindingKey);
    const nowIso = new Date().toISOString();

    // Strip leading summary message from keptMessages (stored in the CompactionEntry itself)
    const tailMessages =
      params.keptMessages.length > 0 &&
      isMatchingCompactionSummaryMessage(params.keptMessages[0]!, params.summary)
        ? params.keptMessages.slice(1)
        : [...params.keptMessages];

    // Append new message entries for the compacted tail (so modified/shrunk messages are faithfully recorded)
    const compId = randomUUID().slice(0, 12);
    let parentId: string | null = compId;
    const tailEntries: PiSessionMessageEntry[] = tailMessages.map((msg) => {
      const entry: PiSessionMessageEntry = {
        type: 'message',
        id: randomUUID().slice(0, 12),
        parentId,
        timestamp: nowIso,
        message: msg,
      };
      parentId = entry.id;
      return entry;
    });

    const compEntry: PiSessionCompactionEntry = {
      type: 'compaction',
      id: compId,
      parentId: state.leafId,
      timestamp: nowIso,
      summary: params.summary,
      firstKeptEntryId: tailEntries[0]?.id ?? null,
      tokensBefore: params.tokensBefore,
      compactedCount: params.compactedCount,
      reason: params.reason,
    };

    const batch: PiSessionEntry[] = [compEntry, ...tailEntries];
    state.entries.push(...batch);
    state.latestCompaction = compEntry;
    state.activeEntries = tailEntries;
    state.leafId = tailEntries.at(-1)?.id ?? compEntry.id;
    this.appendEntriesToDisk(state, batch);
    return this.getMessages(bindingKey) ?? [];
  }

  readEntries(bindingKey: string): PiSessionEntry[] {
    const state = this.getOrLoadTree(bindingKey);
    return state ? [...state.entries] : [];
  }

  hasSession(bindingKey: string): boolean {
    return Boolean(this.getOrLoadTree(bindingKey));
  }
}
