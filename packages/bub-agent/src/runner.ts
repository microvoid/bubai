import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  Agent,
  type AgentMessage,
  type AgentOptions,
  type AfterToolCallContext,
  type AfterToolCallResult,
  type BeforeToolCallContext,
  type BeforeToolCallResult,
} from '@mariozechner/pi-agent-core';
import {
  getModels,
  getProviders,
  isContextOverflow,
  streamSimple,
  type Api,
  type CacheRetention,
  type ImageContent,
  type Message,
  type Model,
  type TextContent,
  type ThinkingBudgets,
  type Transport,
} from '@mariozechner/pi-ai';
import type { PiModelConfig, PiThinkingLevel } from './config.js';
import { isImageExtension, loadImageAttachments } from './image-loader.js';
import { physicalPath } from './local-process.js';
import { PiHistory } from './pi-history.js';
import { resolveProfile, type PiToolAgentProfile } from './profiles.js';
import {
  createToolSecurityPolicy,
  ensureShellSpillDir,
  evaluateToolCallPolicy,
  sanitizeToolOutputText,
  type ToolSecurityPolicy,
} from './security-policy.js';
import {
  compactMessagesForBudget,
  estimateContextTokens,
  isCompactionSummaryMessage,
} from './session-store.js';
import { piTools } from './tools.js';
import type {
  AgentFiles,
  AgentTurnHost,
  AgentTurnUsage,
  AgentTurnUsageSource,
  ToolNarrativeItem,
  ToolStep,
  ToolStepKind,
} from './types.js';
import { TurnLimiter } from './turn-limiter.js';

export interface AgentTurn {
  bindingKey: string;
  content: string;
  systemPrompt?: string;
  history?: readonly unknown[];
  profile?: PiToolAgentProfile;
  files?: AgentFiles;
  cwd?: string;
  signal?: AbortSignal;
  /** Per-turn API key override (e.g. Bot's scoped `bot_` key for official LLM gateway). */
  apiKey?: string;
  /** Per-turn HTTP headers (e.g. `{ 'X-Bubai-Turn-Id': turnId }`), isolated per concurrent turn. */
  headers?: Record<string, string>;
  /** Optional logical model override for this agent/turn. */
  modelOverride?: string;
  /** Optional explicit vision capability override. */
  vision?: boolean;
  /** Optional reasoning/thinking level override for this turn. */
  reasoning?: PiThinkingLevel;
  /** Optional per-level thinking token budgets for this turn. */
  thinkingBudgets?: ThinkingBudgets;
  /** Optional prompt cache retention override (`none` | `short` | `long`). */
  cacheRetention?: CacheRetention;
  /** Optional preferred transport override (`auto` | `sse` | `websocket` | `websocket-cached`). */
  transport?: Transport;
  /**
   * When true, runs in an isolated throwaway `Agent` instance without reading or
   * mutating `persistentSessions` or `sessions` history (used for Read-Only Sidecars).
   */
  ephemeral?: boolean;
  /**
   * Host thread `bindingKey` whose next main turn should receive a compact
   * confluence note of this completed ephemeral read-only sidecar Q&A.
   */
  sidecarParentBindingKey?: string;
}

export interface AgentResult {
  status: 'completed' | 'failed' | 'timeout' | 'interrupted';
  content: string;
  usage?: AgentTurnUsage;
}

export interface SteerPiInput {
  turnId?: string;
  messageId?: string;
  senderName?: string;
  senderRole?: 'human' | 'agent';
  text: string;
  /** Optional pre-formatted live-steer prompt (includes unseen intervening history, replyTo, and reply guidance). */
  formattedText?: string;
  files?: readonly string[];
  timestamp?: number;
}

export interface SteerPiResult {
  accepted: boolean;
  reason?: 'no_active_run' | 'window_closed' | 'aborted' | 'empty';
}

interface TrackedPiSteer {
  turnId: string;
  messageId?: string;
  messageObj: AgentMessage;
  consumed: boolean;
}

interface SessionRuntimeState {
  bindingKey: string;
  isEphemeral: boolean;
  apiKey: string | undefined;
  policy: ToolSecurityPolicy;
  secrets: readonly (string | undefined)[];
  modelSupportsVision: boolean;
  contextWindow: number;
  systemPrompt: string;
  reasoning: PiThinkingLevel;
  thinkingBudgets: ThinkingBudgets | undefined;
  cacheRetention: CacheRetention;
  transport: Transport;
}

interface PersistentPiSession {
  bindingKey: string;
  agent: Agent;
  runtime: SessionRuntimeState;
  lastUsedAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
}

interface ActivePiRun {
  agent: Agent;
  runtime: SessionRuntimeState;
  signal: AbortSignal;
  cancelController: AbortController;
  cancelReason?: string;
  steeringOpen: boolean;
  steers: TrackedPiSteer[];
}

function formatSteerPiText(input: SteerPiInput): string {
  const parts: string[] = [];
  const sender = input.senderName?.trim();
  const metaParts = [
    input.senderRole === 'agent' ? 'agent' : 'human',
    input.messageId ? `msg=${input.messageId}` : '',
    input.timestamp !== undefined && Number.isFinite(input.timestamp)
      ? `time=${new Date(input.timestamp).toISOString()}`
      : '',
  ].filter(Boolean);
  const header = sender
    ? `[运行期间收到的实时补充消息] ${sender} (${metaParts.join(', ')}):`
    : '[运行期间收到的实时补充消息]';
  parts.push(header);
  if (input.text.trim()) {
    parts.push(input.text.trim());
  }
  if (input.files?.length) {
    parts.push(...input.files);
  }
  return parts.join('\n');
}

interface ParsedGatewayQuotaError {
  code: 'WORKSPACE_QUOTA_EXCEEDED' | 'LLM_CONCURRENCY_LIMIT';
  resource?: string;
  plan?: string;
  used?: number;
  limit?: number;
  resetAt?: string;
}

function stepKindForTool(toolName: string): ToolStepKind {
  switch (toolName) {
    case 'read_file':
    case 'list_dir':
      return 'read';
    case 'grep_search':
      return 'search';
    case 'write_file':
    case 'edit_file':
      return 'edit';
    case 'shell_exec':
    case 'cli_exec':
      return 'shell';
    default:
      return 'tool';
  }
}

