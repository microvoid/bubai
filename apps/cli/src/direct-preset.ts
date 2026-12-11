import fs from 'node:fs';
import path from 'node:path';
import { resolveCliId, supportedCliIds } from '@bubx/bot-adapters/runtimes/cli';
import {
  DELEGATE_VISIBILITIES,
  directRuntimeValues,
  isDirectEnvKey,
  isValidWorktreeBaseRef,
  RESPONSE_STYLES,
  validateDirectRuntime,
  WORKSPACE_MODES,
  type BrowserCapabilityMode,
  type DelegateVisibility,
  type DirectFallbackRuntime,
  type DirectRuntimeOptions,
  type ResponseStyle,
  type WorkspaceMode,
} from '@bubx/bot-adapters/runtimes/cli';
import type { DirectCliAgentConfig } from './config';

type Flags = Record<string, string | boolean>;
type JsonObject = Record<string, unknown>;
type AgentSettings = NonNullable<DirectCliAgentConfig['agent']>;
interface Preset {
  name: string;
  cli: string;
  permission?: string;
  runtime: DirectRuntimeOptions;
  agent: AgentSettings;
}

const builtins = {
  'codex-review': {
    name: 'codex-review',
    cli: 'codex',
    permission: 'read-only',
    runtime: {},
    agent: {
      systemPrompt: 'Review the requested changes. Report actionable issues with file references.',
    },
  },
  'codex-dev': {
    name: 'codex-dev',
    cli: 'codex',
    permission: 'workspace-write',
    runtime: {},
    agent: {
      systemPrompt: 'Implement the requested changes in the workspace and verify the result.',
    },
  },
} satisfies Record<string, Preset>;

function object(value: unknown, field: string): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`Expected an object for ${field}`);
  return value as JsonObject;
}

function optionalText(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.includes('\0'))
    throw new Error(`Expected text for ${field}`);
  return value.trim();
}

function fieldLabel(key: string): string {
  return /^[a-zA-Z_][a-zA-Z0-9_.-]{0,100}$/.test(key) ? key : '[unrecognized key]';
}

function warnUnknown(input: JsonObject, known: string[], prefix: string, warnings: string[]) {
  for (const key of Object.keys(input)) {
    if (!known.includes(key))
      warnings.push(`Skipped unsupported preset field ${prefix}${fieldLabel(key)}`);
  }
}

function readAgent(input: JsonObject, warnings: string[]): AgentSettings {
  warnUnknown(input, ['systemPrompt', 'description', 'skills'], 'agent.', warnings);
  const skills = input.skills;
  if (
    skills !== undefined &&
    (!Array.isArray(skills) ||
      !skills.every(
        (skill) => typeof skill === 'string' && /^[\p{L}\p{N}][\p{L}\p{N}._:-]*$/u.test(skill),
      ))
  )
    throw new Error('Expected agent.skills to contain skill names');
  const systemPrompt = optionalText(input.systemPrompt, 'agent.systemPrompt');
  const description = optionalText(input.description, 'agent.description');
  if (description && description.length > 280)
    throw new Error('Agent description is limited to 280 characters');
  return {
    ...(systemPrompt && { systemPrompt }),
    ...(description && { description }),
    ...(Array.isArray(skills) && skills.length ? { skills: [...new Set<string>(skills)] } : {}),
  };
}

function portableEnvValue(key: string, value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (key === 'TZ') {
    if (value.length > 64 || !/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(value)) return false;
    try {
      new Intl.DateTimeFormat('en', { timeZone: value });
      return true;
    } catch {
      return false;
    }
  }
  return /^(?:C|POSIX|[a-z]{2,3}(?:_[A-Z]{2})?)(?:\.(?:[Uu][Tt][Ff]-?8|US-ASCII|ISO-8859-(?:[1-9]|1[0-6])))?$/.test(
    value,
  );
}

