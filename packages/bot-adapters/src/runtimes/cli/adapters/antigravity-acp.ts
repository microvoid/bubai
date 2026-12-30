import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { accumulateTurnUsage, sanitizeTurnUsage, type TurnUsageSnapshot } from '@bubai/chat-client';
import {
  extractThoughtFullText,
  extractThoughtHeadline,
  normalizeProgressSnapshot,
  type AgentProgressNarrativeItem,
  type AgentProgressStep,
  type AgentProgressStepKind,
} from '../../../core/progress/index.js';
import { READ_ONLY_SIDECAR_PERMISSION_BLOCKED_CODE } from '../../../transports/gateway/read-only-sidecar.js';
import { createDiagnosticReporter } from '../diagnostics.js';
import { createJsonRpcStdio } from '../jsonrpc.js';
import type { DirectRuntimeOptions } from '../options.js';
import {
  PersistentSessionUnsupportedError,
  type PersistentRuntimeSession,
  type PersistentSessionSteerResult,
  type PersistentSessionTurnInput,
  type PersistentSessionTurnResult,
} from '../session-contract.js';
import type { CliAgent, PermissionMode } from '../types.js';

interface AcpModelDescriptor {
  modelId: string;
  name?: string;
}

interface AcpConfigOptionValue {
  value: string;
  name?: string;
}

interface AcpConfigOption {
  id: string;
  category?: string;
  currentValue?: string;
  options?: AcpConfigOptionValue[];
}

interface AcpSessionDescriptor {
  sessionId?: string;
  models?: {
    availableModels?: AcpModelDescriptor[];
    currentModelId?: string;
  };
  configOptions?: AcpConfigOption[];
}

interface AcpProseSegment {
  messageId?: string;
  text: string;
}

function joinAcpProseSegments(segments: readonly AcpProseSegment[]): string {
  const parts: string[] = [];
  for (const seg of segments) {
    const trimmed = seg.text.trim();
    if (!trimmed) continue;
    const prev = parts[parts.length - 1];
    if (prev) {
      if (trimmed === prev) continue;
      if (trimmed.startsWith(prev)) {
        parts[parts.length - 1] = trimmed;
        continue;
      }
    }
    parts.push(trimmed);
  }
  return parts.join('\n\n');
}

interface ActiveAcpTurn {
  sessionId: string;
  prompting: boolean;
  steeringOpen: boolean;
  cancelled: boolean;
  cancelReason?: string;
  promptGeneration: number;
  proseSegments: AcpProseSegment[];
  fallbackText: string;
  messageId?: string;
  nextMessage: boolean;
  startNewProseSegment: boolean;
  messageChunkCount: number;
  lastErrorBanner?: string;
  seenToolCallIds: Set<string>;
  steps: Map<string, AgentProgressStep>;
  narrative: Map<string, AgentProgressNarrativeItem>;
  thoughtBuffer: string;
  thoughtSeq: number;
  thoughtHeadline?: string;
  nextThought: boolean;
  turnStartedAt: number;
  turnModel?: string;
  stepUsages: Array<Partial<TurnUsageSnapshot>>;
  signal: AbortSignal;
  progress: PersistentSessionTurnInput['progress'];
  interaction?: PersistentSessionTurnInput['interaction'];
  onActivity?: () => void;
  diag: ReturnType<typeof createDiagnosticReporter>;
  readOnlyDeniedLabels: string[];
  resolve: (result: { stopReason?: string }) => void;
  reject: (err: Error) => void;
}

const ACP_INLINE_ERROR_CHUNK_RE =
  /^\n⚠ ([^\n]{1,400}(?:\nVerify account: https?:\/\/\S+)?)\n$/;

const KNOWN_ACP_TERMINAL_ERROR_RE =
  /^(?:Verification Required|Verify your account to continue|Model quota exhausted|(?:Individual|Daily|Weekly|Monthly) quota (?:reached|exceeded|exhausted)|Quota (?:exceeded|exhausted|reached)|Rate limit(?:ed| exceeded| reached)?|Too many requests|You are not logged into Antigravity|PERMISSION_DENIED|RESOURCE_EXHAUSTED|UNAUTHENTICATED|UNAVAILABLE|Service (?:is )?currently unavailable)(?:[\s:：.-][\s\S]*)?$/i;

/**
 * Antigravity ACP (`agy acp --stdio`) surfaces backend executor failures (e.g. HTTP 403
 * `Verification Required` or `Model quota exhausted`) by emitting a single `agent_message_chunk`
 * formatted as `\n⚠ %s\n` and then resolving `session/prompt` with `stopReason: "end_turn"`.
 * Detect those terminal error banners without false-positiving on normal prose containing `⚠`.
 */
export function extractAcpErrorBannerChunk(text: string): string | undefined {
  const match = ACP_INLINE_ERROR_CHUNK_RE.exec(text);
  return match?.[1]?.trim() || undefined;
}

export function detectAntigravityAcpTerminalError(input: {
  reply: string;
  lastErrorBanner?: string;
  messageChunkCount: number;
}): string | undefined {
  const { reply, lastErrorBanner, messageChunkCount } = input;
  const trimmedReply = reply.trim();
  if (lastErrorBanner) {
    if (
      (messageChunkCount === 1 && trimmedReply === `⚠ ${lastErrorBanner}`) ||
      KNOWN_ACP_TERMINAL_ERROR_RE.test(lastErrorBanner)
    ) {
      return lastErrorBanner;
    }
  }
  if (trimmedReply.length <= 500 && trimmedReply.startsWith('⚠')) {
    const stripped = trimmedReply.replace(/^⚠\s*/, '').trim();
    if (stripped && KNOWN_ACP_TERMINAL_ERROR_RE.test(stripped)) {
      return stripped;
    }
  }
  return undefined;
}