function formatToolStepLabel(toolName: string, args: unknown): string {
  const rec =
    args && typeof args === 'object' && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : {};
  switch (toolName) {
    case 'read_file':
    case 'write_file':
    case 'edit_file':
    case 'list_dir': {
      const p = typeof rec.path === 'string' && rec.path.trim() ? path.basename(rec.path.trim()) : '';
      return p ? `${toolName}: ${p}` : toolName;
    }
    case 'grep_search': {
      const pat = typeof rec.pattern === 'string' && rec.pattern.trim() ? rec.pattern.trim().slice(0, 48) : '';
      return pat ? `grep: ${pat}` : toolName;
    }
    case 'shell_exec': {
      const cmd = typeof rec.command === 'string' ? rec.command.replace(/\s+/g, ' ').trim().slice(0, 64) : '';
      return cmd || toolName;
    }
    default:
      return toolName;
  }
}

function extractPartialTailSnippet(partialResult: unknown): string | undefined {
  if (!partialResult || typeof partialResult !== 'object') return undefined;
  const content = (partialResult as { content?: unknown }).content;
  if (!Array.isArray(content)) return undefined;
  const text = content
    .flatMap((block) =>
      block && typeof block === 'object' && (block as { type?: unknown }).type === 'text' && typeof (block as { text?: unknown }).text === 'string'
        ? [(block as { text: string }).text]
        : [],
    )
    .join('\n')
    .trim();
  if (!text) return undefined;
  const lastLine =
    text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .at(-1) ?? text;
  return lastLine.length > 180 ? `${lastLine.slice(0, 179)}…` : lastLine;
}

function modelFor(config: PiModelConfig): Model<Api> {
  const provider = getProviders().find((id) => id === config.provider);
  const known = provider && getModels(provider).find((model) => model.id === config.model);
  if (known && !config.baseUrl) return known;
  if (!config.baseUrl) throw new Error('Unknown Pi model: ' + config.provider + '/' + config.model);
  const template = known || getModels('openai').find((model) => model.id === 'gpt-4o-mini')!;
  return {
    ...template,
    provider: config.provider,
    id: config.model,
    baseUrl: config.baseUrl,
    api: config.provider === 'openai' || !known ? 'openai-completions' : template.api,
  };
}

function extractEmbeddedJsonObjects(raw: string): Record<string, unknown>[] {
  const objects: Record<string, unknown>[] = [];
  for (let start = 0; start < raw.length; start += 1) {
    if (raw[start] !== '{') continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < raw.length; i += 1) {
      const ch = raw[i]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          const candidate = raw.slice(start, i + 1);
          try {
            const parsed: unknown = JSON.parse(candidate);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              objects.push(parsed as Record<string, unknown>);
            }
          } catch {
            // ignore non-JSON braces
          }
          start = i;
          break;
        }
      }
    }
  }
  return objects;
}

export function parseGatewayQuotaError(rawMessage: string): ParsedGatewayQuotaError | null {
  const objects = extractEmbeddedJsonObjects(rawMessage);
  for (const obj of objects) {
    const errObj =
      obj.error && typeof obj.error === 'object' && !Array.isArray(obj.error)
        ? (obj.error as Record<string, unknown>)
        : obj;
    const code = typeof errObj.code === 'string' ? errObj.code : '';
    if (code === 'WORKSPACE_QUOTA_EXCEEDED' || code === 'LLM_CONCURRENCY_LIMIT') {
      return {
        code,
        resource: typeof errObj.resource === 'string' ? errObj.resource : undefined,
        plan: typeof errObj.plan === 'string' ? errObj.plan : undefined,
        used: typeof errObj.used === 'number' && Number.isFinite(errObj.used) ? errObj.used : undefined,
        limit: typeof errObj.limit === 'number' && Number.isFinite(errObj.limit) ? errObj.limit : undefined,
        resetAt: typeof errObj.resetAt === 'string' ? errObj.resetAt : undefined,
      };
    }
  }

  const lower = rawMessage.toLowerCase();
  if (rawMessage.includes('LLM_CONCURRENCY_LIMIT') || lower.includes('too many concurrent official ai streams')) {
    return { code: 'LLM_CONCURRENCY_LIMIT', resource: 'llm_concurrent_streams' };
  }
  if (
    rawMessage.includes('WORKSPACE_QUOTA_EXCEEDED') ||
    lower.includes('hourly official ai token quota exceeded') ||
    lower.includes('monthly official ai token quota exceeded') ||
    (lower.includes('429') && lower.includes('official ai token quota'))
  ) {
    const resource = lower.includes('monthly') ? 'llm_tokens_monthly' : 'llm_tokens_hourly';
    return { code: 'WORKSPACE_QUOTA_EXCEEDED', resource };
  }
  return null;
}

function formatResetHint(resetAt?: string): string {
  if (!resetAt) return '';
  const ts = Date.parse(resetAt);
  if (!Number.isFinite(ts)) return '';
  const isoDisplay = new Date(ts).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  const diffMin = Math.max(1, Math.ceil((ts - Date.now()) / 60_000));
  if (diffMin < 120) {
    return `，预计将在 ${isoDisplay}（约 ${diffMin} 分钟后）重置`;
  }
  const diffHours = Math.ceil(diffMin / 60);
  return `，预计将在 ${isoDisplay}（约 ${diffHours} 小时后）重置`;
}

export function formatFriendlyGatewayQuotaError(parsed: ParsedGatewayQuotaError): string {
  if (parsed.code === 'LLM_CONCURRENCY_LIMIT') {
    const limitNote = parsed.limit ? `（当前套餐并发上限 ${parsed.limit} 路）` : '';
    return [
      `当前工作区同时进行的官方 AI 对话已达到并发上限${limitNote}，请稍候几秒后重试。`,
      '如需更高并发，可升级工作区计划，或运行 `bub config set --llm-provider <provider> --llm-model <model> --llm-api-key <key>` 切换为你自己的 API Key (BYOK)。',
    ].join('\n');
  }

  const windowLabel = parsed.resource === 'llm_tokens_monthly' ? '本月' : '本小时';
  const usageNote =
    parsed.used !== undefined && parsed.limit !== undefined
      ? `（已用 ${parsed.used.toLocaleString('en-US')} / 上限 ${parsed.limit.toLocaleString('en-US')} tokens${formatResetHint(parsed.resetAt)}）`
      : formatResetHint(parsed.resetAt)
        ? `（${formatResetHint(parsed.resetAt).slice(1)}）`
        : '';

  return [
    `当前工作区${windowLabel}的免费官方 AI Token 额度已用完${usageNote}。`,
    '你可以等待额度重置后重试、升级工作区计划，或运行 `bub config set --llm-provider <provider> --llm-model <model> --llm-api-key <key>` 切换为自己的 API Key (BYOK)。',
  ].join('\n');
}