function readRuntime(input: JsonObject, warnings: string[]): DirectRuntimeOptions {
  warnUnknown(
    input,
    [
      'model',
      'reasoningEffort',
      'serviceTier',
      'workspaceMode',
      'worktreeBase',
      'responseStyle',
      'delegateVisibility',
      'env',
      'capabilities',
      'fallbackRuntime',
    ],
    'runtime.',
    warnings,
  );
  const env: Record<string, string> = {};
  if (input.env !== undefined) {
    for (const [key, value] of Object.entries(object(input.env, 'runtime.env'))) {
      if (!isDirectEnvKey(key) || !portableEnvValue(key, value)) {
        warnings.push(`Skipped unsupported environment variable ${fieldLabel(key)}`);
      } else {
        env[key] = value;
      }
    }
  }
  let capabilities: DirectRuntimeOptions['capabilities'];
  if (input.capabilities !== undefined) {
    const rawCaps = object(input.capabilities, 'runtime.capabilities');
    warnUnknown(rawCaps, ['browser'], 'runtime.capabilities.', warnings);
    const browser = optionalText(rawCaps.browser, 'runtime.capabilities.browser');
    if (browser !== undefined) {
      if (!['off', 'ask', 'auto-origin'].includes(browser)) {
        throw new Error('Expected runtime.capabilities.browser: off, ask, auto-origin');
      }
      capabilities = { browser: browser as BrowserCapabilityMode };
    }
  }
  const workspaceModeRaw = optionalText(input.workspaceMode, 'runtime.workspaceMode');
  if (workspaceModeRaw !== undefined && !WORKSPACE_MODES.includes(workspaceModeRaw as WorkspaceMode)) {
    throw new Error(`Expected runtime.workspaceMode: ${WORKSPACE_MODES.join(', ')}`);
  }
  const worktreeBase = optionalText(input.worktreeBase, 'runtime.worktreeBase');
  if (worktreeBase !== undefined && !isValidWorktreeBaseRef(worktreeBase)) {
    throw new Error('Invalid Direct runtime.worktreeBase');
  }
  const responseStyleRaw = optionalText(input.responseStyle, 'runtime.responseStyle');
  if (responseStyleRaw !== undefined && !RESPONSE_STYLES.includes(responseStyleRaw as ResponseStyle)) {
    throw new Error(`Expected runtime.responseStyle: ${RESPONSE_STYLES.join(', ')}`);
  }
  const delegateVisibilityRaw = optionalText(input.delegateVisibility, 'runtime.delegateVisibility');
  if (
    delegateVisibilityRaw !== undefined &&
    !DELEGATE_VISIBILITIES.includes(delegateVisibilityRaw as DelegateVisibility)
  ) {
    throw new Error(`Expected runtime.delegateVisibility: ${DELEGATE_VISIBILITIES.join(', ')}`);
  }
  let fallbackRuntime: DirectFallbackRuntime | undefined;
  if (input.fallbackRuntime !== undefined) {
    const rawFb = object(input.fallbackRuntime, 'runtime.fallbackRuntime');
    warnUnknown(
      rawFb,
      ['cliId', 'model', 'reasoningEffort', 'serviceTier', 'executable'],
      'runtime.fallbackRuntime.',
      warnings,
    );
    const fbCliRaw = optionalText(rawFb.cliId, 'runtime.fallbackRuntime.cliId');
    const fbCliId = fbCliRaw ? resolveCliId(fbCliRaw) : undefined;
    if (!fbCliId) {
      throw new Error(`Invalid runtime.fallbackRuntime.cliId: expected ${supportedCliIds.join(', ')}`);
    }
    const fbModel = optionalText(rawFb.model, 'runtime.fallbackRuntime.model');
    const fbEffort = optionalText(rawFb.reasoningEffort, 'runtime.fallbackRuntime.reasoningEffort');
    const fbTier = optionalText(rawFb.serviceTier, 'runtime.fallbackRuntime.serviceTier');
    const fbExe = optionalText(rawFb.executable, 'runtime.fallbackRuntime.executable');
    fallbackRuntime = {
      cliId: fbCliId,
      ...(fbModel ? { model: fbModel } : {}),
      ...(fbEffort ? { reasoningEffort: fbEffort } : {}),
      ...(fbTier ? { serviceTier: fbTier } : {}),
      ...(fbExe ? { executable: fbExe } : {}),
    };
  }
  return {
    model: optionalText(input.model, 'runtime.model'),
    reasoningEffort: optionalText(input.reasoningEffort, 'runtime.reasoningEffort'),
    serviceTier: optionalText(input.serviceTier, 'runtime.serviceTier'),
    ...(workspaceModeRaw !== undefined ? { workspaceMode: workspaceModeRaw as WorkspaceMode } : {}),
    ...(worktreeBase !== undefined ? { worktreeBase } : {}),
    ...(responseStyleRaw !== undefined ? { responseStyle: responseStyleRaw as ResponseStyle } : {}),
    ...(delegateVisibilityRaw !== undefined
      ? { delegateVisibility: delegateVisibilityRaw as DelegateVisibility }
      : {}),
    ...(Object.keys(env).length && { env }),
    ...(capabilities && { capabilities }),
    ...(fallbackRuntime && { fallbackRuntime }),
  };
}

