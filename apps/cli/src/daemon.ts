import { rewriteInlineMarkdownImageUrls, type InlineImageAttachmentLike } from '@bubx/bot-adapters';
import {
  buildUploadPreviewFields,
  composeDelegatedProgressSnapshot,
  computeMessageFingerprint,
  createIdleStallGuard,
  DEFAULT_TURN_IDLE_TIMEOUT_MS,
  detectUploadMimeType,
  downloadMessageAttachmentsToStore,
  extractUploadStoredNameFromUrl,
  isHardBlacklistedPath,
  openTurnSendLedger,
  persistOutputArtifactsToStore,
  pruneCrossDaemonTurnActivity,
  safeAttachmentFilename,
  touchCrossDaemonTurnActivity,
  writeJson,
  type DelegateRequestHelpers,
  type TurnSendPostKind,
} from '@bubx/bot-adapters/transports/gateway';
import { TurnLimiter, waitForProcessGroups } from '@bubx/bot-adapters/process';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { version as pkgVersion } from '../package.json';
import { getConfigPath, loadCliConfig, shouldSkipSelfConfigReload } from './config';
import { startRuntime } from './runtime';
import { loadConfiguredAgents, type RuntimeMode, type SkippedLocalAgent } from './direct-config';
import { type BotmuxBridgeOptions } from '@bubx/bot-adapters/runtimes/botmux';
import {
  DirectSessionPool,
  executeCli,
  findStdinAliasPath,
  isBusyCliSession,
  isMissingCliSession,
  isValidWorktreeBaseRef,
  loadOrCreatePostSecret,
  openSessions,
  resolveFallbackSessionId,
  resolveTurnWorkspace,
  signPostToken,
  validateDirectRuntime,
  verifyPostToken,
  WORKSPACE_MODES,
  WorkspaceTracker,
  type DelegateVisibility,
  type ResponseStyle,
  type WorkspaceMode,
} from '@bubx/bot-adapters/runtimes/cli';
import {
  finalizeProgressSnapshot,
  normalizeProgressSnapshot,
  type AgentProgressSnapshot,
  type AgentProgressStepStatus,
} from '@bubx/bot-adapters/progress';
import {
  normalizeServerUrl,
  type BotChannelCanvasResponse,
  type BotChannelMessage,
  type BotChannelPinsResponse,
  type BotChannelSearchResponse,
  type BotChannelThreadsResponse,
  type BotDelegateCancelPayload,
  type BotDelegateCompletePayload,
  type BotDelegateProgressPayload,
  type BotDelegateRequestEvent,
  type BotImChatsResponse,
  type BotImSendResponse,
  type BotMessageDetail,
  type MessageAttachment,
} from '@bubai/chat-client';
import { cliLogger } from './telemetry/logger';
import { shutdownCliTelemetry, trackCliEvent } from './telemetry/reporter';
import { isOlderSemver, parseSemver } from './semver';

export type Status = {
  version?: string;
  supportsActivation?: boolean;
  supportsDirectPresets?: boolean;
  supportsToolHydration?: boolean;
  supportsDrain?: boolean;
  supportsSafeStop?: boolean;
  draining?: boolean;
  restartScheduled?: boolean;
  downgradeBlocked?: boolean;
  stopBlocked?: boolean;
  targetVersion?: string;
  activeTurns?: number;
  skippedAgents?: SkippedLocalAgent[];
  mode: RuntimeMode;
  piAgents?: string[];
  directAgents: string[];
  state: 'connecting' | 'online';
  pid: number;
  online: number;
};

export function currentCliVersion(): string {
  return process.env.BUBAI_TEST_CLI_VERSION || pkgVersion;
}

const LOCAL_CLI_AUTH_SENTINEL = '\0bubai-local-cli';

export function signLocalCliDelegateToken(stateDir = path.dirname(getConfigPath())): string {
  const secret = loadOrCreatePostSecret(stateDir);
  return signPostToken(
    secret,
    {
      botId: LOCAL_CLI_AUTH_SENTINEL,
      channelId: LOCAL_CLI_AUTH_SENTINEL,
      turnId: LOCAL_CLI_AUTH_SENTINEL,
    },
    60_000,
  );
}

function socketPath() {
  const scope = createHash('sha256').update(path.resolve(getConfigPath())).digest('hex').slice(0, 24);
  if (process.platform === 'win32') return '\\\\.\\pipe\\bub-' + scope;
  // Unix socket paths have a small platform limit, even for deeply nested configs.
  const dir = path.join('/tmp', `bub-${os.userInfo().uid}-${scope}`);
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.uid !== os.userInfo().uid || (st.mode & 0o077)) {
    throw new Error(`Unsafe bridge runtime directory: ${dir}`);
  }
  return path.join(dir, 'bridge.sock');
}

function isCompiledBinary() {
  return import.meta.url.startsWith('file:///$bunfs/') || import.meta.url.startsWith('/$bunfs/');
}

export function daemonSpawnArgs(
  entry: string | undefined,
  daemonArgs: string[],
  compiled = isCompiledBinary(),
): string[] {
  if (entry !== undefined) {
    return entry ? [entry, '_bridge-daemon', ...daemonArgs] : ['_bridge-daemon', ...daemonArgs];
  }
  if (compiled) return ['_bridge-daemon', ...daemonArgs];
  return [process.argv[1]!, '_bridge-daemon', ...daemonArgs];
}

export function daemonEntryForRestart(): string {
  return isCompiledBinary() ? '' : (process.argv[1] ?? '');
}

type TargetVersionProbeResult =
  | { ok: true; version?: string }
  | { ok: false; error: string };

const SPAWN_INVALID_TARGET_CODES = new Set([
  'ENOENT',
  'EACCES',
  'EPERM',
  'EISDIR',
  'ENOTDIR',
  'ENOEXEC',
  'ENAMETOOLONG',
  'ELOOP',
]);

function isInvalidTargetSpawnError(err: NodeJS.ErrnoException & { syscall?: string }): boolean {
  if (typeof err.code === 'string' && SPAWN_INVALID_TARGET_CODES.has(err.code)) {
    return true;
  }
  if (typeof err.syscall === 'string' && err.syscall.startsWith('spawn')) {
    return true;
  }
  return false;
}

