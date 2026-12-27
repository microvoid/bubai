import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PiPermissionMode } from './config.js';
import { physicalPath } from './local-process.js';

export const STRIPPED_SECRET_ENV_KEYS = new Set([
  'BUBAI_TOKEN',
  'BUBAI_BOT_TOKEN',
  'BOTMUX_TOKEN',
  'BUBAI_LLM_API_KEY',
  'BUBAI_OFFICIAL_LLM_API_KEY',
  'BUBAI_POST_TOKEN',
  'BETTER_AUTH_SECRET',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'DEEPSEEK_API_KEY',
  'S3_SECRET_ACCESS_KEY',
  'S3_CDN_SIGN_KEY',
  'BUBAI_VAULT_MASTER_KEY',
]);

const KEYCHAIN_SUBCOMMANDS = [
  'find-generic',
  'find-internet',
  'add-generic',
  'add-internet',
  'delete-generic',
  'delete-internet',
  'dump-keychain',
  'unlock-keychain',
  'create-keychain',
  'list-keychains',
  'show-keychain-info',
  'default-keychain',
  'login-keychain',
];

const KEYCHAIN_CMD_RE = new RegExp(
  `\\bsecurity\\s+(?:${KEYCHAIN_SUBCOMMANDS.join('|')})(?:-[a-z]+)?\\b`,
  'i',
);

const KEYCHAIN_LIB_RE = new RegExp(
  `\\b(?:${['key' + 'ring', 'key' + 'tar', 'secret-tool', 'kwallet-query'].join('|')})\\b`,
  'i',
);

const HIGH_RISK_SHELL_RULES: ReadonlyArray<{ reason: string; regex: RegExp }> = [
  {
    reason: 'destructive delete targeting root or home directory',
    regex:
      /\brm\s+[^\n]*-(?:[a-z]*r[a-z]*f|[a-z]*f[a-z]*r)[a-z]*\s+(?:\/(?:\s|$|\*)|~(?:\/|\s|$|\*)|\$HOME(?:\/|\s|$|\*)|\$\{HOME\}(?:\/|\s|$|\*))/i,
  },
  {
    reason: 'raw disk/filesystem overwrite command',
    regex: /\b(?:mkfs(?:\.[a-z0-9]+)?|dd\s+[^\n]*\bof=\/dev\/)/i,
  },
  {
    reason: 'accessing SSH private keys or directory (~/.ssh)',
    regex: /(?:~|\$HOME|\$\{HOME\}|\/Users\/[^/\s]+|\/home\/[^/\s]+)\/\.ssh\b/i,
  },
  {
    reason: 'accessing BubAI local credentials/config (~/.bubai/config.json)',
    regex: /\.bubai[^/\s]*\/(?:config|credentials)\.json\b/i,
  },
  {
    reason: 'accessing system credential files',
    regex: /(?:\/etc\/(?:shadow|gshadow)\b|(?:~|\$HOME|\$\{HOME\})\/(?:\.aws\/credentials|\.netrc)\b)/i,
  },
];

const SENSITIVE_PATH_RULES: ReadonlyArray<{ reason: string; regex: RegExp }> = [
  {
    reason: 'OS Keychain access is permanently forbidden by BubAI security policy',
    regex: /(?:^|\/)Library\/Keychains(?:\/|$)|\.keychain(?:-db)?$/i,
  },
  {
    reason: 'accessing SSH keys or directory (~/.ssh)',
    regex: /(?:^|\/)\.ssh(?:\/|$)/i,
  },
  {
    reason: 'accessing BubAI local credentials/config (~/.bubai/config.json)',
    regex: /(?:^|\/)\.bubai[^/]*\/(?:config|credentials)\.json(?:$|\/)/i,
  },
  {
    reason: 'accessing system shadow password file',
    regex: /^\/etc\/(?:shadow|gshadow)$/i,
  },
  {
    reason: 'accessing AWS credentials file',
    regex: /(?:^|\/)\.aws\/credentials$/i,
  },
  {
    reason: 'accessing .netrc credentials file',
    regex: /(?:^|\/)\.netrc$/i,
  },
];

const GENERIC_SECRET_PATTERNS: ReadonlyArray<{ regex: RegExp; replacement: string }> = [
  { regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/g, replacement: 'Bearer [redacted]' },
  { regex: /\b(?:bot-server|bot)_[A-Za-z0-9_-]{16,}\b/g, replacement: '[redacted]' },
  { regex: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}\b/g, replacement: '[redacted]' },
  { regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, replacement: '[redacted]' },
];

export interface ToolSecurityPolicy {
  workspaceRoot: string;
  outputRoot: string | null;
  permissionMode: PiPermissionMode;
  allowedBins: readonly string[];
  /** Physical paths of explicit turn input files (e.g. downloaded attachments). */
  allowedReadFiles: ReadonlySet<string>;
  /** Physical directories where spilled shell temp logs or input parents live. */
  allowedReadDirs: readonly string[];
  /** Extra runtime secrets to scrub in `afterToolCall` (only strings >= 12 chars). */
  secrets?: readonly string[];
}

