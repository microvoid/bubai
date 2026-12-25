import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentRuntimeConfig,
  AgentRuntimeFieldKey,
  AgentRuntimeFieldSchema,
  AgentRuntimePatch,
  AgentRuntimeSchema,
  BotGatewayStaticServeDescriptor,
  BotStaticAppliedMount,
  BotStaticConfigAckPayload,
  BotStaticEndPayload,
  BotStaticHeadPayload,
  BotStaticRejectedMount,
  BotTurnStaticServeContext,
  RuntimeFieldOption,
  StaticServeAccessScope,
  StaticServeMode,
  StaticServeMountSpec,
  StaticServeSyncedConfig,
} from '@bubai/chat-client';
import { cliExecutable, resolveCliId } from './adapters/registry.js';
import {
  DELEGATE_VISIBILITIES,
  directRuntimeValues,
  isValidWorktreeBaseRef,
  RESPONSE_STYLES,
  validateDirectRuntime,
  WORKSPACE_MODES,
  type DelegateVisibility,
  type DirectRuntimeOptions,
  type ResponseStyle,
  type WorkspaceMode,
} from './options.js';
import type { CliId } from './types.js';

export type {
  AgentRuntimeConfig,
  AgentRuntimeFieldKey,
  AgentRuntimeFieldSchema,
  AgentRuntimePatch,
  AgentRuntimeSchema,
  BotGatewayStaticServeDescriptor,
  BotStaticAppliedMount,
  BotStaticConfigAckPayload,
  BotStaticEndPayload,
  BotStaticHeadPayload,
  BotStaticRejectedMount,
  BotTurnStaticServeContext,
  DelegateVisibility,
  ResponseStyle,
  RuntimeFieldOption,
  StaticServeAccessScope,
  StaticServeMode,
  StaticServeMountSpec,
  StaticServeSyncedConfig,
};

export { DELEGATE_VISIBILITIES, RESPONSE_STYLES };

export const DEFAULT_RESPONSE_STYLE: ResponseStyle = 'balanced';
export const DEFAULT_DELEGATE_VISIBILITY: DelegateVisibility = 'progress-only';
export const RUNTIME_CONFIG_CAPABILITY = 'runtime_config';
export {
  REMOTE_DELEGATE_CAPABILITY,
  STATIC_SERVE_CAPABILITY,
  THREAD_EXPORT_CAPABILITY,
} from '../../core/types.js';