async function enrichQuotaFromGateway(
  parsed: ParsedGatewayQuotaError,
  baseUrl: string | undefined,
  apiKey: string | undefined,
): Promise<ParsedGatewayQuotaError> {
  if (!baseUrl || !apiKey) return parsed;
  if (
    parsed.code === 'WORKSPACE_QUOTA_EXCEEDED' &&
    parsed.used !== undefined &&
    parsed.limit !== undefined &&
    parsed.resetAt
  ) {
    return parsed;
  }
  if (parsed.code === 'LLM_CONCURRENCY_LIMIT' && parsed.limit !== undefined) {
    return parsed;
  }
  try {
    const quotaUrl = baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '') + '/quota';
    const res = await fetch(quotaUrl, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(1_500),
    });
    if (!res.ok) return parsed;
    const body = (await res.json()) as {
      plan?: string;
      maxConcurrentStreams?: number;
      windows?: Array<{
        kind?: string;
        totalTokens?: number;
        reservedTokens?: number;
        limitTokens?: number;
        resetAt?: string;
      }>;
    };
    if (parsed.code === 'LLM_CONCURRENCY_LIMIT') {
      return {
        ...parsed,
        plan: parsed.plan ?? body.plan,
        limit: parsed.limit ?? body.maxConcurrentStreams,
      };
    }
    const targetKind = parsed.resource === 'llm_tokens_monthly' ? 'month' : 'hour';
    const win = body.windows?.find((w) => w.kind === targetKind);
    if (!win) return parsed;
    return {
      ...parsed,
      plan: parsed.plan ?? body.plan,
      used: parsed.used ?? (win.totalTokens ?? 0) + (win.reservedTokens ?? 0),
      limit: parsed.limit ?? win.limitTokens,
      resetAt: parsed.resetAt ?? win.resetAt,
    };
  } catch {
    return parsed;
  }
}

const DEFAULT_PI_SESSION_IDLE_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_PI_MAX_SESSIONS = 64;
const MAX_SIDECAR_CONFLUENCE_ITEMS = 5;
const MAX_SIDECAR_CONFLUENCE_CHARS = 1_000;
const SIDECAR_CONFLUENCE_TTL_MS = 30 * 60_000;
const CONTEXT_COMPACTION_WATERMARK = 0.85;
const MAX_OVERFLOW_COMPACTION_RETRIES = 2;
const STREAM_PROGRESS_THROTTLE_MS = 500;

interface SidecarConfluenceRecord {
  question: string;
  answer: string;
  completedAt: number;
}

function truncateConfluenceText(text: string): string {
  const cleaned = text.trim();
  if (cleaned.length <= MAX_SIDECAR_CONFLUENCE_CHARS) return cleaned;
  return cleaned.slice(0, MAX_SIDECAR_CONFLUENCE_CHARS - 1) + '…';
}

function downgradeImagesForNonVision(
  blocks: readonly (TextContent | ImageContent)[],
): TextContent[] {
  const out: TextContent[] = [];
  for (const block of blocks) {
    if (block.type === 'text') {
      out.push(block);
    } else if (block.type === 'image') {
      out.push({
        type: 'text',
        text: `[Image omitted (${block.mimeType}): active model does not support vision]`,
      });
    }
  }
  return out.length > 0 ? out : [{ type: 'text', text: '[Empty content]' }];
}

function buildConvertToLlm(runtime: SessionRuntimeState) {
  return (messages: AgentMessage[]): Message[] => {
    const converted: Message[] = [];
    const seenToolCallIds = new Set<string>();

    for (const msg of messages) {
      const candidate: unknown = msg;
      if (isCompactionSummaryMessage(candidate)) {
        converted.push({
          role: 'user',
          content: [{ type: 'text', text: candidate.summary }],
          timestamp: candidate.timestamp,
        });
        continue;
      }
      if (msg.role === 'user') {
        if (!runtime.modelSupportsVision && Array.isArray(msg.content)) {
          converted.push({
            ...msg,
            content: downgradeImagesForNonVision(msg.content),
          });
        } else {
          converted.push(msg);
        }
        continue;
      }
      if (msg.role === 'assistant') {
        for (const block of msg.content) {
          if (block.type === 'toolCall') {
            seenToolCallIds.add(block.id);
          }
        }
        converted.push(msg);
        continue;
      }
      if (msg.role === 'toolResult') {
        // Drop orphan toolResults whose toolCall was removed during compaction
        if (seenToolCallIds.size > 0 && !seenToolCallIds.has(msg.toolCallId)) {
          continue;
        }
        if (!runtime.modelSupportsVision && msg.content.some((b) => b.type === 'image')) {
          converted.push({
            ...msg,
            content: downgradeImagesForNonVision(msg.content),
          });
        } else {
          converted.push(msg);
        }
      }
    }
    return converted;
  };
}