export interface ToolPolicyDecision {
  block: boolean;
  reason?: string;
}

export function normalizePosixPath(input: string): string {
  return input.replace(/\\/g, '/');
}

export function expandTilde(rawPath: string): string {
  if (rawPath === '~') return os.homedir();
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return path.join(os.homedir(), rawPath.slice(2));
  }
  return rawPath;
}

export function detectForbiddenKeychainCommand(command: string): string | null {
  if (KEYCHAIN_CMD_RE.test(command) || KEYCHAIN_LIB_RE.test(command)) {
    return 'OS Keychain access is permanently forbidden by BubAI security policy';
  }
  return null;
}

export function detectHighRiskShellCommand(command: string): string | null {
  for (const rule of HIGH_RISK_SHELL_RULES) {
    if (rule.regex.test(command)) {
      return rule.reason;
    }
  }
  return null;
}

export function detectSensitivePath(candidatePath: string): string | null {
  const normalized = normalizePosixPath(candidatePath);
  for (const rule of SENSITIVE_PATH_RULES) {
    if (rule.regex.test(normalized)) {
      return rule.reason;
    }
  }
  return null;
}

export function isWithinDir(targetPath: string, rootDir: string): boolean {
  const rel = path.relative(rootDir, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function resolveInputPath(rawPath: string, workspaceRoot: string): string {
  const trimmed = expandTilde(rawPath.trim());
  if (!trimmed) throw new Error('Path must not be empty');
  const candidate = path.isAbsolute(trimmed) ? trimmed : path.resolve(workspaceRoot, trimmed);
  return physicalPath(candidate);
}

export function createToolSecurityPolicy(params: {
  workspaceRoot: string;
  outputRoot: string | null;
  permissionMode: PiPermissionMode;
  allowedBins?: readonly string[];
  inputFiles?: readonly string[];
  tempOutputDir?: string;
  secrets?: readonly string[];
}): ToolSecurityPolicy {
  const allowedReadFiles = new Set<string>();
  for (const file of params.inputFiles ?? []) {
    if (!file) continue;
    try {
      allowedReadFiles.add(physicalPath(file));
    } catch {
      allowedReadFiles.add(path.resolve(file));
    }
  }
  const allowedReadDirs: string[] = [];
  if (params.tempOutputDir) {
    try {
      allowedReadDirs.push(physicalPath(params.tempOutputDir));
    } catch {
      allowedReadDirs.push(path.resolve(params.tempOutputDir));
    }
  }
  return {
    workspaceRoot: params.workspaceRoot,
    outputRoot: params.outputRoot,
    permissionMode: params.permissionMode,
    allowedBins: params.allowedBins ?? [],
    allowedReadFiles,
    allowedReadDirs,
    secrets: params.secrets,
  };
}

export function resolveReadablePath(
  rawPath: string,
  policy: ToolSecurityPolicy,
  toolName: string,
): string {
  const rawSensitive = detectSensitivePath(expandTilde(rawPath.trim()));
  if (rawSensitive) {
    throw new Error(`${toolName} denied: ${rawSensitive}`);
  }
  const resolved = resolveInputPath(rawPath, policy.workspaceRoot);
  const resolvedSensitive = detectSensitivePath(resolved);
  if (resolvedSensitive) {
    throw new Error(`${toolName} denied: ${resolvedSensitive}`);
  }
  if (policy.permissionMode !== 'full-access') {
    const inWorkspace = isWithinDir(resolved, policy.workspaceRoot);
    const inOutput = Boolean(policy.outputRoot && isWithinDir(resolved, policy.outputRoot));
    const inExplicitInputs = policy.allowedReadFiles.has(resolved);
    const inTempDirs = policy.allowedReadDirs.some((dir) => isWithinDir(resolved, dir));
    if (!inWorkspace && !inOutput && !inExplicitInputs && !inTempDirs) {
      throw new Error(
        `${toolName} denied: target path "${rawPath}" resolves outside workspace directory`,
      );
    }
  }
  return resolved;
}

export function resolveWritablePath(
  rawPath: string,
  policy: ToolSecurityPolicy,
  toolName: string,
): string {
  if (policy.permissionMode === 'read-only') {
    throw new Error(`${toolName} is disabled in read-only permission mode`);
  }
  const rawSensitive = detectSensitivePath(expandTilde(rawPath.trim()));
  if (rawSensitive) {
    throw new Error(`${toolName} denied: ${rawSensitive}`);
  }
  const resolved = resolveInputPath(rawPath, policy.workspaceRoot);
  const resolvedSensitive = detectSensitivePath(resolved);
  if (resolvedSensitive) {
    throw new Error(`${toolName} denied: ${resolvedSensitive}`);
  }
  if (policy.permissionMode === 'workspace-write') {
    const allowedInWorkspace = isWithinDir(resolved, policy.workspaceRoot);
    const allowedInOutput = Boolean(policy.outputRoot && isWithinDir(resolved, policy.outputRoot));
    if (!allowedInWorkspace && !allowedInOutput) {
      throw new Error(
        `${toolName} denied: target path "${rawPath}" resolves outside workspace directory`,
      );
    }
  }
  return resolved;
}

/**
 * Unified pre-execution guard wired into pi-agent-core `beforeToolCall` and
 * mirrored inside `piTools` for defense-in-depth when tools are called directly.
 */
export function evaluateToolCallPolicy(
  toolName: string,
  rawArgs: unknown,
  policy: ToolSecurityPolicy,
): ToolPolicyDecision {
  const args =
    rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
      ? (rawArgs as Record<string, unknown>)
      : {};

  try {
    switch (toolName) {
      case 'read_file': {
        if (typeof args.path === 'string' && args.path.trim()) {
          resolveReadablePath(args.path, policy, 'read_file');
        }
        return { block: false };
      }
      case 'list_dir':
      case 'grep_search': {
        if (typeof args.path === 'string' && args.path.trim()) {
          resolveReadablePath(args.path, policy, toolName);
        } else {
          const sensitive = detectSensitivePath(policy.workspaceRoot);
          if (sensitive) return { block: true, reason: `${toolName} denied: ${sensitive}` };
        }
        return { block: false };
      }
      case 'write_file':
      case 'edit_file': {
        if (policy.permissionMode === 'read-only') {
          return { block: true, reason: `${toolName} is disabled in read-only permission mode` };
        }
        if (typeof args.path === 'string' && args.path.trim()) {
          resolveWritablePath(args.path, policy, toolName);
        }
        return { block: false };
      }
      case 'shell_exec': {
        if (policy.permissionMode === 'read-only') {
          return { block: true, reason: 'shell_exec is disabled in read-only permission mode' };
        }
        const command = typeof args.command === 'string' ? args.command.trim() : '';
        if (command) {
          const keychainBlock = detectForbiddenKeychainCommand(command);
          if (keychainBlock) return { block: true, reason: keychainBlock };
        }
        if (typeof args.cwd === 'string' && args.cwd.trim()) {
          const cwdSensitive = detectSensitivePath(expandTilde(args.cwd.trim()));
          if (cwdSensitive) return { block: true, reason: `shell_exec cwd denied: ${cwdSensitive}` };
          const resolvedCwd = resolveInputPath(args.cwd, policy.workspaceRoot);
          const resolvedSensitive = detectSensitivePath(resolvedCwd);
          if (resolvedSensitive) {
            return { block: true, reason: `shell_exec cwd denied: ${resolvedSensitive}` };
          }
          if (policy.permissionMode === 'workspace-write' && !isWithinDir(resolvedCwd, policy.workspaceRoot)) {
            return {
              block: true,
              reason: `shell_exec cwd "${args.cwd}" resolves outside workspace directory`,
            };
          }
        }
        return { block: false };
      }
      case 'cli_exec': {
        if (policy.permissionMode === 'read-only') {
          return { block: true, reason: 'cli_exec is disabled in read-only permission mode' };
        }
        const bin = typeof args.bin === 'string' ? args.bin : '';
        if (bin) {
          const allowed = policy.allowedBins.some((p) => p === bin || path.basename(p) === bin);
          if (!allowed) return { block: true, reason: 'Executable is not allowed by this profile' };
        }
        return { block: false };
      }
      default:
        return { block: false };
    }
  } catch (err) {
    return {
      block: true,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

export function sanitizeToolOutputText(
  text: string,
  extraSecrets: readonly (string | undefined)[] = [],
  env: NodeJS.ProcessEnv = process.env,
): string {
  let out = text;
  const exactSecrets = new Set<string>();
  for (const s of extraSecrets) {
    if (typeof s === 'string' && s.length >= 12) exactSecrets.add(s);
  }
  for (const key of STRIPPED_SECRET_ENV_KEYS) {
    const val = env[key];
    if (typeof val === 'string' && val.length >= 12) exactSecrets.add(val);
  }
  for (const secret of exactSecrets) {
    if (out.includes(secret)) {
      out = out.replaceAll(secret, '[redacted]');
    }
  }
  for (const { regex, replacement } of GENERIC_SECRET_PATTERNS) {
    out = out.replace(regex, replacement);
  }
  return out;
}

export function ensureShellSpillDir(baseDir?: string): string {
  const dir = baseDir ?? path.join(os.tmpdir(), `bub-agent-shell-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return physicalPath(dir);
}