function stepKindForAcpTool(titleOrKind: string): AgentProgressStepKind {
  const key = titleOrKind.toLowerCase();
  if (/read|view|list_dir|list_resources|ls\b/.test(key)) return 'read';
  if (/grep|find|search|glob/.test(key)) return 'search';
  if (/command|shell|terminal|bash|exec|run_command/.test(key)) return 'shell';
  if (/write|edit|replace|patch|delete/.test(key)) return 'edit';
  if (/web|url|browser|fetch|http/.test(key)) return 'web';
  return 'tool';
}

const SAFE_READONLY_ACP_TOOL_NAMES = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'list_dir',
  'find_by_name',
  'grep_search',
]);

const SENSITIVE_PATH_SEGMENT_RE =
  /^(?:\.ssh|\.aws|\.gnupg|\.kube|\.docker|\.bubai(?:-[a-z0-9._-]+)?|keychains?)$/i;

const SENSITIVE_BASENAME_RE =
  /^(?:\.netrc|\.npmrc|\.pypirc|ipc-secret|cookies|login data|id_rsa(?:\..*)?|id_ed25519(?:\..*)?|id_ecdsa(?:\..*)?|credentials(?:\..*)?|secrets?(?:\..*)?)$/i;

const SENSITIVE_EXT_RE = /\.(?:pem|key|p12|pfx|jks|keystore)$/i;
const SENSITIVE_ENV_BASENAME_RE = /^\.env(?:\.|$)/i;
const SAFE_ENV_TEMPLATE_RE = /^\.env\.(?:example|sample|template)$/i;
const NON_READONLY_TITLE_RE =
  /\b(?:write|edit|delete|remove|patch|create|modify|exec|execute|run|shell|command|terminal|bash|sh|deploy|commit|push|install|rm)\b/i;

function isSensitiveReadPath(candidatePath: string): boolean {
  const normalized = candidatePath.replace(/\\/g, '/');
  if (normalized === '/etc/shadow' || normalized === '/etc/passwd') return true;
  const segments = normalized.split('/').filter(Boolean);
  for (const seg of segments) {
    if (SENSITIVE_PATH_SEGMENT_RE.test(seg)) return true;
  }
  const base = segments[segments.length - 1] ?? '';
  if (!base) return false;
  if (SENSITIVE_ENV_BASENAME_RE.test(base) && !SAFE_ENV_TEMPLATE_RE.test(base)) return true;
  if (SENSITIVE_BASENAME_RE.test(base)) return true;
  if (SENSITIVE_EXT_RE.test(base)) return true;
  return false;
}

function isPathInsideRoot(candidatePath: string, rootDir: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolveGitCommonDirForWorktree(workingDir: string): string | undefined {
  try {
    const dotGit = path.join(workingDir, '.git');
    const st = fs.statSync(dotGit);
    if (!st.isFile()) return undefined;
    const raw = fs.readFileSync(dotGit, 'utf8');
    const match = /^\s*gitdir:\s*(.+)\s*$/m.exec(raw);
    if (!match?.[1]) return undefined;
    const gitDir = path.resolve(workingDir, match[1].trim());
    const commondirFile = path.join(gitDir, 'commondir');
    if (fs.existsSync(commondirFile)) {
      const commonRel = fs.readFileSync(commondirFile, 'utf8').trim();
      if (commonRel) return path.resolve(gitDir, commonRel);
    }
    return gitDir;
  } catch {
    return undefined;
  }
}

function resolveAllowedReadOnlyRoots(workingDir: string, homeDir: string): string[] {
  const roots: string[] = [];
  const pushRoot = (dir: string | undefined) => {
    if (!dir) return;
    const resolved = path.resolve(dir);
    if (!roots.includes(resolved)) roots.push(resolved);
    try {
      const real = fs.realpathSync(resolved);
      if (!roots.includes(real)) roots.push(real);
    } catch {
      // Root may not exist yet (e.g. ~/.claude/skills)
    }
  };
  pushRoot(workingDir);
  pushRoot(resolveGitCommonDirForWorktree(workingDir));
  pushRoot(path.join(homeDir, '.agents', 'skills'));
  pushRoot(path.join(homeDir, '.gemini', 'antigravity-cli', 'skills'));
  pushRoot(path.join(homeDir, '.gemini', 'antigravity-cli', 'builtin', 'skills'));
  pushRoot(path.join(homeDir, '.claude', 'skills'));
  pushRoot(path.join(homeDir, '.codex', 'skills'));
  return roots;
}

function extractAcpToolArgs(toolCall: Record<string, any> | undefined): Record<string, any> {
  if (!toolCall || typeof toolCall !== 'object') return {};
  const raw = toolCall.args ?? toolCall.rawInput;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, any>;
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, any>;
      }
    } catch {
      // Ignore partial/non-JSON args
    }
  }
  return {};
}

function pickAcpString(obj: Record<string, any>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return undefined;
}