const BUILTIN_MODEL_OPTIONS: Partial<Record<CliId, readonly RuntimeFieldOption[]>> = {
  codex: [
    { value: 'gpt-5.4', label: 'GPT-5.4' },
    { value: 'gpt-5.3-codex', label: 'GPT-5.3 Codex' },
    { value: 'gpt-5.2', label: 'GPT-5.2' },
    { value: 'gpt-5', label: 'GPT-5' },
  ],
  'codex-app': [
    { value: 'gpt-5.4', label: 'GPT-5.4' },
    { value: 'gpt-5.3-codex', label: 'GPT-5.3 Codex' },
    { value: 'gpt-5.2', label: 'GPT-5.2' },
    { value: 'gpt-5', label: 'GPT-5' },
  ],
  claude: [
    { value: 'opus', label: 'Claude Opus (Latest)' },
    { value: 'sonnet', label: 'Claude Sonnet (Latest)' },
    { value: 'haiku', label: 'Claude Haiku (Latest)' },
    { value: 'claude-opus-4-6', label: 'Claude Opus 4.6' },
    { value: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
    { value: 'claude-haiku-4-5', label: 'Claude Haiku 4.5' },
  ],
  antigravity: [
    { value: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
    { value: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
    { value: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5' },
  ],
  grok: [
    { value: 'grok-4', label: 'Grok 4' },
    { value: 'grok-3', label: 'Grok 3' },
    { value: 'grok-3-mini', label: 'Grok 3 Mini' },
  ],
};

const EFFORT_OPTION_META: Record<string, { label: string; description: string }> = {
  low: { label: 'Low', description: 'Fast responses' },
  medium: { label: 'Medium', description: 'Balanced default' },
  high: { label: 'High', description: 'Deep reasoning' },
  xhigh: { label: 'XHigh', description: 'Extended reasoning' },
  max: { label: 'Max', description: 'Maximum compute' },
  ultra: { label: 'Ultra', description: 'Extreme reasoning' },
};

const SERVICE_TIER_OPTION_META: Record<string, { label: string; description: string }> = {
  default: { label: 'Default', description: 'Standard tier' },
  priority: { label: 'Priority', description: 'Priority throughput' },
  ultrafast: { label: 'Ultrafast', description: 'Lowest latency' },
};

export function parseCodexModelsCache(raw: string): RuntimeFieldOption[] {
  try {
    const parsed = JSON.parse(raw) as { models?: unknown };
    if (!Array.isArray(parsed?.models)) return [];
    const seen = new Set<string>();
    const options: RuntimeFieldOption[] = [];
    for (const item of parsed.models) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (rec.visibility === 'hide') continue;
      const rawId =
        typeof rec.slug === 'string' && rec.slug.trim()
          ? rec.slug.trim()
          : typeof rec.id === 'string' && rec.id.trim()
            ? rec.id.trim()
            : '';
      if (!rawId || rawId.startsWith('-') || seen.has(rawId)) continue;
      seen.add(rawId);
      const displayName =
        typeof rec.display_name === 'string' && rec.display_name.trim()
          ? rec.display_name.trim()
          : rawId;
      const description =
        typeof rec.description === 'string' && rec.description.trim()
          ? rec.description.trim()
          : displayName !== rawId
            ? rawId
            : undefined;
      options.push({
        value: rawId,
        label: displayName,
        ...(description ? { description } : {}),
      });
    }
    return options;
  } catch {
    return [];
  }
}

export function parseTabSeparatedModels(raw: string): RuntimeFieldOption[] {
  const seen = new Set<string>();
  const options: RuntimeFieldOption[] = [];
  // Strip ANSI escape sequences and carriage-return spinner fragments if any exist.
  const cleaned = raw.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');
  for (const rawLine of cleaned.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    let id = '';
    let label = '';
    const tabIdx = rawLine.indexOf('\t');
    if (tabIdx !== -1) {
      id = rawLine.slice(0, tabIdx).trim();
      label = rawLine.slice(tabIdx + 1).trim();
    } else {
      const cols = rawLine.trim().split(/\s{2,}/);
      if (cols.length < 2) continue;
      id = (cols[0] ?? '').trim();
      label = cols.slice(1).join(' ').trim();
    }
    if (!id || id.startsWith('-') || /\s/.test(id) || seen.has(id)) continue;
    seen.add(id);
    const displayLabel = label || id;
    options.push({
      value: id,
      label: displayLabel,
      ...(displayLabel !== id ? { description: id } : {}),
    });
  }
  return options;
}

const ASYNC_MODEL_CACHE_TTL_MS = 10 * 60_000;
const asyncModelCache = new Map<
  string,
  {
    expiresAt: number;
    promise: Promise<RuntimeFieldOption[]>;
    resolved?: RuntimeFieldOption[];
  }
>();

function asyncCacheKey(cliId: CliId, executable?: string): string {
  return `${cliId}:${executable?.trim() || cliExecutable(cliId)}`;
}

export function clearDiscoveredModelCache(): void {
  asyncModelCache.clear();
}

export function getCachedDiscoveredModelOptions(
  cliId: CliId,
  executable?: string,
  opts?: { allowStale?: boolean },
): RuntimeFieldOption[] {
  const entry = asyncModelCache.get(asyncCacheKey(cliId, executable));
  if (!entry?.resolved?.length) return [];
  const allowStale = opts?.allowStale ?? true;
  if (!allowStale && entry.expiresAt <= Date.now()) return [];
  return entry.resolved;
}

export function isDiscoveredModelCacheStale(cliId: CliId, executable?: string): boolean {
  const entry = asyncModelCache.get(asyncCacheKey(cliId, executable));
  if (!entry?.resolved?.length) return true;
  return entry.expiresAt <= Date.now();
}

export function discoverLocalModelOptions(
  cliId: CliId,
  homeDir?: string,
  executable?: string,
): RuntimeFieldOption[] {
  if (cliId === 'codex' || cliId === 'codex-app') {
    try {
      const codexHome = homeDir
        ? path.join(homeDir, '.codex')
        : process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex');
      const cacheFile = path.join(codexHome, 'models_cache.json');
      if (!fs.existsSync(cacheFile)) return [];
      return parseCodexModelsCache(fs.readFileSync(cacheFile, 'utf8'));
    } catch {
      return [];
    }
  }
  if (cliId === 'antigravity') {
    return getCachedDiscoveredModelOptions(cliId, executable);
  }
  return [];
}

export interface DiscoverLocalModelOptionsAsyncParams {
  executable?: string;
  homeDir?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  forceRefresh?: boolean;
}

export async function discoverLocalModelOptionsAsync(
  cliId: CliId,
  params: DiscoverLocalModelOptionsAsyncParams = {},
): Promise<RuntimeFieldOption[]> {
  if (cliId === 'codex' || cliId === 'codex-app') {
    return discoverLocalModelOptions(cliId, params.homeDir, params.executable);
  }
  if (cliId !== 'antigravity') {
    return [];
  }

  const bin = params.executable?.trim() || cliExecutable(cliId);
  const key = asyncCacheKey(cliId, bin);
  const now = Date.now();
  const cached = asyncModelCache.get(key);
  if (!params.forceRefresh && cached && cached.expiresAt > now) {
    return cached.promise;
  }

  const timeoutMs = params.timeoutMs ?? 8_000;
  const previousResolved = cached?.resolved;
  const promise = new Promise<RuntimeFieldOption[]>((resolve) => {
    if (params.signal?.aborted) {
      resolve([]);
      return;
    }
    const child = execFile(
      bin,
      ['models'],
      {
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        ...(params.signal ? { signal: params.signal } : {}),
      },
      (err, stdout) => {
        if (err || !stdout) {
          resolve([]);
          return;
        }
        resolve(parseTabSeparatedModels(stdout));
      },
    );
    child.stdin?.end();
  }).then((options) => {
    const current = asyncModelCache.get(key);
    if (current?.promise === promise) {
      if (options.length > 0) {
        current.resolved = options;
        current.expiresAt = Date.now() + ASYNC_MODEL_CACHE_TTL_MS;
      } else if (current.resolved?.length) {
        current.expiresAt = 0;
      } else {
        asyncModelCache.delete(key);
      }
    }
    return options;
  });

  asyncModelCache.set(key, {
    expiresAt: now + ASYNC_MODEL_CACHE_TTL_MS,
    promise,
    ...(previousResolved?.length ? { resolved: previousResolved } : {}),
  });
  return promise;
}

function normalizeRuntimeOptions(list: readonly RuntimeFieldOption[]): RuntimeFieldOption[] {
  const seen = new Set<string>();
  const out: RuntimeFieldOption[] = [];
  for (const item of list) {
    const value = item.value.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push({
      value,
      label: item.label.trim() || value,
      ...(item.description?.trim() ? { description: item.description.trim() } : {}),
    });
  }
  return out;
}

export interface BuildAgentRuntimeSchemaOptions {
  mutable?: boolean;
  modelOptions?: readonly RuntimeFieldOption[];
  includeLocalCache?: boolean;
  homeDir?: string;
  executable?: string;
  isGitRepo?: boolean;
}

export function buildAgentRuntimeSchema(
  rawCliId: string,
  options: BuildAgentRuntimeSchemaOptions = {},
): AgentRuntimeSchema {
  const cliId = resolveCliId(rawCliId);
  if (!cliId) {
    return { cliId: rawCliId, mutable: false, fields: [] };
  }

  const efforts = directRuntimeValues(cliId, 'reasoningEffort');
  const serviceTiers = directRuntimeValues(cliId, 'serviceTier');
  const supportsModelOverride = efforts.length > 0;
  const fields: AgentRuntimeFieldSchema[] = [];

  if (supportsModelOverride) {
    const dynamicOptions =
      options.modelOptions ??
      (options.includeLocalCache
        ? discoverLocalModelOptions(cliId, options.homeDir, options.executable)
        : []);
    const builtinOptions = BUILTIN_MODEL_OPTIONS[cliId] ?? [];
    const effectiveOptions =
      dynamicOptions.length > 0
        ? normalizeRuntimeOptions(dynamicOptions)
        : normalizeRuntimeOptions(builtinOptions);
    fields.push({
      key: 'model',
      label: 'Model',
      options: effectiveOptions,
      allowCustom: true,
      nullable: true,
    });
  }

  if (efforts.length > 0) {
    fields.push({
      key: 'reasoningEffort',
      label: 'Reasoning effort',
      options: efforts.map((effort) => ({
        value: effort,
        label: EFFORT_OPTION_META[effort]?.label ?? effort,
        ...(EFFORT_OPTION_META[effort]?.description
          ? { description: EFFORT_OPTION_META[effort]!.description }
          : {}),
      })),
      nullable: true,
    });
  }

  if (serviceTiers.length > 0) {
    fields.push({
      key: 'serviceTier',
      label: 'Service tier',
      options: serviceTiers.map((tier) => ({
        value: tier,
        label: SERVICE_TIER_OPTION_META[tier]?.label ?? tier,
        ...(SERVICE_TIER_OPTION_META[tier]?.description
          ? { description: SERVICE_TIER_OPTION_META[tier]!.description }
          : {}),
      })),
      nullable: true,
    });
  }

  if (options.isGitRepo === true) {
    fields.push({
      key: 'workspaceMode',
      label: 'Workspace mode',
      options: [
        {
          value: 'local',
          label: 'Local working directory',
          description: 'Edit directly in the configured folder',
        },
        {
          value: 'worktree',
          label: 'Worktree (isolated)',
          description: 'Isolate each thread/session in its own git worktree',
        },
        {
          value: 'worktree-auto',
          label: 'Worktree Auto',
          description: 'Use local when clean & idle; switch to worktree on dirty tree or concurrent edits',
        },
      ],
      nullable: false,
    });
    fields.push({
      key: 'worktreeBase',
      label: 'Worktree base',
      options: [
        {
          value: 'HEAD',
          label: 'Local HEAD',
          description: 'Branch from current local commit',
        },
        {
          value: 'origin/main',
          label: 'origin/main',
          description: 'Branch from remote main baseline',
        },
      ],
      allowCustom: true,
      nullable: false,
    });
  }

  fields.push({
    key: 'responseStyle',
    label: 'Response style',
    options: [
      {
        value: 'balanced',
        label: 'Balanced (default)',
        description: 'Clear and structured without unnecessary verbosity',
      },
      {
        value: 'concise',
        label: 'Concise',
        description: 'Conclusion-first in 5–8 lines; expand on demand or for major decisions',
      },
      {
        value: 'detailed',
        label: 'Detailed',
        description: 'Thorough explanation with reasoning, trade-offs, and evidence',
      },
    ],
    nullable: false,
  });

  fields.push({
    key: 'delegateVisibility',
    label: 'Delegate visibility',
    options: [
      {
        value: 'progress-only',
        label: 'Progress card only (default)',
        description: 'Bubble child progress to parent card without posting child messages to chat',
      },
      {
        value: 'thread',
        label: 'Mirror to thread',
        description: 'Post live child progress cards and results into the thread',
      },
    ],
    nullable: false,
  });

  return {
    cliId,
    mutable: Boolean(options.mutable && fields.length > 0),
    fields,
  };
}

/**
 * Projects ONLY non-sensitive public runtime fields
 * (`model`, `reasoningEffort`, `serviceTier`, `workspaceMode`, `worktreeBase`, `responseStyle`, `delegateVisibility`).
 * Never includes `runtime.env` or `runtime.capabilities`.
 */
export function projectPublicAgentRuntime(
  runtime?: DirectRuntimeOptions | null,
): AgentRuntimeConfig {
  if (!runtime || typeof runtime !== 'object') return {};
  const out: AgentRuntimeConfig = {};
  if (typeof runtime.model === 'string' && runtime.model.trim()) {
    out.model = runtime.model.trim();
  }
  if (typeof runtime.reasoningEffort === 'string' && runtime.reasoningEffort.trim()) {
    out.reasoningEffort = runtime.reasoningEffort.trim();
  }
  if (typeof runtime.serviceTier === 'string' && runtime.serviceTier.trim()) {
    out.serviceTier = runtime.serviceTier.trim();
  }
  if (
    typeof runtime.workspaceMode === 'string' &&
    WORKSPACE_MODES.includes(runtime.workspaceMode.trim() as WorkspaceMode)
  ) {
    out.workspaceMode = runtime.workspaceMode.trim() as WorkspaceMode;
  }
  if (typeof runtime.worktreeBase === 'string' && isValidWorktreeBaseRef(runtime.worktreeBase)) {
    out.worktreeBase = runtime.worktreeBase.trim();
  }
  if (
    typeof runtime.responseStyle === 'string' &&
    RESPONSE_STYLES.includes(runtime.responseStyle.trim() as ResponseStyle)
  ) {
    out.responseStyle = runtime.responseStyle.trim() as ResponseStyle;
  }
  if (
    typeof runtime.delegateVisibility === 'string' &&
    DELEGATE_VISIBILITIES.includes(runtime.delegateVisibility.trim() as DelegateVisibility)
  ) {
    out.delegateVisibility = runtime.delegateVisibility.trim() as DelegateVisibility;
  }
  return out;
}

export function normalizeAgentRuntime(raw: unknown): AgentRuntimeConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const out: AgentRuntimeConfig = {};
  for (const key of ['model', 'reasoningEffort', 'serviceTier'] as const) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim() && !/[\u0000-\u001f\u007f]/.test(val)) {
      out[key] = val.trim();
    }
  }
  if (
    typeof rec.workspaceMode === 'string' &&
    WORKSPACE_MODES.includes(rec.workspaceMode.trim() as WorkspaceMode)
  ) {
    out.workspaceMode = rec.workspaceMode.trim() as WorkspaceMode;
  }
  if (typeof rec.worktreeBase === 'string' && isValidWorktreeBaseRef(rec.worktreeBase)) {
    out.worktreeBase = rec.worktreeBase.trim();
  }
  if (
    typeof rec.responseStyle === 'string' &&
    RESPONSE_STYLES.includes(rec.responseStyle.trim() as ResponseStyle)
  ) {
    out.responseStyle = rec.responseStyle.trim() as ResponseStyle;
  }
  if (
    typeof rec.delegateVisibility === 'string' &&
    DELEGATE_VISIBILITIES.includes(rec.delegateVisibility.trim() as DelegateVisibility)
  ) {
    out.delegateVisibility = rec.delegateVisibility.trim() as DelegateVisibility;
  }
  return out;
}