function loadPreset(source: string, warnings: string[]): Preset {
  if (Object.hasOwn(builtins, source)) return builtins[source as keyof typeof builtins];
  if (!fs.existsSync(source))
    throw new Error('Unknown preset. Use codex-review, codex-dev, or a local preset JSON file.');
  if (!fs.statSync(source).isFile()) throw new Error('Expected a local preset JSON file');
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(source, 'utf8'));
  } catch {
    throw new Error('Cannot read preset JSON');
  }
  const value = object(parsed, 'preset');
  if (value.botmuxPreset === 1 && value.schemaVersion === undefined) {
    warnUnknown(
      value,
      ['botmuxPreset', 'cliId', 'model', 'teamRole', 'capability', 'sourceName', 'guide'],
      '',
      warnings,
    );
    const cli = optionalText(value.cliId, 'cliId');
    if (!cli) throw new Error('Botmux preset needs cliId');
    return {
      name:
        optionalText(value.sourceName, 'sourceName') ||
        path.basename(source).replace(/(?:\.botmux-preset)?\.json$/i, '') ||
        cli,
      cli,
      runtime: readRuntime({ model: value.model }, warnings),
      agent: readAgent({ systemPrompt: value.teamRole, description: value.capability }, warnings),
    };
  }
  if (value.schemaVersion !== 2 || value.botmuxPreset !== undefined)
    throw new Error('Unsupported preset version. Expected botmuxPreset: 1 or schemaVersion: 2.');
  warnUnknown(
    value,
    ['schemaVersion', 'name', 'cli', 'runtime', 'workspace', 'agent'],
    '',
    warnings,
  );
  const cli = optionalText(value.cli, 'cli');
  const name = optionalText(value.name, 'name');
  if (!cli || !name) throw new Error('Direct preset v2 requires cli and name');
  const workspace = value.workspace === undefined ? {} : object(value.workspace, 'workspace');
  warnUnknown(workspace, ['permission', 'worktree', 'mode', 'base', 'worktreeBase'], 'workspace.', warnings);
  if (workspace.worktree !== undefined && typeof workspace.worktree !== 'boolean')
    throw new Error('Expected workspace.worktree boolean');
  const workspaceModeRaw = optionalText(workspace.mode, 'workspace.mode');
  if (workspaceModeRaw !== undefined && !WORKSPACE_MODES.includes(workspaceModeRaw as WorkspaceMode)) {
    throw new Error(`Expected workspace.mode: ${WORKSPACE_MODES.join(', ')}`);
  }
  const workspaceMode: WorkspaceMode | undefined =
    (workspaceModeRaw as WorkspaceMode | undefined) ??
    (workspace.worktree === true ? 'worktree' : workspace.worktree === false ? 'local' : undefined);
  const workspaceBase = optionalText(workspace.base, 'workspace.base');
  const workspaceWorktreeBase = optionalText(workspace.worktreeBase, 'workspace.worktreeBase');
  const worktreeBase = workspaceWorktreeBase ?? workspaceBase;
  if (worktreeBase !== undefined && !isValidWorktreeBaseRef(worktreeBase)) {
    throw new Error('Invalid workspace.worktreeBase');
  }
  const parsedRuntime = readRuntime(
    value.runtime === undefined ? {} : object(value.runtime, 'runtime'),
    warnings,
  );
  return {
    name,
    cli,
    permission: optionalText(workspace.permission, 'workspace.permission'),
    runtime: {
      ...parsedRuntime,
      ...(workspaceMode !== undefined ? { workspaceMode } : {}),
      ...(worktreeBase !== undefined ? { worktreeBase } : {}),
    },
    agent: readAgent(value.agent === undefined ? {} : object(value.agent, 'agent'), warnings),
  };
}