function extractAcpPermissionPaths(
  params: Record<string, any>,
  workingDir: string,
): string[] {
  const toolCall =
    params?.toolCall && typeof params.toolCall === 'object'
      ? (params.toolCall as Record<string, any>)
      : undefined;
  const rawPaths: string[] = [];
  if (Array.isArray(toolCall?.locations)) {
    for (const loc of toolCall.locations) {
      if (typeof loc?.path === 'string' && loc.path.trim()) {
        rawPaths.push(loc.path.trim());
      }
    }
  }
  const args = extractAcpToolArgs(toolCall);
  for (const key of [
    'Path',
    'AbsolutePath',
    'TargetFile',
    'DirectoryPath',
    'SearchPath',
    'SearchDirectory',
    'path',
    'file_path',
  ]) {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) {
      rawPaths.push(val.trim());
    }
  }
  if (rawPaths.length === 0) {
    const title = String(toolCall?.title || params?.title || '').trim();
    const fileTitleMatch = /^File\s+(.+)$/.exec(title);
    if (fileTitleMatch?.[1]?.trim()) {
      rawPaths.push(fileTitleMatch[1].trim());
    }
  }
  const resolved: string[] = [];
  for (const raw of rawPaths) {
    const abs = path.resolve(workingDir, raw);
    if (!resolved.includes(abs)) resolved.push(abs);
  }
  return resolved;
}

/**
 * Strict allowlist for `session/request_permission` when running in `read-only` mode:
 * permits ONLY explicit read/search tools targeting safe, non-sensitive paths inside
 * the workspace, git worktree metadata, or user skill directories (e.g. `~/.agents/skills/*`).
 * Always denies shell commands, writes/edits, unknown tools, and credential/env paths.
 */
export function isSafeReadOnlyAcpPermissionRequest(
  params: Record<string, any>,
  workingDir: string,
  homeDir = process.env.HOME?.trim() || os.homedir(),
): boolean {
  const toolCall =
    params?.toolCall && typeof params.toolCall === 'object'
      ? (params.toolCall as Record<string, any>)
      : undefined;
  const rawName = String(toolCall?.name ?? params?.name ?? '')
    .trim()
    .replace(/^default_api:/i, '')
    .toLowerCase();
  const rawKind = String(toolCall?.kind ?? params?.kind ?? '').trim().toLowerCase();
  const title = String(toolCall?.title ?? params?.title ?? '').trim();

  if (rawName) {
    if (!SAFE_READONLY_ACP_TOOL_NAMES.has(rawName)) return false;
  } else {
    if (rawKind !== 'read' && rawKind !== 'search') return false;
    if (!title || NON_READONLY_TITLE_RE.test(title)) return false;
  }

  const args = extractAcpToolArgs(toolCall);
  if (pickAcpString(args, ['CommandLine', 'command', 'cmd'])) return false;

  const paths = extractAcpPermissionPaths(params, workingDir);
  if (paths.length === 0) return false;

  const allowedRoots = resolveAllowedReadOnlyRoots(workingDir, homeDir);
  const resolvedHome = path.resolve(homeDir);
  let realHome = resolvedHome;
  try {
    realHome = fs.realpathSync(resolvedHome);
  } catch {
    // Use logical home if realpath unavailable
  }

  for (const candidate of paths) {
    if (isSensitiveReadPath(candidate)) return false;
    if (!allowedRoots.some((root) => isPathInsideRoot(candidate, root))) return false;
    let realCandidate = candidate;
    try {
      realCandidate = fs.realpathSync(candidate);
    } catch {
      // Non-existent path: logical check above already enforces allowed root + blocklist
    }
    if (isSensitiveReadPath(realCandidate)) return false;
    const realInsideAllowed = allowedRoots.some((root) => isPathInsideRoot(realCandidate, root));
    const realInsideUserSkillsDir =
      (isPathInsideRoot(realCandidate, resolvedHome) || isPathInsideRoot(realCandidate, realHome)) &&
      realCandidate.replace(/\\/g, '/').includes('/skills/');
    if (!realInsideAllowed && !realInsideUserSkillsDir) return false;
  }
  return true;
}

function parseAcpUsage(raw: unknown, fallbackModel?: string): Partial<TurnUsageSnapshot> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const u = raw as Record<string, unknown>;
  const num = (v: unknown) =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined;
  const cacheRead =
    num(u.cachedReadTokens) ?? num(u.cacheReadTokens) ?? num(u.cache_read_tokens);
  const cacheWrite =
    num(u.cachedWriteTokens) ?? num(u.cacheWriteTokens) ?? num(u.cache_write_tokens);
  const input = num(u.inputTokens) ?? num(u.input_tokens);
  const output = num(u.outputTokens) ?? num(u.output_tokens);
  const total =
    num(u.totalTokens) ??
    num(u.total_tokens) ??
    ((input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0) + (output ?? 0));
  if (!total || total <= 0) return undefined;
  return {
    v: 1,
    provider: 'antigravity',
    ...(fallbackModel ? { model: fallbackModel } : {}),
    totalTokens: total,
    ...(input !== undefined ? { uncachedInputTokens: input } : {}),
    ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
    ...(output !== undefined ? { outputTokens: output } : {}),
    source: 'cli_stream',
  };
}

function resolveModelId(
  requested: string | undefined,
  availableModels: readonly AcpModelDescriptor[],
): string | undefined {
  const trimmed = requested?.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  const exactId = availableModels.find((m) => m.modelId.toLowerCase() === lower);
  if (exactId) return exactId.modelId;
  const exactName = availableModels.find((m) => m.name?.toLowerCase() === lower);
  if (exactName) return exactName.modelId;
  return trimmed;
}