export function sanitizeReportedRuntimeConfig(raw: unknown): AgentRuntimeConfig | undefined {
  return normalizeAgentRuntime(raw);
}

export function sanitizeReportedRuntimeSchema(
  raw: unknown,
  fallbackCliId?: string,
): AgentRuntimeSchema | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const cliId =
    typeof rec.cliId === 'string' && rec.cliId.trim()
      ? rec.cliId.trim()
      : fallbackCliId || 'agent';
  if (!Array.isArray(rec.fields)) return undefined;

  const allowedKeys = new Set<AgentRuntimeFieldKey>([
    'model',
    'reasoningEffort',
    'serviceTier',
    'workspaceMode',
    'worktreeBase',
    'responseStyle',
    'delegateVisibility',
  ]);
  const seenKeys = new Set<AgentRuntimeFieldKey>();
  const fields: AgentRuntimeFieldSchema[] = [];

  for (const item of rec.fields) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const f = item as Record<string, unknown>;
    const key = f.key as AgentRuntimeFieldKey;
    if (!allowedKeys.has(key) || seenKeys.has(key)) continue;
    seenKeys.add(key);
    const label = typeof f.label === 'string' && f.label.trim() ? f.label.trim() : key;
    const rawOptions = Array.isArray(f.options) ? f.options : [];
    const options: RuntimeFieldOption[] = [];
    const seenValues = new Set<string>();
    for (const opt of rawOptions) {
      if (!opt || typeof opt !== 'object' || Array.isArray(opt)) continue;
      const o = opt as Record<string, unknown>;
      const value = typeof o.value === 'string' ? o.value.trim() : '';
      if (!value || seenValues.has(value)) continue;
      seenValues.add(value);
      const optLabel = typeof o.label === 'string' && o.label.trim() ? o.label.trim() : value;
      const description =
        typeof o.description === 'string' && o.description.trim()
          ? o.description.trim()
          : undefined;
      options.push({ value, label: optLabel, ...(description ? { description } : {}) });
    }
    fields.push({
      key,
      label,
      options,
      ...(typeof f.allowCustom === 'boolean' ? { allowCustom: f.allowCustom } : {}),
      ...(typeof f.nullable === 'boolean' ? { nullable: f.nullable } : {}),
    });
  }

  return {
    cliId,
    mutable: Boolean(rec.mutable && fields.length > 0),
    fields,
  };
}