export function createBubAgentRunner(
  config: PiModelConfig,
  options: {
    /** Use 'host' when the caller already queues turns by bindingKey and limits concurrency. */
    concurrency?: number | 'host';
    streamFn?: AgentOptions['streamFn'];
    /** Idle TTL (ms) before evicting a warm persistent Pi Agent session. Default 30m. */
    sessionIdleTimeoutMs?: number;
    /** Maximum concurrent warm Pi Agent sessions retained in memory. Default 64. */
    maxSessions?: number;
    /** Directory for Append-Only JSONL persistent session trees (survives idle eviction & restarts). */
    sessionDir?: string;
    /** Optional directory for spilled `shell_exec` >32KB output logs. */
    shellTempDir?: string;
  } = {},
) {
  const baseModel = modelFor(config);
  const sessions = new PiHistory(undefined, undefined, undefined, {
    sessionDir: options.sessionDir,
  });
  const ownedShellTempDir = options.shellTempDir
    ? undefined
    : path.join(os.tmpdir(), `bub-agent-shell-${process.pid}-${randomUUID().slice(0, 8)}`);
  const runnerShellTempDir = options.shellTempDir ?? ownedShellTempDir!;
  const limiter = options.concurrency === 'host' ? undefined : new TurnLimiter(options.concurrency ?? 10);
  const shutdown = new AbortController();
  const persistentSessions = new Map<string, PersistentPiSession>();
  const activeRuns = new Map<string, ActivePiRun>();
  const unconsumedSteersByKey = new Map<string, string[]>();
  const pendingSidecarConfluence = new Map<string, SidecarConfluenceRecord[]>();
  const sessionIdleTimeoutMs =
    typeof options.sessionIdleTimeoutMs === 'number' && options.sessionIdleTimeoutMs > 0
      ? options.sessionIdleTimeoutMs
      : DEFAULT_PI_SESSION_IDLE_TIMEOUT_MS;
  const maxSessions =
    typeof options.maxSessions === 'number' && options.maxSessions > 0
      ? Math.floor(options.maxSessions)
      : DEFAULT_PI_MAX_SESSIONS;

  const evictPersistentSession = (bindingKey: string): void => {
    const existing = persistentSessions.get(bindingKey);
    if (!existing) return;
    if (existing.idleTimer) {
      clearTimeout(existing.idleTimer);
      existing.idleTimer = undefined;
    }
    persistentSessions.delete(bindingKey);
  };

  const evictOldestIdleSession = (): void => {
    let oldest: PersistentPiSession | undefined;
    for (const entry of persistentSessions.values()) {
      if (activeRuns.has(entry.bindingKey)) continue;
      if (!oldest || entry.lastUsedAt < oldest.lastUsedAt) {
        oldest = entry;
      }
    }
    if (oldest) evictPersistentSession(oldest.bindingKey);
  };

  const scheduleSessionIdleEviction = (entry: PersistentPiSession): void => {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    entry.lastUsedAt = Date.now();
    entry.idleTimer = setTimeout(() => {
      if (!activeRuns.has(entry.bindingKey) && persistentSessions.get(entry.bindingKey) === entry) {
        evictPersistentSession(entry.bindingKey);
      }
    }, sessionIdleTimeoutMs);
    entry.idleTimer.unref?.();
  };

  const defaultProfile = resolveProfile({
    profile: 'default',
    name: 'BubAI 助手',
    externalId: 'default',
  });

  const makeStreamFnForRuntime = (runtime: SessionRuntimeState): AgentOptions['streamFn'] => {
    return (m, ctx, streamOpts) => {
      const mergedOpts = {
        ...streamOpts,
        cacheRetention: streamOpts?.cacheRetention ?? runtime.cacheRetention,
        transport: streamOpts?.transport ?? runtime.transport,
        ...(runtime.thinkingBudgets && !streamOpts?.thinkingBudgets
          ? { thinkingBudgets: runtime.thinkingBudgets }
          : {}),
        ...(runtime.reasoning !== 'off' && !streamOpts?.reasoning
          ? { reasoning: runtime.reasoning }
          : {}),
        maxRetries: streamOpts?.maxRetries ?? 0,
      };
      return options.streamFn
        ? options.streamFn(m, ctx, mergedOpts)
        : streamSimple(m, ctx, mergedOpts);
    };
  };

  const makeBeforeToolCall = (
    runtime: SessionRuntimeState,
  ): NonNullable<AgentOptions['beforeToolCall']> => {
    return async (ctx: BeforeToolCallContext): Promise<BeforeToolCallResult | undefined> => {
      const decision = evaluateToolCallPolicy(ctx.toolCall.name, ctx.args, runtime.policy);
      if (decision.block) {
        return { block: true, reason: decision.reason };
      }
      return undefined;
    };
  };

  const makeAfterToolCall = (
    runtime: SessionRuntimeState,
  ): NonNullable<AgentOptions['afterToolCall']> => {
    return async (ctx: AfterToolCallContext): Promise<AfterToolCallResult | undefined> => {
      if (!ctx.result?.content?.length) return undefined;
      let changed = false;
      const sanitized = ctx.result.content.map((block) => {
        if (block.type !== 'text') return block;
        const nextText = sanitizeToolOutputText(block.text, runtime.secrets);
        if (nextText !== block.text) {
          changed = true;
          return { ...block, text: nextText };
        }
        return block;
      });
      return changed ? { content: sanitized } : undefined;
    };
  };

  const makeTransformContext = (
    runtime: SessionRuntimeState,
  ): NonNullable<AgentOptions['transformContext']> => {
    return async (messages: AgentMessage[]): Promise<AgentMessage[]> => {
      try {
        const ctxWindow = runtime.contextWindow;
        if (!ctxWindow || ctxWindow <= 0 || messages.length <= 2) return messages;
        const estimated = estimateContextTokens(messages, runtime.systemPrompt);
        if (estimated < Math.floor(ctxWindow * CONTEXT_COMPACTION_WATERMARK)) {
          return messages;
        }
        const targetTokens = Math.floor(ctxWindow * 0.7);
        if (!runtime.isEphemeral) {
          const outcome = sessions.compact(runtime.bindingKey, messages, {
            targetTokens,
            reason: 'watermark',
          });
          return outcome.compacted ? outcome.messages : messages;
        }
        const outcome = compactMessagesForBudget(messages, { targetTokens });
        return outcome.compacted ? outcome.keptMessages : messages;
      } catch {
        // Per pi-agent-core contract, transformContext must never throw.
        return messages;
      }
    };
  };

  const buildAgent = (params: {
    bindingKey: string;
    model: Model<Api>;
    tools: ReturnType<typeof piTools>;
    systemPrompt: string;
    history: AgentMessage[] | undefined;
    runtime: SessionRuntimeState;
  }): Agent => {
    return new Agent({
      streamFn: makeStreamFnForRuntime(params.runtime),
      getApiKey: () => params.runtime.apiKey,
      beforeToolCall: makeBeforeToolCall(params.runtime),
      afterToolCall: makeAfterToolCall(params.runtime),
      transformContext: makeTransformContext(params.runtime),
      convertToLlm: buildConvertToLlm(params.runtime),
      steeringMode: 'all',
      followUpMode: 'all',
      sessionId: sessions.getSessionId(params.bindingKey),
      thinkingBudgets: params.runtime.thinkingBudgets,
      transport: params.runtime.transport,
      initialState: {
        model: params.model,
        thinkingLevel: params.runtime.reasoning,
        messages: params.history,
        tools: params.tools,
        systemPrompt: params.systemPrompt,
      },
    });
  };

  const acquirePersistentSession = (
    bindingKey: string,
    params: {
      model: Model<Api>;
      tools: ReturnType<typeof piTools>;
      systemPrompt: string;
      history: AgentMessage[] | undefined;
      runtime: SessionRuntimeState;
    },
  ): PersistentPiSession => {
    const entry = persistentSessions.get(bindingKey);
    if (entry) {
      if (entry.idleTimer) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = undefined;
      }
      Object.assign(entry.runtime, params.runtime);
      entry.lastUsedAt = Date.now();
      entry.agent.state.model = params.model;
      entry.agent.state.thinkingLevel = params.runtime.reasoning;
      entry.agent.state.systemPrompt = params.systemPrompt;
      entry.agent.state.tools = params.tools;
      entry.agent.thinkingBudgets = params.runtime.thinkingBudgets;
      entry.agent.transport = params.runtime.transport;
      if (params.history) {
        entry.agent.state.messages = params.history;
      }
      return entry;
    }
    while (persistentSessions.size >= maxSessions) {
      const before = persistentSessions.size;
      evictOldestIdleSession();
      if (persistentSessions.size === before) break;
    }
    const created: PersistentPiSession = {
      bindingKey,
      agent: null as unknown as Agent,
      runtime: params.runtime,
      lastUsedAt: Date.now(),
    };
    created.agent = buildAgent({
      bindingKey,
      model: params.model,
      tools: params.tools,
      systemPrompt: params.systemPrompt,
      history: params.history,
      runtime: created.runtime,
    });
    persistentSessions.set(bindingKey, created);
    return created;
  };

  return {
    async run(turn: AgentTurn, host: AgentTurnHost = {}): Promise<AgentResult> {
      const signal = turn.signal ? AbortSignal.any([shutdown.signal, turn.signal]) : shutdown.signal;
      const key = turn.bindingKey;
      const turnApiKey = turn.apiKey || config.apiKey;
      const effectiveConfig = turn.modelOverride ? { ...config, model: turn.modelOverride } : config;
      const turnBaseModel = turn.modelOverride ? modelFor(effectiveConfig) : baseModel;
      const turnModel: Model<Api> =
        turn.headers && Object.keys(turn.headers).length > 0
          ? {
              ...turnBaseModel,
              headers: {
                ...(turnBaseModel.headers ?? {}),
                ...turn.headers,
              },
            }
          : turnBaseModel;

      const redactSecrets = (text: string): string => {
        let safe = text;
        if (config.apiKey) safe = safe.replaceAll(config.apiKey, '[redacted]');
        if (turnApiKey) safe = safe.replaceAll(turnApiKey, '[redacted]');
        return safe;
      };

      const run = async (): Promise<AgentResult> => {
        const turnStartedAt = Date.now();
        const isEphemeral = Boolean(turn.ephemeral);
        const history = isEphemeral ? undefined : sessions.get(key);
        const profile = turn.profile ?? defaultProfile;
        const effectiveCwd = turn.cwd ?? process.cwd();
        const effectiveFiles: AgentFiles = turn.files ?? { inputs: [], output: effectiveCwd };
        const cancelController = new AbortController();
        const turnSignal = AbortSignal.any([signal, cancelController.signal]);
        const enableTools =
          Boolean(profile.enableLocalTools) ||
          (Boolean(turn.files) && profile.allowedBins.length > 0);
        const workspaceRoot = physicalPath(effectiveCwd);
        const outputRoot = effectiveFiles.output ? physicalPath(effectiveFiles.output) : null;
        const spillDir = ensureShellSpillDir(runnerShellTempDir);
        const policy = createToolSecurityPolicy({
          workspaceRoot,
          outputRoot,
          permissionMode: profile.permissionMode ?? 'workspace-write',
          allowedBins: profile.allowedBins,
          inputFiles: effectiveFiles.inputs,
          tempOutputDir: spillDir,
          secrets: [config.apiKey, turnApiKey].filter((s): s is string => Boolean(s)),
        });
        const tools = enableTools
          ? piTools(profile, effectiveFiles, effectiveCwd, turnSignal, host, {
              policy,
              shellTempDir: spillDir,
            })
          : [];

        const modelSupportsVision =
          turn.vision !== undefined
            ? turn.vision
            : effectiveConfig.vision !== undefined
              ? effectiveConfig.vision
              : effectiveConfig.auth === 'bub-login' ||
                  effectiveConfig.provider === 'bubai' ||
                  effectiveConfig.model === 'bubai-default'
                ? false
                : Boolean(turnModel.input?.includes('image'));

        const imageInputs = (turn.files?.inputs ?? []).filter((filePath) =>
          isImageExtension(filePath),
        );
        const loadedTurnImages: ImageContent[] =
          modelSupportsVision && imageInputs.length > 0
            ? loadImageAttachments(imageInputs)
            : [];
        const visionNotice =
          !modelSupportsVision && imageInputs.length > 0
            ? `Image attachment notice: the user attached ${imageInputs.map((p) => path.basename(p)).join(', ')}, but the active model (${effectiveConfig.model}) does not support direct image/vision input (vision=false). Clearly inform the user that you cannot inspect images directly with this model, and offer to assist via text description or local tools (e.g. OCR/image metadata scripts) if helpful.`
            : '';

        const systemPrompt = [
          turn.systemPrompt || 'You are a helpful assistant.',
          profile.systemPrompt,
          profile.allowedBins.length && tools.length
            ? 'Allowed CLI: ' + profile.allowedBins.join(', ') + '. Register outputs using artifact_emit.'
            : '',
          visionNotice,
        ]
          .filter(Boolean)
          .join('\n');

        const reasoning: PiThinkingLevel = turn.reasoning ?? effectiveConfig.reasoning ?? 'off';
        const thinkingBudgets: ThinkingBudgets | undefined =
          turn.thinkingBudgets ?? effectiveConfig.thinkingBudgets;
        const cacheRetention: CacheRetention =
          turn.cacheRetention ??
          effectiveConfig.cacheRetention ??
          (effectiveConfig.baseUrl ? 'short' : 'long');
        const transport: Transport = turn.transport ?? effectiveConfig.transport ?? 'auto';
        const ctxWindow =
          typeof turnModel.contextWindow === 'number' && turnModel.contextWindow > 0
            ? Math.floor(turnModel.contextWindow)
            : 0;

        const runtime: SessionRuntimeState = {
          bindingKey: key,
          isEphemeral,
          apiKey: turnApiKey,
          policy,
          secrets: [config.apiKey, turnApiKey],
          modelSupportsVision,
          contextWindow: ctxWindow,
          systemPrompt,
          reasoning,
          thinkingBudgets,
          cacheRetention,
          transport,
        };

        const persistent = isEphemeral
          ? undefined
          : acquirePersistentSession(key, {
              model: turnModel,
              tools,
              systemPrompt,
              history,
              runtime,
            });
        const agent =
          persistent?.agent ??
          buildAgent({
            bindingKey: key,
            model: turnModel,
            tools,
            systemPrompt,
            history: undefined,
            runtime,
          });
        const activeRuntime = persistent?.runtime ?? runtime;
        const messagesBefore = agent.state.messages.slice();
        const actualHistoryCountBefore = messagesBefore.length;
        const activeRun: ActivePiRun = {
          agent,
          runtime: activeRuntime,
          signal: turnSignal,
          cancelController,
          steeringOpen: true,
          steers: [],
        };
        activeRuns.set(key, activeRun);
        const steps = new Map<string, ToolStep>();
        const narrative = new Map<string, ToolNarrativeItem>();
        let thinkingBuffer = '';
        let thinkingSeq = 0;
        let lastStreamProgressAt = 0;

        const emitProgressSnapshot = async (activeLabel?: string) => {
          lastStreamProgressAt = Date.now();
          await host.onProgress?.({
            ...(activeLabel ? { activeLabel } : {}),
            steps: [...steps.values()],
            ...(narrative.size > 0 ? { narrative: [...narrative.values()] } : {}),
            toolCount: steps.size,
            updatedAt: lastStreamProgressAt,
          });
        };

        const unsubscribe = agent.subscribe(async (e) => {
          if (e.type === 'message_start') {
            for (const item of activeRun.steers) {
              if (!item.consumed && item.messageObj === e.message) {
                item.consumed = true;
              }
            }
            return;
          }
          if (e.type === 'agent_end') {
            activeRun.steeringOpen = false;
            return;
          }
          if (e.type === 'message_update') {
            host.onActivity?.();
            const sub = e.assistantMessageEvent;
            if (sub.type === 'thinking_start') {
              thinkingSeq += 1;
              thinkingBuffer = '';
              return;
            }
            if (sub.type === 'thinking_delta') {
              thinkingBuffer += sub.delta;
              const now = Date.now();
              if (now - lastStreamProgressAt >= STREAM_PROGRESS_THROTTLE_MS && thinkingBuffer.trim()) {
                lastStreamProgressAt = now;
                const cleaned = thinkingBuffer.replace(/\s+/g, ' ').trim();
                const id = `pi-thought-${thinkingSeq || 1}`;
                narrative.set(id, {
                  id,
                  kind: 'thought',
                  text: cleaned.slice(0, 140),
                  ...(cleaned.length > 140 ? { fullText: cleaned.slice(0, 560) } : {}),
                  status: 'running',
                  startedAt: narrative.get(id)?.startedAt ?? now,
                });
                await emitProgressSnapshot();
              }
              return;
            }
            if (sub.type === 'thinking_end') {
              const finalThought = (sub.content || thinkingBuffer).replace(/\s+/g, ' ').trim();
              if (finalThought) {
                const id = `pi-thought-${thinkingSeq || 1}`;
                const now = Date.now();
                narrative.set(id, {
                  id,
                  kind: 'thought',
                  text: finalThought.slice(0, 140),
                  ...(finalThought.length > 140 ? { fullText: finalThought.slice(0, 560) } : {}),
                  status: 'done',
                  startedAt: narrative.get(id)?.startedAt ?? now,
                  finishedAt: now,
                });
                await emitProgressSnapshot();
              }
              return;
            }
            // text_delta already signaled liveness via host.onActivity?.() above without redundant redraws.
            return;
          }
          if (e.type === 'tool_execution_start') {
            host.onActivity?.();
            steps.set(e.toolCallId, {
              id: e.toolCallId,
              label: formatToolStepLabel(e.toolName, e.args),
              kind: stepKindForTool(e.toolName),
              status: 'running',
            });
            await emitProgressSnapshot();
            return;
          }
          if (e.type === 'tool_execution_update') {
            host.onActivity?.();
            const existing = steps.get(e.toolCallId);
            const snippet = extractPartialTailSnippet(e.partialResult);
            if (existing && snippet) {
              existing.detail = snippet;
              const now = Date.now();
              if (now - lastStreamProgressAt >= STREAM_PROGRESS_THROTTLE_MS) {
                lastStreamProgressAt = now;
                await emitProgressSnapshot();
              }
            }
            return;
          }
          if (e.type === 'tool_execution_end') {
            host.onActivity?.();
            const existing = steps.get(e.toolCallId);
            steps.set(e.toolCallId, {
              id: e.toolCallId,
              label: existing?.label ?? e.toolName,
              kind: stepKindForTool(e.toolName),
              status: e.isError ? 'failed' : 'done',
              ...(existing?.detail ? { detail: existing.detail } : {}),
            });
            await emitProgressSnapshot();
          }
        });
        const abort = () => {
          activeRun.steeringOpen = false;
          agent.abort();
        };
        turnSignal.addEventListener('abort', abort, { once: true });
        let turnCommitted = false;
        try {
          turnSignal.throwIfAborted();
          const extraInputs = (turn.files?.inputs || []).filter(
            (filePath) => !turn.content.includes(filePath),
          );
          let sidecarConfluenceBlock = '';
          if (!isEphemeral) {
            const rawRecords = pendingSidecarConfluence.get(key);
            if (rawRecords?.length) {
              pendingSidecarConfluence.delete(key);
              if (actualHistoryCountBefore > 0) {
                const now = Date.now();
                const fresh = rawRecords.filter(
                  (rec) => now - rec.completedAt <= SIDECAR_CONFLUENCE_TTL_MS,
                );
                if (fresh.length > 0) {
                  sidecarConfluenceBlock = [
                    '[上一轮执行期间并行的只读旁路问答记录（供上下文同步，无需重复作答）]',
                    ...fresh.map(
                      (rec, idx) => `(${idx + 1}) 问：${rec.question}\n答：${rec.answer}`,
                    ),
                  ].join('\n');
                }
              }
            }
          }
          const promptText = [
            actualHistoryCountBefore === 0 && turn.history?.length ? JSON.stringify(turn.history) : '',
            sidecarConfluenceBlock,
            turn.content,
            ...extraInputs,
            tools.length && turn.files?.output ? 'Output directory: ' + turn.files.output : '',
          ]
            .filter(Boolean)
            .join('\n');

          try {
            if (loadedTurnImages.length > 0) {
              await agent.prompt(promptText, loadedTurnImages);
            } else {
              await agent.prompt(promptText);
            }
          } catch (promptErr) {
            if (cancelController.signal.aborted) {
              return {
                status: 'interrupted',
                content: activeRun.cancelReason || 'Turn cancelled',
              };
            }
            throw promptErr;
          }

          // Reactive L1-3 Context Overflow detection (`isContextOverflow`) + Auto-Compaction + Auto-Retry
          for (let retryAttempt = 0; retryAttempt < MAX_OVERFLOW_COMPACTION_RETRIES; retryAttempt += 1) {
            if (cancelController.signal.aborted) break;
            signal.throwIfAborted();
            const candidate = agent.state.messages.at(-1);
            if (
              !candidate ||
              candidate.role !== 'assistant' ||
              !isContextOverflow(candidate, ctxWindow || undefined)
            ) {
              break;
            }
            // Remove the overflowed assistant response before compacting & retrying.
            const withoutOverflow = agent.state.messages.slice(0, -1);
            if (withoutOverflow.length === 0) break;
            const targetBudget = Math.max(
              4_000,
              Math.floor((ctxWindow || 64_000) * (retryAttempt === 0 ? 0.6 : 0.35)),
            );
            const aggressive = retryAttempt > 0;
            let compacted = !isEphemeral
              ? sessions.compact(key, withoutOverflow, {
                  targetTokens: targetBudget,
                  reason: 'overflow',
                  aggressive,
                })
              : (() => {
                  const res = compactMessagesForBudget(withoutOverflow, {
                    targetTokens: targetBudget,
                    aggressive,
                    forceDropOlderTurns: true,
                  });
                  return { ...res, messages: res.compacted ? res.keptMessages : withoutOverflow };
                })();

            // If normal compaction found nothing to drop (e.g. single oversized prompt), retry aggressively once.
            if (!compacted.compacted && !aggressive) {
              compacted = !isEphemeral
                ? sessions.compact(key, withoutOverflow, {
                    targetTokens: Math.max(2_000, Math.floor((ctxWindow || 32_000) * 0.35)),
                    reason: 'overflow',
                    aggressive: true,
                  })
                : (() => {
                    const res = compactMessagesForBudget(withoutOverflow, {
                      targetTokens: Math.max(2_000, Math.floor((ctxWindow || 32_000) * 0.35)),
                      aggressive: true,
                      forceDropOlderTurns: true,
                    });
                    return { ...res, messages: res.compacted ? res.keptMessages : withoutOverflow };
                  })();
            }

            if (!compacted.compacted || compacted.messages.length === 0) {
              break;
            }
            // Ensure the last message is a user/toolResult so `agent.continue()` is valid.
            const lastRetryMsg = compacted.messages.at(-1);
            if (!lastRetryMsg || lastRetryMsg.role === 'assistant') {
              break;
            }
            agent.state.messages = compacted.messages;
            activeRun.steeringOpen = true;
            try {
              await agent.continue();
            } catch (retryErr) {
              if (cancelController.signal.aborted) {
                return {
                  status: 'interrupted',
                  content: activeRun.cancelReason || 'Turn cancelled',
                };
              }
              throw retryErr;
            }
          }

          if (cancelController.signal.aborted) {
            return {
              status: 'interrupted',
              content: activeRun.cancelReason || 'Turn cancelled',
            };
          }
          signal.throwIfAborted();
          const last = agent.state.messages.at(-1);
          if (
            last?.role !== 'assistant' ||
            last.stopReason === 'error' ||
            last.stopReason === 'aborted' ||
            isContextOverflow(last, ctxWindow || undefined)
          ) {
            throw new Error(
              'Pi model request failed' +
                (last?.role === 'assistant' && last.errorMessage
                  ? ': ' + last.errorMessage
                  : last?.role === 'assistant' && isContextOverflow(last, ctxWindow || undefined)
                    ? ': context window overflow persisted after auto-compaction'
                    : ''),
            );
          }
          if (!isEphemeral) {
            sessions.set(key, agent.state.messages);
            const persisted = sessions.get(key);
            if (persisted) {
              agent.state.messages = persisted;
            }
          }
          turnCommitted = true;
          const turnMessages = agent.state.messages.slice(
            Math.min(actualHistoryCountBefore, agent.state.messages.length),
          );
          const isOfficialGateway =
            effectiveConfig.auth === 'bub-login' ||
            effectiveConfig.provider === 'bubai' ||
            effectiveConfig.model === 'bubai-default';
          const usageSource: AgentTurnUsageSource = isOfficialGateway ? 'official_gateway' : 'pi_sdk';
          let totalTokens = 0;
          let uncachedInputTokens = 0;
          let cacheReadTokens = 0;
          let cacheWriteTokens = 0;
          let outputTokens = 0;
          let hasCacheRead = false;
          let hasCacheWrite = false;
          let costUsd = 0;
          let llmCalls = 0;
          let lastPromptSize = 0;
          let lastProvider = effectiveConfig.provider;
          let lastModel = effectiveConfig.model;

          for (const msg of turnMessages) {
            if (msg.role !== 'assistant' || !msg.usage) continue;
            const u = msg.usage;
            const input =
              typeof u.input === 'number' && Number.isFinite(u.input) && u.input >= 0
                ? Math.floor(u.input)
                : 0;
            const output =
              typeof u.output === 'number' && Number.isFinite(u.output) && u.output >= 0
                ? Math.floor(u.output)
                : 0;
            const cacheRead =
              typeof u.cacheRead === 'number' && Number.isFinite(u.cacheRead) && u.cacheRead >= 0
                ? Math.floor(u.cacheRead)
                : undefined;
            const cacheWrite =
              typeof u.cacheWrite === 'number' && Number.isFinite(u.cacheWrite) && u.cacheWrite >= 0
                ? Math.floor(u.cacheWrite)
                : undefined;
            const stepTotal =
              typeof u.totalTokens === 'number' && Number.isFinite(u.totalTokens) && u.totalTokens > 0
                ? Math.floor(u.totalTokens)
                : input + (cacheRead ?? 0) + (cacheWrite ?? 0) + output;
            if (stepTotal <= 0) continue;
            llmCalls += 1;
            totalTokens += stepTotal;
            uncachedInputTokens += input;
            outputTokens += output;
            if (cacheRead !== undefined) {
              cacheReadTokens += cacheRead;
              hasCacheRead = true;
            }
            if (cacheWrite !== undefined) {
              cacheWriteTokens += cacheWrite;
              hasCacheWrite = true;
            }
            if (typeof u.cost?.total === 'number' && Number.isFinite(u.cost.total) && u.cost.total > 0) {
              costUsd += u.cost.total;
            }
            lastPromptSize = input + (cacheRead ?? 0) + (cacheWrite ?? 0);
            if (msg.provider) lastProvider = msg.provider;
            if (msg.model) lastModel = msg.model;
          }

          const durationMs = Math.max(1, Date.now() - turnStartedAt);
          const cacheDenom =
            uncachedInputTokens + (hasCacheRead ? cacheReadTokens : 0) + (hasCacheWrite ? cacheWriteTokens : 0);
          const cacheHitRate =
            (hasCacheRead || hasCacheWrite) && cacheDenom > 0
              ? Math.min(1, Math.max(0, cacheReadTokens / cacheDenom))
              : undefined;
          const outputTokensPerSec =
            outputTokens > 0 && durationMs >= 50
              ? Math.round((outputTokens / (durationMs / 1000)) * 10) / 10
              : undefined;
          const usage: AgentTurnUsage | undefined =
            totalTokens > 0
              ? {
                  v: 1,
                  provider: lastProvider,
                  model: lastModel,
                  totalTokens,
                  uncachedInputTokens,
                  ...(hasCacheRead ? { cacheReadTokens } : {}),
                  ...(hasCacheWrite ? { cacheWriteTokens } : {}),
                  outputTokens,
                  ...(cacheHitRate !== undefined ? { cacheHitRate } : {}),
                  durationMs,
                  ...(outputTokensPerSec !== undefined ? { outputTokensPerSec } : {}),
                  ...(ctxWindow
                    ? {
                        contextWindowTokens: ctxWindow,
                        contextUsageRate: Math.min(1, lastPromptSize / ctxWindow),
                      }
                    : {}),
                  ...(costUsd > 0 ? { costUsd } : {}),
                  llmCalls,
                  source: usageSource,
                }
              : undefined;
          const replyText = last.content
            .flatMap((block) => (block.type === 'text' ? [block.text] : []))
            .join('\n');
          if (isEphemeral && turn.sidecarParentBindingKey && replyText.trim()) {
            const parentKey = turn.sidecarParentBindingKey;
            const list = pendingSidecarConfluence.get(parentKey) ?? [];
            list.push({
              question: truncateConfluenceText(turn.content),
              answer: truncateConfluenceText(replyText),
              completedAt: Date.now(),
            });
            if (list.length > MAX_SIDECAR_CONFLUENCE_ITEMS) {
              list.splice(0, list.length - MAX_SIDECAR_CONFLUENCE_ITEMS);
            }
            pendingSidecarConfluence.set(parentKey, list);
          }
          return {
            status: 'completed',
            content: replyText,
            ...(usage ? { usage } : {}),
          };
        } finally {
          activeRun.steeringOpen = false;
          unsubscribe();
          if (activeRuns.get(key) === activeRun) {
            activeRuns.delete(key);
          }
          turnSignal.removeEventListener('abort', abort);
          const unconsumedIds = activeRun.steers
            .filter((item) => !item.consumed)
            .map((item) => item.turnId);
          if (agent.hasQueuedMessages()) {
            agent.clearAllQueues();
          }
          if (!turnCommitted && !isEphemeral) {
            // Roll back uncommitted partial/failed tail so the warm persistent Agent stays healthy.
            agent.state.messages = messagesBefore;
          }
          if (unconsumedIds.length > 0) {
            const existing = unconsumedSteersByKey.get(key) ?? [];
            for (const id of unconsumedIds) {
              if (!existing.includes(id)) existing.push(id);
            }
            unconsumedSteersByKey.set(key, existing);
          }
          if (persistent && !shutdown.signal.aborted && persistentSessions.get(key) === persistent) {
            scheduleSessionIdleEviction(persistent);
          }
        }
      };
      try {
        return await (limiter ? limiter.run(key, signal, run) : run());
      } catch (err) {
        const rawMessage = err instanceof Error ? err.message : String(err);
        if (signal.reason?.name !== 'TimeoutError') {
          const parsedQuota = parseGatewayQuotaError(rawMessage);
          if (parsedQuota) {
            const enriched = await enrichQuotaFromGateway(
              parsedQuota,
              effectiveConfig.baseUrl,
              turnApiKey,
            );
            return {
              status: 'failed',
              content: formatFriendlyGatewayQuotaError(enriched),
            };
          }
        }
        return {
          status: signal.reason?.name === 'TimeoutError' ? 'timeout' : 'failed',
          content: redactSecrets(rawMessage),
        };
      }
    },
    steer(bindingKey: string, input: SteerPiInput): SteerPiResult {
      if (shutdown.signal.aborted) {
        return { accepted: false, reason: 'aborted' };
      }
      const active = activeRuns.get(bindingKey);
      if (!active) {
        return { accepted: false, reason: 'no_active_run' };
      }
      if (active.signal.aborted) {
        return { accepted: false, reason: 'aborted' };
      }
      if (!active.steeringOpen) {
        return { accepted: false, reason: 'window_closed' };
      }
      const formattedText = input.formattedText?.trim() || formatSteerPiText(input);
      if (!formattedText.trim()) {
        return { accepted: false, reason: 'empty' };
      }
      const steerImages =
        active.runtime.modelSupportsVision && input.files?.length
          ? loadImageAttachments(input.files)
          : [];
      const content: (TextContent | ImageContent)[] = [
        { type: 'text', text: formattedText },
        ...steerImages,
      ];
      const messageObj: AgentMessage = {
        role: 'user',
        content,
        timestamp: input.timestamp ?? Date.now(),
      };
      active.steers.push({
        turnId: input.turnId ?? input.messageId ?? randomUUID(),
        messageId: input.messageId,
        messageObj,
        consumed: false,
      });
      active.agent.steer(messageObj);
      return { accepted: true };
    },
    drainUnconsumedSteers(bindingKey: string): string[] {
      const pending = unconsumedSteersByKey.get(bindingKey);
      if (!pending || pending.length === 0) return [];
      unconsumedSteersByKey.delete(bindingKey);
      return pending;
    },
    isSteeringOpen(bindingKey: string): boolean {
      const active = activeRuns.get(bindingKey);
      return Boolean(active && active.steeringOpen && !active.signal.aborted && !shutdown.signal.aborted);
    },
    abort(bindingKey: string, reason = 'Turn cancelled by user'): boolean {
      const active = activeRuns.get(bindingKey);
      if (!active || active.cancelController.signal.aborted) return false;
      active.steeringOpen = false;
      active.cancelReason = reason;
      active.cancelController.abort(new DOMException(reason, 'AbortError'));
      active.agent.abort();
      return true;
    },
    getSessionId(bindingKey: string): string {
      return sessions.getSessionId(bindingKey);
    },
    getSessionFilePath(bindingKey: string): string | undefined {
      return sessions.getSessionFilePath(bindingKey);
    },
    hasSession(bindingKey: string): boolean {
      return persistentSessions.has(bindingKey);
    },
    sessionCount(): number {
      return persistentSessions.size;
    },
    stop: () => {
      shutdown.abort();
      pendingSidecarConfluence.clear();
      for (const key of [...persistentSessions.keys()]) {
        evictPersistentSession(key);
      }
      if (ownedShellTempDir) {
        try {
          fs.rmSync(ownedShellTempDir, { recursive: true, force: true });
        } catch {
          /* ignore cleanup errors */
        }
      }
    },
  };
}
