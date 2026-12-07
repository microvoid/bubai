import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveCliId } from './adapters/registry.js';
import {
  directRuntimeValues,
  validateDirectRuntime,
  type DirectRuntimeOptions,
} from './options.js';
import type { CliId } from './types.js';

export interface RuntimeFieldOption {
  value: string;
  label: string;
  description?: string;
}

export type AgentRuntimeFieldKey = 'model' | 'reasoningEffort' | 'serviceTier';

export interface AgentRuntimeFieldSchema {
  key: AgentRuntimeFieldKey;
  label: string;
  options: RuntimeFieldOption[];
  allowCustom?: boolean;
  nullable?: boolean;
}

export interface AgentRuntimeSchema {
  cliId: string;
  mutable: boolean;
  fields: AgentRuntimeFieldSchema[];
}

export interface AgentRuntimeConfig {
  model?: string;
  reasoningEffort?: string;
  serviceTier?: string;
}

export interface AgentRuntimePatch {
  model?: string | null;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
}

export const RUNTIME_CONFIG_CAPABILITY = 'runtime_config';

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

export function discoverLocalModelOptions(
  cliId: CliId,
  homeDir = os.homedir(),
): RuntimeFieldOption[] {
  if (cliId !== 'codex' && cliId !== 'codex-app') return [];
  try {
    const cacheFile = path.join(homeDir, '.codex', 'models_cache.json');
    if (!fs.existsSync(cacheFile)) return [];
    return parseCodexModelsCache(fs.readFileSync(cacheFile, 'utf8'));
  } catch {
    return [];
  }
}

function mergeRuntimeOptions(
  primary: readonly RuntimeFieldOption[],
  fallback: readonly RuntimeFieldOption[],
): RuntimeFieldOption[] {
  const seen = new Set<string>();
  const out: RuntimeFieldOption[] = [];
  for (const list of [primary, fallback]) {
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
  }
  return out;
}

export interface BuildAgentRuntimeSchemaOptions {
  mutable?: boolean;
  modelOptions?: readonly RuntimeFieldOption[];
  includeLocalCache?: boolean;
  homeDir?: string;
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
      (options.includeLocalCache ? discoverLocalModelOptions(cliId, options.homeDir) : []);
    const builtinOptions = BUILTIN_MODEL_OPTIONS[cliId] ?? [];
    fields.push({
      key: 'model',
      label: 'Model',
      options: mergeRuntimeOptions(dynamicOptions, builtinOptions),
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

  return {
    cliId,
    mutable: Boolean(options.mutable && fields.length > 0),
    fields,
  };
}

/**
 * Projects ONLY non-sensitive public runtime fields (`model`, `reasoningEffort`, `serviceTier`).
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
  return out;
}

export function sanitizeReportedRuntimeConfig(raw: unknown): AgentRuntimeConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const out: AgentRuntimeConfig = {};
  for (const key of ['model', 'reasoningEffort', 'serviceTier'] as const) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim() && !/[\u0000-\u001f\u007f]/.test(val)) {
      out[key] = val.trim();
    }
  }
  return out;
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

  const allowedKeys = new Set<AgentRuntimeFieldKey>(['model', 'reasoningEffort', 'serviceTier']);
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
  const allowedKeys = new Set(['model', 'reasoningEffort', 'serviceTier']);
  for (const key of Object.keys(patch)) {
    if (!allowedKeys.has(key)) {
      throw new Error(`Unsupported runtime patch field: ${key}`);
    }
  }

  const next: DirectRuntimeOptions = {};
  if (current?.env) next.env = { ...current.env };
  if (current?.capabilities) next.capabilities = { ...current.capabilities };

  for (const key of ['model', 'reasoningEffort', 'serviceTier'] as const) {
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

  validateDirectRuntime(cliId, next);
  return Object.keys(next).length > 0 ? next : undefined;
}