function probeExecutableVersion(execPath: string, entry: string): Promise<TargetVersionProbeResult> {
  const probeArgs = [...(entry ? [entry] : []), '--version'];
  return new Promise((resolve) => {
    try {
      execFile(
        execPath,
        probeArgs,
        { timeout: 2_000, maxBuffer: 64 * 1024, windowsHide: true },
        (err, stdout) => {
          if (err) {
            const errno = err as NodeJS.ErrnoException & { syscall?: string };
            if (isInvalidTargetSpawnError(errno)) {
              resolve({ ok: false, error: errno.message || `Cannot execute ${execPath}` });
              return;
            }
          }
          const output = typeof stdout === 'string' ? stdout : String(stdout ?? '');
          const firstLine = output.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? '';
          const version = firstLine && parseSemver(firstLine) ? firstLine : undefined;
          resolve({ ok: true, version });
        },
      );
    } catch (err) {
      resolve({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}

const activationTimeoutMs = 60_000;

export interface DaemonPostRequest {
  token: string;
  text?: string;
  files?: string[];
  topLevel?: boolean;
  threadId?: string;
  kind?: TurnSendPostKind;
  replyToId?: string;
}

export interface DaemonPostResponse {
  ok: true;
  kind?: TurnSendPostKind;
  inPlace?: boolean;
  deliveredVia?: 'progress_track' | 'message';
  replayed?: boolean;
  messageId?: string;
  message: {
    id: string;
    channelId: string;
    threadId?: string | null;
    replyToId?: string | null;
    content: string;
    attachments?: MessageAttachment[];
  };
}

export interface DaemonStaticExposeRequest {
  token: string;
  action: 'snapshot' | 'stage';
  targetPath?: string;
  name?: string;
  entry?: string;
  attach?: boolean;
  attachment?: MessageAttachment;
  openUrl?: string;
}

export interface DaemonStaticExposeResponse {
  ok: boolean;
  mode?: 'hosted_snapshot' | 'gateway_tunnel' | 'upload';
  bundleId?: string;
  entryFile?: string;
  fileCount?: number;
  totalBytes?: number;
  openUrl?: string;
  attachment?: MessageAttachment;
  attached?: boolean;
  error?: string;
  status?: number;
}

export interface DaemonHistoryRequest {
  token: string;
  limit?: number;
  scope?: 'current' | 'ambient' | 'channel';
  threadId?: string;
  before?: string;
}

export interface DaemonHistoryResponse {
  ok: true;
  channelId: string;
  threadId: string | null;
  scope: 'current' | 'ambient' | 'channel';
  messages: BotChannelMessage[];
}

export interface DaemonSearchRequest {
  token: string;
  query?: string;
  threadId?: string;
  sender?: string;
  hasAttachments?: boolean;
  limit?: number;
}

export type DaemonSearchResponse = BotChannelSearchResponse;

export interface DaemonThreadsRequest {
  token: string;
  limit?: number;
}

export type DaemonThreadsResponse = BotChannelThreadsResponse;

export interface DaemonPinsRequest {
  token: string;
  limit?: number;
}

export type DaemonPinsResponse = BotChannelPinsResponse;

export interface DaemonCanvasRequest {
  token: string;
}

export type DaemonCanvasResponse = BotChannelCanvasResponse;

export interface DaemonHandoffRequest {
  token: string;
  summary?: string;
}

export interface DaemonHandoffResponse {
  ok: true;
  bindingKey: string;
  scheduledForNextTurn: true;
  summary?: string;
  requestedAt: number;
}

export interface DaemonReadRequest {
  token: string;
  messageId: string;
}

export interface DaemonReadResponse {
  ok: true;
  message: BotMessageDetail;
  localAttachments: Array<{
    id: string;
    name: string;
    mimeType: string;
    localPath: string;
  }>;
}

export interface DaemonScheduleRequest {
  token: string;
  action: 'add' | 'list' | 'update' | 'pause' | 'resume' | 'remove' | 'run';
  id?: string;
  title?: string;
  prompt?: string;
  scheduleKind?: 'interval' | 'cron' | 'once';
  intervalSec?: number;
  cronExpr?: string;
  timezone?: string;
  runAt?: string;
  delaySec?: number;
  expiresAt?: string;
  silent?: boolean;
  topLevel?: boolean;
  maxRuns?: number;
}

export interface DaemonImChatsRequest {
  token: string;
  platform?: string;
  installationId?: string;
}

export type DaemonImChatsResponse = BotImChatsResponse;

export interface DaemonImSendRequest {
  token: string;
  chat?: string;
  bindingId?: string;
  externalChatId?: string;
  chatName?: string;
  platform?: string;
  installationId?: string;
  text?: string;
  files?: string[];
  idempotencyKey?: string;
}

export type DaemonImSendResponse = BotImSendResponse;

export interface DaemonDelegateRequest {
  token?: string;
  action?: 'run' | 'list';
  agent?: string;
  prompt?: string;
  title?: string;
  session?: string;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  streamKeepalive?: boolean;
  depth?: number;
  reasoningEffort?: string;
  model?: string;
  workspace?: 'inherit' | WorkspaceMode;
  worktreeBase?: string;
  parentWorkdir?: string;
  outputDir?: string;
  copyOutputs?: boolean;
  silent?: boolean;
  mirror?: boolean;
  channelId?: string;
  threadId?: string;
}

export interface DaemonDelegateAgentInfo {
  externalId: string;
  agentId?: string;
  name: string;
  cliId: string;
  workingDir: string;
  permissionMode: string;
  model?: string;
  reasoningEffort?: string;
  workspaceMode?: WorkspaceMode;
  worktreeBase?: string;
  responseStyle?: ResponseStyle;
  delegateVisibility?: DelegateVisibility;
  online: boolean;
  locality?: 'local' | 'remote';
  adapterType?: string;
  supportsRemoteDelegate?: boolean;
}

export interface DaemonDelegateResponse {
  ok: true;
  agents?: DaemonDelegateAgentInfo[];
  runId?: string;
  runRecordPath?: string;
  locality?: 'local' | 'remote';
  delegationId?: string;
  visibility?: DelegateVisibility;
  agent?: { externalId: string; agentId?: string; name: string; cliId: string };
  sessionKey?: string;
  sessionId?: string;
  messageId?: string;
  content?: string;
  outputDir?: string;
  artifacts?: string[];
  persistedArtifacts?: string[];
  copiedArtifacts?: string[];
  durationMs?: number;
}

export interface DelegateRunRecord {
  subId: string;
  turnId: string;
  locality?: 'local' | 'remote';
  delegationId?: string;
  parentBotId?: string;
  channelId?: string;
  threadId?: string;
  target: {
    externalId: string;
    agentId?: string;
    name: string;
    cliId: string;
  };
  visibility: DelegateVisibility;
  sessionKey: string;
  sessionId?: string;
  messageId?: string;
  status: 'completed' | 'failed' | 'timeout' | 'cancelled';
  startedAt: number;
  finishedAt: number;
  durationMs: number;
  promptSummary: string;
  contentPreview?: string;
  error?: string;
  outputDir?: string;
  artifacts: string[];
  copiedArtifacts?: string[];
}

export const DEFAULT_DELEGATE_RECORDS_MAX_AGE_MS = 14 * 24 * 3600 * 1000;
const DELEGATE_RECORDS_MAX_ENTRIES = 500;
const DELEGATE_PRUNE_INTERVAL_MS = 60 * 60 * 1000;

export function buildDelegatedPrompt(
  prompt: string,
  opts: {
    workspace?: {
      isWorktree: boolean;
      workingDir: string;
      mode: string;
      branch?: string;
      inherited?: boolean;
    };
    childOutputDir: string;
  },
): string {
  const headers: string[] = [];
  if (opts.workspace?.isWorktree && !prompt.includes('[工作区]')) {
    headers.push(
      `[工作区] ${opts.workspace.workingDir} (mode: ${opts.workspace.mode}, branch: ${opts.workspace.branch ?? 'HEAD'}${opts.workspace.inherited ? ', inherited' : ''})`,
    );
  }
  if (opts.childOutputDir && !prompt.includes('[输出目录]')) {
    headers.push(
      `[输出目录] ${opts.childOutputDir}（环境变量 $BUBAI_OUTPUT_DIR 已自动指向此处；如需回传文件/截图请直接写入该目录根层级，系统会自动收集）`,
    );
  }
  return headers.length > 0 ? `${headers.join('\n')}\n\n${prompt}` : prompt;
}

export function delegateRunRecordPath(stateDir: string, subId: string): string {
  return path.join(stateDir, 'delegate-runs', `${subId}.json`);
}

export function delegateOutputDirPath(stateDir: string, subId: string): string {
  return path.join(stateDir, 'delegate-outputs', subId);
}

export async function pruneDelegateArtifacts(
  stateDir: string,
  maxAgeMs = DEFAULT_DELEGATE_RECORDS_MAX_AGE_MS,
  now = Date.now(),
  maxEntries = DELEGATE_RECORDS_MAX_ENTRIES,
): Promise<{ removedRuns: number; removedOutputDirs: number }> {
  let removedRuns = 0;
  let removedOutputDirs = 0;

  const runsDir = path.join(stateDir, 'delegate-runs');
  try {
    const entries = await fs.promises.readdir(runsDir, { withFileTypes: true });
    const kept: Array<{ fullPath: string; ts: number }> = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const fullPath = path.join(runsDir, entry.name);
      try {
        let ts: number | undefined;
        try {
          const parsed = JSON.parse(await fs.promises.readFile(fullPath, 'utf8')) as Partial<DelegateRunRecord>;
          if (typeof parsed.finishedAt === 'number' && Number.isFinite(parsed.finishedAt)) {
            ts = parsed.finishedAt;
          }
        } catch {
          // Fall back to mtime for corrupted records.
        }
        if (ts === undefined) {
          const st = await fs.promises.stat(fullPath);
          ts = st.mtimeMs;
        }
        if (now - ts > maxAgeMs) {
          await fs.promises.rm(fullPath, { force: true });
          removedRuns += 1;
        } else {
          kept.push({ fullPath, ts });
        }
      } catch {
        // Best-effort pruning.
      }
    }
    if (maxEntries > 0 && kept.length > maxEntries) {
      kept.sort((a, b) => a.ts - b.ts);
      const excess = kept.slice(0, kept.length - maxEntries);
      for (const item of excess) {
        await fs.promises.rm(item.fullPath, { force: true }).catch(() => {});
        removedRuns += 1;
      }
    }
  } catch {
    // Runs directory does not exist yet.
  }

  const outputsRoot = path.join(stateDir, 'delegate-outputs');
  try {
    const entries = await fs.promises.readdir(outputsRoot, { withFileTypes: true });
    const keptDirs: Array<{ fullPath: string; ts: number }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const fullPath = path.join(outputsRoot, entry.name);
      try {
        const dirStat = await fs.promises.stat(fullPath);
        let latestMtimeMs = dirStat.mtimeMs;
        const files = await fs.promises.readdir(fullPath, { withFileTypes: true }).catch(() => []);
        for (const f of files) {
          const fStat = await fs.promises.stat(path.join(fullPath, f.name)).catch(() => null);
          if (fStat && fStat.mtimeMs > latestMtimeMs) {
            latestMtimeMs = fStat.mtimeMs;
          }
        }
        if (now - latestMtimeMs > maxAgeMs) {
          await fs.promises.rm(fullPath, { recursive: true, force: true });
          removedOutputDirs += 1;
        } else {
          keptDirs.push({ fullPath, ts: latestMtimeMs });
        }
      } catch {
        // Best-effort pruning.
      }
    }
    if (maxEntries > 0 && keptDirs.length > maxEntries) {
      keptDirs.sort((a, b) => a.ts - b.ts);
      const excess = keptDirs.slice(0, keptDirs.length - maxEntries);
      for (const item of excess) {
        await fs.promises.rm(item.fullPath, { recursive: true, force: true }).catch(() => {});
        removedOutputDirs += 1;
      }
    }
  } catch {
    // Outputs directory does not exist yet.
  }

  return { removedRuns, removedOutputDirs };
}

const DELEGATE_DEFAULT_IDLE_TIMEOUT_MS = DEFAULT_TURN_IDLE_TIMEOUT_MS;
const DELEGATE_HARD_MAX_TIMEOUT_MS = 60 * 60_000;
const DELEGATE_MIN_HARD_TIMEOUT_MS = 500;
const DELEGATE_DEFAULT_HEARTBEAT_MS = 30_000;
const DELEGATE_MAX_DEPTH = 3;
const CHILD_PLACEHOLDER_THROTTLE_MS = 1_200;

function resolveDelegateIdleTimeoutMs(explicitMs?: number): number {
  if (typeof explicitMs === 'number' && Number.isFinite(explicitMs) && explicitMs >= 0) {
    return explicitMs === 0
      ? 0
      : Math.min(Math.max(Math.floor(explicitMs), 100), DELEGATE_HARD_MAX_TIMEOUT_MS);
  }
  const rawEnv = process.env.BUBAI_DELEGATE_IDLE_TIMEOUT_MS;
  if (rawEnv !== undefined && rawEnv.trim() !== '') {
    const envMs = Number(rawEnv);
    if (Number.isFinite(envMs) && envMs >= 0) {
      return envMs === 0
        ? 0
        : Math.min(Math.max(Math.floor(envMs), 100), DELEGATE_HARD_MAX_TIMEOUT_MS);
    }
  }
  return DELEGATE_DEFAULT_IDLE_TIMEOUT_MS;
}

function resolveDelegateHeartbeatMs(): number {
  const envMs = Number(process.env.BUBAI_DELEGATE_HEARTBEAT_MS);
  if (Number.isFinite(envMs) && envMs > 0) {
    return Math.max(50, Math.floor(envMs));
  }
  return DELEGATE_DEFAULT_HEARTBEAT_MS;
}

const DELEGATE_MILESTONE_MAX_LEN = 64;
const DELEGATE_RESULT_SUMMARY_MAX_LEN = 200;

export function extractDelegateResultSummary(
  raw: string | undefined,
  maxLen = DELEGATE_RESULT_SUMMARY_MAX_LEN,
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  const withoutCode = trimmed.replace(/```[\s\S]*?```/g, '\n');
  const picked: string[] = [];
  for (const rawLine of withoutCode.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    if (/^\|?[\s:|-]+\|?$/.test(line) || /^[-=*_]{3,}$/.test(line)) continue;
    for (;;) {
      const next = line.replace(/^(?:[#>]+\s*|(?:[-*+•]|\d+[.)])\s+)/, '').trimStart();
      if (next === line) break;
      line = next;
    }
    line = line
      .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/[*_`~]+/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!line || /^[\p{P}\p{S}\s]+$/u.test(line)) continue;
    picked.push(line);
    if (picked.length >= 2 || picked.join(' ').length >= maxLen) break;
  }

  const joined = picked.join(' ').replace(/\s+/g, ' ').trim();
  if (!joined) return undefined;
  if (joined.length <= maxLen) return joined;
  return `${joined.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function deriveDelegateMilestoneTitle(prompt: string): string {
  const firstLine = prompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? '';
  if (!firstLine) return '';

  let cleaned = firstLine;
  // Strip repeated leading markdown prefixes (headings, blockquotes, list bullets/numbers).
  for (;;) {
    const next = cleaned
      .replace(/^(?:[#>]+\s*|(?:[-*+]|\d+[.)])\s+)/, '')
      .trimStart();
    if (next === cleaned) break;
    cleaned = next;
  }
  // Convert markdown links `[label](url)` -> `label`, then strip inline formatting symbols.
  cleaned = cleaned
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_`~]+/g, '')
    .trim();
  // Strip leading `STAGE: <NAME> —` / `STAGE: <NAME> -` / `STAGE: <NAME>:` prefix.
  const withoutStage = cleaned
    .replace(/^STAGE\s*[:：]\s*[A-Za-z0-9_-]+(?:\s*[—–\-:：|]+\s*|\s+)/i, '')
    .trim();
  if (withoutStage) cleaned = withoutStage;

  cleaned = cleaned.replace(/\s+/g, ' ').trim();
  if (!cleaned) {
    cleaned = firstLine.replace(/[*_`~#>]+/g, '').replace(/\s+/g, ' ').trim();
  }
  if (cleaned.length <= DELEGATE_MILESTONE_MAX_LEN) return cleaned;
  return `${cleaned.slice(0, DELEGATE_MILESTONE_MAX_LEN - 1).trimEnd()}…`;
}

function progressStepIcon(status: AgentProgressStepStatus): string {
  if (status === 'done') return '✅';
  if (status === 'failed') return '❌';
  if (status === 'cancelled') return '⏹️';
  return '🔄';
}

export function formatDelegatedPlaceholderMarkdown(
  prompt: string,
  startedAt: number,
  snapshot?: AgentProgressSnapshot,
  milestoneTitle?: string,
): string {
  const briefPreview = milestoneTitle || deriveDelegateMilestoneTitle(prompt);
  const elapsedSec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  const steps = snapshot?.steps ?? [];
  const narrative = snapshot?.narrative ?? [];
  const stepCount = Math.max(snapshot?.toolCount ?? 0, steps.length);
  const headerMeta = stepCount > 0 ? ` *(${elapsedSec}s · ${stepCount} 步)*` : elapsedSec > 0 ? ` *(${elapsedSec}s)*` : '';
  const active = snapshot?.activeLabel?.trim();
  const lines: string[] = [
    `⏳ **${active || '正在执行委托任务…'}**${headerMeta}`,
  ];
  if (briefPreview) {
    lines.push(`> ${briefPreview}`);
  }
  const recentNarrative = narrative.slice(-4);
  if (recentNarrative.length > 0) {
    lines.push('');
    for (const item of recentNarrative) {
      lines.push(`- ${progressStepIcon(item.status)} ${item.text}`);
    }
  } else if (steps.length > 0) {
    const latestStep = steps[steps.length - 1]!;
    lines.push('');
    lines.push(`- ${progressStepIcon(latestStep.status)} ${latestStep.label}`);
  }
  return lines.join('\n');
}

export type DelegateTerminationStatus = 'cancelled' | 'timeout' | 'failed';

export interface ClassifyDelegateFailureInput {
  err: unknown;
  clientAborted?: boolean;
  controllerAborted?: boolean;
  abortReason?: unknown;
}

export interface DelegateFailureClassification {
  turnStatus: DelegateTerminationStatus;
  clientAborted: boolean;
  reasonText: string;
  errText: string;
}

const RAW_CANCEL_REASON_RE =
  /^(?:delegate client disconnected|delegate aborted|aborted|aborterror|(?:the|this) operation was aborted|signal is aborted without reason)\.?$/i;

const DELEGATE_TIMEOUT_REASON_RE = /timed out|exceeded maximum duration/i;

function isDelegateTimeoutReason(reason: unknown, text: string): boolean {
  if (
    reason &&
    typeof reason === 'object' &&
    (reason as { name?: unknown }).name === 'TimeoutError'
  ) {
    return true;
  }
  return DELEGATE_TIMEOUT_REASON_RE.test(text);
}

export function classifyDelegateFailure(
  input: ClassifyDelegateFailureInput,
): DelegateFailureClassification {
  const errText =
    (input.err instanceof Error ? input.err.message : String(input.err ?? '')).trim() ||
    'Unknown error';
  const abortReasonText =
    input.abortReason instanceof Error
      ? input.abortReason.message.trim()
      : input.abortReason !== undefined && input.abortReason !== null
        ? String(input.abortReason).trim()
        : '';
  const reasonText = abortReasonText || errText;

  if (input.clientAborted) {
    return {
      turnStatus: 'cancelled',
      clientAborted: true,
      reasonText,
      errText,
    };
  }

  if (input.controllerAborted) {
    if (isDelegateTimeoutReason(input.abortReason, abortReasonText || errText)) {
      return {
        turnStatus: 'timeout',
        clientAborted: false,
        reasonText,
        errText,
      };
    }
    return {
      turnStatus: 'cancelled',
      clientAborted: false,
      reasonText,
      errText,
    };
  }

  if (/delegate client disconnected|delegate aborted/i.test(reasonText)) {
    return {
      turnStatus: 'cancelled',
      clientAborted: /delegate client disconnected/i.test(reasonText),
      reasonText,
      errText,
    };
  }

  return {
    turnStatus: 'failed',
    clientAborted: false,
    reasonText,
    errText,
  };
}

export interface FormatDelegatedTerminationInput {
  turnStatus: DelegateTerminationStatus;
  clientAborted?: boolean;
  elapsedSec: number;
  milestoneLabel?: string;
  reasonText?: string;
  errText?: string;
}

export interface DelegatedTerminationCardPayload {
  status: 'interrupted' | 'timeout' | 'failed';
  summary: string;
  content: string;
}

export function formatDelegatedTerminationMarkdown(
  input: FormatDelegatedTerminationInput,
): DelegatedTerminationCardPayload {
  const elapsedSec = Math.max(0, Math.floor(input.elapsedSec));
  const milestone = input.milestoneLabel?.trim() || '';

  if (input.turnStatus === 'cancelled') {
    const header = `⏹️ **委托任务已取消** *(${elapsedSec}s)*`;
    if (input.clientAborted) {
      const lines = [header];
      if (milestone) {
        lines.push(`> ${milestone}`);
      }
      lines.push('', '调用方已提前中止本次委托进程（可能已调整参数重派）。');
      return {
        status: 'interrupted',
        summary: '调用方已提前中止本次委托进程',
        content: lines.join('\n'),
      };
    }

    const lines = [header, `> ${milestone || '本次委托任务已被取消'}`];
    const extraReason = input.reasonText?.trim() || '';
    if (extraReason && !RAW_CANCEL_REASON_RE.test(extraReason)) {
      lines.push('', extraReason);
    }
    return {
      status: 'interrupted',
      summary: '委托任务已取消',
      content: lines.join('\n'),
    };
  }

  if (input.turnStatus === 'timeout') {
    const detail = input.reasonText?.trim() || input.errText?.trim() || '委托任务已超时';
    const quoted = detail.replace(/\r?\n/g, '\n> ');
    return {
      status: 'timeout',
      summary: detail.slice(0, 240),
      content: `⏱️ **委托任务已超时**\n\n> ${quoted}`,
    };
  }

  const detail = input.errText?.trim() || input.reasonText?.trim() || 'Unknown error';
  const quoted = detail.replace(/\r?\n/g, '\n> ');
  return {
    status: 'failed',
    summary: detail.slice(0, 240),
    content: `❌ **委托任务执行失败**\n\n> ${quoted}`,
  };
}

const POST_RATE_LIMIT_MAX = 20;
const POST_RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;
const POST_MAX_FILES = 16;
const POST_MAX_TOTAL_BYTES = 64 * 1024 * 1024;

function sendRawDaemonCommand<T>(command: string, sock: string, timeoutMs: number): Promise<T | null> {
  return new Promise((resolve, reject) => {
    const req = net.createConnection(sock, () => req.write(command + '\n'));
    let body = '';
    req.setEncoding('utf8').on('data', part => { body += part; });
    req.on('end', () => {
      if (!body.trim()) {
        resolve(null);
        return;
      }
      try {
        const response = JSON.parse(body);
        if (response.error) throw new Error(response.error);
        resolve(response as T);
      } catch (err) { reject(err); }
    });
    req.on('error', (err: NodeJS.ErrnoException) => {
      if (
        err.code === 'ENOENT' ||
        err.code === 'ECONNREFUSED' ||
        err.code === 'ECONNRESET' ||
        err.code === 'EPIPE'
      ) {
        resolve(null);
      } else {
        reject(err);
      }
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('Local bridge did not respond')));
  });
}

async function readSafeRegularFile(filePath: string, maxBytes: number, label = filePath): Promise<Buffer<ArrayBuffer>> {
  const resolved = path.resolve(filePath);
  const lstat = await fs.promises.lstat(resolved);
  if (lstat.isSymbolicLink() || !lstat.isFile() || lstat.nlink > 1) {
    throw new Error(`Attachment must be a regular non-symlink file without hardlinks: ${label}`);
  }
  if (lstat.size > maxBytes) {
    throw new Error('Attachments exceed 64 MiB limit');
  }
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const fd = await fs.promises.open(resolved, openFlags);
  try {
    const fstat = await fd.stat();
    if (!fstat.isFile() || fstat.nlink > 1 || fstat.ino !== lstat.ino || fstat.dev !== lstat.dev) {
      throw new Error(`Attachment must be a regular non-symlink file without hardlinks: ${label}`);
    }
    if (fstat.size > maxBytes) {
      throw new Error('Attachments exceed 64 MiB limit');
    }
    const bytes = Buffer.alloc(fstat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return offset === bytes.length ? bytes : bytes.subarray(0, offset);
  } finally {
    await fd.close();
  }
}

function sendDaemonCommand(command: string, timeoutMs: number): Promise<Status | null> {
  return sendRawDaemonCommand<Status>(command, socketPath(), timeoutMs);
}

export async function postViaDaemon(
  payload: DaemonPostRequest,
  customSocketPath?: string,
): Promise<DaemonPostResponse> {
  const sock = customSocketPath || socketPath();
  const response = await sendRawDaemonCommand<DaemonPostResponse>('post ' + JSON.stringify(payload), sock, 35_000);
  if (!response?.ok) throw new Error('Local bridge is not running or did not accept the post request.');
  return response;
}

export async function historyViaDaemon(
  payload: DaemonHistoryRequest,
  customSocketPath?: string,
): Promise<DaemonHistoryResponse> {
  const sock = customSocketPath || socketPath();
  const response = await sendRawDaemonCommand<DaemonHistoryResponse>('history ' + JSON.stringify(payload), sock, 15_000);
  if (!response?.ok) throw new Error('Local bridge is not running or did not accept the history request.');
  return response;
}

export async function searchViaDaemon(
  payload: DaemonSearchRequest,
  customSocketPath?: string,
): Promise<DaemonSearchResponse> {
  const sock = customSocketPath || socketPath();
  const response = await sendRawDaemonCommand<DaemonSearchResponse>('search ' + JSON.stringify(payload), sock, 15_000);
  if (!response?.ok) throw new Error('Local bridge is not running or did not accept the search request.');
  return response;
}

export async function threadsViaDaemon(
  payload: DaemonThreadsRequest,
  customSocketPath?: string,
): Promise<DaemonThreadsResponse> {
  const sock = customSocketPath || socketPath();
  const response = await sendRawDaemonCommand<DaemonThreadsResponse>('threads ' + JSON.stringify(payload), sock, 15_000);
  if (!response?.ok) throw new Error('Local bridge is not running or did not accept the threads request.');
  return response;
}

export async function pinsViaDaemon(
  payload: DaemonPinsRequest,
  customSocketPath?: string,
): Promise<DaemonPinsResponse> {
  const sock = customSocketPath || socketPath();
  const response = await sendRawDaemonCommand<DaemonPinsResponse>('pins ' + JSON.stringify(payload), sock, 15_000);
  if (!response?.ok) throw new Error('Local bridge is not running or did not accept the pins request.');
  return response;
}

export async function canvasViaDaemon(
  payload: DaemonCanvasRequest,
  customSocketPath?: string,
): Promise<DaemonCanvasResponse> {
  const sock = customSocketPath || socketPath();
  const response = await sendRawDaemonCommand<DaemonCanvasResponse>('canvas ' + JSON.stringify(payload), sock, 15_000);
  if (!response?.ok) throw new Error('Local bridge is not running or did not accept the canvas request.');
  return response;
}

export async function handoffViaDaemon(
  payload: DaemonHandoffRequest,
  customSocketPath?: string,
): Promise<DaemonHandoffResponse> {
  const sock = customSocketPath || socketPath();
  const response = await sendRawDaemonCommand<DaemonHandoffResponse>('handoff ' + JSON.stringify(payload), sock, 15_000);
  if (!response?.ok) throw new Error('Local bridge is not running or did not accept the handoff request.');
  return response;
}

export async function readViaDaemon(
  payload: DaemonReadRequest,
  customSocketPath?: string,
): Promise<DaemonReadResponse> {
  const sock = customSocketPath || socketPath();
  const response = await sendRawDaemonCommand<DaemonReadResponse>('read ' + JSON.stringify(payload), sock, 35_000);
  if (!response?.ok) throw new Error('Local bridge is not running or did not accept the read request.');
  return response;
}

export async function scheduleViaDaemon(
  payload: DaemonScheduleRequest,
  customSocketPath?: string,
): Promise<Record<string, unknown>> {
  const sock = customSocketPath || socketPath();
  const response = await sendRawDaemonCommand<Record<string, unknown>>('schedule ' + JSON.stringify(payload), sock, 15_000);
  if (!response?.ok) throw new Error('Local bridge is not running or did not accept the schedule request.');
  return response;
}

export async function imChatsViaDaemon(
  payload: DaemonImChatsRequest,
  customSocketPath?: string,
): Promise<DaemonImChatsResponse> {
  const sock = customSocketPath || socketPath();
  const response = await sendRawDaemonCommand<DaemonImChatsResponse>('im-chats ' + JSON.stringify(payload), sock, 15_000);
  if (!response?.ok) throw new Error('Local bridge is not running or did not accept the im-chats request.');
  return response;
}

export async function imSendViaDaemon(
  payload: DaemonImSendRequest,
  customSocketPath?: string,
): Promise<DaemonImSendResponse> {
  const sock = customSocketPath || socketPath();
  const response = await sendRawDaemonCommand<DaemonImSendResponse>('im-send ' + JSON.stringify(payload), sock, 120_000);
  if (!response?.ok) throw new Error('Local bridge is not running or did not accept the im-send request.');
  return response;
}

export async function staticExposeViaDaemon(
  payload: DaemonStaticExposeRequest,
  customSocketPath?: string,
): Promise<DaemonStaticExposeResponse> {
  const sock = customSocketPath || socketPath();
  const response = await sendRawDaemonCommand<DaemonStaticExposeResponse>(
    'static-expose ' + JSON.stringify(payload),
    sock,
    120_000,
  );
  if (!response?.ok) {
    const err = new Error(
      response?.error || 'Local bridge is not running or did not accept the static-expose request.',
    ) as Error & { status?: number };
    if (typeof response?.status === 'number') err.status = response.status;
    throw err;
  }
  return response;
}

function formatDaemonIpcError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const status = typeof (error as { status?: unknown })?.status === 'number'
    ? (error as { status: number }).status
    : undefined;
  if (status !== undefined && !message.includes(String(status))) {
    return `HTTP ${status}: ${message}`;
  }
  return message;
}

function sendDelegateDaemonCommand(
  command: string,
  sock: string,
  watchdogMs: number,
): Promise<DaemonDelegateResponse | null> {
  return new Promise((resolve, reject) => {
    const req = net.createConnection(sock, () => req.write(command + '\n'));
    let buffer = '';
    let settled = false;
    const finishResolve = (val: DaemonDelegateResponse | null) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const handleFrame = (rawLine: string) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(trimmed) as Record<string, unknown>;
      } catch (err) {
        req.destroy();
        finishReject(err);
        return;
      }
      if (frame && frame.type === 'heartbeat') {
        req.setTimeout(watchdogMs);
        return;
      }
      if (frame && typeof frame.error === 'string') {
        finishReject(new Error(frame.error));
        return;
      }
      finishResolve(frame as unknown as DaemonDelegateResponse);
    };

    req.setEncoding('utf8').on('data', (chunk: string) => {
      buffer += chunk;
      let newlineIdx = buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        handleFrame(line);
        if (settled) return;
        newlineIdx = buffer.indexOf('\n');
      }
    });
    req.on('end', () => {
      if (settled) return;
      if (buffer.trim()) {
        // Backward compatibility: older daemon sends a single JSON object without trailing newline.
        handleFrame(buffer);
        return;
      }
      finishResolve(null);
    });
    req.on('error', (err: NodeJS.ErrnoException) => {
      if (settled) return;
      if (
        err.code === 'ENOENT' ||
        err.code === 'ECONNREFUSED' ||
        err.code === 'ECONNRESET' ||
        err.code === 'EPIPE'
      ) {
        finishResolve(null);
      } else {
        finishReject(err);
      }
    });
    req.setTimeout(watchdogMs, () => req.destroy(new Error('Local bridge did not respond')));
  });
}

export async function delegateViaDaemon(
  payload: DaemonDelegateRequest,
  customSocketPath?: string,
): Promise<DaemonDelegateResponse> {
  const sock = customSocketPath || socketPath();
  const authenticatedPayload: DaemonDelegateRequest =
    payload.token !== undefined
      ? payload
      : { ...payload, token: signLocalCliDelegateToken() };
  if (payload.action === 'list') {
    const response = await sendRawDaemonCommand<DaemonDelegateResponse>(
      'delegate ' + JSON.stringify(authenticatedPayload),
      sock,
      25_000,
    );
    if (!response?.ok) throw new Error('Local bridge is not running or did not accept the delegate request.');
    return response;
  }
  const wirePayload: DaemonDelegateRequest = {
    ...authenticatedPayload,
    streamKeepalive: authenticatedPayload.streamKeepalive ?? true,
  };
  const hbIntervalMs = resolveDelegateHeartbeatMs();
  const heartbeatWatchdogMs = Math.max(120_000, hbIntervalMs * 4);
  const response = await sendDelegateDaemonCommand(
    'delegate ' + JSON.stringify(wirePayload),
    sock,
    heartbeatWatchdogMs,
  );
  if (!response?.ok) throw new Error('Local bridge is not running or did not accept the delegate request.');
  return response;
}

export type StopDaemonSource =
  | 'cli'
  | 'desktop-stop'
  | 'desktop-start'
  | 'desktop-restart'
  | 'desktop-takeover'
  | 'start-recovery';

export interface StopDaemonOptions {
  source?: StopDaemonSource;
  allowDowngrade?: boolean;
}

export async function stopDaemon(options?: StopDaemonOptions): Promise<Status | null> {
  const running = await daemonRequest(false);
  if (!running) return null;
  const allowDowngrade = Boolean(options?.allowDowngrade);
  if (running.supportsSafeStop) {
    return sendDaemonCommand(
      'stop ' +
        JSON.stringify({
          version: currentCliVersion(),
          source: options?.source ?? 'cli',
          allowDowngrade,
        }),
      3000,
    );
  }
  if (!allowDowngrade && running.version && isOlderSemver(currentCliVersion(), running.version)) {
    throw new Error(
      `Refused stop from older CLI v${currentCliVersion()} while bridge v${running.version} (PID ${running.pid}) is running.`,
    );
  }
  return sendDaemonCommand('stop', 3000);
}

export function daemonRequest(stop = false) {
  return stop
    ? stopDaemon({ source: 'cli', allowDowngrade: true })
    : sendDaemonCommand('status', 3000);
}

export function drainDaemon(timeoutMs?: number) {
  const payload = timeoutMs !== undefined ? JSON.stringify({ timeoutMs }) : '{}';
  return sendDaemonCommand('drain ' + payload, 5000);
}

export function restartDaemon(
  payload: {
    execPath?: string;
    entry?: string;
    args: string[];
    timeoutMs?: number;
    version?: string;
    allowDowngrade?: boolean;
    testVersion?: string;
  },
) {
  const wirePayload =
    payload.testVersion !== undefined || !payload.execPath || !process.env.BUBAI_TEST_CLI_VERSION
      ? payload
      : { ...payload, testVersion: process.env.BUBAI_TEST_CLI_VERSION };
  return sendDaemonCommand('restart ' + JSON.stringify(wirePayload), 5000);
}

export async function activateOnDaemon(ids: string[]) {
  const response = await sendDaemonCommand('activate ' + JSON.stringify(ids), activationTimeoutMs + 5000);
  if (!response?.supportsActivation) throw new Error('The bridge changed during activation. Retry the add command.');
}

async function clearStaleSocket() {
  if (process.platform === 'win32') return;
  const socket = socketPath();
  const stale = fs.lstatSync(socket, { throwIfNoEntry: false });
  if (stale?.isSocket() && !await daemonRequest(false)) {
    const current = fs.lstatSync(socket, { throwIfNoEntry: false });
    if (current?.ino === stale.ino) fs.rmSync(socket, { force: true });
  }
}

export function pruneExpiredDelegateSessionsMap(params: {
  sessions: Map<string, { sessionId: string; updatedAt: number }>;
  pool: Pick<DirectSessionPool, 'isInFlight' | 'evict'>;
  isKeyActive?: (key: string) => boolean;
  ttlMs: number;
  now?: number;
}): string[] {
  const now = params.now ?? Date.now();
  const evicted: string[] = [];
  for (const [key, entry] of params.sessions) {
    // Never evict a pooled CLI process while a delegated turn is still executing on this key;
    // refresh updatedAt so idle TTL starts counting cleanly only after the active turn finishes.
    if (params.pool.isInFlight(key) || params.isKeyActive?.(key)) {
      entry.updatedAt = now;
      continue;
    }
    if (now - entry.updatedAt > params.ttlMs) {
      params.sessions.delete(key);
      params.pool.evict(key);
      evicted.push(key);
    }
  }
  return evicted;
}

export async function runDaemon(
  options: BotmuxBridgeOptions & { includeDesktopBotmux?: boolean; includePi?: boolean },
  mode: RuntimeMode,
  concurrency?: number,
  selectedAgents?: string[],
) {
  const online = new Set<string>();
  const daemonStateDir = options.stateDir || path.dirname(getConfigPath());
  const postSecret = loadOrCreatePostSecret(daemonStateDir);
  const turnSendLedger = openTurnSendLedger(daemonStateDir);
  let lastDelegatePruneAt = Date.now();
  void pruneDelegateArtifacts(daemonStateDir).catch(() => {});
  void pruneCrossDaemonTurnActivity(daemonStateDir).catch(() => {});
  const finalPostLocks = new Map<string, Promise<void>>();
  const postRateLimits = new Map<string, { count: number; windowStart: number }>();
  const lastCrossDaemonActivityTouch = new Map<string, number>();

  function touchTurnActivityAcrossDaemons(turnId: string | undefined, minIntervalMs = 0) {
    if (!turnId) return;
    if (bridge?.touchTurnActivity?.(turnId)) return;
    const now = Date.now();
    if (minIntervalMs > 0) {
      const prev = lastCrossDaemonActivityTouch.get(turnId) ?? 0;
      if (now - prev < minIntervalMs) return;
    }
    lastCrossDaemonActivityTouch.set(turnId, now);
    if (lastCrossDaemonActivityTouch.size > 256) {
      const oldestKey = lastCrossDaemonActivityTouch.keys().next().value;
      if (oldestKey) lastCrossDaemonActivityTouch.delete(oldestKey);
    }
    touchCrossDaemonTurnActivity(daemonStateDir, turnId, now);
  }

  async function withTurnFinalLock<T>(turnId: string, fn: () => Promise<T>): Promise<T> {
    const prev = finalPostLocks.get(turnId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.catch(() => {}).then(() => gate);
    finalPostLocks.set(turnId, tail);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (finalPostLocks.get(turnId) === tail) {
        finalPostLocks.delete(turnId);
      }
    }
  }
  const delegatePool = new DirectSessionPool();
  const workspaceTracker = new WorkspaceTracker();
  const envSessionIdleMs = Number(process.env.BUBAI_DIRECT_SESSION_IDLE_MS);
  const delegateSessionTtlMs =
    Number.isFinite(envSessionIdleMs) && envSessionIdleMs > 0 ? envSessionIdleMs : 15 * 60_000;
  const delegateSessions = new Map<string, { sessionId: string; updatedAt: number }>();
  const activeDelegateSessionCounts = new Map<string, number>();
  const delegateLimiters = new Map<string, { concurrency: number; limiter: TurnLimiter }>();
  const acquireActiveDelegateSession = (key: string) => {
    activeDelegateSessionCounts.set(key, (activeDelegateSessionCounts.get(key) ?? 0) + 1);
  };
  const releaseActiveDelegateSession = (key: string) => {
    const next = (activeDelegateSessionCounts.get(key) ?? 0) - 1;
    if (next <= 0) activeDelegateSessionCounts.delete(key);
    else activeDelegateSessionCounts.set(key, next);
  };
  let bridge: Awaited<ReturnType<typeof startRuntime>> | undefined;
  let draining = false;
  let restartScheduled = false;
  let bridgeState: 'starting' | 'connecting' | 'online' | 'disconnected' | 'reconnecting' | 'draining' | 'stopped' = 'starting';
  let reconnectAttempt = 0;

  function recordBridgeState(
    toState: typeof bridgeState,
    extra?: { reconnectAttempt?: number },
  ) {
    if (toState === bridgeState && extra?.reconnectAttempt === undefined) return;
    const fromState = bridgeState;
    bridgeState = toState;
    const onlineAgents = online.size;
    const attempt = extra?.reconnectAttempt ?? reconnectAttempt;
    cliLogger.info('bridge_state_changed', {
      from_state: fromState,
      to_state: toState,
      online_agents: onlineAgents,
      reconnect_attempt: attempt,
    });
    trackCliEvent('bridge_state_changed', {
      from_state: fromState,
      to_state: toState,
      online_agents: onlineAgents,
      reconnect_attempt: attempt,
    });
  }

  function pruneExpiredDelegateSessions(now = Date.now()) {
    pruneExpiredDelegateSessionsMap({
      sessions: delegateSessions,
      pool: delegatePool,
      isKeyActive: (key) => (activeDelegateSessionCounts.get(key) ?? 0) > 0,
      ttlMs: delegateSessionTtlMs,
      now,
    });
  }

  function delegateLimiterFor(agent: { externalId: string; concurrency?: number }): TurnLimiter {
    const limit = agent.concurrency ?? concurrency ?? 10;
    const cached = delegateLimiters.get(agent.externalId);
    if (cached && cached.concurrency === limit) return cached.limiter;
    const limiter = new TurnLimiter(limit);
    delegateLimiters.set(agent.externalId, { concurrency: limit, limiter });
    return limiter;
  }

  function status(): Status {
    const skipped = bridge?.skippedAgents ?? [];
    return {
      version: currentCliVersion(),
      supportsActivation: true,
      supportsDirectPresets: true,
      supportsToolHydration: true,
      supportsDrain: true,
      supportsSafeStop: true,
      ...(draining ? { draining: true } : {}),
      ...(restartScheduled ? { restartScheduled: true } : {}),
      activeTurns: bridge?.activeTurnCount() ?? 0,
      ...(skipped.length > 0 ? { skippedAgents: skipped } : {}),
      state: bridge && bridge.agentIds.every(id => online.has(id)) ? 'online' : 'connecting',
      mode: bridge?.mode ?? mode,
      pid: process.pid,
      online: online.size,
      directAgents: bridge?.directIds.filter(id => online.has(id)) ?? [],
      piAgents: bridge?.piIds.filter(id => online.has(id)) ?? [],
    };
  }

  async function activate(command: string) {
    const ids: unknown = JSON.parse(command.slice('activate '.length));
    if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string' || !id)) {
      throw new Error('Expected a list of configured agent IDs');
    }
    const deadline = Date.now() + activationTimeoutMs;
    while (!closing && !bridge && Date.now() < deadline) await delay(100);
    if (!bridge || closing) throw new Error('Bridge unavailable during agent activation');
    await bridge.activateAgents(ids);
    while (!closing && Date.now() < deadline) {
      if (ids.every(id => online.has(bridge!.agentIdFor(id) ?? ''))) return;
      await delay(100);
    }
    throw new Error('The gateway did not confirm the added agents online. Check bridge.log and retry.');
  }

  const consumeTurnRateLimit = (turnId: string) => {
    const now = Date.now();
    for (const [turnKey, entry] of postRateLimits) {
      if (now - entry.windowStart >= POST_RATE_LIMIT_WINDOW_MS) {
        postRateLimits.delete(turnKey);
      }
    }
    const bucket = postRateLimits.get(turnId);
    if (bucket && now - bucket.windowStart < POST_RATE_LIMIT_WINDOW_MS) {
      if (bucket.count >= POST_RATE_LIMIT_MAX) {
        throw new Error(`Proactive post rate limit exceeded (max ${POST_RATE_LIMIT_MAX} per hour for this turn)`);
      }
      bucket.count += 1;
    } else {
      postRateLimits.set(turnId, { count: 1, windowStart: now });
    }
  };

  const uploadPostFiles = async (
    claims: { botId: string; uploadBotId?: string; turnId: string },
    sdk: NonNullable<ReturnType<NonNullable<typeof bridge>['sdkFor']>>,
    filePaths: string[],
    text: string,
  ) => {
    const uploadBotId = claims.uploadBotId || claims.botId;
    const uploadSdk = bridge?.sdkFor(uploadBotId) ?? sdk;
    const attachments: MessageAttachment[] = [];
    const uploadedWithLocalPath: InlineImageAttachmentLike[] = [];
    const uploadedBuffers: Array<{ name: string; bytes: Buffer<ArrayBuffer> }> = [];
    let totalBytes = 0;
    for (const filePath of filePaths) {
      const resolved = path.resolve(filePath);
      const bytes = await readSafeRegularFile(resolved, POST_MAX_TOTAL_BYTES - totalBytes, filePath);
      totalBytes += bytes.length;
      if (totalBytes > POST_MAX_TOTAL_BYTES) throw new Error('Attachments exceed 64 MiB limit');
      const mimeType = detectUploadMimeType(resolved);
      const form = new FormData();
      form.set('file', new File([bytes], path.basename(resolved), { type: mimeType }));
      let uploaded: MessageAttachment;
      try {
        uploaded = await uploadSdk.uploadFile(form, { turnId: claims.turnId, signal: AbortSignal.timeout(30_000) });
      } catch (err) {
        if ((err as { status?: number })?.status === 403 && turnSendLedger.hasFinal(claims.turnId)) {
          throw new Error(
            'Cannot upload --file after --kind final has settled this turn. Attach files before or with --kind final, or post a text-only follow-up.',
          );
        }
        throw err;
      }
      attachments.push(uploaded);
      uploadedBuffers.push({ name: uploaded.name, bytes });
      uploadedWithLocalPath.push({
        name: uploaded.name,
        url: uploaded.url,
        mimeType: uploaded.mimeType,
        localPath: resolved,
      });
    }
    const finalContent =
      text && attachments.length
        ? rewriteInlineMarkdownImageUrls(text, uploadedWithLocalPath)
        : text;
    return { attachments, uploadedBuffers, finalContent };
  };

  async function handlePost(command: string): Promise<DaemonPostResponse> {
    const raw = JSON.parse(command.slice('post '.length)) as Partial<DaemonPostRequest>;
    if (!raw || typeof raw !== 'object' || typeof raw.token !== 'string' || !raw.token) {
      throw new Error('Missing BUBAI_POST_TOKEN');
    }
    const claims = verifyPostToken(postSecret, raw.token);
    const kind: TurnSendPostKind = raw.kind ?? 'auxiliary';
    if (kind !== 'progress' && kind !== 'auxiliary' && kind !== 'final') {
      throw new Error(`Invalid --kind "${String(raw.kind)}". Expected progress, auxiliary, or final.`);
    }
    const replyToId = typeof raw.replyToId === 'string' && raw.replyToId.trim() ? raw.replyToId.trim() : undefined;
    const explicitThreadId =
      typeof raw.threadId === 'string' && raw.threadId.trim() ? raw.threadId.trim() : undefined;
    const text = typeof raw.text === 'string' ? raw.text.trim() : '';
    const filePaths = Array.isArray(raw.files) ? raw.files.filter((f): f is string => typeof f === 'string' && f.trim().length > 0) : [];

    if (explicitThreadId && raw.topLevel) {
      throw new Error('Cannot combine --thread with --top-level.');
    }
    if (kind === 'progress' && filePaths.length > 0) {
      throw new Error('Cannot attach --file with --kind progress; use --kind auxiliary or --kind final to send files.');
    }
    if (kind === 'progress' && raw.topLevel) {
      throw new Error('Cannot use --top-level with --kind progress; use --kind auxiliary to post a standalone top-level message.');
    }
    if (kind === 'progress' && explicitThreadId) {
      throw new Error('Cannot use --thread with --kind progress; use --kind auxiliary to post into a thread.');
    }
    if (kind === 'final' && explicitThreadId) {
      throw new Error(
        'Cannot use --thread with --kind final; publish --kind final first, then post details with --kind auxiliary --thread self.',
      );
    }
    if (kind === 'progress' && turnSendLedger.hasFinal(claims.turnId)) {
      throw new Error('Cannot send --kind progress after --kind final has already been published for this turn.');
    }

    const consumeRateLimit = () => consumeTurnRateLimit(claims.turnId);
    const uploadFilesForTurn = (sdk: NonNullable<ReturnType<NonNullable<typeof bridge>['sdkFor']>>) =>
      uploadPostFiles(claims, sdk, filePaths, text);

    if (!text && !filePaths.length && !(kind === 'final' && turnSendLedger.getStagedAttachments(claims.turnId).length > 0)) {
      throw new Error('Message text or --file is required');
    }
    if (filePaths.length > POST_MAX_FILES) throw new Error(`Too many attachments (max ${POST_MAX_FILES})`);
    const stdinAlias = findStdinAliasPath(filePaths);
    if (stdinAlias) throw new Error(`Cannot attach stdin alias "${stdinAlias}" via --file`);

    if (explicitThreadId === 'self' && claims.threadId) {
      throw new Error(
        'Cannot use --thread self inside an existing thread; reply directly with a single concise message instead of splitting into two.',
      );
    }

    const threadId = raw.topLevel
      ? null
      : explicitThreadId === 'self'
        ? (turnSendLedger.getFinal(claims.turnId)?.messageId ?? claims.turnId)
        : (explicitThreadId ?? claims.threadId ?? null);

    if (kind === 'final') {
      return await withTurnFinalLock(claims.turnId, async () => {
        // Idempotent final fence: if this turn already delivered a final reply, replay immediately without double-sending.
        const existingFinal = turnSendLedger.getFinal(claims.turnId);
        if (existingFinal) {
          return {
            ok: true,
            kind: 'final',
            deliveredVia: 'message',
            replayed: true,
            messageId: existingFinal.messageId,
            message: {
              id: existingFinal.messageId,
              channelId: claims.channelId,
              threadId,
              ...(replyToId ? { replyToId } : {}),
              content: existingFinal.content ?? text,
              attachments: existingFinal.attachments ?? [],
            },
          };
        }

        consumeRateLimit();
        const sdk = bridge?.sdkFor(claims.botId);
        if (!sdk) throw new Error(`Bot ${claims.botId} is not online on this local bridge`);

        const { attachments: uploadedAttachments, uploadedBuffers, finalContent } = await uploadFilesForTurn(sdk);
        const stagedAttachments = turnSendLedger.consumeStagedAttachments(claims.turnId);
        const attachments: MessageAttachment[] = [...uploadedAttachments];
        const existingAttachmentUrls = new Set(attachments.map((item) => item.url));
        for (const staged of stagedAttachments) {
          if (!existingAttachmentUrls.has(staged.url)) {
            existingAttachmentUrls.add(staged.url);
            attachments.push(staged);
          }
        }
        const fingerprint = computeMessageFingerprint({ content: finalContent, attachments });

        const configuredLocal = loadCliConfig().localAgents ?? [];
        const matchedLocal = configuredLocal.find((agent) => {
          const agentId = bridge?.agentIdFor(agent.externalId);
          return agentId === claims.botId || agent.externalId === claims.botId;
        });
        let resolvedSessionId = bridge?.activeTurnSessionId?.(claims.turnId);
        if (!resolvedSessionId) {
          try {
            const scope = normalizeServerUrl(options.serverUrl);
            resolvedSessionId = resolveFallbackSessionId({
              stateDir: daemonStateDir,
              scope,
              agentId: claims.botId,
              externalId: matchedLocal?.externalId,
              channelId: claims.channelId,
              threadId: claims.threadId ?? null,
              messageId: claims.turnId,
              sessions: openSessions(daemonStateDir),
            });
          } catch {
            // Best-effort sessionId enrichment
          }
        }
        const finalAdapterMeta: Record<string, unknown> = {
          adapter: 'bubai-cli-direct',
          ...(matchedLocal?.cliId ? { cliId: matchedLocal.cliId } : {}),
          ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
          messageKind: 'final',
          explicitFinal: true,
        };

        let settledMessage: DaemonPostResponse['message'] | undefined;
        let finalMessageId: string | undefined;
        let alreadySettledOnServer = false;

        try {
          const completed = await sdk.completeBotTurn(
            claims.turnId,
            {
              content: finalContent,
              status: 'completed',
              ...(attachments.length ? { attachments } : {}),
              adapterMeta: finalAdapterMeta,
            },
            { signal: AbortSignal.timeout(15_000) },
          );
          if (completed?.settled) {
            finalMessageId = completed.messageId || completed.message?.id || claims.turnId;
            settledMessage = completed.message ?? {
              id: finalMessageId,
              channelId: claims.channelId,
              threadId,
              content: finalContent,
              attachments,
            };
          } else if (completed?.settled === false && completed.message) {
            alreadySettledOnServer = true;
            finalMessageId = completed.message.id || completed.messageId || claims.turnId;
            settledMessage = {
              id: finalMessageId,
              channelId: completed.message.channelId || claims.channelId,
              threadId: completed.message.threadId ?? threadId,
              ...(completed.message.replyToId ? { replyToId: completed.message.replyToId } : {}),
              content: completed.message.content ?? '',
              attachments: completed.message.attachments ?? [],
            };
          }
        } catch (err) {
          const statusCode = (err as { status?: number }).status;
          if (statusCode !== 404 && statusCode !== 409 && statusCode !== 400) {
            throw err;
          }
        }

        if (!settledMessage || !finalMessageId) {
          const fallback = await sdk.sendBotMessage({
            botId: claims.botId,
            channelId: claims.channelId,
            threadId,
            ...(replyToId ? { replyToId } : {}),
            content: finalContent,
            standalone: true,
            ...(attachments.length ? { attachments } : {}),
            adapterMeta: finalAdapterMeta,
          });
          settledMessage = fallback.message;
          finalMessageId = fallback.message.id;
        }

        let persistedOutputPaths: string[] = [];
        if (!alreadySettledOnServer && uploadedBuffers.length > 0) {
          persistedOutputPaths = await persistOutputArtifactsToStore({
            stateDir: daemonStateDir,
            channelId: claims.channelId,
            messageId: finalMessageId,
            files: uploadedBuffers,
          }).catch(() => []);
        }

        turnSendLedger.recordFinal(claims.turnId, {
          fingerprint: alreadySettledOnServer
            ? computeMessageFingerprint({
                content: settledMessage.content,
                attachments: settledMessage.attachments,
              })
            : fingerprint,
          messageId: finalMessageId,
          deliveredAtMs: Date.now(),
          content: settledMessage.content,
          ...(settledMessage.attachments?.length ? { attachments: settledMessage.attachments } : {}),
          ...(persistedOutputPaths.length ? { persistedOutputPaths } : {}),
        });

        return {
          ok: true,
          kind: 'final',
          deliveredVia: 'message',
          replayed: alreadySettledOnServer,
          messageId: finalMessageId,
          message: settledMessage,
        };
      });
    }

    consumeRateLimit();
    const sdk = bridge?.sdkFor(claims.botId);
    if (!sdk) throw new Error(`Bot ${claims.botId} is not online on this local bridge`);

    if (kind === 'progress') {
      const fingerprint = computeMessageFingerprint({ content: text });
      const reported = await bridge?.reportExplicitProgress?.(claims.turnId, text);
      if (!reported) {
        touchTurnActivityAcrossDaemons(claims.turnId);
        const nowTs = Date.now();
        const snapshot = normalizeProgressSnapshot({
          activeLabel: text,
          toolCount: 1,
          steps: [{ id: `explicit:${nowTs}`, kind: 'phase', label: text, status: 'running' }],
          narrative: [{ id: `explicit:${nowTs}`, kind: 'phase', text, status: 'running' }],
          updatedAt: nowTs,
        });
        if (snapshot) {
          try {
            await sdk.sendBotProgress(claims.turnId, snapshot, AbortSignal.timeout(5_000), { merge: true });
          } catch (err) {
            const statusCode = (err as { status?: number }).status;
            if (statusCode !== 404 && statusCode !== 409) {
              throw err;
            }
          }
        }
      }

      turnSendLedger.recordPost(claims.turnId, {
        kind: 'progress',
        messageId: claims.turnId,
        ts: Date.now(),
        fingerprint,
        inPlace: true,
      });

      return {
        ok: true,
        kind: 'progress',
        inPlace: true,
        deliveredVia: 'progress_track',
        messageId: claims.turnId,
        message: {
          id: claims.turnId,
          channelId: claims.channelId,
          threadId,
          content: text,
        },
      };
    }

    const { attachments, uploadedBuffers, finalContent } = await uploadFilesForTurn(sdk);
    const fingerprint = computeMessageFingerprint({ content: finalContent, attachments });

    const res = await sdk.sendBotMessage({
      botId: claims.botId,
      channelId: claims.channelId,
      threadId,
      ...(replyToId ? { replyToId } : {}),
      content: finalContent,
      standalone: true,
      ...(attachments.length ? { attachments } : {}),
      adapterMeta: { messageKind: kind },
    });

    if (uploadedBuffers.length > 0 && res.message?.id) {
      await persistOutputArtifactsToStore({
        stateDir: daemonStateDir,
        channelId: claims.channelId,
        messageId: res.message.id,
        files: uploadedBuffers,
      }).catch(() => {});
    }

    turnSendLedger.recordPost(claims.turnId, {
      kind,
      messageId: res.message.id,
      ts: Date.now(),
      fingerprint,
    });
    touchTurnActivityAcrossDaemons(claims.turnId);

    return { ok: true, kind, deliveredVia: 'message', messageId: res.message.id, message: res.message };
  }

  async function handleHistory(command: string): Promise<DaemonHistoryResponse> {
    const raw = JSON.parse(command.slice('history '.length)) as Partial<DaemonHistoryRequest>;
    if (!raw || typeof raw !== 'object' || typeof raw.token !== 'string' || !raw.token) {
      throw new Error('Missing BUBAI_POST_TOKEN');
    }
    const claims = verifyPostToken(postSecret, raw.token);
    const sdk = bridge?.sdkFor(claims.botId);
    if (!sdk) throw new Error(`Bot ${claims.botId} is not online on this local bridge`);
    const explicitThreadId =
      typeof raw.threadId === 'string' && raw.threadId.trim() ? raw.threadId.trim() : undefined;
    const scope = raw.scope ?? 'current';
    if (scope !== 'current' && scope !== 'ambient' && scope !== 'channel') {
      throw new Error(`Invalid --scope "${String(raw.scope)}". Expected current, ambient, or channel.`);
    }
    const effectiveThreadId = explicitThreadId || claims.threadId;
    const limit =
      typeof raw.limit === 'number' && Number.isFinite(raw.limit)
        ? Math.min(Math.max(Math.floor(raw.limit), 1), 100)
        : undefined;
    const before = typeof raw.before === 'string' && raw.before.trim() ? raw.before.trim() : undefined;
    const res = await sdk.getBotChannelMessages(claims.channelId, {
      botId: claims.botId,
      ...(effectiveThreadId ? { threadId: effectiveThreadId } : {}),
      scope,
      ...(before ? { before } : {}),
      ...(limit !== undefined ? { limit } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    return {
      ok: true,
      channelId: res.channelId,
      threadId: res.threadId,
      scope: res.scope ?? scope,
      messages: res.messages,
    };
  }

  async function handleSearch(command: string): Promise<DaemonSearchResponse> {
    const raw = JSON.parse(command.slice('search '.length)) as Partial<DaemonSearchRequest>;
    if (!raw || typeof raw !== 'object' || typeof raw.token !== 'string' || !raw.token) {
      throw new Error('Missing BUBAI_POST_TOKEN');
    }
    const claims = verifyPostToken(postSecret, raw.token);
    const sdk = bridge?.sdkFor(claims.botId);
    if (!sdk) throw new Error(`Bot ${claims.botId} is not online on this local bridge`);
    const q = typeof raw.query === 'string' && raw.query.trim() ? raw.query.trim() : undefined;
    const sender = typeof raw.sender === 'string' && raw.sender.trim() ? raw.sender.trim() : undefined;
    const hasAttachments = raw.hasAttachments === true;
    if (!q && !sender && !hasAttachments) {
      throw new Error('Search query, --sender, or --has-attachments is required');
    }
    const threadId = typeof raw.threadId === 'string' && raw.threadId.trim() ? raw.threadId.trim() : undefined;
    const limit =
      typeof raw.limit === 'number' && Number.isFinite(raw.limit)
        ? Math.min(Math.max(Math.floor(raw.limit), 1), 50)
        : undefined;
    return await sdk.searchBotChannelMessages(claims.channelId, {
      botId: claims.botId,
      ...(q ? { q } : {}),
      ...(threadId ? { threadId } : {}),
      ...(sender ? { sender } : {}),
      ...(hasAttachments ? { hasAttachments: true } : {}),
      ...(limit !== undefined ? { limit } : {}),
      signal: AbortSignal.timeout(15_000),
    });
  }

  async function handleThreads(command: string): Promise<DaemonThreadsResponse> {
    const raw = JSON.parse(command.slice('threads '.length)) as Partial<DaemonThreadsRequest>;
    if (!raw || typeof raw !== 'object' || typeof raw.token !== 'string' || !raw.token) {
      throw new Error('Missing BUBAI_POST_TOKEN');
    }
    const claims = verifyPostToken(postSecret, raw.token);
    const sdk = bridge?.sdkFor(claims.botId);
    if (!sdk) throw new Error(`Bot ${claims.botId} is not online on this local bridge`);
    const limit =
      typeof raw.limit === 'number' && Number.isFinite(raw.limit)
        ? Math.min(Math.max(Math.floor(raw.limit), 1), 50)
        : undefined;
    return await sdk.listBotChannelThreads(claims.channelId, {
      botId: claims.botId,
      ...(limit !== undefined ? { limit } : {}),
      signal: AbortSignal.timeout(15_000),
    });
  }

  async function handlePins(command: string): Promise<DaemonPinsResponse> {
    const raw = JSON.parse(command.slice('pins '.length)) as Partial<DaemonPinsRequest>;
    if (!raw || typeof raw !== 'object' || typeof raw.token !== 'string' || !raw.token) {
      throw new Error('Missing BUBAI_POST_TOKEN');
    }
    const claims = verifyPostToken(postSecret, raw.token);
    const sdk = bridge?.sdkFor(claims.botId);
    if (!sdk) throw new Error(`Bot ${claims.botId} is not online on this local bridge`);
    const limit =
      typeof raw.limit === 'number' && Number.isFinite(raw.limit)
        ? Math.min(Math.max(Math.floor(raw.limit), 1), 50)
        : undefined;
    return await sdk.getBotChannelPins(claims.channelId, {
      botId: claims.botId,
      ...(limit !== undefined ? { limit } : {}),
      signal: AbortSignal.timeout(15_000),
    });
  }

  async function handleCanvas(command: string): Promise<DaemonCanvasResponse> {
    const raw = JSON.parse(command.slice('canvas '.length)) as Partial<DaemonCanvasRequest>;
    if (!raw || typeof raw !== 'object' || typeof raw.token !== 'string' || !raw.token) {
      throw new Error('Missing BUBAI_POST_TOKEN');
    }
    const claims = verifyPostToken(postSecret, raw.token);
    const sdk = bridge?.sdkFor(claims.botId);
    if (!sdk) throw new Error(`Bot ${claims.botId} is not online on this local bridge`);
    return await sdk.getBotChannelCanvas(claims.channelId, {
      botId: claims.botId,
      signal: AbortSignal.timeout(15_000),
    });
  }

  async function handleHandoff(command: string): Promise<DaemonHandoffResponse> {
    const raw = JSON.parse(command.slice('handoff '.length)) as Partial<DaemonHandoffRequest>;
    if (!raw || typeof raw !== 'object' || typeof raw.token !== 'string' || !raw.token) {
      throw new Error('Missing BUBAI_POST_TOKEN');
    }
    const claims = verifyPostToken(postSecret, raw.token);
    const scope = normalizeServerUrl(options.serverUrl);
    const bindingKey =
      claims.bindingKey ||
      JSON.stringify([scope, claims.botId, claims.channelId, claims.threadId || '']);
    const summary = typeof raw.summary === 'string' && raw.summary.trim() ? raw.summary.trim() : undefined;
    const pending = openSessions(daemonStateDir).requestHandoff(bindingKey, {
      ...(summary ? { summary } : {}),
      reason: 'manual_handoff',
    });
    return {
      ok: true,
      bindingKey,
      scheduledForNextTurn: true,
      ...(pending.summary ? { summary: pending.summary } : {}),
      requestedAt: pending.requestedAt,
    };
  }

  async function handleRead(command: string): Promise<DaemonReadResponse> {
    const raw = JSON.parse(command.slice('read '.length)) as Partial<DaemonReadRequest>;
    if (!raw || typeof raw !== 'object' || typeof raw.token !== 'string' || !raw.token) {
      throw new Error('Missing BUBAI_POST_TOKEN');
    }
    const claims = verifyPostToken(postSecret, raw.token);
    const messageId = typeof raw.messageId === 'string' ? raw.messageId.trim() : '';
    if (!messageId) throw new Error('messageId is required');
    const sdk = bridge?.sdkFor(claims.botId);
    if (!sdk) throw new Error(`Bot ${claims.botId} is not online on this local bridge`);
    const downloadBotId = claims.uploadBotId || claims.botId;
    const downloadSdk = bridge?.sdkFor(downloadBotId) ?? sdk;

    const detail = await sdk.getBotMessage(messageId, {
      botId: claims.botId,
      signal: AbortSignal.timeout(15_000),
    });
    const msg = detail.message;
    if (msg.channelId !== claims.channelId) {
      throw new Error('Forbidden: message belongs to a different channel');
    }
    const localAttachments: DaemonReadResponse['localAttachments'] = [];
    if (msg.attachments?.length) {
      const downloaded = await downloadMessageAttachmentsToStore({
        stateDir: daemonStateDir,
        channelId: msg.channelId,
        messageId: msg.id,
        turnId: claims.turnId,
        attachments: msg.attachments,
        sdk: downloadSdk,
        signal: AbortSignal.timeout(30_000),
        bestEffort: true,
      });
      for (const item of downloaded) {
        localAttachments.push({
          id: item.id,
          name: item.name,
          mimeType: item.mimeType,
          localPath: item.localPath,
        });
      }
    }
    return { ok: true, message: msg, localAttachments };
  }

  async function handleSchedule(command: string): Promise<Record<string, unknown>> {
    const raw = JSON.parse(command.slice('schedule '.length)) as Partial<DaemonScheduleRequest>;
    if (!raw || typeof raw !== 'object' || typeof raw.token !== 'string' || !raw.token) {
      throw new Error('Missing BUBAI_POST_TOKEN');
    }
    const claims = verifyPostToken(postSecret, raw.token);
    const sdk = bridge?.sdkFor(claims.botId);
    if (!sdk) throw new Error(`Bot ${claims.botId} is not online on this local bridge`);

    switch (raw.action) {
      case 'add': {
        if (!raw.prompt?.trim()) throw new Error('Schedule --prompt is required');
        const hasInterval = raw.intervalSec !== undefined && Number.isFinite(raw.intervalSec);
        const hasCron = typeof raw.cronExpr === 'string' && raw.cronExpr.trim().length > 0;
        const hasRunAt = typeof raw.runAt === 'string' && raw.runAt.trim().length > 0;
        const hasDelay = raw.delaySec !== undefined && Number.isFinite(raw.delaySec);
        if (!hasInterval && !hasCron && !hasRunAt && !hasDelay) {
          throw new Error('Specify one of --every, --cron, --at, or --in');
        }
        return sdk.createBotSchedule({
          botId: claims.botId,
          channelId: claims.channelId,
          threadId: raw.topLevel ? null : (claims.threadId ?? null),
          ...(raw.title !== undefined ? { title: raw.title } : {}),
          prompt: raw.prompt.trim(),
          ...(raw.scheduleKind ? { scheduleKind: raw.scheduleKind } : {}),
          ...(hasInterval ? { intervalSec: Math.floor(raw.intervalSec!) } : {}),
          ...(hasCron ? { cronExpr: raw.cronExpr!.trim() } : {}),
          ...(raw.timezone ? { timezone: raw.timezone.trim() } : {}),
          ...(hasRunAt ? { runAt: raw.runAt!.trim() } : {}),
          ...(hasDelay ? { delaySec: Math.floor(raw.delaySec!) } : {}),
          ...(raw.expiresAt ? { expiresAt: raw.expiresAt.trim() } : {}),
          silent: Boolean(raw.silent),
          ...(raw.maxRuns !== undefined ? { maxRuns: raw.maxRuns } : {}),
        });
      }
      case 'list':
        return sdk.listBotSchedules(claims.channelId, claims.botId);
      case 'update': {
        if (!raw.id) throw new Error('Schedule id is required');
        const hasInterval = raw.intervalSec !== undefined && Number.isFinite(raw.intervalSec);
        const hasCron = typeof raw.cronExpr === 'string' && raw.cronExpr.trim().length > 0;
        const hasRunAt = typeof raw.runAt === 'string' && raw.runAt.trim().length > 0;
        const hasDelay = raw.delaySec !== undefined && Number.isFinite(raw.delaySec);
        return sdk.updateBotSchedule(raw.id, {
          channelId: claims.channelId,
          botId: claims.botId,
          ...(raw.title !== undefined ? { title: raw.title } : {}),
          ...(raw.prompt !== undefined ? { prompt: raw.prompt } : {}),
          ...(raw.scheduleKind ? { scheduleKind: raw.scheduleKind } : {}),
          ...(hasInterval ? { intervalSec: Math.floor(raw.intervalSec!) } : {}),
          ...(hasCron ? { cronExpr: raw.cronExpr!.trim() } : {}),
          ...(raw.timezone ? { timezone: raw.timezone.trim() } : {}),
          ...(hasRunAt ? { runAt: raw.runAt!.trim() } : {}),
          ...(hasDelay ? { delaySec: Math.floor(raw.delaySec!) } : {}),
          ...(raw.expiresAt ? { expiresAt: raw.expiresAt.trim() } : {}),
          ...(raw.silent !== undefined ? { silent: Boolean(raw.silent) } : {}),
          ...(raw.maxRuns !== undefined ? { maxRuns: raw.maxRuns } : {}),
        });
      }
      case 'pause':
        if (!raw.id) throw new Error('Schedule id is required');
        return sdk.updateBotSchedule(raw.id, { channelId: claims.channelId, botId: claims.botId, enabled: false });
      case 'resume':
        if (!raw.id) throw new Error('Schedule id is required');
        return sdk.updateBotSchedule(raw.id, { channelId: claims.channelId, botId: claims.botId, enabled: true });
      case 'remove':
        if (!raw.id) throw new Error('Schedule id is required');
        return sdk.deleteBotSchedule(raw.id, claims.channelId, claims.botId);
      case 'run':
        if (!raw.id) throw new Error('Schedule id is required');
        return sdk.runBotSchedule(raw.id, claims.channelId, claims.botId);
      default:
        throw new Error(`Unsupported schedule action: ${String(raw.action)}`);
    }
  }

  async function handleImChats(command: string): Promise<DaemonImChatsResponse> {
    const raw = JSON.parse(command.slice('im-chats '.length)) as Partial<DaemonImChatsRequest>;
    if (!raw || typeof raw !== 'object' || typeof raw.token !== 'string' || !raw.token) {
      throw new Error('Missing BUBAI_POST_TOKEN');
    }
    const claims = verifyPostToken(postSecret, raw.token);
    const sdk = bridge?.sdkFor(claims.botId);
    if (!sdk) throw new Error(`Bot ${claims.botId} is not online on this local bridge`);
    const platform = typeof raw.platform === 'string' && raw.platform.trim() ? raw.platform.trim() : undefined;
    const installationId = typeof raw.installationId === 'string' && raw.installationId.trim()
      ? raw.installationId.trim()
      : undefined;
    return sdk.listBotImChats({
      botId: claims.botId,
      ...(platform ? { platform } : {}),
      ...(installationId ? { installationId } : {}),
      signal: AbortSignal.timeout(15_000),
    });
  }

  async function handleImSend(command: string): Promise<DaemonImSendResponse> {
    const raw = JSON.parse(command.slice('im-send '.length)) as Partial<DaemonImSendRequest>;
    if (!raw || typeof raw !== 'object' || typeof raw.token !== 'string' || !raw.token) {
      throw new Error('Missing BUBAI_POST_TOKEN');
    }
    const claims = verifyPostToken(postSecret, raw.token);
    const chat = typeof raw.chat === 'string' && raw.chat.trim() ? raw.chat.trim() : undefined;
    const bindingId = typeof raw.bindingId === 'string' && raw.bindingId.trim() ? raw.bindingId.trim() : undefined;
    const externalChatId = typeof raw.externalChatId === 'string' && raw.externalChatId.trim() ? raw.externalChatId.trim() : undefined;
    const chatName = typeof raw.chatName === 'string' && raw.chatName.trim() ? raw.chatName.trim() : undefined;
    if (!chat && !bindingId && !externalChatId && !chatName) {
      throw new Error('Target --chat (or bindingId/externalChatId/chatName) is required');
    }
    const text = typeof raw.text === 'string' ? raw.text.trim() : '';
    const filePaths = Array.isArray(raw.files)
      ? raw.files.filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
      : [];
    if (!text && !filePaths.length) throw new Error('Message text or --file is required');
    if (filePaths.length > POST_MAX_FILES) throw new Error(`Too many attachments (max ${POST_MAX_FILES})`);
    const stdinAlias = findStdinAliasPath(filePaths);
    if (stdinAlias) throw new Error(`Cannot attach stdin alias "${stdinAlias}" via --file`);

    consumeTurnRateLimit(claims.turnId);
    const sdk = bridge?.sdkFor(claims.botId);
    if (!sdk) throw new Error(`Bot ${claims.botId} is not online on this local bridge`);

    const { attachments, finalContent } = filePaths.length
      ? await uploadPostFiles(claims, sdk, filePaths, text)
      : { attachments: [] as MessageAttachment[], finalContent: text };

    const platform = typeof raw.platform === 'string' && raw.platform.trim() ? raw.platform.trim() : undefined;
    const installationId = typeof raw.installationId === 'string' && raw.installationId.trim()
      ? raw.installationId.trim()
      : undefined;
    const idempotencyKey = typeof raw.idempotencyKey === 'string' && raw.idempotencyKey.trim()
      ? raw.idempotencyKey.trim()
      : undefined;

    return sdk.sendBotImMessage(
      {
        botId: claims.botId,
        ...(chat ? { chat } : {}),
        ...(bindingId ? { bindingId } : {}),
        ...(externalChatId ? { externalChatId } : {}),
        ...(chatName ? { chatName } : {}),
        ...(platform ? { platform } : {}),
        ...(installationId ? { installationId } : {}),
        ...(finalContent ? { content: finalContent } : {}),
        ...(attachments.length ? { attachments } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
      },
      { signal: AbortSignal.timeout(90_000) },
    );
  }

  const pendingRemoteDelegations = new Map<
    string,
    {
      onProgress: (evt: BotDelegateProgressPayload) => void;
      onComplete: (evt: BotDelegateCompletePayload) => void;
    }
  >();
  const activeInboundDelegations = new Map<string, AbortController>();

  const STATIC_BUNDLE_MAX_FILES = 200;
  const STATIC_BUNDLE_MAX_BYTES = 50 * 1024 * 1024;

  function collectStaticBundleEntries(targetPath: string): {
    isDir: boolean;
    entries: Array<{ relPath: string; bytes: Buffer; mimeType: string }>;
    totalBytes: number;
    defaultName: string;
  } {
    const resolved = path.resolve(targetPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Target path does not exist: ${resolved}`);
    }
    const targetReal = fs.realpathSync(resolved);
    const st = fs.statSync(targetReal);
    const entries: Array<{ relPath: string; bytes: Buffer; mimeType: string }> = [];
    let totalBytes = 0;

    if (st.isFile()) {
      const base = path.basename(targetReal);
      if (isHardBlacklistedPath({ relSegments: [base], absolutePath: targetReal, stateDir: daemonStateDir })) {
        throw new Error(`Refusing to expose sensitive file: ${base}`);
      }
      if (st.size > STATIC_BUNDLE_MAX_BYTES) {
        throw new Error(`File exceeds maximum static snapshot size (${STATIC_BUNDLE_MAX_BYTES} bytes)`);
      }
      const bytes = fs.readFileSync(targetReal);
      entries.push({
        relPath: base,
        bytes,
        mimeType: detectUploadMimeType(targetReal),
      });
      return { isDir: false, entries, totalBytes: bytes.byteLength, defaultName: base };
    }

    if (!st.isDirectory()) {
      throw new Error(`Target must be a regular file or directory: ${resolved}`);
    }

    const walk = (dir: string) => {
      for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
        if (item.isSymbolicLink()) continue;
        if (item.name === 'node_modules' || item.name === '.git') continue;
        const abs = path.join(dir, item.name);
        const relSegments = path.relative(targetReal, abs).split(path.sep).filter(Boolean);
        if (!relSegments.length) continue;
        if (isHardBlacklistedPath({ relSegments, absolutePath: abs, stateDir: daemonStateDir })) {
          continue;
        }
        if (item.isDirectory()) {
          walk(abs);
        } else if (item.isFile()) {
          if (entries.length >= STATIC_BUNDLE_MAX_FILES) {
            throw new Error(`Directory exceeds maximum static snapshot file count (${STATIC_BUNDLE_MAX_FILES})`);
          }
          const fileStat = fs.statSync(abs);
          totalBytes += fileStat.size;
          if (totalBytes > STATIC_BUNDLE_MAX_BYTES) {
            throw new Error(`Directory exceeds maximum static snapshot size (${STATIC_BUNDLE_MAX_BYTES} bytes)`);
          }
          entries.push({
            relPath: relSegments.join('/'),
            bytes: fs.readFileSync(abs),
            mimeType: detectUploadMimeType(abs),
          });
        }
      }
    };
    walk(targetReal);
    if (!entries.length) {
      throw new Error(`Directory contains no exposable files: ${resolved}`);
    }
    return {
      isDir: true,
      entries,
      totalBytes,
      defaultName: path.basename(targetReal) || 'site',
    };
  }

  async function handleStaticExpose(command: string): Promise<DaemonStaticExposeResponse> {
    const raw = JSON.parse(command.slice('static-expose '.length)) as Partial<DaemonStaticExposeRequest>;
    if (!raw || typeof raw !== 'object' || typeof raw.token !== 'string' || !raw.token) {
      throw new Error('Missing BUBAI_POST_TOKEN');
    }
    const claims = verifyPostToken(postSecret, raw.token);
    const shouldAttach = raw.attach !== false;

    if (raw.action === 'stage') {
      const att = raw.attachment;
      if (
        !att ||
        typeof att !== 'object' ||
        typeof att.id !== 'string' ||
        typeof att.name !== 'string' ||
        typeof att.mimeType !== 'string' ||
        typeof att.url !== 'string' ||
        typeof att.size !== 'number'
      ) {
        throw new Error('Invalid static attachment payload');
      }
      if (shouldAttach) {
        turnSendLedger.stageAttachment(claims.turnId, att);
      }
      return {
        ok: true,
        mode: att.staticMeta?.mode === 'hosted_snapshot' ? 'hosted_snapshot' : 'gateway_tunnel',
        openUrl: raw.openUrl || att.previewUrl || att.url,
        attachment: att,
        attached: shouldAttach,
      };
    }

    if (raw.action !== 'snapshot') {
      throw new Error(`Unsupported static-expose action "${String(raw.action)}"`);
    }
    if (typeof raw.targetPath !== 'string' || !raw.targetPath.trim()) {
      throw new Error('Missing targetPath for static snapshot expose');
    }
    const sdk = bridge?.sdkFor(claims.botId);
    if (!sdk) throw new Error(`Bot ${claims.botId} is not online on this local bridge`);

    const collected = collectStaticBundleEntries(raw.targetPath.trim());
    const baseServer = normalizeServerUrl(options.serverUrl);

    // Unified single-file path: exposing a single file via `bub static expose <file>`
    // uses the exact same `/api/uploads` channel as $BUBAI_OUTPUT_DIR so the user gets
    // one downloadable + isolated-previewable attachment that bots and IM bridges can read.
    if (!collected.isDir && collected.entries.length === 1) {
      const single = collected.entries[0]!;
      const displayName = (typeof raw.name === 'string' && raw.name.trim()) || collected.defaultName;
      const uploadForm = new FormData();
      uploadForm.set(
        'file',
        new Blob([Uint8Array.from(single.bytes)], { type: single.mimeType }),
        displayName,
      );
      if (claims.channelId) {
        uploadForm.set('channelId', claims.channelId);
      }
      const uploaded = await sdk.uploadFile(uploadForm, {
        turnId: claims.turnId,
        signal: AbortSignal.timeout(110_000),
      });
      const storedName = extractUploadStoredNameFromUrl(uploaded.url);
      const fallbackUnified = storedName
        ? buildUploadPreviewFields({
            storedName,
            name: uploaded.name || displayName,
            mimeType: uploaded.mimeType || single.mimeType,
            uploadUrl: uploaded.url,
          })
        : { kind: 'file' as const, downloadUrl: uploaded.url };
      const unifiedAttachment: MessageAttachment = {
        ...uploaded,
        kind: uploaded.kind ?? fallbackUnified.kind,
        downloadUrl: uploaded.downloadUrl ?? fallbackUnified.downloadUrl,
        ...(uploaded.previewUrl
          ? {}
          : fallbackUnified.previewUrl
            ? { previewUrl: fallbackUnified.previewUrl }
            : {}),
        ...(uploaded.previewKind
          ? {}
          : fallbackUnified.previewKind
            ? { previewKind: fallbackUnified.previewKind }
            : {}),
        staticMeta: {
          ...(uploaded.staticMeta ?? {}),
          botId: claims.botId,
          mode: 'upload',
        },
      };
      const rawOpen = unifiedAttachment.previewUrl || unifiedAttachment.url;
      const fullOpenUrl = rawOpen.startsWith('/') ? `${baseServer}${rawOpen}` : rawOpen;
      if (shouldAttach) {
        turnSendLedger.stageAttachment(claims.turnId, unifiedAttachment);
      }
      return {
        ok: true,
        mode: 'upload',
        entryFile: displayName,
        fileCount: 1,
        totalBytes: single.bytes.byteLength,
        openUrl: fullOpenUrl,
        attachment: unifiedAttachment,
        attached: shouldAttach,
      };
    }

    const form = new FormData();
    form.set('paths', JSON.stringify(collected.entries.map((entry) => entry.relPath)));
    form.set('name', (typeof raw.name === 'string' && raw.name.trim()) || collected.defaultName);
    form.set('kind', collected.isDir ? 'site' : 'file');
    form.set('botId', claims.botId);
    form.set('channelId', claims.channelId);
    if (typeof raw.entry === 'string' && raw.entry.trim()) {
      form.set('entryFile', raw.entry.trim());
    }
    for (const entry of collected.entries) {
      form.append('files', new Blob([Uint8Array.from(entry.bytes)], { type: entry.mimeType }), path.basename(entry.relPath));
    }

    const created = await sdk.uploadStaticBundle(form, {
      turnId: claims.turnId,
      signal: AbortSignal.timeout(110_000),
    });
    const fullOpenUrl = created.openUrl.startsWith('/') ? `${baseServer}${created.openUrl}` : created.openUrl;
    if (shouldAttach) {
      turnSendLedger.stageAttachment(claims.turnId, created.attachment);
    }
    return {
      ok: true,
      mode: 'hosted_snapshot',
      bundleId: created.bundleId,
      entryFile: created.entryFile,
      fileCount: created.fileCount,
      totalBytes: created.totalBytes,
      openUrl: fullOpenUrl,
      attachment: created.attachment,
      attached: shouldAttach,
    };
  }

  function resolveCallerSdk(claims?: { botId: string }) {
    if (claims?.botId) {
      const sdk = bridge?.sdkFor(claims.botId);
      if (sdk) return { botId: claims.botId, sdk };
    }
    const candidateIds = bridge?.agentIds ?? [];
    for (const id of candidateIds) {
      if (online.has(id)) {
        const sdk = bridge?.sdkFor(id);
        if (sdk) return { botId: id, sdk };
      }
    }
    for (const id of candidateIds) {
      const sdk = bridge?.sdkFor(id);
      if (sdk) return { botId: id, sdk };
    }
    return undefined;
  }

  async function handleInboundRemoteDelegation(
    event: BotDelegateRequestEvent,
    helpers: DelegateRequestHelpers,
  ): Promise<void> {
    const startedAt = Date.now();
    const { agents } = loadConfiguredAgents();
    const target = agents.find((a) => {
      const aid = bridge?.agentIdFor(a.externalId);
      return aid === event.targetAgentId || a.externalId === event.targetExternalId;
    });
    if (!target) {
      helpers.sendComplete({
        delegationId: event.delegationId,
        agentId: event.targetAgentId,
        status: 'failed',
        error: `Local target agent "${event.targetAgentId}" is not configured on this daemon`,
        durationMs: Date.now() - startedAt,
      });
      return;
    }
    if (event.depth >= DELEGATE_MAX_DEPTH) {
      helpers.sendComplete({
        delegationId: event.delegationId,
        agentId: event.targetAgentId,
        status: 'failed',
        error: `Delegate recursion depth limit exceeded (max ${DELEGATE_MAX_DEPTH})`,
        durationMs: Date.now() - startedAt,
      });
      return;
    }

    const effectiveRuntime =
      event.model || event.reasoningEffort
        ? {
            ...target.runtime,
            ...(event.model ? { model: event.model } : {}),
            ...(event.reasoningEffort ? { reasoningEffort: event.reasoningEffort } : {}),
          }
        : target.runtime;
    try {
      if (effectiveRuntime) validateDirectRuntime(target.cliId, effectiveRuntime);
    } catch (err) {
      helpers.sendComplete({
        delegationId: event.delegationId,
        agentId: event.targetAgentId,
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - startedAt,
      });
      return;
    }
    const baseTarget =
      effectiveRuntime !== target.runtime ? { ...target, runtime: effectiveRuntime } : target;

    const sessionKey = event.sessionKey || `remote:${event.delegationId}`;
    const persistSession = Boolean(event.sessionKey);
    const workspaceScopeKey = JSON.stringify([
      'remote-delegate',
      event.parentBotId,
      target.externalId,
      sessionKey,
    ]);
    // Cross-OS safety: never inherit caller's workingDir path across machines; use target's own workspace config.
    const resolvedWorkspace = await resolveTurnWorkspace({
      agent: baseTarget,
      modeOverride: 'local',
      inheritedWorkdir: undefined,
      scopeKey: workspaceScopeKey,
      stateDir: daemonStateDir,
      tracker: workspaceTracker,
    });
    const releaseWorkspace = resolvedWorkspace.commonGitDir
      ? workspaceTracker.acquire(resolvedWorkspace.commonGitDir)
      : undefined;

    const effectiveTarget =
      resolvedWorkspace.workingDir !== baseTarget.workingDir
        ? { ...baseTarget, workingDir: resolvedWorkspace.workingDir }
        : baseTarget;
    const sessionPoolKey = JSON.stringify([
      'remote-delegate',
      event.parentBotId,
      target.externalId,
      sessionKey,
      resolvedWorkspace.workingDir,
    ]);
    const childOutputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-rdel-out-'));
    const childFiles = { inputs: [] as string[], output: childOutputDir };
    const effectivePrompt = buildDelegatedPrompt(event.prompt, {
      workspace: resolvedWorkspace,
      childOutputDir,
    });
    const compiled = isCompiledBinary();
    const bundled = !import.meta.url.endsWith('.ts');
    const entry = bundled && !compiled ? fileURLToPath(import.meta.url) : undefined;
    const workerCommand = compiled ? ['_direct-worker'] : entry ? [entry, '_direct-worker'] : undefined;
    const turnWorkerCommand = compiled ? ['_direct-turn'] : entry ? [entry, '_direct-turn'] : undefined;

    const turnEnv: Record<string, string> = {
      BUBAI_DELEGATE_DEPTH: String(event.depth + 1),
      BUBAI_ACTIVE_WORKDIR: effectiveTarget.workingDir,
      BUBAI_IPC_SOCKET: socket,
      BUBAI_BOT_ID: event.targetAgentId,
      ...(event.channelId
        ? {
            BUBAI_CHANNEL_ID: event.channelId,
            ...(event.threadId ? { BUBAI_THREAD_ID: event.threadId } : {}),
            BUBAI_POST_TOKEN: signPostToken(postSecret, {
              botId: event.targetAgentId,
              channelId: event.channelId,
              ...(event.threadId ? { threadId: event.threadId } : {}),
              turnId: `delegation:${event.delegationId}`,
              activeWorkdir: effectiveTarget.workingDir,
            }),
          }
        : {}),
    };

    const inboundController = new AbortController();
    activeInboundDelegations.set(event.delegationId, inboundController);
    const hardTimeoutMs =
      typeof event.timeoutMs === 'number' && Number.isFinite(event.timeoutMs) && event.timeoutMs > 0
        ? Math.min(Math.max(Math.floor(event.timeoutMs), DELEGATE_MIN_HARD_TIMEOUT_MS), DELEGATE_HARD_MAX_TIMEOUT_MS)
        : DELEGATE_HARD_MAX_TIMEOUT_MS;
    const timer = setTimeout(() => {
      inboundController.abort(new Error(`Remote delegation timed out after ${hardTimeoutMs}ms`));
    }, hardTimeoutMs);
    timer.unref?.();

    const milestoneLabel = event.title?.trim() || deriveDelegateMilestoneTitle(event.prompt);
    let lastSentProgressAt = 0;
    const emitRemoteProgress = async (snapshot: AgentProgressSnapshot) => {
      const now = Date.now();
      if (now - lastSentProgressAt < 750) return;
      lastSentProgressAt = now;
      helpers.sendProgress({
        delegationId: event.delegationId,
        agentId: event.targetAgentId,
        snapshot,
        milestoneLabel,
      });
    };

    try {
      const limiter = delegateLimiterFor(effectiveTarget);
      const reply = await limiter.run(sessionPoolKey, inboundController.signal, async () => {
        acquireActiveDelegateSession(sessionPoolKey);
        try {
          const existingEntry = persistSession ? delegateSessions.get(sessionPoolKey) : undefined;
          if (existingEntry) existingEntry.updatedAt = Date.now();
          const existingSessionId = existingEntry?.sessionId;
          const invoke = (sessionId?: string) =>
            executeCli(
              effectiveTarget,
              effectivePrompt,
              sessionId,
              inboundController.signal,
              (snapshot) => emitRemoteProgress(snapshot),
              childFiles,
              {
                workerCommand,
                turnWorkerCommand,
                turnEnv,
                sessionPool: delegatePool,
                sessionPoolKey,
                onActivity: () => {
                  const activeEntry = persistSession ? delegateSessions.get(sessionPoolKey) : undefined;
                  if (activeEntry) activeEntry.updatedAt = Date.now();
                },
              },
            );
          const out = await invoke(existingSessionId).catch((err) => {
            if (
              !existingSessionId ||
              (!isMissingCliSession(effectiveTarget, err) && !isBusyCliSession(effectiveTarget, err))
            ) {
              throw err;
            }
            delegatePool.evict(sessionPoolKey);
            delegateSessions.delete(sessionPoolKey);
            return invoke();
          });
          if (out.sessionId && persistSession) {
            delegateSessions.set(sessionPoolKey, { sessionId: out.sessionId, updatedAt: Date.now() });
          }
          return out;
        } finally {
          releaseActiveDelegateSession(sessionPoolKey);
        }
      });

      const uploadedAttachments: MessageAttachment[] = [];
      const targetSdk = bridge?.sdkFor(event.targetAgentId);
      if (targetSdk) {
        const entries = await fs.promises.readdir(childOutputDir, { withFileTypes: true }).catch(() => []);
        let totalChildBytes = 0;
        for (const item of entries) {
          if (uploadedAttachments.length >= POST_MAX_FILES) break;
          if (item.isSymbolicLink() || !item.isFile()) continue;
          const srcPath = path.join(childOutputDir, item.name);
          try {
            const bytes = await readSafeRegularFile(
              srcPath,
              POST_MAX_TOTAL_BYTES - totalChildBytes,
              item.name,
            );
            totalChildBytes += bytes.length;
            const mimeType = detectUploadMimeType(item.name);
            const form = new FormData();
            form.set('file', new File([bytes], item.name, { type: mimeType }));
            const uploaded = await targetSdk.uploadDelegationArtifact(event.delegationId, form, {
              botId: event.targetAgentId,
              signal: AbortSignal.timeout(30_000),
            });
            uploadedAttachments.push(uploaded);
          } catch {
            /* Best-effort artifact upload */
          }
        }
      }

      helpers.sendComplete({
        delegationId: event.delegationId,
        agentId: event.targetAgentId,
        status: 'completed',
        content: reply.content,
        ...(reply.sessionId ? { sessionId: reply.sessionId } : {}),
        ...(uploadedAttachments.length ? { attachments: uploadedAttachments } : {}),
        durationMs: Date.now() - startedAt,
      });
    } catch (err) {
      const classification = classifyDelegateFailure({
        err,
        clientAborted: false,
        controllerAborted: inboundController.signal.aborted,
        abortReason: inboundController.signal.reason,
      });
      helpers.sendComplete({
        delegationId: event.delegationId,
        agentId: event.targetAgentId,
        status: classification.turnStatus,
        error: classification.reasonText || classification.errText || 'Remote delegation failed',
        durationMs: Date.now() - startedAt,
      });
    } finally {
      clearTimeout(timer);
      activeInboundDelegations.delete(event.delegationId);
      if (!persistSession) delegatePool.evict(sessionPoolKey);
      fs.rmSync(childOutputDir, { recursive: true, force: true });
      releaseWorkspace?.();
    }
  }

  async function handleRemoteDelegation(params: {
    targetRef: string;
    prompt: string;
    depth: number;
    raw: Partial<DaemonDelegateRequest>;
    claims?: { botId: string; channelId: string; threadId?: string; turnId: string; activeWorkdir?: string; uploadBotId?: string };
    parentAgent?: ReturnType<typeof loadConfiguredAgents>['agents'][number];
    clientSignal: AbortSignal;
  }): Promise<DaemonDelegateResponse> {
    const { targetRef, prompt, depth, raw, claims, parentAgent, clientSignal } = params;
    const caller = resolveCallerSdk(claims);
    if (!caller?.sdk) {
      throw new Error(`Agent "${targetRef}" not found locally and no online bridge connection is available for cross-device delegation.`);
    }

    const hasExplicitTimeout =
      typeof raw.timeoutMs === 'number' && Number.isFinite(raw.timeoutMs) && raw.timeoutMs > 0;
    const hardTimeoutMs = hasExplicitTimeout
      ? Math.min(Math.max(Math.floor(raw.timeoutMs!), DELEGATE_MIN_HARD_TIMEOUT_MS), DELEGATE_HARD_MAX_TIMEOUT_MS)
      : DELEGATE_HARD_MAX_TIMEOUT_MS;
    const explicitSession = typeof raw.session === 'string' ? raw.session.trim() : '';
    const sessionKey = explicitSession || (claims?.turnId ? `turn:${claims.turnId}` : `oneshot:${randomUUID()}`);
    const mirrorChannelId = raw.channelId?.trim() || claims?.channelId;
    const mirrorThreadId = raw.threadId?.trim() || claims?.threadId || claims?.turnId;
    const effectiveVisibility: DelegateVisibility = raw.silent
      ? 'progress-only'
      : raw.mirror
        ? 'thread'
        : (parentAgent?.runtime?.delegateVisibility ?? 'progress-only');
    const explicitTitle = typeof raw.title === 'string' ? raw.title.replace(/\s+/g, ' ').trim() : '';
    const milestoneLabel = explicitTitle
      ? (explicitTitle.length > DELEGATE_MILESTONE_MAX_LEN
          ? `${explicitTitle.slice(0, DELEGATE_MILESTONE_MAX_LEN - 1).trimEnd()}…`
          : explicitTitle)
      : deriveDelegateMilestoneTitle(prompt);
    const modelOverride =
      typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : undefined;
    const reasoningEffortOverride =
      typeof raw.reasoningEffort === 'string' && raw.reasoningEffort.trim()
        ? raw.reasoningEffort.trim()
        : undefined;

    const startedAt = Date.now();
    const subId = `${startedAt.toString(36)}-${randomUUID().slice(0, 8)}`;
    const runRecordPath = delegateRunRecordPath(daemonStateDir, subId);
    const turnId = claims?.turnId || `delegate:${subId}`;

    const created = await caller.sdk.createDelegation(
      {
        botId: caller.botId,
        targetAgentRef: targetRef,
        ...(mirrorChannelId ? { channelId: mirrorChannelId } : {}),
        ...(mirrorThreadId ? { threadId: mirrorThreadId } : {}),
        ...(claims?.turnId ? { parentTurnId: claims.turnId } : {}),
        prompt,
        ...(explicitTitle ? { title: explicitTitle } : {}),
        sessionKey,
        depth,
        visibility: effectiveVisibility,
        ...(modelOverride ? { model: modelOverride } : {}),
        ...(reasoningEffortOverride ? { reasoningEffort: reasoningEffortOverride } : {}),
        ...(hasExplicitTimeout ? { timeoutMs: hardTimeoutMs } : {}),
      },
      { signal: AbortSignal.any([clientSignal, AbortSignal.timeout(15_000)]) },
    );
    const delegation = created.delegation;
    const targetName = delegation.targetName;
    const targetCliId = delegation.targetCliId || 'remote';
    const targetExternalId = delegation.targetExternalId || delegation.targetAgentId;
    let lastChildSnapshot: AgentProgressSnapshot | undefined;

    const bubbleRemoteProgress = async (
      snapshot: AgentProgressSnapshot | undefined,
      outcome?: 'done' | 'failed' | 'cancelled',
      resultSummary?: string,
    ) => {
      if (snapshot) lastChildSnapshot = snapshot;
      if (!claims?.turnId) return;
      const reported = await bridge?.reportSubProgress(
        claims.turnId,
        subId,
        targetName,
        snapshot ?? lastChildSnapshot,
        outcome,
        milestoneLabel,
        resultSummary,
      );
      if (!reported) {
        touchTurnActivityAcrossDaemons(claims.turnId);
        const parentSdk = bridge?.sdkFor(claims.botId);
        if (!parentSdk) return;
        const src = snapshot ?? lastChildSnapshot;
        const now = Date.now();
        const fallback = composeDelegatedProgressSnapshot(
          undefined,
          new Map([
            [
              subId,
              {
                sourceLabel: targetName,
                milestoneLabel,
                steps: src?.steps ?? [],
                narrative: src?.narrative,
                activeLabel: src?.activeLabel,
                startedAt,
                ...(outcome ? { outcome, finishedAt: now } : {}),
                ...(resultSummary ? { resultSummary } : {}),
              },
            ],
          ]),
          now,
        );
        if (fallback) {
          await parentSdk.sendBotProgress(claims.turnId, fallback, AbortSignal.timeout(3_000), { merge: true }).catch(() => {});
        }
      }
    };

    void bubbleRemoteProgress(undefined);

    const terminal = await new Promise<BotDelegateCompletePayload>((resolve, reject) => {
      let settled = false;
      let pollTimer: ReturnType<typeof setInterval> | undefined;
      const finish = (res: BotDelegateCompletePayload) => {
        if (settled) return;
        settled = true;
        if (pollTimer) clearInterval(pollTimer);
        clearTimeout(hardTimer);
        clientSignal.removeEventListener('abort', onAbort);
        pendingRemoteDelegations.delete(delegation.delegationId);
        resolve(res);
      };
      const onAbort = () => {
        const reason = 'Cancelled by caller';
        bridge?.sendDelegateCancel?.(caller.botId, {
          delegationId: delegation.delegationId,
          agentId: caller.botId,
          reason,
        });
        void caller.sdk
          .cancelDelegation(delegation.delegationId, { botId: caller.botId, reason })
          .catch(() => {});
        finish({
          delegationId: delegation.delegationId,
          agentId: delegation.targetAgentId,
          status: 'cancelled',
          error: reason,
          durationMs: Date.now() - startedAt,
        });
      };
      const hardTimer = setTimeout(() => {
        const reason = hasExplicitTimeout
          ? `Delegate timed out after ${hardTimeoutMs}ms`
          : `Delegate exceeded maximum duration (${Math.round(hardTimeoutMs / 60_000)}m)`;
        void caller.sdk
          .cancelDelegation(delegation.delegationId, { botId: caller.botId, reason })
          .catch(() => {});
        finish({
          delegationId: delegation.delegationId,
          agentId: delegation.targetAgentId,
          status: 'timeout',
          error: reason,
          durationMs: Date.now() - startedAt,
        });
      }, hardTimeoutMs + 5_000);
      hardTimer.unref?.();

      pendingRemoteDelegations.set(delegation.delegationId, {
        onProgress: (evt) => {
          void bubbleRemoteProgress(evt.snapshot);
        },
        onComplete: (evt) => {
          finish(evt);
        },
      });

      const pollStatus = async () => {
        if (settled) return;
        try {
          const snap = await caller.sdk.getDelegation(
            delegation.delegationId,
            { botId: caller.botId },
            { signal: AbortSignal.timeout(5_000) },
          );
          const rec = snap.delegation;
          if (rec.progress && !lastChildSnapshot) {
            void bubbleRemoteProgress(rec.progress);
          }
          if (rec.status !== 'running') {
            finish({
              delegationId: rec.delegationId,
              agentId: rec.targetAgentId,
              status: rec.status,
              ...(rec.content !== undefined ? { content: rec.content } : {}),
              ...(rec.sessionId ? { sessionId: rec.sessionId } : {}),
              ...(rec.attachments ? { attachments: rec.attachments } : {}),
              ...(rec.error ? { error: rec.error } : {}),
              durationMs: rec.durationMs ?? Date.now() - startedAt,
            });
          }
        } catch (err) {
          if ((err as { status?: number })?.status === 404) {
            settled = true;
            if (pollTimer) clearInterval(pollTimer);
            clearTimeout(hardTimer);
            clientSignal.removeEventListener('abort', onAbort);
            pendingRemoteDelegations.delete(delegation.delegationId);
            reject(err);
          }
        }
      };

      if (clientSignal.aborted) {
        onAbort();
        return;
      }
      clientSignal.addEventListener('abort', onAbort, { once: true });
      if (delegation.status !== 'running') {
        finish({
          delegationId: delegation.delegationId,
          agentId: delegation.targetAgentId,
          status: delegation.status,
          ...(delegation.content !== undefined ? { content: delegation.content } : {}),
          ...(delegation.sessionId ? { sessionId: delegation.sessionId } : {}),
          ...(delegation.attachments ? { attachments: delegation.attachments } : {}),
          ...(delegation.error ? { error: delegation.error } : {}),
          durationMs: delegation.durationMs ?? Date.now() - startedAt,
        });
        return;
      }
      // Safety poll handles brief caller WS reconnects or immediate completions before registration.
      pollTimer = setInterval(() => {
        void pollStatus();
      }, 3_000);
      pollTimer.unref?.();
    });

    const finishedAt = Date.now();
    const durationMs = terminal.durationMs ?? finishedAt - startedAt;
    if (terminal.status !== 'completed') {
      const outcome: 'cancelled' | 'failed' =
        terminal.status === 'cancelled' ? 'cancelled' : 'failed';
      const errMsg = terminal.error || `Cross-device delegation ${terminal.status}`;
      await bubbleRemoteProgress(lastChildSnapshot, outcome, extractDelegateResultSummary(errMsg)).catch(() => {});
      try {
        writeJson(runRecordPath, {
          subId,
          turnId,
          locality: 'remote',
          delegationId: delegation.delegationId,
          ...(claims?.botId ? { parentBotId: claims.botId } : {}),
          ...(mirrorChannelId ? { channelId: mirrorChannelId } : {}),
          ...(mirrorThreadId ? { threadId: mirrorThreadId } : {}),
          target: {
            externalId: targetExternalId,
            agentId: delegation.targetAgentId,
            name: targetName,
            cliId: targetCliId,
          },
          visibility: effectiveVisibility,
          sessionKey,
          status: terminal.status,
          startedAt,
          finishedAt,
          durationMs,
          promptSummary: (milestoneLabel || prompt).slice(0, 240),
          error: errMsg.slice(0, 1000),
          artifacts: [],
        } satisfies DelegateRunRecord);
      } catch {
        /* best effort */
      }
      throw new Error(errMsg);
    }

    const content = terminal.content ?? '';
    await bubbleRemoteProgress(lastChildSnapshot, 'done', extractDelegateResultSummary(content)).catch(() => {});

    const persistedDelegateArtifacts: string[] = [];
    const copiedArtifacts: string[] = [];
    let persistedOutputDir: string | undefined;
    const parentOutputDir =
      typeof raw.outputDir === 'string' && raw.outputDir.trim()
        ? path.resolve(raw.outputDir.trim())
        : undefined;

    if (terminal.attachments && terminal.attachments.length > 0) {
      const targetPersistDir = delegateOutputDirPath(daemonStateDir, subId);
      await fs.promises.mkdir(targetPersistDir, { recursive: true, mode: 0o700 });
      persistedOutputDir = targetPersistDir;

      let canCopyToExplicitOutputDir = false;
      if (parentOutputDir) {
        try {
          canCopyToExplicitOutputDir = (await fs.promises.stat(parentOutputDir)).isDirectory();
        } catch {
          canCopyToExplicitOutputDir = false;
        }
      }

      for (const att of terminal.attachments) {
        try {
          const rawBuf = await caller.sdk.downloadDelegationArtifact(
            delegation.delegationId,
            att.id,
            { botId: caller.botId, signal: AbortSignal.timeout(30_000) },
          );
          const bytes = Buffer.from(rawBuf);
          const safeName = safeAttachmentFilename(att.name || `${att.id}.bin`);
          const ext = path.extname(safeName);
          const base = path.basename(safeName, ext);
          let destPath = path.join(targetPersistDir, safeName);
          let suffix = 2;
          for (;;) {
            try {
              await fs.promises.writeFile(destPath, bytes, { flag: 'wx', mode: 0o600 });
              break;
            } catch (writeErr) {
              if ((writeErr as NodeJS.ErrnoException).code !== 'EEXIST') throw writeErr;
              destPath = path.join(targetPersistDir, `${base}-${suffix}${ext}`);
              suffix += 1;
            }
          }
          persistedDelegateArtifacts.push(destPath);
          if (canCopyToExplicitOutputDir && parentOutputDir) {
            let copyPath = path.join(parentOutputDir, safeName);
            let copySuffix = 2;
            for (;;) {
              try {
                await fs.promises.writeFile(copyPath, bytes, { flag: 'wx', mode: 0o600 });
                break;
              } catch (copyErr) {
                if ((copyErr as NodeJS.ErrnoException).code !== 'EEXIST') throw copyErr;
                copyPath = path.join(parentOutputDir, `${base}-${copySuffix}${ext}`);
                copySuffix += 1;
              }
            }
            copiedArtifacts.push(copyPath);
          }
        } catch {
          /* Best-effort per-file download */
        }
      }
    }

    const artifacts = copiedArtifacts.length > 0 ? copiedArtifacts : persistedDelegateArtifacts;
    try {
      writeJson(runRecordPath, {
        subId,
        turnId,
        locality: 'remote',
        delegationId: delegation.delegationId,
        ...(claims?.botId ? { parentBotId: claims.botId } : {}),
        ...(mirrorChannelId ? { channelId: mirrorChannelId } : {}),
        ...(mirrorThreadId ? { threadId: mirrorThreadId } : {}),
        target: {
          externalId: targetExternalId,
          agentId: delegation.targetAgentId,
          name: targetName,
          cliId: targetCliId,
        },
        visibility: effectiveVisibility,
        sessionKey,
        ...(terminal.sessionId ? { sessionId: terminal.sessionId } : {}),
        status: 'completed',
        startedAt,
        finishedAt,
        durationMs,
        promptSummary: (milestoneLabel || prompt).slice(0, 240),
        contentPreview: content.slice(0, 2000),
        ...(persistedOutputDir ? { outputDir: persistedOutputDir } : {}),
        artifacts: persistedDelegateArtifacts,
        ...(copiedArtifacts.length ? { copiedArtifacts } : {}),
      } satisfies DelegateRunRecord);
    } catch {
      /* best effort */
    }

    return {
      ok: true,
      runId: subId,
      runRecordPath,
      locality: 'remote',
      delegationId: delegation.delegationId,
      visibility: effectiveVisibility,
      agent: {
        externalId: targetExternalId,
        agentId: delegation.targetAgentId,
        name: targetName,
        cliId: targetCliId,
      },
      sessionKey,
      ...(terminal.sessionId ? { sessionId: terminal.sessionId } : {}),
      content,
      ...(persistedOutputDir ? { outputDir: persistedOutputDir } : {}),
      ...(artifacts.length ? { artifacts } : {}),
      ...(persistedDelegateArtifacts.length ? { persistedArtifacts: persistedDelegateArtifacts } : {}),
      ...(copiedArtifacts.length ? { copiedArtifacts } : {}),
      durationMs,
    };
  }

  async function handleDelegate(command: string, clientSignal: AbortSignal): Promise<DaemonDelegateResponse> {
    const raw = JSON.parse(command.slice('delegate '.length)) as Partial<DaemonDelegateRequest>;
    if (!raw || typeof raw !== 'object') throw new Error('Invalid delegate payload');
    if (typeof raw.token !== 'string' || !raw.token) {
      throw new Error('Missing delegate authentication token');
    }
    const verified = verifyPostToken(postSecret, raw.token);
    const isLocalCliAuth =
      verified.botId === LOCAL_CLI_AUTH_SENTINEL &&
      verified.channelId === LOCAL_CLI_AUTH_SENTINEL &&
      verified.turnId === LOCAL_CLI_AUTH_SENTINEL;
    const claims = isLocalCliAuth ? undefined : verified;
    pruneExpiredDelegateSessions();
    const depth = typeof raw.depth === 'number' && Number.isFinite(raw.depth) ? Math.max(0, Math.floor(raw.depth)) : 0;
    const { agents, skipped: skippedForDelegate } = loadConfiguredAgents();

    if (raw.action === 'list') {
      const localList: DaemonDelegateAgentInfo[] = agents.map(agent => {
        const agentId = bridge?.agentIdFor(agent.externalId);
        return {
          externalId: agent.externalId,
          ...(agentId ? { agentId } : {}),
          name: agent.name,
          cliId: agent.cliId,
          workingDir: agent.workingDir,
          permissionMode: agent.permissionMode,
          ...(agent.runtime?.model ? { model: agent.runtime.model } : {}),
          ...(agent.runtime?.reasoningEffort ? { reasoningEffort: agent.runtime.reasoningEffort } : {}),
          ...(agent.runtime?.workspaceMode ? { workspaceMode: agent.runtime.workspaceMode } : {}),
          ...(agent.runtime?.worktreeBase ? { worktreeBase: agent.runtime.worktreeBase } : {}),
          responseStyle: agent.runtime?.responseStyle ?? 'balanced',
          delegateVisibility: agent.runtime?.delegateVisibility ?? 'progress-only',
          online: Boolean(agentId && online.has(agentId)),
          locality: 'local',
          adapterType: 'gateway',
          supportsRemoteDelegate: true,
        };
      });
      const localIds = new Set(localList.map((a) => a.agentId).filter((id): id is string => Boolean(id)));
      const caller = resolveCallerSdk(claims);
      if (caller?.sdk) {
        const remoteRes = await caller.sdk
          .listDelegateAgents(
            { botId: caller.botId, ...(claims?.channelId ? { channelId: claims.channelId } : {}) },
            { signal: AbortSignal.timeout(5_000) },
          )
          .catch(() => null);
        for (const r of remoteRes?.agents ?? []) {
          if (localIds.has(r.agentId)) continue;
          localList.push({
            externalId: r.externalId || r.agentId,
            agentId: r.agentId,
            name: r.name,
            cliId: r.cliId || r.adapterType,
            workingDir: r.workingDir || '',
            permissionMode: 'remote',
            online: r.online,
            locality: 'remote',
            adapterType: r.adapterType,
            supportsRemoteDelegate: r.supportsRemoteDelegate,
          });
        }
      }
      return { ok: true, agents: localList };
    }

    if (depth >= DELEGATE_MAX_DEPTH) {
      throw new Error(`Delegate recursion depth limit exceeded (max ${DELEGATE_MAX_DEPTH})`);
    }
    const targetRef = typeof raw.agent === 'string' ? raw.agent.trim() : '';
    const prompt = typeof raw.prompt === 'string' ? raw.prompt.trim() : '';
    if (!targetRef) throw new Error('Delegate --agent <name|id> is required');
    if (!prompt) throw new Error('Delegate --prompt <task> is required');

    const refLower = targetRef.toLowerCase();
    const exactMatches = agents.filter(agent => {
      const agentId = bridge?.agentIdFor(agent.externalId);
      return agent.externalId === targetRef || agentId === targetRef || agent.name === targetRef;
    });
    const matches = exactMatches.length
      ? exactMatches
      : agents.filter(agent => agent.name.toLowerCase() === refLower);
    if (matches.length === 0) {
      const skippedMatch = skippedForDelegate.find(
        (s) => s.externalId === targetRef || s.name === targetRef || s.name.toLowerCase() === refLower,
      );
      if (skippedMatch) {
        throw new Error(`Delegate target "${skippedMatch.name}" (${skippedMatch.externalId}) is unavailable: ${skippedMatch.error}`);
      }
      const parentAgent = claims
        ? agents.find((a) => {
            const aid = bridge?.agentIdFor(a.externalId);
            return a.externalId === claims.botId || aid === claims.botId;
          })
        : undefined;
      return await handleRemoteDelegation({
        targetRef,
        prompt,
        depth,
        raw,
        claims,
        parentAgent,
        clientSignal,
      });
    }
    if (matches.length > 1) {
      throw new Error(`Ambiguous local agent "${targetRef}". Specify its externalId.`);
    }
    const target = matches[0]!;
    const targetAgentId = bridge?.agentIdFor(target.externalId);
    if (claims && (claims.botId === target.externalId || (targetAgentId && claims.botId === targetAgentId))) {
      throw new Error(`Cannot delegate to yourself ("${target.name}")`);
    }

    const reasoningEffortOverride =
      typeof raw.reasoningEffort === 'string' && raw.reasoningEffort.trim()
        ? raw.reasoningEffort.trim()
        : undefined;
    const modelOverride =
      typeof raw.model === 'string' && raw.model.trim()
        ? raw.model.trim()
        : undefined;
    const allowedWorkspaces = ['inherit', ...WORKSPACE_MODES] as const;
    let workspaceOverride: 'inherit' | WorkspaceMode | undefined;
    if (raw.workspace !== undefined) {
      if (
        typeof raw.workspace !== 'string' ||
        !(allowedWorkspaces as readonly string[]).includes(raw.workspace.trim())
      ) {
        throw new Error(`Expected --workspace ${allowedWorkspaces.join('|')}`);
      }
      workspaceOverride = raw.workspace.trim() as 'inherit' | WorkspaceMode;
    }
    let worktreeBaseOverride: string | undefined;
    if (raw.worktreeBase !== undefined) {
      if (typeof raw.worktreeBase !== 'string' || !isValidWorktreeBaseRef(raw.worktreeBase)) {
        throw new Error('Invalid --worktree-base git ref');
      }
      worktreeBaseOverride = raw.worktreeBase.trim();
    }
    const effectiveRuntime =
      reasoningEffortOverride || modelOverride
        ? {
            ...target.runtime,
            ...(modelOverride ? { model: modelOverride } : {}),
            ...(reasoningEffortOverride ? { reasoningEffort: reasoningEffortOverride } : {}),
          }
        : target.runtime;
    if (effectiveRuntime) {
      validateDirectRuntime(target.cliId, effectiveRuntime);
    }
    const baseTarget = effectiveRuntime !== target.runtime ? { ...target, runtime: effectiveRuntime } : target;

    const hasExplicitTimeout =
      typeof raw.timeoutMs === 'number' && Number.isFinite(raw.timeoutMs) && raw.timeoutMs > 0;
    const hardTimeoutMs = hasExplicitTimeout
      ? Math.min(Math.max(Math.floor(raw.timeoutMs!), DELEGATE_MIN_HARD_TIMEOUT_MS), DELEGATE_HARD_MAX_TIMEOUT_MS)
      : DELEGATE_HARD_MAX_TIMEOUT_MS;
    const idleTimeoutMs = resolveDelegateIdleTimeoutMs(raw.idleTimeoutMs);
    const explicitSession = typeof raw.session === 'string' ? raw.session.trim() : '';
    const persistSession = Boolean(explicitSession || claims?.turnId);
    const sessionKey = explicitSession || (claims?.turnId ? `turn:${claims.turnId}` : `oneshot:${randomUUID()}`);
    const workspaceScopeKey = JSON.stringify(['delegate', target.externalId, sessionKey]);
    const rawParentWorkdir =
      typeof raw.parentWorkdir === 'string' && raw.parentWorkdir.trim()
        ? raw.parentWorkdir.trim()
        : undefined;
    const inheritedWorkdir = claims?.activeWorkdir || rawParentWorkdir;
    const resolvedWorkspace = await resolveTurnWorkspace({
      agent: baseTarget,
      modeOverride: workspaceOverride ?? 'inherit',
      worktreeBaseOverride,
      inheritedWorkdir,
      scopeKey: workspaceScopeKey,
      stateDir: options.stateDir || path.dirname(getConfigPath()),
      tracker: workspaceTracker,
      onDiagnostic: (diag) => {
        if (diag.level !== 'info') {
          console.warn(`[bubai-delegate-diag] ${target.cliId} (${target.name}): ${diag.message}`);
        }
      },
    });
    const releaseWorkspace = resolvedWorkspace.commonGitDir
      ? workspaceTracker.acquire(resolvedWorkspace.commonGitDir)
      : undefined;

    try {
      const effectiveTarget =
        resolvedWorkspace.workingDir !== baseTarget.workingDir
          ? { ...baseTarget, workingDir: resolvedWorkspace.workingDir }
          : baseTarget;
      const sessionPoolKey = JSON.stringify([
        'delegate',
        target.externalId,
        sessionKey,
        resolvedWorkspace.workingDir,
      ]);
      const parentOutputDir =
        typeof raw.outputDir === 'string' && raw.outputDir.trim()
          ? path.resolve(raw.outputDir.trim())
          : undefined;
      const childOutputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-del-out-'));
      const childFiles = { inputs: [] as string[], output: childOutputDir };

      const effectivePrompt = buildDelegatedPrompt(prompt, {
        workspace: resolvedWorkspace,
        childOutputDir,
      });

      const compiled = isCompiledBinary();
      const bundled = !import.meta.url.endsWith('.ts');
      const entry = bundled && !compiled ? fileURLToPath(import.meta.url) : undefined;
      const workerCommand = compiled ? ['_direct-worker'] : entry ? [entry, '_direct-worker'] : undefined;
      const turnWorkerCommand = compiled ? ['_direct-turn'] : entry ? [entry, '_direct-turn'] : undefined;

      const rootUploadBotId = claims?.uploadBotId || claims?.botId;
      const mirrorChannelId = raw.channelId?.trim() || claims?.channelId;
      const mirrorThreadId = raw.threadId?.trim() || claims?.threadId || claims?.turnId;

      const turnEnv: Record<string, string> = {
        BUBAI_DELEGATE_DEPTH: String(depth + 1),
        BUBAI_ACTIVE_WORKDIR: effectiveTarget.workingDir,
        ...(claims
          ? {
              BUBAI_CHANNEL_ID: mirrorChannelId || claims.channelId,
              ...(mirrorThreadId ? { BUBAI_THREAD_ID: mirrorThreadId } : {}),
              BUBAI_IPC_SOCKET: socket,
              ...(targetAgentId
                ? {
                    BUBAI_BOT_ID: targetAgentId,
                    BUBAI_POST_TOKEN: signPostToken(postSecret, {
                      botId: targetAgentId,
                      ...(rootUploadBotId ? { uploadBotId: rootUploadBotId } : {}),
                      channelId: mirrorChannelId || claims.channelId,
                      ...(mirrorThreadId ? { threadId: mirrorThreadId } : {}),
                      turnId: claims.turnId,
                      activeWorkdir: effectiveTarget.workingDir,
                    }),
                  }
                : {}),
            }
          : {}),
      };

    const controller = new AbortController();
    const onClientAbort = () => controller.abort(clientSignal.reason ?? new Error('Delegate aborted'));
    if (clientSignal.aborted) onClientAbort();
    else clientSignal.addEventListener('abort', onClientAbort, { once: true });
    const timer = setTimeout(() => {
      controller.abort(
        new Error(
          hasExplicitTimeout
            ? `Delegate timed out after ${hardTimeoutMs}ms`
            : `Delegate exceeded maximum duration (${Math.round(hardTimeoutMs / 60_000)}m)`,
        ),
      );
    }, hardTimeoutMs);
    timer.unref?.();
    const idleGuard = createIdleStallGuard(idleTimeoutMs, (elapsedMs) => {
      const mins = Math.max(1, Math.round(elapsedMs / 60_000));
      controller.abort(new Error(`Delegate timed out: no agent activity for ${mins}m`));
    });
    const idleCheckTimer =
      idleTimeoutMs > 0
        ? setInterval(() => {
            idleGuard.checkHeartbeatAllowed();
          }, Math.min(5_000, Math.max(50, Math.floor(idleTimeoutMs / 4))))
        : undefined;
    idleCheckTimer?.unref?.();

    const startedAt = Date.now();
    const subId = `${startedAt.toString(36)}-${randomUUID().slice(0, 8)}`;
    const runRecordPath = delegateRunRecordPath(daemonStateDir, subId);
    const turnId = claims?.turnId || `delegate:${subId}`;
    const explicitTitle = typeof raw.title === 'string' ? raw.title.replace(/\s+/g, ' ').trim() : '';
    const milestoneLabel = explicitTitle
      ? (explicitTitle.length > DELEGATE_MILESTONE_MAX_LEN
          ? `${explicitTitle.slice(0, DELEGATE_MILESTONE_MAX_LEN - 1).trimEnd()}…`
          : explicitTitle)
      : deriveDelegateMilestoneTitle(prompt);
    let lastChildSnapshot: AgentProgressSnapshot | undefined;

    const parentAgent = claims
      ? agents.find((a) => {
          const aid = bridge?.agentIdFor(a.externalId);
          return a.externalId === claims.botId || aid === claims.botId;
        })
      : undefined;
    const effectiveVisibility: DelegateVisibility = raw.silent
      ? 'progress-only'
      : raw.mirror
        ? 'thread'
        : (parentAgent?.runtime?.delegateVisibility ?? 'progress-only');
    const shouldMirrorToThread = effectiveVisibility === 'thread';

    const targetSdk = shouldMirrorToThread && mirrorChannelId && targetAgentId ? bridge?.sdkFor(targetAgentId) : undefined;
    const uploadSdk = (rootUploadBotId ? bridge?.sdkFor(rootUploadBotId) : undefined) ?? targetSdk;
    let placeholderMessageId: string | undefined;
    let placeholderSettled = false;
    let hasPushedFirstStep = false;
    let lastPlaceholderPatchAt = 0;
    let pendingPlaceholderTimer: ReturnType<typeof setTimeout> | undefined;
    let placeholderChain: Promise<void> = Promise.resolve();

    const queuePlaceholderProgress = (snap: AgentProgressSnapshot | undefined, force = false) => {
      if (!targetSdk || !placeholderMessageId || placeholderSettled) return;
      const isFirstStep =
        !hasPushedFirstStep &&
        ((snap?.steps?.length ?? 0) > 0 || (snap?.narrative?.length ?? 0) > 0);
      const runPatch = () => {
        if (!targetSdk || !placeholderMessageId || placeholderSettled) return;
        const msgId = placeholderMessageId;
        const effectiveSnap = snap ?? lastChildSnapshot;
        if ((effectiveSnap?.steps?.length ?? 0) > 0 || (effectiveSnap?.narrative?.length ?? 0) > 0) {
          hasPushedFirstStep = true;
        }
        lastPlaceholderPatchAt = Date.now();
        const content = formatDelegatedPlaceholderMarkdown(prompt, startedAt, effectiveSnap, milestoneLabel);
        placeholderChain = placeholderChain
          .then(async () => {
            if (placeholderSettled) return;
            await targetSdk.updateBotMessage(msgId, {
              content,
              status: 'running',
              ...(effectiveSnap ? { progress: effectiveSnap } : {}),
            });
          })
          .catch(() => {});
      };
      if (force || isFirstStep || Date.now() - lastPlaceholderPatchAt >= CHILD_PLACEHOLDER_THROTTLE_MS) {
        if (pendingPlaceholderTimer) {
          clearTimeout(pendingPlaceholderTimer);
          pendingPlaceholderTimer = undefined;
        }
        runPatch();
      } else if (!pendingPlaceholderTimer) {
        const waitMs = Math.max(50, CHILD_PLACEHOLDER_THROTTLE_MS - (Date.now() - lastPlaceholderPatchAt));
        pendingPlaceholderTimer = setTimeout(() => {
          pendingPlaceholderTimer = undefined;
          runPatch();
        }, waitMs);
        pendingPlaceholderTimer.unref?.();
      }
    };

    const bubbleProgress = async (
      snapshot: AgentProgressSnapshot | undefined,
      outcome?: 'done' | 'failed' | 'cancelled',
      resultSummary?: string,
    ) => {
      idleGuard.touch();
      if (snapshot) lastChildSnapshot = snapshot;
      if (!outcome && snapshot) {
        queuePlaceholderProgress(snapshot);
      }
      if (!claims?.turnId) return;
      const reported = await bridge?.reportSubProgress(
        claims.turnId,
        subId,
        target.name,
        snapshot ?? lastChildSnapshot,
        outcome,
        milestoneLabel,
        resultSummary,
      );
      if (!reported) {
        touchTurnActivityAcrossDaemons(claims.turnId);
        const parentSdk = bridge?.sdkFor(claims.botId);
        if (!parentSdk) return;
        const src = snapshot ?? lastChildSnapshot;
        const now = Date.now();
        const fallback = composeDelegatedProgressSnapshot(
          undefined,
          new Map([
            [
              subId,
              {
                sourceLabel: target.name,
                milestoneLabel,
                steps: src?.steps ?? [],
                narrative: src?.narrative,
                activeLabel: src?.activeLabel,
                startedAt,
                ...(outcome ? { outcome, finishedAt: now } : {}),
                ...(resultSummary ? { resultSummary } : {}),
              },
            ],
          ]),
          now,
        );
        if (fallback) {
          await parentSdk.sendBotProgress(claims.turnId, fallback, AbortSignal.timeout(3_000), { merge: true }).catch(() => {});
        }
      }
    };

    let keepChildOutputDir = false;
    let settledMessageId: string | undefined;
    try {
      if (targetSdk && mirrorChannelId && targetAgentId) {
        try {
          const created = await targetSdk.sendBotMessage(
            {
              botId: targetAgentId,
              channelId: mirrorChannelId,
              threadId: mirrorThreadId ?? null,
              content: formatDelegatedPlaceholderMarkdown(prompt, startedAt, undefined, milestoneLabel),
              standalone: true,
            },
            AbortSignal.timeout(8_000),
          );
          placeholderMessageId = created?.message?.id || undefined;
          settledMessageId = placeholderMessageId;
          lastPlaceholderPatchAt = Date.now();
        } catch {
          placeholderMessageId = undefined;
        }
      }

      void bubbleProgress(undefined);
      cliLogger.info('agent_turn_started', {
        'bubai.turn_id': turnId,
        cli_id: target.cliId,
        adapter_type: 'delegate',
      });
      trackCliEvent('agent_turn_started', {
        turn_id: turnId,
        cli_id: target.cliId,
        adapter_type: 'delegate',
      });
      const limiter = delegateLimiterFor(effectiveTarget);
      const reply = await limiter.run(sessionPoolKey, controller.signal, async () => {
        acquireActiveDelegateSession(sessionPoolKey);
        try {
          idleGuard.start();
          const existingEntry = persistSession ? delegateSessions.get(sessionPoolKey) : undefined;
          if (existingEntry) existingEntry.updatedAt = Date.now();
          const existingSessionId = existingEntry?.sessionId;
          const invoke = (sessionId?: string) =>
            executeCli(
              effectiveTarget,
              effectivePrompt,
              sessionId,
              controller.signal,
              (snapshot) => bubbleProgress(snapshot),
              childFiles,
              {
                workerCommand,
                turnWorkerCommand,
                turnEnv,
                sessionPool: delegatePool,
                sessionPoolKey,
                activityThrottleMs:
                  idleTimeoutMs > 0 ? Math.min(5_000, Math.max(100, Math.floor(idleTimeoutMs / 4))) : 5_000,
                onActivity: () => {
                  idleGuard.touch();
                  const activeEntry = persistSession ? delegateSessions.get(sessionPoolKey) : undefined;
                  if (activeEntry) activeEntry.updatedAt = Date.now();
                  if (claims?.turnId) {
                    touchTurnActivityAcrossDaemons(
                      claims.turnId,
                      idleTimeoutMs > 0 ? Math.min(5_000, Math.max(50, Math.floor(idleTimeoutMs / 4))) : 5_000,
                    );
                  }
                },
              },
            );
          const out = await invoke(existingSessionId).catch(err => {
            if (!existingSessionId || (!isMissingCliSession(effectiveTarget, err) && !isBusyCliSession(effectiveTarget, err))) throw err;
            delegatePool.evict(sessionPoolKey);
            delegateSessions.delete(sessionPoolKey);
            return invoke();
          });
          if (out.sessionId && persistSession) {
            delegateSessions.set(sessionPoolKey, { sessionId: out.sessionId, updatedAt: Date.now() });
          }
          return out;
        } finally {
          releaseActiveDelegateSession(sessionPoolKey);
        }
      });
      if (idleCheckTimer) clearInterval(idleCheckTimer);
      placeholderSettled = true;
      if (pendingPlaceholderTimer) {
        clearTimeout(pendingPlaceholderTimer);
        pendingPlaceholderTimer = undefined;
      }
      const resultSummary = extractDelegateResultSummary(reply.content);
      await bubbleProgress(lastChildSnapshot, 'done', resultSummary);

      const artifacts: string[] = [];
      const entries = await fs.promises.readdir(childOutputDir, { withFileTypes: true }).catch(() => []);
      const safeChildFiles: Array<{ name: string; bytes: Buffer<ArrayBuffer> }> = [];
      let totalChildBytes = 0;
      for (const entry of entries) {
        if (safeChildFiles.length >= POST_MAX_FILES) break;
        if (entry.isSymbolicLink() || !entry.isFile()) continue;
        const srcPath = path.join(childOutputDir, entry.name);
        try {
          const bytes = await readSafeRegularFile(srcPath, POST_MAX_TOTAL_BYTES - totalChildBytes, entry.name);
          totalChildBytes += bytes.length;
          safeChildFiles.push({ name: entry.name, bytes });
        } catch {
          /* Skip unsafe symlink/hardlink or oversized files in child output dir */
        }
      }

      // Settle the live Thread placeholder card in-place (or post standalone fallback)
      // under the delegated bot's own identity only when visibility is 'thread'.
      if (shouldMirrorToThread && mirrorChannelId && targetAgentId && targetSdk && uploadSdk) {
        try {
          const uploadedAttachments: MessageAttachment[] = [];
          const uploadedWithLocalPath: InlineImageAttachmentLike[] = [];
          const uploadedFilesToPersist: Array<{ name: string; bytes: Buffer<ArrayBuffer> }> = [];
          for (const item of safeChildFiles) {
            try {
              const mimeType = detectUploadMimeType(item.name);
              const form = new FormData();
              form.set('file', new File([item.bytes], item.name, { type: mimeType }));
              const uploaded = await uploadSdk.uploadFile(form, {
                ...(claims?.turnId ? { turnId: claims.turnId } : {}),
                signal: AbortSignal.timeout(30_000),
              });
              uploadedAttachments.push(uploaded);
              uploadedFilesToPersist.push({ name: uploaded.name, bytes: item.bytes });
              uploadedWithLocalPath.push({
                name: uploaded.name,
                url: uploaded.url,
                mimeType: uploaded.mimeType,
                localPath: path.join(childOutputDir, item.name),
              });
            } catch {
              /* Best-effort per-file upload; still settle the placeholder card text */
            }
          }
          const rewrittenReply =
            reply.content && uploadedWithLocalPath.length
              ? rewriteInlineMarkdownImageUrls(reply.content, uploadedWithLocalPath)
              : reply.content;
          const finalContent = rewrittenReply.trim() || (uploadedAttachments.length ? '' : '*(已完成，无文本输出)*');
          await placeholderChain;
          const delegatedAdapterMeta: Record<string, unknown> = {
            adapter: 'bubai-cli-direct',
            cliId: target.cliId,
            ...(reply.sessionId ? { sessionId: reply.sessionId } : {}),
            delegated: true,
          };
          if (placeholderMessageId) {
            const updated = await targetSdk
              .updateBotMessage(placeholderMessageId, {
                content: finalContent,
                status: 'completed',
                ...(lastChildSnapshot ? { progress: lastChildSnapshot } : {}),
                ...(uploadedAttachments.length ? { attachments: uploadedAttachments } : {}),
                adapterMeta: delegatedAdapterMeta,
              })
              .catch(() => null);
            if (!updated) {
              const fallbackPosted = await targetSdk.sendBotMessage({
                botId: targetAgentId,
                channelId: mirrorChannelId,
                threadId: mirrorThreadId ?? null,
                content: finalContent,
                standalone: true,
                ...(uploadedAttachments.length ? { attachments: uploadedAttachments } : {}),
                adapterMeta: delegatedAdapterMeta,
              });
              settledMessageId = fallbackPosted?.message?.id || settledMessageId;
            }
          } else {
            const posted = await targetSdk.sendBotMessage({
              botId: targetAgentId,
              channelId: mirrorChannelId,
              threadId: mirrorThreadId ?? null,
              content: finalContent,
              standalone: true,
              ...(uploadedAttachments.length ? { attachments: uploadedAttachments } : {}),
              adapterMeta: delegatedAdapterMeta,
            });
            settledMessageId = posted?.message?.id;
          }
          if (settledMessageId && uploadedFilesToPersist.length > 0) {
            await persistOutputArtifactsToStore({
              stateDir: daemonStateDir,
              channelId: mirrorChannelId,
              messageId: settledMessageId,
              files: uploadedFilesToPersist,
            }).catch(() => []);
          }
        } catch {
          /* Best-effort chat stream mirror; never fail the delegation result */
        }
      }

      const persistedDelegateArtifacts: string[] = [];
      const copiedArtifacts: string[] = [];
      let persistedOutputDir: string | undefined;

      if (safeChildFiles.length > 0) {
        const targetPersistDir = delegateOutputDirPath(daemonStateDir, subId);
        try {
          await fs.promises.mkdir(targetPersistDir, { recursive: true, mode: 0o700 });
          for (const item of safeChildFiles) {
            const safeName = safeAttachmentFilename(item.name);
            const ext = path.extname(safeName);
            const base = path.basename(safeName, ext);
            let destPath = path.join(targetPersistDir, safeName);
            let suffix = 2;
            for (;;) {
              try {
                await fs.promises.writeFile(destPath, item.bytes, { flag: 'wx', mode: 0o600 });
                break;
              } catch (persistErr) {
                if ((persistErr as NodeJS.ErrnoException).code !== 'EEXIST') throw persistErr;
                destPath = path.join(targetPersistDir, `${base}-${suffix}${ext}`);
                suffix += 1;
              }
            }
            persistedDelegateArtifacts.push(destPath);
          }
          persistedOutputDir = targetPersistDir;
        } catch {
          keepChildOutputDir = true;
          for (const item of safeChildFiles) {
            persistedDelegateArtifacts.push(path.join(childOutputDir, item.name));
          }
        }

        let canCopyToExplicitOutputDir = false;
        if (parentOutputDir) {
          try {
            const st = await fs.promises.stat(parentOutputDir);
            canCopyToExplicitOutputDir = st.isDirectory();
          } catch {
            canCopyToExplicitOutputDir = false;
          }
        }
        if (canCopyToExplicitOutputDir && parentOutputDir) {
          for (const item of safeChildFiles) {
            const ext = path.extname(item.name);
            const base = path.basename(item.name, ext);
            let destPath = path.join(parentOutputDir, item.name);
            let suffix = 2;
            for (;;) {
              try {
                await fs.promises.writeFile(destPath, item.bytes, { flag: 'wx', mode: 0o600 });
                break;
              } catch (copyErr) {
                if ((copyErr as NodeJS.ErrnoException).code !== 'EEXIST') throw copyErr;
                destPath = path.join(parentOutputDir, `${base}-${suffix}${ext}`);
                suffix += 1;
              }
            }
            copiedArtifacts.push(destPath);
          }
        }

        if (copiedArtifacts.length > 0) {
          artifacts.push(...copiedArtifacts);
        } else {
          artifacts.push(...persistedDelegateArtifacts);
        }
      }

      const finishedAt = Date.now();
      const durationMs = finishedAt - startedAt;
      const runRecord: DelegateRunRecord = {
        subId,
        turnId,
        ...(claims?.botId ? { parentBotId: claims.botId } : {}),
        ...(mirrorChannelId ? { channelId: mirrorChannelId } : {}),
        ...(mirrorThreadId ? { threadId: mirrorThreadId } : {}),
        target: {
          externalId: target.externalId,
          ...(targetAgentId ? { agentId: targetAgentId } : {}),
          name: target.name,
          cliId: target.cliId,
        },
        visibility: effectiveVisibility,
        sessionKey,
        ...(reply.sessionId ? { sessionId: reply.sessionId } : {}),
        ...(settledMessageId ? { messageId: settledMessageId } : {}),
        status: 'completed',
        startedAt,
        finishedAt,
        durationMs,
        promptSummary: (milestoneLabel || prompt).slice(0, 240),
        contentPreview: reply.content.slice(0, 2000),
        ...(persistedOutputDir ? { outputDir: persistedOutputDir } : {}),
        artifacts: persistedDelegateArtifacts,
        ...(copiedArtifacts.length ? { copiedArtifacts } : {}),
      };
      try {
        writeJson(runRecordPath, runRecord);
      } catch {
        /* Best-effort audit record; never fail the delegation result */
      }

      cliLogger.info('agent_turn_finished', {
        'bubai.turn_id': turnId,
        cli_id: target.cliId,
        adapter_type: 'delegate',
        status: 'completed',
        duration_ms: durationMs,
        artifact_count: artifacts.length,
      });
      trackCliEvent('agent_turn_finished', {
        turn_id: turnId,
        cli_id: target.cliId,
        adapter_type: 'delegate',
        status: 'completed',
        duration_ms: durationMs,
        artifact_count: artifacts.length,
      });

      return {
        ok: true,
        runId: subId,
        runRecordPath,
        visibility: effectiveVisibility,
        agent: {
          externalId: target.externalId,
          ...(targetAgentId ? { agentId: targetAgentId } : {}),
          name: target.name,
          cliId: target.cliId,
        },
        sessionKey,
        ...(reply.sessionId ? { sessionId: reply.sessionId } : {}),
        ...(settledMessageId ? { messageId: settledMessageId } : {}),
        content: reply.content,
        ...(persistedOutputDir ? { outputDir: persistedOutputDir } : {}),
        ...(artifacts.length ? { artifacts } : {}),
        ...(persistedDelegateArtifacts.length ? { persistedArtifacts: persistedDelegateArtifacts } : {}),
        ...(copiedArtifacts.length ? { copiedArtifacts } : {}),
        durationMs,
      };
    } catch (err) {
      const finishedAt = Date.now();
      const durationMs = finishedAt - startedAt;
      const classification = classifyDelegateFailure({
        err,
        clientAborted: clientSignal.aborted,
        controllerAborted: controller.signal.aborted,
        abortReason: controller.signal.reason,
      });
      const { turnStatus } = classification;
      try {
        writeJson(runRecordPath, {
          subId,
          turnId,
          ...(claims?.botId ? { parentBotId: claims.botId } : {}),
          ...(mirrorChannelId ? { channelId: mirrorChannelId } : {}),
          ...(mirrorThreadId ? { threadId: mirrorThreadId } : {}),
          target: {
            externalId: target.externalId,
            ...(targetAgentId ? { agentId: targetAgentId } : {}),
            name: target.name,
            cliId: target.cliId,
          },
          visibility: effectiveVisibility,
          sessionKey,
          ...(settledMessageId ? { messageId: settledMessageId } : {}),
          status: turnStatus,
          startedAt,
          finishedAt,
          durationMs,
          promptSummary: (milestoneLabel || prompt).slice(0, 240),
          error: (classification.reasonText || classification.errText || '').slice(0, 1000),
          artifacts: [],
        } satisfies DelegateRunRecord);
      } catch {
        /* Best-effort error record */
      }
      cliLogger.info('agent_turn_finished', {
        'bubai.turn_id': turnId,
        cli_id: target.cliId,
        adapter_type: 'delegate',
        status: turnStatus,
        duration_ms: durationMs,
        artifact_count: 0,
      });
      trackCliEvent('agent_turn_finished', {
        turn_id: turnId,
        cli_id: target.cliId,
        adapter_type: 'delegate',
        status: turnStatus,
        duration_ms: durationMs,
        artifact_count: 0,
      });
      placeholderSettled = true;
      if (pendingPlaceholderTimer) {
        clearTimeout(pendingPlaceholderTimer);
        pendingPlaceholderTimer = undefined;
      }
      const progressOutcome: 'cancelled' | 'failed' =
        turnStatus === 'cancelled' ? 'cancelled' : 'failed';
      const terminationSummary =
        progressOutcome === 'cancelled'
          ? classification.clientAborted
            ? '调用方已提前中止本次委托进程'
            : extractDelegateResultSummary(
                classification.reasonText && !RAW_CANCEL_REASON_RE.test(classification.reasonText)
                  ? classification.reasonText
                  : '委托任务已取消',
              )
          : extractDelegateResultSummary(
              turnStatus === 'timeout'
                ? classification.reasonText || classification.errText
                : classification.errText || classification.reasonText,
            );
      await bubbleProgress(lastChildSnapshot, progressOutcome, terminationSummary).catch(() => {});
      if (targetSdk && placeholderMessageId) {
        const terminationCard = formatDelegatedTerminationMarkdown({
          turnStatus,
          clientAborted: classification.clientAborted,
          elapsedSec: Math.floor(durationMs / 1000),
          milestoneLabel,
          reasonText: classification.reasonText,
          errText: classification.errText,
        });
        const settledProgress = lastChildSnapshot
          ? finalizeProgressSnapshot(lastChildSnapshot, progressOutcome)
          : undefined;
        await placeholderChain;
        await targetSdk
          .updateBotMessage(placeholderMessageId, {
            status: terminationCard.status,
            summary: terminationCard.summary,
            content: terminationCard.content,
            ...(settledProgress ? { progress: settledProgress } : {}),
          })
          .catch(() => {});
      }
      throw err;
    } finally {
      if (pendingPlaceholderTimer) {
        clearTimeout(pendingPlaceholderTimer);
        pendingPlaceholderTimer = undefined;
      }
      if (idleCheckTimer) clearInterval(idleCheckTimer);
      clearTimeout(timer);
      clientSignal.removeEventListener('abort', onClientAbort);
      if (!persistSession) delegatePool.evict(sessionPoolKey);
      if (!keepChildOutputDir) {
        fs.rmSync(childOutputDir, { recursive: true, force: true });
      }
    }
    } finally {
      releaseWorkspace?.();
    }
  }

  const activeIpcSockets = new Set<net.Socket>();
  const busyIpcSockets = new Set<net.Socket>();
  let server: net.Server | undefined;
  function handleIpcConnection(client: net.Socket) {
    activeIpcSockets.add(client);
    client.once('close', () => {
      activeIpcSockets.delete(client);
      busyIpcSockets.delete(client);
    });
    client.on('error', () => client.destroy());
    client.setTimeout(3000, () => client.destroy());
    let input = '';
    function read(chunk: string) {
      input += chunk;
      if (input.length > 262_144) { client.destroy(); return; }
      const end = input.indexOf('\n');
      if (end < 0) return;
      client.off('data', read);
      const command = input.slice(0, end).trim();
      if (command.startsWith('activate ')) {
        busyIpcSockets.add(client);
        client.setTimeout(activationTimeoutMs + 5000);
        void activate(command)
          .then(
            () => client.end(JSON.stringify(status())),
            error => client.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) })),
          )
          .finally(() => {
            busyIpcSockets.delete(client);
          });
        return;
      }
      if (command.startsWith('post ')) {
        busyIpcSockets.add(client);
        client.setTimeout(35_000);
        void handlePost(command)
          .then(
            result => client.end(JSON.stringify(result)),
            error => client.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) })),
          )
          .finally(() => {
            busyIpcSockets.delete(client);
          });
        return;
      }
      if (command.startsWith('history ')) {
        busyIpcSockets.add(client);
        client.setTimeout(15_000);
        void handleHistory(command)
          .then(
            result => client.end(JSON.stringify(result)),
            error => client.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) })),
          )
          .finally(() => {
            busyIpcSockets.delete(client);
          });
        return;
      }
      if (command.startsWith('search ')) {
        busyIpcSockets.add(client);
        client.setTimeout(15_000);
        void handleSearch(command)
          .then(
            result => client.end(JSON.stringify(result)),
            error => client.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) })),
          )
          .finally(() => {
            busyIpcSockets.delete(client);
          });
        return;
      }
      if (command.startsWith('threads ')) {
        busyIpcSockets.add(client);
        client.setTimeout(15_000);
        void handleThreads(command)
          .then(
            result => client.end(JSON.stringify(result)),
            error => client.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) })),
          )
          .finally(() => {
            busyIpcSockets.delete(client);
          });
        return;
      }
      if (command.startsWith('pins ')) {
        busyIpcSockets.add(client);
        client.setTimeout(15_000);
        void handlePins(command)
          .then(
            result => client.end(JSON.stringify(result)),
            error => client.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) })),
          )
          .finally(() => {
            busyIpcSockets.delete(client);
          });
        return;
      }
      if (command.startsWith('canvas ')) {
        busyIpcSockets.add(client);
        client.setTimeout(15_000);
        void handleCanvas(command)
          .then(
            result => client.end(JSON.stringify(result)),
            error => client.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) })),
          )
          .finally(() => {
            busyIpcSockets.delete(client);
          });
        return;
      }
      if (command.startsWith('handoff ')) {
        busyIpcSockets.add(client);
        client.setTimeout(15_000);
        void handleHandoff(command)
          .then(
            result => client.end(JSON.stringify(result)),
            error => client.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) })),
          )
          .finally(() => {
            busyIpcSockets.delete(client);
          });
        return;
      }
      if (command.startsWith('read ')) {
        busyIpcSockets.add(client);
        client.setTimeout(35_000);
        void handleRead(command)
          .then(
            result => client.end(JSON.stringify(result)),
            error => client.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) })),
          )
          .finally(() => {
            busyIpcSockets.delete(client);
          });
        return;
      }
      if (command.startsWith('schedule ')) {
        busyIpcSockets.add(client);
        client.setTimeout(15_000);
        void handleSchedule(command)
          .then(
            result => client.end(JSON.stringify(result)),
            error => client.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) })),
          )
          .finally(() => {
            busyIpcSockets.delete(client);
          });
        return;
      }
      if (command.startsWith('im-chats ')) {
        busyIpcSockets.add(client);
        client.setTimeout(15_000);
        void handleImChats(command)
          .then(
            result => client.end(JSON.stringify(result)),
            error => client.end(JSON.stringify({ error: formatDaemonIpcError(error) })),
          )
          .finally(() => {
            busyIpcSockets.delete(client);
          });
        return;
      }
      if (command.startsWith('im-send ')) {
        busyIpcSockets.add(client);
        client.setTimeout(120_000);
        void handleImSend(command)
          .then(
            result => client.end(JSON.stringify(result)),
            error => client.end(JSON.stringify({ error: formatDaemonIpcError(error) })),
          )
          .finally(() => {
            busyIpcSockets.delete(client);
          });
        return;
      }
      if (command.startsWith('static-expose ')) {
        busyIpcSockets.add(client);
        client.setTimeout(120_000);
        void handleStaticExpose(command)
          .then(
            result => client.end(JSON.stringify(result)),
            error => {
              const status = typeof (error as { status?: unknown })?.status === 'number'
                ? (error as { status: number }).status
                : undefined;
              client.end(JSON.stringify({
                ok: false,
                error: formatDaemonIpcError(error),
                ...(status !== undefined ? { status } : {}),
              }));
            },
          )
          .finally(() => {
            busyIpcSockets.delete(client);
          });
        return;
      }
      if (command.startsWith('delegate ')) {
        busyIpcSockets.add(client);
        let isList = false;
        let streamKeepalive = false;
        try {
          const parsed = JSON.parse(command.slice('delegate '.length)) as Partial<DaemonDelegateRequest>;
          isList = parsed.action === 'list';
          streamKeepalive = parsed.streamKeepalive === true && !isList;
        } catch { /* handleDelegate will report parse error */ }
        if (isList) {
          client.setTimeout(25_000);
        } else {
          client.setTimeout(0);
        }
        const delegateAbort = new AbortController();
        let responded = false;
        let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
        const stopHeartbeat = () => {
          if (heartbeatTimer) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = undefined;
          }
        };
        if (streamKeepalive) {
          const hbStartedAt = Date.now();
          const hbIntervalMs = resolveDelegateHeartbeatMs();
          heartbeatTimer = setInterval(() => {
            if (responded || client.destroyed || !client.writable) {
              stopHeartbeat();
              return;
            }
            const elapsedSec = Math.floor((Date.now() - hbStartedAt) / 1000);
            try {
              client.write(JSON.stringify({ type: 'heartbeat', elapsedSec }) + '\n');
            } catch {
              stopHeartbeat();
            }
          }, hbIntervalMs);
          heartbeatTimer.unref?.();
        }
        client.once('close', () => {
          stopHeartbeat();
          if (!responded) delegateAbort.abort(new Error('Delegate client disconnected'));
        });
        const suffix = streamKeepalive ? '\n' : '';
        void handleDelegate(command, delegateAbort.signal)
          .then(
            result => {
              responded = true;
              stopHeartbeat();
              if (!client.destroyed) client.end(JSON.stringify(result) + suffix);
            },
            error => {
              responded = true;
              stopHeartbeat();
              if (!client.destroyed) {
                client.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }) + suffix);
              }
            },
          )
          .finally(() => {
            stopHeartbeat();
            busyIpcSockets.delete(client);
          });
        return;
      }
      if (command.startsWith('drain')) {
        let timeoutMs: number | undefined;
        const jsonPart = command.slice('drain'.length).trim();
        if (jsonPart) {
          try {
            const parsed = JSON.parse(jsonPart) as { timeoutMs?: number };
            if (typeof parsed.timeoutMs === 'number' && Number.isFinite(parsed.timeoutMs) && parsed.timeoutMs >= 0) {
              timeoutMs = parsed.timeoutMs;
            }
          } catch { /* ignore */ }
        }
        draining = true;
        client.end(JSON.stringify(status()), () => {
          void gracefulShutdown({ timeoutMs });
        });
        return;
      }
      if (command.startsWith('restart ')) {
        let parsed: {
          execPath?: string;
          entry?: string;
          args?: string[];
          timeoutMs?: number;
          version?: string;
          allowDowngrade?: boolean;
          testVersion?: string;
        } = {};
        try {
          parsed = JSON.parse(command.slice('restart '.length)) as typeof parsed;
        } catch {
          client.end(JSON.stringify({ error: 'Invalid restart payload' }));
          return;
        }
        if (closing || draining) {
          client.end(JSON.stringify(status()));
          return;
        }
        const hasCustomExecPath = typeof parsed.execPath === 'string' && parsed.execPath.length > 0;
        const execPath = hasCustomExecPath ? parsed.execPath! : process.execPath;
        const entry = typeof parsed.entry === 'string'
          ? parsed.entry
          : (hasCustomExecPath ? '' : daemonEntryForRestart());
        const args = Array.isArray(parsed.args) ? parsed.args.filter((a): a is string => typeof a === 'string') : [];
        const timeoutMs =
          typeof parsed.timeoutMs === 'number' && Number.isFinite(parsed.timeoutMs) && parsed.timeoutMs >= 0
            ? parsed.timeoutMs
            : undefined;
        const testVersion =
          typeof parsed.testVersion === 'string' && parsed.testVersion.trim()
            ? parsed.testVersion.trim()
            : undefined;
        const sameTarget = execPath === process.execPath && entry === daemonEntryForRestart();

        const scheduleRestart = () => {
          if (closing || draining) {
            if (!client.destroyed) client.end(JSON.stringify(status()));
            return;
          }
          draining = true;
          restartScheduled = true;
          const trigger = () => {
            void gracefulShutdown({
              timeoutMs,
              respawn: { execPath, entry, args, ...(testVersion ? { testVersion } : {}) },
            });
          };
          if (client.destroyed) {
            trigger();
          } else {
            client.end(JSON.stringify(status()), trigger);
          }
        };

        const checkDowngradeAndSchedule = (targetVersion: string | undefined) => {
          if (closing || draining) {
            if (!client.destroyed) client.end(JSON.stringify(status()));
            return;
          }
          const runningVersion = currentCliVersion();
          if (targetVersion && isOlderSemver(targetVersion, runningVersion)) {
            logDaemonEvent('bridge.restart_downgrade_blocked', {
              runningVersion,
              targetVersion,
              execPath,
            });
            if (!client.destroyed) {
              client.end(
                JSON.stringify({
                  ...status(),
                  restartScheduled: false,
                  downgradeBlocked: true,
                  targetVersion,
                }),
              );
            }
            return;
          }
          scheduleRestart();
        };

        if (!parsed.allowDowngrade && !sameTarget) {
          const declaredVersion =
            typeof parsed.version === 'string' && parsed.version.trim()
              ? parsed.version.trim()
              : undefined;
          if (declaredVersion) {
            checkDowngradeAndSchedule(declaredVersion);
            return;
          }
          busyIpcSockets.add(client);
          client.setTimeout(5_000);
          void probeExecutableVersion(execPath, entry)
            .then((probe) => {
              busyIpcSockets.delete(client);
              if (closing || draining) {
                if (!client.destroyed) client.end(JSON.stringify(status()));
                return;
              }
              if (!probe.ok) {
                logDaemonEvent('bridge.restart_invalid_target', {
                  execPath,
                  entry,
                  error: probe.error,
                });
                if (!client.destroyed) {
                  client.end(JSON.stringify({ error: probe.error }));
                }
                return;
              }
              checkDowngradeAndSchedule(probe.version);
            })
            .catch((error) => {
              busyIpcSockets.delete(client);
              const message = error instanceof Error ? error.message : String(error);
              logDaemonEvent('bridge.restart_invalid_target', {
                execPath,
                entry,
                error: message,
              });
              if (!client.destroyed) {
                client.end(JSON.stringify({ error: message }));
              }
            });
          return;
        }

        scheduleRestart();
        return;
      }
      if (command === 'stop') {
        const runningVersion = currentCliVersion();
        logDaemonEvent('bridge.stop_legacy_blocked', {
          runningVersion,
          online: online.size,
          activeTurns: bridge?.activeTurnCount() ?? 0,
        });
        client.end(
          JSON.stringify({
            error: `Refused unversioned stop from an older CLI/Desktop client while bridge v${runningVersion} (PID ${process.pid}) is running. Upgrade BubAI Desktop/CLI or stop it with CLI >= ${runningVersion}.`,
            stopBlocked: true,
            downgradeBlocked: true,
            runningVersion,
          }),
        );
        return;
      }
      if (command.startsWith('stop ')) {
        let parsed: {
          version?: string;
          source?: string;
          allowDowngrade?: boolean;
        } = {};
        try {
          parsed = JSON.parse(command.slice('stop '.length)) as typeof parsed;
        } catch {
          client.end(JSON.stringify({ error: 'Invalid stop payload' }));
          return;
        }
        const runningVersion = currentCliVersion();
        const callerVersion =
          typeof parsed.version === 'string' && parsed.version.trim()
            ? parsed.version.trim()
            : undefined;
        const allowDowngrade = parsed.allowDowngrade === true;
        if (!allowDowngrade && (!callerVersion || isOlderSemver(callerVersion, runningVersion))) {
          logDaemonEvent('bridge.stop_downgrade_blocked', {
            runningVersion,
            targetVersion: callerVersion ?? null,
            source: typeof parsed.source === 'string' ? parsed.source : null,
            online: online.size,
            activeTurns: bridge?.activeTurnCount() ?? 0,
          });
          client.end(
            JSON.stringify({
              error: callerVersion
                ? `Refused stop from older CLI v${callerVersion} while bridge v${runningVersion} (PID ${process.pid}) is running.`
                : `Refused unversioned stop while bridge v${runningVersion} (PID ${process.pid}) is running.`,
              stopBlocked: true,
              downgradeBlocked: true,
              runningVersion,
              ...(callerVersion ? { targetVersion: callerVersion } : {}),
            }),
          );
          return;
        }
        client.end(JSON.stringify(status()), () => {
          void shutdown();
        });
        return;
      }
      client.end(JSON.stringify(status()));
    }
    client.setEncoding('utf8').on('data', read);
  }
  let configWatcher: fs.FSWatcher | undefined;
  let configReloadTimer: NodeJS.Timeout | undefined;
  let keepaliveTimer: NodeJS.Timeout | undefined;
  let disconnectedSince: number | null = null;
  let lastWatchdogReconnectAt = 0;
  let closing = false;
  let socketIno: number | undefined;
  let socketHandedOver = false;
  const socket = socketPath();
  const logDaemonEvent = (event: string, extra?: Record<string, unknown>) => {
    try {
      console.error(JSON.stringify({
        ts: new Date().toISOString(),
        event,
        pid: process.pid,
        ...extra,
      }));
    } catch {
      /* ignore logging failures */
    }
  };
  const onUncaughtException = (err: unknown) => {
    logDaemonEvent('bridge.uncaught_exception', {
      error: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    });
  };
  const onUnhandledRejection = (reason: unknown) => {
    logDaemonEvent('bridge.unhandled_rejection', {
      error: reason instanceof Error ? reason.message : String(reason),
      stack: reason instanceof Error ? reason.stack : undefined,
    });
  };
  const onSighup = () => {
    logDaemonEvent('bridge.sighup_ignored');
  };
  const onExit = (code: number) => {
    logDaemonEvent('bridge.exit', { code, closing, online: online.size });
  };
  const cleanupProcessHooks = () => {
    clearInterval(keepaliveTimer);
    keepaliveTimer = undefined;
    process.off('uncaughtException', onUncaughtException);
    process.off('unhandledRejection', onUnhandledRejection);
    process.off('SIGHUP', onSighup);
    process.off('exit', onExit);
  };
  async function startIpcServer() {
    await clearStaleSocket();
    const nextServer = net.createServer(handleIpcConnection);
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        nextServer.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        nextServer.off('error', onError);
        resolve();
      };
      nextServer.once('error', onError);
      nextServer.once('listening', onListening);
      nextServer.listen(socket);
    });
    if (process.platform !== 'win32') {
      try {
        socketIno = fs.lstatSync(socket).ino;
      } catch {
        socketIno = undefined;
      }
    }
    nextServer.on('error', (err) => {
      logDaemonEvent('bridge.ipc_error', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
    server = nextServer;
  }
  function startBackgroundWatchers() {
    clearInterval(keepaliveTimer);
    keepaliveTimer = undefined;
    clearTimeout(configReloadTimer);
    configReloadTimer = undefined;
    configWatcher?.close();
    configWatcher = undefined;

    // Keep the event loop ref'd while reconnecting and force a fresh reconnect
    // if all agents remain offline for 60s (e.g. after a server restart / 502).
    const RECONNECT_WATCHDOG_MS = 60_000;
    keepaliveTimer = setInterval(() => {
      pruneExpiredDelegateSessions();
      if (Date.now() - lastDelegatePruneAt >= DELEGATE_PRUNE_INTERVAL_MS) {
        lastDelegatePruneAt = Date.now();
        void pruneDelegateArtifacts(daemonStateDir).catch(() => {});
        void pruneCrossDaemonTurnActivity(daemonStateDir).catch(() => {});
      }
      if (closing || draining || !bridge) return;
      const expectedAgents = bridge.directIds.length + bridge.piIds.length;
      if (expectedAgents === 0) return;
      if (online.size > 0) {
        disconnectedSince = null;
        return;
      }
      const now = Date.now();
      disconnectedSince ??= now;
      const offlineMs = now - disconnectedSince;
      if (offlineMs >= RECONNECT_WATCHDOG_MS && now - lastWatchdogReconnectAt >= RECONNECT_WATCHDOG_MS) {
        lastWatchdogReconnectAt = now;
        reconnectAttempt += 1;
        logDaemonEvent('bridge.reconnect_watchdog', { offlineMs, expectedAgents });
        recordBridgeState('reconnecting', { reconnectAttempt });
        bridge.reconnectAll();
      }
    }, 30_000);

    // Hot-reload Direct agent config changes (model, reasoningEffort, name, etc.) for subsequent turns.
    const configPath = path.resolve(getConfigPath());
    const configDir = path.dirname(configPath);
    const configBase = path.basename(configPath);
    if (fs.existsSync(configDir)) {
      const scheduleConfigReload = () => {
        if (closing || !bridge) return;
        clearTimeout(configReloadTimer);
        configReloadTimer = setTimeout(() => {
          if (closing || !bridge) return;
          if (shouldSkipSelfConfigReload(configPath)) return;
          try {
            const hosted = new Set(bridge.directExternalIds);
            const configured = (loadCliConfig().localAgents ?? [])
              .map(agent => agent.externalId)
              .filter(id => hosted.has(id));
            if (!configured.length) return;
            void bridge.reloadHostedAgents(configured).catch((err) => {
              if (!closing) {
                console.error(JSON.stringify({
                  ts: new Date().toISOString(),
                  event: 'bridge.config_reload_failed',
                  error: err instanceof Error ? err.message : String(err),
                }));
              }
            });
          } catch (err) {
            if (!closing) {
              console.error(JSON.stringify({
                ts: new Date().toISOString(),
                event: 'bridge.config_reload_failed',
                error: err instanceof Error ? err.message : String(err),
              }));
            }
          }
        }, 250);
        configReloadTimer.unref();
      };
      try {
        configWatcher = fs.watch(configDir, (_eventType, filename) => {
          if (!filename || String(filename) === configBase) scheduleConfigReload();
        });
        configWatcher.on('error', () => {});
        configWatcher.unref();
      } catch {
        // Ignore watch errors on unsupported filesystems; explicit `bub reload` still works.
      }
    }
  }
  async function releaseSocketForHandover() {
    if (socketHandedOver) return;
    socketHandedOver = true;
    clearInterval(keepaliveTimer);
    keepaliveTimer = undefined;
    clearTimeout(configReloadTimer);
    configReloadTimer = undefined;
    configWatcher?.close();
    configWatcher = undefined;
    const activeServer = server;
    server = undefined;
    activeServer?.unref();
    for (const ipcClient of [...activeIpcSockets]) {
      if (!busyIpcSockets.has(ipcClient)) {
        ipcClient.destroy();
      }
    }
    if (activeServer) {
      const closePromise = new Promise<void>((resolve) => {
        try {
          activeServer.close(() => resolve());
        } catch {
          resolve();
        }
      });
      await Promise.race([closePromise, delay(250)]);
    }
    if (process.platform !== 'win32') {
      try {
        const current = fs.lstatSync(socket, { throwIfNoEntry: false });
        if (current?.isSocket() && (socketIno === undefined || current.ino === socketIno)) {
          fs.rmSync(socket, { force: true });
        }
      } catch {
        /* ignore unlink errors */
      }
    }
  }
  async function terminateFailedReplacement(child: ReturnType<typeof spawn>) {
    const pid = child.pid;
    if (!pid) return;

    const sendSignal = (signal: 'SIGTERM' | 'SIGKILL') => {
      if (process.platform !== 'win32') {
        try {
          process.kill(-pid, signal);
          return;
        } catch {
          // Fall back to signaling the child directly if its process group is unavailable.
        }
      }
      try {
        child.kill(signal);
      } catch {
        /* ignore cleanup errors if child already exited */
      }
    };

    const isGroupGone = (): boolean => {
      if (process.platform === 'win32') return true;
      try {
        process.kill(-pid, 0);
        return false;
      } catch (err) {
        return (err as NodeJS.ErrnoException)?.code === 'ESRCH';
      }
    };

    const isMainExited = (): boolean => {
      if (child.exitCode !== null || child.signalCode !== null) return true;
      try {
        process.kill(pid, 0);
        return false;
      } catch (err) {
        return (err as NodeJS.ErrnoException)?.code === 'ESRCH';
      }
    };

    const isExited = (): boolean => isMainExited() && isGroupGone();

    if (isExited()) return;

    const waitForExit = (timeoutMs: number): Promise<boolean> => {
      if (isExited()) return Promise.resolve(true);
      if (timeoutMs <= 0) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => {
        let settled = false;
        const finish = (exited: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          clearInterval(poll);
          child.off('exit', onExit);
          child.off('close', onExit);
          resolve(exited);
        };
        const onExit = () => {
          if (isExited()) finish(true);
        };
        child.once('exit', onExit);
        child.once('close', onExit);
        const poll = setInterval(() => {
          if (isExited()) finish(true);
        }, 25);
        const timer = setTimeout(() => {
          finish(isExited());
        }, timeoutMs);
      });
    };

    const rawGraceMs = process.env.BUBAI_HANDOVER_KILL_GRACE_MS;
    const envGraceMs = rawGraceMs !== undefined && rawGraceMs.trim() !== '' ? Number(rawGraceMs) : Number.NaN;
    const killGraceMs = Number.isFinite(envGraceMs) && envGraceMs >= 0 ? envGraceMs : 1_500;

    sendSignal('SIGTERM');
    if (await waitForExit(killGraceMs)) return;

    logDaemonEvent('bridge.handover_force_kill', {
      nextPid: pid,
      graceMs: killGraceMs,
    });
    sendSignal('SIGKILL');
    await waitForExit(500);
  }
  async function spawnReplacementAndWait(
    respawn: { execPath?: string; entry: string; args: string[]; testVersion?: string },
  ): Promise<{ handedOver: true } | { handedOver: false; failedChildPid?: number }> {
    const dir = path.dirname(getConfigPath());
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const log = path.join(dir, 'bridge.log');
    const fd = fs.openSync(log, 'a', 0o600);
    let nextChild: ReturnType<typeof spawn>;
    const spawnState: { error?: Error } = {};
    try {
      const spawnEnv = respawn.testVersion
        ? { ...process.env, BUBAI_TEST_CLI_VERSION: respawn.testVersion }
        : undefined;
      nextChild = spawn(respawn.execPath || process.execPath, daemonSpawnArgs(respawn.entry, respawn.args), {
        detached: true,
        stdio: ['ignore', fd, fd],
        ...(spawnEnv ? { env: spawnEnv } : {}),
      });
      nextChild.on('error', (err) => {
        spawnState.error = err;
      });
      nextChild.unref();
    } catch (err) {
      logDaemonEvent('bridge.handover_failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      return { handedOver: false };
    } finally {
      fs.closeSync(fd);
    }
    logDaemonEvent('bridge.handover_start', {
      nextPid: nextChild.pid,
      activeTurns: bridge?.activeTurnCount() ?? 0,
    });
    const hasSpawnError = (): boolean => {
      if (!spawnState.error) return false;
      logDaemonEvent('bridge.handover_failed', {
        nextPid: nextChild.pid,
        error: spawnState.error.message,
      });
      return true;
    };
    const hasExitedEarly = (): boolean => {
      if (nextChild.exitCode === null && !nextChild.signalCode) return false;
      logDaemonEvent('bridge.handover_failed', {
        nextPid: nextChild.pid,
        exitCode: nextChild.exitCode,
        signal: nextChild.signalCode,
      });
      return true;
    };
    const rawWaitMs = process.env.BUBAI_HANDOVER_WAIT_MS;
    const envWaitMs = rawWaitMs !== undefined && rawWaitMs.trim() !== '' ? Number(rawWaitMs) : Number.NaN;
    const handoverWaitMs = Number.isFinite(envWaitMs) && envWaitMs >= 0 ? envWaitMs : 15_000;
    const startedAt = Date.now();
    const deadline = startedAt + handoverWaitMs;
    while (Date.now() < deadline) {
      if (hasSpawnError()) return { handedOver: false, failedChildPid: nextChild.pid };
      const nextStatus = await daemonRequest(false);
      if (nextStatus && nextStatus.pid !== process.pid && nextStatus.state === 'online') {
        logDaemonEvent('bridge.handover_ready', {
          nextPid: nextStatus.pid,
          elapsedMs: Date.now() - startedAt,
        });
        return { handedOver: true };
      }
      if (hasSpawnError()) {
        return { handedOver: false, failedChildPid: nextChild.pid };
      }
      if (hasExitedEarly()) {
        await terminateFailedReplacement(nextChild);
        return { handedOver: false, failedChildPid: nextChild.pid };
      }
      await delay(150);
    }
    if (hasSpawnError()) {
      return { handedOver: false, failedChildPid: nextChild.pid };
    }
    if (hasExitedEarly()) {
      await terminateFailedReplacement(nextChild);
      return { handedOver: false, failedChildPid: nextChild.pid };
    }
    logDaemonEvent('bridge.handover_timeout', {
      nextPid: nextChild.pid,
      waitMs: handoverWaitMs,
    });
    await terminateFailedReplacement(nextChild);
    return { handedOver: false, failedChildPid: nextChild.pid };
  }
  async function finalizeShutdown() {
    cleanupProcessHooks();
    clearTimeout(configReloadTimer);
    configReloadTimer = undefined;
    configWatcher?.close();
    configWatcher = undefined;
    delegatePool.closeAll();
    if (!socketHandedOver) {
      const activeServer = server;
      server = undefined;
      activeServer?.unref();
      for (const ipcClient of [...activeIpcSockets]) ipcClient.destroy();
      if (activeServer) {
        await new Promise<void>((resolve) => {
          try {
            activeServer.close(() => resolve());
          } catch {
            resolve();
          }
        });
      }
      await clearStaleSocket().catch(() => {});
    }
    await waitForProcessGroups();
    logDaemonEvent('bridge.stopped', { socketHandedOver });
    recordBridgeState('stopped');
    await shutdownCliTelemetry();
    process.exit(0);
  }
  async function shutdown() {
    if (closing) return;
    closing = true;
    logDaemonEvent('bridge.stopping', { activeTurns: bridge?.activeTurnCount() ?? 0 });
    await bridge?.stopAndReportInterrupted().catch(() => bridge?.stop());
    await finalizeShutdown();
  }
  async function gracefulShutdown(opts: {
    timeoutMs?: number;
    respawn?: { execPath?: string; entry: string; args: string[]; testVersion?: string };
  }) {
    if (closing) return;
    closing = true;
    draining = true;
    recordBridgeState('draining');
    const drainTimeoutMs = opts.timeoutMs;
    logDaemonEvent('bridge.draining', {
      activeTurns: bridge?.activeTurnCount() ?? 0,
      timeoutMs: drainTimeoutMs ?? null,
      drainMode: drainTimeoutMs !== undefined ? 'fixed' : 'activity',
      respawn: Boolean(opts.respawn),
    });
    if (opts.respawn) {
      // Hand over bridge.sock and /ws/bot connections to the new daemon before closing
      // our own WebSockets so agents stay online while in-flight turns finish draining.
      await releaseSocketForHandover();
      const handoverResult = await spawnReplacementAndWait(opts.respawn);
      if (!handoverResult.handedOver) {
        const isLiveReplacement = (candidate: Status | null): candidate is Status =>
          Boolean(
            candidate &&
            candidate.pid !== process.pid &&
            candidate.pid !== handoverResult.failedChildPid &&
            candidate.state === 'online',
          );
        const replacement = await daemonRequest(false);
        const takenOverByOther = isLiveReplacement(replacement);
        if (!takenOverByOther) {
          closing = false;
          draining = false;
          restartScheduled = false;
          socketHandedOver = false;
          try {
            await startIpcServer();
            if (closing) return;
            startBackgroundWatchers();
            recordBridgeState(online.size > 0 ? 'online' : 'connecting');
            logDaemonEvent('bridge.handover_aborted', {
              activeTurns: bridge?.activeTurnCount() ?? 0,
              online: online.size,
            });
            return;
          } catch (err) {
            const raceReplacement = await daemonRequest(false);
            if (isLiveReplacement(raceReplacement)) {
              logDaemonEvent('bridge.handover_ready', {
                nextPid: raceReplacement.pid,
                recoveredViaRace: true,
              });
            } else {
              logDaemonEvent('bridge.handover_recovery_failed', {
                error: err instanceof Error ? err.message : String(err),
              });
            }
            closing = true;
            draining = true;
            socketHandedOver = true;
          }
        }
      }
    }
    for (const inbound of activeInboundDelegations.values()) {
      inbound.abort(new Error('Target daemon shutting down'));
    }
    activeInboundDelegations.clear();
    let drainResult: { drained: boolean; remaining: number } | undefined;
    try {
      drainResult = await bridge?.drain(drainTimeoutMs);
    } catch {
      /* proceed to stop remaining */
    }
    logDaemonEvent('bridge.drain_complete', {
      drained: drainResult?.drained ?? true,
      remaining: drainResult?.remaining ?? bridge?.activeTurnCount() ?? 0,
      respawned: Boolean(opts.respawn),
    });
    await bridge?.stopAndReportInterrupted('本地 bub 排空超时已重启，本次回复已中断').catch(() => bridge?.stop());
    await finalizeShutdown();
  }
  await startIpcServer();
  process.on('uncaughtException', onUncaughtException);
  process.on('unhandledRejection', onUnhandledRejection);
  process.on('SIGHUP', onSighup);
  process.on('exit', onExit);
  process.once('SIGTERM', () => {
    logDaemonEvent('bridge.signal', { signal: 'SIGTERM' });
    void shutdown();
  });
  process.once('SIGINT', () => {
    logDaemonEvent('bridge.signal', { signal: 'SIGINT' });
    void shutdown();
  });
  try {
    recordBridgeState('connecting');
    bridge = await startRuntime({
      ...options,
      postSocketPath: socket,
      workspaceTracker,
      onReady: info => {
        info.agentIds.forEach(id => online.add(id));
        disconnectedSince = null;
        reconnectAttempt = 0;
        recordBridgeState('online');
      },
      onDisconnect: ids => {
        ids.forEach(id => online.delete(id));
        if (online.size === 0) {
          if (disconnectedSince === null) {
            disconnectedSince = Date.now();
          }
          recordBridgeState('disconnected');
        }
      },
      onDelegateRequest: (event, helpers) => {
        void handleInboundRemoteDelegation(event, helpers);
      },
      onDelegateProgress: (event) => {
        pendingRemoteDelegations.get(event.delegationId)?.onProgress(event);
      },
      onDelegateComplete: (event) => {
        pendingRemoteDelegations.get(event.delegationId)?.onComplete(event);
      },
      onDelegateCancel: (event) => {
        activeInboundDelegations
          .get(event.delegationId)
          ?.abort(new Error(event.reason || 'Cancelled by caller'));
      },
    }, mode, concurrency, selectedAgents);

    startBackgroundWatchers();
  } catch (err) {
    cleanupProcessHooks();
    clearTimeout(configReloadTimer);
    configReloadTimer = undefined;
    configWatcher?.close();
    configWatcher = undefined;
    server?.close();
    server = undefined;
    recordBridgeState('stopped');
    await shutdownCliTelemetry();
    throw err;
  }
}

export async function stopDaemonAndWait(options?: StopDaemonOptions) {
  const stopped = await stopDaemon({
    source: options?.source ?? 'cli',
    allowDowngrade: options?.allowDowngrade ?? true,
  });
  if (!stopped) return null;
  const deadline = Date.now() + 10_000;
  while ((await daemonRequest(false))?.pid === stopped.pid) {
    if (Date.now() >= deadline) throw new Error('The local bridge did not stop in time.');
    await delay(50);
  }
  return stopped;
}

export async function startDaemon(prepareArgs: () => Promise<string[]>, quiet = false) {
  let status = await daemonRequest(false);
  if (status) {
    const deadline = Date.now() + 10_000;
    while (status?.state === 'connecting' && Date.now() < deadline) {
      await delay(150);
      status = await daemonRequest(false);
    }
    if (status?.state === 'online') {
      if (!quiet) console.log(`Bridge already running (${status.state}, PID ${status.pid}).`);
      return;
    }
    if (status?.version && isOlderSemver(currentCliVersion(), status.version)) {
      if (!quiet) {
        console.log(`Bridge already running with newer version ${status.version} (${status.state}, PID ${status.pid}).`);
      }
      return;
    }
    if (status) {
      await stopDaemonAndWait({ source: 'start-recovery', allowDowngrade: false });
    }
  }
  const args = await prepareArgs();
  const dir = path.dirname(getConfigPath());
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const log = path.join(dir, 'bridge.log');
  const fd = fs.openSync(log, 'a', 0o600);
  const child = (() => {
    try {
      return spawn(process.execPath, daemonSpawnArgs(undefined, args), {
        detached: true, stdio: ['ignore', fd, fd, 'ipc'],
      });
    } finally { fs.closeSync(fd); }
  })();
  let failure: string | undefined;
  child.on('error', err => { failure = err.message; });
  child.on('message', msg => { if (typeof msg === 'string') failure = msg; });
  try {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      status = await daemonRequest(false);
      if (status?.state === 'online') {
        if (!quiet) console.log(`Bridge online: ${status.online} bot(s), PID ${status.pid}.`);
        return;
      }
      if (!status && (failure || child.exitCode !== null || child.signalCode)) {
        throw new Error(failure || `Bridge exited. See ${log}`);
      }
      await delay(150);
    }
    child.kill();
    throw new Error(`Timed out waiting for gateway registration. See ${log}`);
  } finally {
    if (child.connected) child.disconnect();
    child.unref();
  }
}