export function runtimeOverrides(flags: Flags): DirectRuntimeOptions {
  const runtime: DirectRuntimeOptions = {};
  for (const [flag, key] of [
    ['model', 'model'],
    ['reasoning-effort', 'reasoningEffort'],
    ['service-tier', 'serviceTier'],
  ] as const) {
    if (flags[flag] !== undefined) runtime[key] = optionalText(flags[flag], '--' + flag);
  }
  const rawWorkspace = flags.workspace !== undefined ? flags.workspace : flags['workspace-mode'];
  if (rawWorkspace !== undefined) {
    const flagName = flags.workspace !== undefined ? '--workspace' : '--workspace-mode';
    const mode = optionalText(rawWorkspace, flagName);
    if (!mode || !WORKSPACE_MODES.includes(mode as WorkspaceMode)) {
      throw new Error(`Expected ${flagName} ${WORKSPACE_MODES.join('|')}`);
    }
    runtime.workspaceMode = mode as WorkspaceMode;
  }
  if (flags['worktree-base'] !== undefined) {
    const base = optionalText(flags['worktree-base'], '--worktree-base');
    if (!base || !isValidWorktreeBaseRef(base)) {
      throw new Error('Invalid --worktree-base git ref');
    }
    runtime.worktreeBase = base;
  }
  if (flags['response-style'] !== undefined) {
    const style = optionalText(flags['response-style'], '--response-style');
    if (!style || !RESPONSE_STYLES.includes(style as ResponseStyle)) {
      throw new Error(`Expected --response-style ${RESPONSE_STYLES.join('|')}`);
    }
    runtime.responseStyle = style as ResponseStyle;
  }
  if (flags['delegate-visibility'] !== undefined) {
    const vis = optionalText(flags['delegate-visibility'], '--delegate-visibility');
    if (!vis || !DELEGATE_VISIBILITIES.includes(vis as DelegateVisibility)) {
      throw new Error(`Expected --delegate-visibility ${DELEGATE_VISIBILITIES.join('|')}`);
    }
    runtime.delegateVisibility = vis as DelegateVisibility;
  }
  if (flags.browser !== undefined) {
    const browser = optionalText(flags.browser, '--browser');
    if (!browser || !['off', 'ask', 'auto-origin'].includes(browser)) {
      throw new Error('Expected --browser off|ask|auto-origin');
    }
    runtime.capabilities = { browser: browser as BrowserCapabilityMode };
  }
  if (flags['fallback-cli'] !== undefined) {
    const rawFbCli = optionalText(flags['fallback-cli'], '--fallback-cli');
    const fbCliId = rawFbCli ? resolveCliId(rawFbCli) : undefined;
    if (!fbCliId) {
      throw new Error(`Expected --fallback-cli (${supportedCliIds.join(', ')})`);
    }
    const fbModel =
      flags['fallback-model'] !== undefined
        ? optionalText(flags['fallback-model'], '--fallback-model')
        : undefined;
    const fbEffort =
      flags['fallback-reasoning-effort'] !== undefined
        ? optionalText(flags['fallback-reasoning-effort'], '--fallback-reasoning-effort')
        : undefined;
    const fbTier =
      flags['fallback-service-tier'] !== undefined
        ? optionalText(flags['fallback-service-tier'], '--fallback-service-tier')
        : undefined;
    runtime.fallbackRuntime = {
      cliId: fbCliId,
      ...(fbModel ? { model: fbModel } : {}),
      ...(fbEffort ? { reasoningEffort: fbEffort } : {}),
      ...(fbTier ? { serviceTier: fbTier } : {}),
    };
  }
  return runtime;
}