/**
 * Merges a partial runtime patch into an existing `DirectRuntimeOptions`, preserving
 * `runtime.env` and `runtime.capabilities`, and validates against `cliId` rules.
 * `null` or `""` clears a field back to CLI default; `undefined` leaves it unchanged.
 */
export function applyAgentRuntimePatch(
  rawCliId: string,
  current: DirectRuntimeOptions | undefined,
  patch: AgentRuntimePatch,
): DirectRuntimeOptions | undefined {
  const cliId = resolveCliId(rawCliId);
  if (!cliId) {
    throw new Error(`CLI "${rawCliId}" does not support runtime configuration`);
  }
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('Expected runtime patch object');
  }
  const allowedKeys = new Set([
    'model',
    'reasoningEffort',
    'serviceTier',
    'workspaceMode',
    'worktreeBase',
    'responseStyle',
    'delegateVisibility',
  ]);
  for (const key of Object.keys(patch)) {
    if (!allowedKeys.has(key)) {
      throw new Error(`Unsupported runtime patch field: ${key}`);
    }
  }

  const next: DirectRuntimeOptions = {};
  if (current?.env) next.env = { ...current.env };
  if (current?.capabilities) next.capabilities = { ...current.capabilities };

  for (const key of ['model', 'reasoningEffort', 'serviceTier', 'worktreeBase'] as const) {
    const incoming = patch[key];
    if (incoming === undefined) {
      if (current?.[key] !== undefined) next[key] = current[key];
      continue;
    }
    if (incoming === null || (typeof incoming === 'string' && incoming.trim() === '')) {
      continue;
    }
    if (typeof incoming !== 'string') {
      throw new Error(`Invalid runtime.${key}: expected string or null`);
    }
    next[key] = incoming.trim();
  }

  if (patch.workspaceMode === undefined) {
    if (current?.workspaceMode !== undefined) next.workspaceMode = current.workspaceMode;
  } else if (
    patch.workspaceMode === null ||
    (typeof patch.workspaceMode === 'string' && (patch.workspaceMode as string).trim() === '')
  ) {
    // cleared back to default
  } else if (typeof patch.workspaceMode !== 'string') {
    throw new Error('Invalid runtime.workspaceMode: expected string or null');
  } else {
    next.workspaceMode = patch.workspaceMode.trim() as WorkspaceMode;
  }

  if (patch.responseStyle === undefined) {
    if (current?.responseStyle !== undefined) next.responseStyle = current.responseStyle;
  } else if (
    patch.responseStyle === null ||
    (typeof patch.responseStyle === 'string' && (patch.responseStyle as string).trim() === '')
  ) {
    // cleared back to default (balanced)
  } else if (typeof patch.responseStyle !== 'string') {
    throw new Error('Invalid runtime.responseStyle: expected string or null');
  } else {
    next.responseStyle = patch.responseStyle.trim() as ResponseStyle;
  }

  if (patch.delegateVisibility === undefined) {
    if (current?.delegateVisibility !== undefined) next.delegateVisibility = current.delegateVisibility;
  } else if (
    patch.delegateVisibility === null ||
    (typeof patch.delegateVisibility === 'string' && (patch.delegateVisibility as string).trim() === '')
  ) {
    // cleared back to default (progress-only)
  } else if (typeof patch.delegateVisibility !== 'string') {
    throw new Error('Invalid runtime.delegateVisibility: expected string or null');
  } else {
    next.delegateVisibility = patch.delegateVisibility.trim() as DelegateVisibility;
  }

  validateDirectRuntime(cliId, next);
  return Object.keys(next).length > 0 ? next : undefined;
}