function resolveThoughtLevelValue(
  effort: string | undefined,
  configOptions: readonly AcpConfigOption[],
): string | undefined {
  const raw = effort?.trim().toLowerCase();
  if (!raw) return undefined;
  const opt = configOptions.find((o) => o.id === 'thought_level' || o.category === 'thought_level');
  if (!opt?.options?.length) return undefined;
  const values = new Set(opt.options.map((item) => item.value.toLowerCase()));
  if (values.has(raw)) return raw;
  if (raw === 'max' && values.has('xhigh')) return 'xhigh';
  if (raw === 'none' && values.has('low')) return 'low';
  return undefined;
}

function resolvePermissionModeValue(
  permission: PermissionMode,
  configOptions: readonly AcpConfigOption[],
): string | undefined {
  const opt = configOptions.find((o) => o.id === 'mode' || o.category === 'mode');
  if (!opt?.options?.length) return undefined;
  const values = new Set(opt.options.map((item) => item.value.toLowerCase()));
  if (permission === 'read-only' && values.has('plan')) return 'plan';
  if (permission === 'workspace-write' && values.has('accept-edits')) return 'accept-edits';
  if (permission === 'full-access' && values.has('auto')) return 'auto';
  return undefined;
}

/**
 * CLI arguments for launching `agy acp --stdio` as a persistent ACP session server.
 */
export function antigravityAcpArgs(permission: PermissionMode, _runtime?: DirectRuntimeOptions): string[] {
  const flags = ['acp', '--stdio'];
  if (permission === 'full-access') {
    flags.push('--dangerously-skip-permissions');
  } else {
    flags.push('--sandbox');
  }
  return flags;
}

/**
 * Create a persistent `agy acp --stdio` session aligned with PiBot's `Agent` contract:
 * - Warm session continuity via `session/new` & cross-process `session/resume`
 * - Native mid-turn live steer via ACP baton-handoff `session/prompt` (does not abort running tools!)
 * - Native graceful turn cancellation via `session/cancel` (keeps session & prompt cache warm)
 * - Automatic detection of non-ACP / legacy one-shot binaries during `initialize` bootstrap
 */