export function resolveDirectPreset(
  flags: Flags,
  warnings: string[],
): Pick<DirectCliAgentConfig, 'cliId' | 'name' | 'permissionMode' | 'runtime' | 'agent'> {
  const source = optionalText(flags.preset, '--preset');
  if (!source) throw new Error('Expected --preset name or path');
  const preset = loadPreset(source, warnings);
  const requestedCli = optionalText(flags.cli, '--cli') ?? preset.cli;
  const mapped =
    requestedCli === 'claude-code'
      ? 'claude'
      : requestedCli === 'codex-app'
        ? 'codex'
        : requestedCli;
  const presetClis = ['codex', 'claude', 'grok'] as const;
  const cli = presetClis.find((id) => id === mapped);
  if (!cli) {
    if (['agy', 'antigravity'].includes(mapped.toLowerCase()))
      throw new Error('AGY presets are unsupported. Use bub agent add --cli antigravity for a local Direct agent.');
    throw new Error(`Unsupported Direct preset CLI. Choose ${presetClis.join(', ')}.`);
  }
  if (cli === 'codex' && (requestedCli === 'codex-app' || preset.cli === 'codex-app'))
    warnings.push(
      'Mapped codex-app to codex exec. Botmux app-server sessions and controls are unavailable.',
    );
  const permission =
    optionalText(flags.permission, '--permission') ?? preset.permission ?? 'read-only';
  if (permission !== 'workspace-write' && permission !== 'read-only')
    throw new Error('Direct presets support read-only or workspace-write permission');
  const overrides = runtimeOverrides(flags);
  const runtime = { ...preset.runtime, ...overrides };
  for (const field of ['serviceTier', 'reasoningEffort'] as const) {
    const value = runtime[field];
    if (!value || overrides[field] !== undefined || directRuntimeValues(cli, field).includes(value))
      continue;
    if (!supportedCliIds.some((id) => directRuntimeValues(id, field).includes(value)))
      throw new Error(`Invalid preset runtime.${field}`);
    warnings.push(`Not applied: runtime.${field} is unsupported for Direct ${cli}.`);
    delete runtime[field];
  }
  validateDirectRuntime(cli, runtime);
  if (preset.agent.skills?.length)
    warnings.push(
      'Skills are requested by name for this CLI. Local installation and availability determine which can be used.',
    );
  const name = optionalText(flags.name, '--name') ?? preset.name;
  if (/[\u0000-\u001f\u007f]/.test(name)) throw new Error('Invalid Direct agent name');
  return {
    name,
    cliId: cli,
    permissionMode: permission,
    ...(Object.values(runtime).some((v) => v !== undefined) && { runtime }),
    ...(Object.keys(preset.agent).length && { agent: preset.agent }),
  };
}

export function effectiveDirectSettings(agent: DirectCliAgentConfig) {
  return {
    externalId: agent.externalId,
    name: agent.name,
    cli: agent.cliId,
    mode:
      agent.cliId === 'codex'
        ? 'codex exec'
        : agent.cliId === 'claude'
          ? 'claude -p'
          : agent.cliId === 'grok' ? 'grok -p' : agent.cliId,
    runtime: {
      model: agent.runtime?.model ?? 'CLI default',
      reasoningEffort: agent.runtime?.reasoningEffort ?? 'CLI default',
      serviceTier:
        agent.cliId === 'codex' || agent.cliId === 'codex-app'
          ? (agent.runtime?.serviceTier ?? 'CLI default')
          : 'unavailable',
      workspaceMode: agent.runtime?.workspaceMode ?? 'local',
      worktreeBase: agent.runtime?.worktreeBase ?? 'HEAD',
      responseStyle: agent.runtime?.responseStyle ?? 'balanced',
      delegateVisibility: agent.runtime?.delegateVisibility ?? 'progress-only',
      browser:
        agent.runtime?.capabilities?.browser ??
        (agent.permissionMode === 'full-access'
          ? 'auto-origin (default)'
          : agent.permissionMode === 'workspace-write'
            ? 'ask (default)'
            : 'off (default)'),
      envKeys: Object.keys(agent.runtime?.env ?? {}),
      ...(agent.runtime?.fallbackRuntime ? { fallbackRuntime: agent.runtime.fallbackRuntime } : {}),
    },
    cwd: agent.workingDir,
    permission: agent.permissionMode,
    turnMode: agent.turnMode ?? 'parallel',
    ...(agent.concurrency !== undefined ? { concurrency: agent.concurrency } : {}),
    skills: agent.agent?.skills ?? [],
  };
}