export function createAntigravityAcpSession(
  agent: CliAgent,
  stdin: Writable,
  stdout: Readable,
): PersistentRuntimeSession {
  const lifecycle = new AbortController();
  let initialized = false;
  let initializing = false;
  let activeSessionId: string | undefined;
  let availableModels: AcpModelDescriptor[] = [];
  let configOptions: AcpConfigOption[] = [];
  let appliedModelId: string | undefined;
  let appliedThoughtLevel: string | undefined;
  let appliedMode: string | undefined;
  let closed = false;
  let bootstrapUnsupportedError: PersistentSessionUnsupportedError | undefined;
  let activeTurn: ActiveAcpTurn | null = null;

  const emitTurnProgress = (turn: ActiveAcpTurn) => {
    const snapshot = normalizeProgressSnapshot({
      steps: [...turn.steps.values()],
      toolCount: turn.steps.size,
      narrative: [...turn.narrative.values()],
    });
    if (snapshot) void Promise.resolve(turn.progress(snapshot)).catch(() => {});
  };

  const settleRunningThoughts = (turn: ActiveAcpTurn, exceptId?: string) => {
    for (const [id, item] of turn.narrative) {
      if (item.kind === 'thought' && item.status === 'running' && id !== exceptId) {
        turn.narrative.set(id, { ...item, status: 'done' });
      }
    }
  };

  const promoteBufferedTextToCommentary = (turn: ActiveAcpTurn) => {
    const trimmed = joinAcpProseSegments(turn.proseSegments);
    if (!trimmed) return;
    turn.fallbackText = trimmed;
    const headline = extractThoughtHeadline(trimmed);
    if (headline) {
      const fullText = extractThoughtFullText(trimmed, headline);
      const narId = `commentary:${turn.narrative.size}`;
      settleRunningThoughts(turn, narId);
      turn.narrative.set(narId, {
        id: narId,
        kind: 'thought',
        text: headline,
        ...(fullText ? { fullText } : {}),
        status: 'done',
      });
    }
    turn.proseSegments = [];
    turn.messageId = undefined;
    turn.nextMessage = true;
    turn.startNewProseSegment = false;
    turn.messageChunkCount = 0;
    turn.lastErrorBanner = undefined;
  };

  const rpc = createJsonRpcStdio(stdin, stdout, lifecycle.signal, {
    onNonRpcLine: (line, parsed) => {
      // Legacy one-shot `agy -p` scripts or older binaries emit `{"event":"init",...}` or non-JSON text
      // before ACP `initialize` completes -> abort immediately so DirectSessionPool falls back cleanly.
      if (!initialized && !bootstrapUnsupportedError) {
        const hint = parsed && typeof parsed.event === 'string'
          ? `stream-json event "${parsed.event}"`
          : line.slice(0, 120);
        bootstrapUnsupportedError = new PersistentSessionUnsupportedError(
          `Antigravity executable does not speak ACP JSON-RPC (${hint})`,
        );
        close();
      }
    },
    onClose: (err) => {
      closed = true;
      if (activeTurn) {
        activeTurn.steeringOpen = false;
        activeTurn.reject(bootstrapUnsupportedError ?? err);
      }
    },
    onRequest(id, method, params) {
      const turn = activeTurn;
      turn?.onActivity?.();

      if (method === 'session/request_permission') {
        const options = Array.isArray(params.options) ? params.options : [];
        const allow = options.find(
          (opt: any) => opt?.kind === 'allow_once' || opt?.kind === 'allow_always',
        );
        const reject = options.find(
          (opt: any) => opt?.kind === 'reject_once' || opt?.kind === 'reject_always',
        );

        if (agent.permissionMode !== 'read-only' && allow?.optionId) {
          rpc.respond(id, { outcome: { outcome: 'selected', optionId: allow.optionId } });
          return;
        }

        const label = String(params?.toolCall?.title || params?.title || '工具权限请求');
        if (agent.permissionMode === 'read-only') {
          if (allow?.optionId && isSafeReadOnlyAcpPermissionRequest(params, agent.workingDir)) {
            rpc.respond(id, { outcome: { outcome: 'selected', optionId: allow.optionId } });
            return;
          }
          turn?.readOnlyDeniedLabels.push(label);
          turn?.diag.record({
            code: 'permission_declined_readonly',
            method,
            label: `权限请求被拒绝 (${label})`,
            detail: '当前为 read-only 模式，已拒绝工具授权',
          });
          rpc.respond(id, {
            outcome: reject?.optionId
              ? { outcome: 'selected', optionId: reject.optionId }
              : { outcome: 'cancelled' },
          });
          return;
        }

        if (turn?.interaction && allow?.optionId) {
          void turn.interaction
            .askPermission({ question: `Antigravity 请求工具权限：${label}，是否允许？` }, turn.signal)
            .then((decision) => {
              const chosen = decision === 'allow_once' ? allow : reject;
              if (decision !== 'allow_once') {
                turn.diag.record({
                  code: 'permission_rejected',
                  method,
                  label: `权限请求被拒绝 (${label})`,
                  detail: '用户拒绝了工具授权',
                });
              }
              rpc.respond(id, {
                outcome: chosen?.optionId
                  ? { outcome: 'selected', optionId: chosen.optionId }
                  : { outcome: 'cancelled' },
              });
            })
            .catch(() => {
              rpc.respond(id, {
                outcome: reject?.optionId
                  ? { outcome: 'selected', optionId: reject.optionId }
                  : { outcome: 'cancelled' },
              });
            });
          return;
        }

        rpc.respond(id, {
          outcome: reject?.optionId
            ? { outcome: 'selected', optionId: reject.optionId }
            : { outcome: 'cancelled' },
        });
        return;
      }

      turn?.diag.record({
        code: 'unsupported_rpc_request',
        method,
        label: `未支持的 Antigravity ACP 服务端请求 (${method})`,
        detail: '当前适配器未实现该双向 RPC 方法，已取消',
      });
      rpc.respond(id, { outcome: { outcome: 'cancelled' } });
    },
    onNotification(method, params) {
      const turn = activeTurn;
      if (!turn || method !== 'session/update' || !turn.prompting) return;
      turn.onActivity?.();
      if (params.sessionId && turn.sessionId && params.sessionId !== turn.sessionId) return;
      const update = params.update;
      if (!update || typeof update !== 'object') return;

      if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
        configOptions = update.configOptions as AcpConfigOption[];
        return;
      }

      if (update.sessionUpdate === 'agent_thought_chunk') {
        const text =
          typeof update.content?.text === 'string'
            ? update.content.text
            : typeof update.text === 'string'
              ? update.text
              : '';
        if (!text) return;
        if (turn.proseSegments.some((seg) => seg.text.trim().length > 0)) {
          turn.startNewProseSegment = true;
        }
        if (turn.nextThought) {
          turn.thoughtSeq += 1;
          turn.thoughtBuffer = '';
          turn.thoughtHeadline = undefined;
          turn.nextThought = false;
        }
        turn.thoughtBuffer += text;
        const headline = extractThoughtHeadline(turn.thoughtBuffer);
        if (headline) {
          const fullText = extractThoughtFullText(turn.thoughtBuffer, headline);
          const narId = `thought:${turn.thoughtSeq}`;
          const prev = turn.narrative.get(narId);
          if (headline !== turn.thoughtHeadline || fullText !== prev?.fullText) {
            turn.thoughtHeadline = headline;
            if (!prev) settleRunningThoughts(turn, narId);
            turn.narrative.set(narId, {
              id: narId,
              kind: 'thought',
              text: headline,
              ...(fullText ? { fullText } : {}),
              status: 'running',
            });
            emitTurnProgress(turn);
          }
        }
        return;
      }

      if (update.sessionUpdate === 'plan') {
        const rawEntries = Array.isArray(update.entries)
          ? update.entries
          : Array.isArray(update.plan)
            ? update.plan
            : [];
        let changed = false;
        for (let i = 0; i < rawEntries.length; i += 1) {
          const entry = rawEntries[i];
          if (!entry || typeof entry !== 'object') continue;
          const rawStatus = String(entry.status || '').toLowerCase();
          const status =
            rawStatus === 'in_progress' || rawStatus === 'running'
              ? 'running'
              : rawStatus === 'completed' || rawStatus === 'done'
                ? 'done'
                : rawStatus === 'failed'
                  ? 'failed'
                  : undefined;
          if (!status) continue;
          const rawText = String(entry.content || entry.step || entry.title || entry.text || '').trim();
          if (!rawText) continue;
          const text = rawText.replace(/\s+/g, ' ').trim();
          const narId = `plan:${i}`;
          const prev = turn.narrative.get(narId);
          if (prev?.text !== text || prev?.status !== status) {
            turn.narrative.set(narId, { id: narId, kind: 'phase', text, status });
            changed = true;
          }
        }
        if (changed) emitTurnProgress(turn);
        return;
      }

      if (update.sessionUpdate === 'agent_message_chunk' && typeof update.content?.text === 'string') {
        const id = typeof update.messageId === 'string' ? update.messageId : undefined;
        const chunkText = update.content.text;
        const banner = extractAcpErrorBannerChunk(chunkText);
        if (turn.nextMessage) {
          turn.proseSegments = [];
          turn.messageChunkCount = 0;
          turn.lastErrorBanner = undefined;
        }
        const hasExistingProse = turn.proseSegments.some((seg) => seg.text.trim().length > 0);
        const messageChanged = Boolean(
          (id && turn.messageId && id !== turn.messageId) ||
            (id && !turn.messageId && hasExistingProse),
        );
        if (turn.proseSegments.length === 0 || messageChanged || turn.startNewProseSegment) {
          turn.proseSegments.push({ ...(id ? { messageId: id } : {}), text: '' });
        }
        turn.messageId = id;
        turn.nextMessage = false;
        turn.startNewProseSegment = false;
        turn.nextThought = true;
        settleRunningThoughts(turn);
        if (banner) {
          turn.lastErrorBanner = banner;
        } else if (chunkText.trim()) {
          turn.lastErrorBanner = undefined;
        }
        turn.messageChunkCount += 1;
        const currentSegment = turn.proseSegments[turn.proseSegments.length - 1]!;
        currentSegment.text += chunkText;
        const joined = joinAcpProseSegments(turn.proseSegments);
        if (joined) {
          turn.fallbackText = joined;
        }
        return;
      }

      if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
        const explicitToolId =
          typeof update.toolCallId === 'string' && update.toolCallId.trim()
            ? update.toolCallId.trim()
            : typeof update.id === 'string' && update.id.trim()
              ? update.id.trim()
              : undefined;
        const id = explicitToolId || String(update.title || 'tool');
        const isNewToolCall = explicitToolId
          ? !turn.seenToolCallIds.has(explicitToolId)
          : update.sessionUpdate === 'tool_call' || !turn.steps.has(id);
        if (explicitToolId) {
          turn.seenToolCallIds.add(explicitToolId);
        }
        if (isNewToolCall) {
          promoteBufferedTextToCommentary(turn);
        }
        turn.nextThought = true;
        settleRunningThoughts(turn);
        const rawStatus = String(update.status || '').toLowerCase();
        const status =
          rawStatus === 'failed' || rawStatus === 'error'
            ? 'failed'
            : rawStatus === 'completed' || rawStatus === 'done'
              ? 'done'
              : 'running';
        const prev = turn.steps.get(id);
        const title = String(update.title || update.name || prev?.label || 'Tool')
          .replace(/\s+/g, ' ')
          .trim();
        const kindHint = String(update.kind || update.name || title);
        const toolArgs = extractAcpToolArgs(update);
        const command = pickAcpString(toolArgs, ['CommandLine', 'command', 'cmd']);
        const filePath =
          pickAcpString(toolArgs, [
            'Path',
            'AbsolutePath',
            'TargetFile',
            'DirectoryPath',
            'SearchPath',
            'SearchDirectory',
            'path',
            'file_path',
          ]) ??
          (Array.isArray(update.locations) && typeof update.locations[0]?.path === 'string'
            ? update.locations[0].path.trim()
            : undefined);
        const explicitDetail =
          typeof update.detail === 'string' && update.detail.trim()
            ? update.detail.trim()
            : undefined;
        const inferredDetail =
          command && command !== title
            ? command
            : filePath && filePath !== title
              ? filePath
              : undefined;
        const detail = explicitDetail ?? inferredDetail ?? prev?.detail;
        turn.steps.set(id, {
          kind: prev?.kind ?? stepKindForAcpTool(kindHint),
          label: title || 'Tool',
          ...prev,
          ...(title ? { label: title } : {}),
          ...(detail ? { detail } : {}),
          id,
          status,
        });
        emitTurnProgress(turn);
      }
    },
  });

  const close = () => {
    if (closed) return;
    closed = true;
    if (activeTurn) {
      activeTurn.steeringOpen = false;
    }
    if (initialized && activeSessionId) {
      try {
        rpc.notify('session/close', { sessionId: activeSessionId });
      } catch {
        // ignore close notification error
      }
    }
    lifecycle.abort(bootstrapUnsupportedError ?? new Error('Session closed'));
    rpc.close();
    try {
      stdin.end();
    } catch {
      // ignore
    }
  };

  /**
   * Watch a `session/prompt` RPC promise under `generation`.
   * When a mid-turn `steerDetailed()` starts generation `N+1`, ACP resolves generation `N`
   * immediately as a baton handoff; we record its usage and keep waiting for the latest
   * generation (`turn.promptGeneration`) to settle before completing `runTurn()`.
   */
  const watchPromptGeneration = (
    turn: ActiveAcpTurn,
    generation: number,
    promise: Promise<Record<string, any>>,
  ) => {
    promise.then(
      (res) => {
        if (activeTurn !== turn) return;
        const usage = parseAcpUsage(res?.usage, turn.turnModel);
        if (usage) turn.stepUsages.push(usage);
        // If a newer steer prompt took the baton, stay alive until that latest generation finishes!
        if (generation < turn.promptGeneration) {
          return;
        }
        turn.steeringOpen = false;
        turn.resolve({ stopReason: typeof res?.stopReason === 'string' ? res.stopReason : undefined });
      },
      (err) => {
        if (activeTurn !== turn) return;
        // Ignore superseded generation errors only if a newer generation is still running cleanly.
        if (generation < turn.promptGeneration && !closed) {
          return;
        }
        turn.steeringOpen = false;
        turn.reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  };

  const applySessionOptions = async (sessionId: string, runtime?: DirectRuntimeOptions) => {
    const targetModelId = resolveModelId(runtime?.model, availableModels);
    if (targetModelId && targetModelId !== appliedModelId) {
      try {
        await rpc.request('session/set_model', { sessionId, modelId: targetModelId }, 15_000);
        appliedModelId = targetModelId;
      } catch {
        // Best-effort: fallback to session default if model ID isn't recognized by server
      }
    }

    const targetThought = resolveThoughtLevelValue(runtime?.reasoningEffort, configOptions);
    if (targetThought && targetThought !== appliedThoughtLevel) {
      try {
        const res = await rpc.request<{ configOptions?: AcpConfigOption[] }>(
          'session/set_config_option',
          { sessionId, configId: 'thought_level', value: targetThought },
          15_000,
        );
        if (Array.isArray(res?.configOptions)) configOptions = res.configOptions;
        appliedThoughtLevel = targetThought;
      } catch {
        // Best-effort
      }
    }

    const targetMode = resolvePermissionModeValue(agent.permissionMode, configOptions);
    if (targetMode && targetMode !== appliedMode) {
      try {
        const res = await rpc.request<{ configOptions?: AcpConfigOption[] }>(
          'session/set_config_option',
          { sessionId, configId: 'mode', value: targetMode },
          15_000,
        );
        if (Array.isArray(res?.configOptions)) configOptions = res.configOptions;
        appliedMode = targetMode;
      } catch {
        // Best-effort
      }
    }
  };

  const steerDetailed = async (text: string): Promise<PersistentSessionSteerResult> => {
    const turn = activeTurn;
    if (closed) return { accepted: false, reason: 'closed' };
    if (!turn || !turn.prompting || !turn.steeringOpen || turn.cancelled || !activeSessionId) {
      return { accepted: false, reason: 'window_closed' };
    }
    const trimmed = text.trim();
    if (!trimmed) {
      return { accepted: false, reason: 'rpc_error', error: 'Empty steer text' };
    }

    // Reserve next baton generation synchronously BEFORE writing JSON-RPC to stdin so that
    // the immediate baton-handoff resolution of generation N does not complete `runTurn`.
    const prevGeneration = turn.promptGeneration;
    const nextGeneration = prevGeneration + 1;
    turn.promptGeneration = nextGeneration;

    let steerPromise: Promise<Record<string, any>>;
    try {
      steerPromise = rpc.request<Record<string, any>>(
        'session/prompt',
        {
          sessionId: activeSessionId,
          prompt: [{ type: 'text', text: trimmed }],
        },
        0,
      );
    } catch (err) {
      if (turn.promptGeneration === nextGeneration) {
        turn.promptGeneration = prevGeneration;
      }
      return {
        accepted: false,
        reason: closed ? 'closed' : 'rpc_error',
        error: err instanceof Error ? err.message : String(err),
      };
    }

    // Check briefly (~40ms) for an immediate synchronous RPC rejection (e.g. session closed / busy error)
    // before declaring the steer accepted; if still running or cleanly resolved, hand over the baton.
    const earlyCheck = await new Promise<PersistentSessionSteerResult>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve({ accepted: true });
        }
      }, 40);
      timer.unref?.();

      steerPromise.then(
        () => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve({ accepted: true });
          }
        },
        (err) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            if (turn.promptGeneration === nextGeneration) {
              turn.promptGeneration = prevGeneration;
            }
            resolve({
              accepted: false,
              reason: closed || !turn.steeringOpen ? 'window_closed' : 'rpc_error',
              error: err instanceof Error ? err.message : String(err),
            });
          }
        },
      );
    });

    if (!earlyCheck.accepted) {
      return earlyCheck;
    }

    watchPromptGeneration(turn, nextGeneration, steerPromise);
    return { accepted: true };
  };

  const cancel = async (reason?: string): Promise<boolean> => {
    const turn = activeTurn;
    if (closed || !turn || !turn.prompting || !activeSessionId) return false;
    turn.steeringOpen = false;
    turn.cancelled = true;
    turn.cancelReason = reason || 'Turn cancelled by user';
    rpc.notify('session/cancel', { sessionId: activeSessionId });
    return true;
  };

  return {
    capabilities: { liveSteer: true, cancel: true },
    get isClosed() {
      return closed;
    },
    steerDetailed,
    async steer(text: string) {
      return (await steerDetailed(text)).accepted;
    },
    cancel,
    async runTurn({
      prompt,
      session,
      runtime: turnRuntime,
      signal,
      progress,
      onDiagnostic,
      interaction,
      onActivity,
    }): Promise<PersistentSessionTurnResult> {
      if (closed) throw new Error('Antigravity ACP session is closed');
      signal.throwIfAborted();

      const runtime = turnRuntime ?? agent.runtime;

      if (!initialized) {
        if (bootstrapUnsupportedError) {
          throw bootstrapUnsupportedError;
        }
        initializing = true;
        try {
          await rpc.request(
            'initialize',
            {
              protocolVersion: 1,
              clientCapabilities: {},
              clientInfo: { name: 'bubai', version: '1' },
            },
            15_000,
          );
          initialized = true;
        } catch (err) {
          initializing = false;
          if (bootstrapUnsupportedError) {
            throw bootstrapUnsupportedError;
          }
          throw new PersistentSessionUnsupportedError(
            `Antigravity ACP initialize failed: ${err instanceof Error ? err.message : String(err)}`,
            { cause: err },
          );
        } finally {
          initializing = false;
        }
      }

      if (!activeSessionId || (session && session !== activeSessionId)) {
        let descriptor: AcpSessionDescriptor | undefined;
        if (session) {
          try {
            descriptor = await rpc.request<AcpSessionDescriptor>(
              'session/resume',
              { sessionId: session, cwd: agent.workingDir, mcpServers: [] },
              30_000,
            );
            activeSessionId = descriptor?.sessionId || session;
          } catch {
            // If resuming an expired/missing session fails, start a fresh ACP session cleanly.
            descriptor = await rpc.request<AcpSessionDescriptor>(
              'session/new',
              { cwd: agent.workingDir, mcpServers: [] },
              30_000,
            );
            activeSessionId = descriptor?.sessionId;
          }
        } else {
          descriptor = await rpc.request<AcpSessionDescriptor>(
            'session/new',
            { cwd: agent.workingDir, mcpServers: [] },
            30_000,
          );
          activeSessionId = descriptor?.sessionId;
        }
        if (!activeSessionId) {
          throw new Error('Antigravity ACP did not return a sessionId');
        }
        if (Array.isArray(descriptor?.models?.availableModels)) {
          availableModels = descriptor.models.availableModels;
        }
        if (Array.isArray(descriptor?.configOptions)) {
          configOptions = descriptor.configOptions;
        }
        appliedModelId = descriptor?.models?.currentModelId;
        appliedThoughtLevel = undefined;
        appliedMode = undefined;
      }

      await applySessionOptions(activeSessionId, runtime);

      let settled = false;
      let resolveTurn!: (result: { stopReason?: string }) => void;
      let rejectTurn!: (err: Error) => void;
      const turnDone = new Promise<{ stopReason?: string }>((resolve, reject) => {
        resolveTurn = (value) => {
          if (!settled) {
            settled = true;
            resolve(value);
          }
        };
        rejectTurn = (err) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        };
      });
      void turnDone.catch(() => {});

      const steps = new Map<string, AgentProgressStep>();
      const narrative = new Map<string, AgentProgressNarrativeItem>();
      const diag = createDiagnosticReporter(
        steps,
        (snapshot) => {
          const merged =
            narrative.size > 0
              ? normalizeProgressSnapshot({ ...snapshot, narrative: [...narrative.values()] }) ?? snapshot
              : snapshot;
          return progress(merged);
        },
        onDiagnostic,
      );

      const turn: ActiveAcpTurn = {
        sessionId: activeSessionId,
        prompting: true,
        steeringOpen: true,
        cancelled: false,
        promptGeneration: 1,
        proseSegments: [],
        fallbackText: '',
        nextMessage: false,
        startNewProseSegment: false,
        messageChunkCount: 0,
        seenToolCallIds: new Set<string>(),
        steps,
        narrative,
        thoughtBuffer: '',
        thoughtSeq: 0,
        nextThought: true,
        turnStartedAt: Date.now(),
        turnModel: runtime?.model ?? appliedModelId,
        stepUsages: [],
        signal,
        progress,
        interaction,
        onActivity,
        diag,
        readOnlyDeniedLabels: [],
        resolve: resolveTurn,
        reject: rejectTurn,
      };
      activeTurn = turn;

      const onAbort = () => {
        turn.steeringOpen = false;
        if (activeSessionId && !closed) {
          rpc.notify('session/cancel', { sessionId: activeSessionId });
        }
        rejectTurn(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
      };
      signal.addEventListener('abort', onAbort, { once: true });

      try {
        const firstPromptPromise = rpc.request<Record<string, any>>(
          'session/prompt',
          {
            sessionId: activeSessionId,
            prompt: [{ type: 'text', text: prompt }],
          },
          0,
        );
        watchPromptGeneration(turn, 1, firstPromptPromise);

        const completion = await turnDone;
        if (turn.cancelled || completion.stopReason === 'cancelled') {
          return {
            content: turn.cancelReason || 'Turn cancelled by user',
            sessionId: activeSessionId,
            cancelled: true,
          };
        }

        const reply = joinAcpProseSegments(turn.proseSegments) || turn.fallbackText.trim();
        const terminalError = detectAntigravityAcpTerminalError({
          reply,
          lastErrorBanner: turn.lastErrorBanner,
          messageChunkCount: turn.messageChunkCount,
        });
        if (terminalError) {
          throw new Error(`Antigravity ACP error: ${terminalError}`);
        }
        if (!reply) {
          if (agent.permissionMode === 'read-only' && turn.readOnlyDeniedLabels.length > 0) {
            const err = new Error(
              `Antigravity ACP returned no final reply (read-only permission denied: ${turn.readOnlyDeniedLabels[0]})`,
            ) as Error & { code?: string };
            err.code = READ_ONLY_SIDECAR_PERMISSION_BLOCKED_CODE;
            throw err;
          }
          throw new Error('Antigravity ACP returned no final reply');
        }
        const elapsedMs = Math.max(1, Date.now() - turn.turnStartedAt);
        const usage =
          turn.stepUsages.length === 1
            ? sanitizeTurnUsage({
                ...turn.stepUsages[0],
                durationMs: elapsedMs,
                source: 'cli_stream',
              })
            : accumulateTurnUsage(turn.stepUsages, {
                durationMs: elapsedMs,
                source: 'cli_stream',
              });

        return {
          content: reply,
          sessionId: activeSessionId,
          ...(usage ? { usage } : {}),
        };
      } finally {
        signal.removeEventListener('abort', onAbort);
        turn.steeringOpen = false;
        turn.prompting = false;
        if (activeTurn === turn) {
          activeTurn = null;
        }
      }
    },
    close,
  };
}
