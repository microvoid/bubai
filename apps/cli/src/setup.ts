import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { BubaiClient, normalizeServerUrl, type OfficialLlmInfo } from '@bubai/chat-client';
import { physicalPath } from '@bubx/bot-adapters/process';
import {
  resolveCliId,
  supportedCliIds,
  type CliId,
  type PermissionMode,
} from '@bubx/bot-adapters/runtimes/cli';
import { withAgentAddLock } from './agent-add-lock';
import {
  listCommunities,
  matchCommunity,
  resolveAndActivateCommunity,
  setActiveCommunity,
  type CliCommunity,
} from './community';
import {
  loadCliConfig,
  normalizeProfileServerKey,
  saveCliConfig,
  type BubaiCliConfig,
  type DirectCliAgentConfig,
} from './config';
import {
  activateOnDaemon,
  daemonRequest,
  startDaemon,
  type Status as DaemonStatus,
} from './daemon';
import { runDeviceLogin, type DeviceLoginOptions, type DeviceLoginResult } from './device-login';
import {
  configureAgents,
  defaultBotNameForCli,
  getCliMetadata,
  resolveCliBinary,
  SUPPORTED_CLI_METADATA,
} from './direct-config';
import { formatTable } from './format';
import { ensureOfficialBot } from './official-bot';

type Flags = Record<string, string | boolean>;

export const DEFAULT_SETUP_SERVER_URL = 'https://bubai.app';

const VALID_PERMISSIONS: readonly PermissionMode[] = ['read-only', 'workspace-write', 'full-access'];

export interface DetectedLocalCli {
  cliId: CliId;
  displayName: string;
  defaultBotName: string;
  executable: string;
}

export interface SetupConfiguredAgent {
  externalId?: string;
  cliId: CliId;
  displayName: string;
  name: string;
  workingDir: string;
  permissionMode: PermissionMode;
  action: 'created' | 'reused' | 'create' | 'reuse';
  status: 'online' | 'configured' | 'planned';
}

export interface SetupDaemonSummary {
  started: boolean;
  skipped?: boolean;
  reason?: string;
  state?: DaemonStatus['state'];
  pid?: number;
  online?: number;
}

export interface SetupResult {
  ok: boolean;
  reason?: 'no_local_cli';
  dryRun?: boolean;
  serverUrl: string;
  workspaceUrl?: string;
  authStatus?: 'not_required' | 'reused' | 'logged_in' | 'skipped_dry_run';
  community?: CliCommunity;
  workingDir?: string;
  permissionMode?: PermissionMode;
  detected: DetectedLocalCli[];
  configured: SetupConfiguredAgent[];
  daemon?: SetupDaemonSummary;
}

export interface SetupOutcome {
  exitCode: number;
  result: SetupResult;
}

export interface SetupDeps {
  isTTY?: boolean;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
  warn?: (line: string) => void;
  prompt?: (question: string) => Promise<string>;
  deviceLogin?: (serverUrl: string, flags: Flags, opts?: DeviceLoginOptions) => Promise<DeviceLoginResult>;
  activateBridge?: (ids: string[], flags: Flags) => Promise<DaemonStatus>;
  detectClis?: () => DetectedLocalCli[];
}

function getStringFlag(flags: Flags, key: string): string | undefined {
  const val = flags[key];
  return typeof val === 'string' ? val : undefined;
}

function expandHomePath(input: string): string {
  const trimmed = input.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function resolveExistingDirectory(rawDir: string): string {
  const expanded = expandHomePath(rawDir);
  const resolved = path.resolve(expanded);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`Working directory does not exist or is not a directory: ${rawDir}`);
  }
  return physicalPath(resolved);
}

function parsePermissionMode(raw: string): PermissionMode {
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === 'read-only' ||
    normalized === 'workspace-write' ||
    normalized === 'full-access'
  ) {
    return normalized;
  }
  throw new Error(
    `Invalid --permission "${raw}". Expected one of: ${VALID_PERMISSIONS.join(', ')}.`,
  );
}

export function resolveSetupServerUrl(
  flags: Flags,
  saved: BubaiCliConfig = loadCliConfig(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const raw =
    getStringFlag(flags, 'server') ||
    env.BUBAI_URL ||
    saved.serverUrl ||
    DEFAULT_SETUP_SERVER_URL;
  return normalizeServerUrl(raw);
}

/**
 * Auto-scan installed supported Agent CLIs on PATH.
 * Deduplication: `codex` and `codex-app` share the `codex` binary; auto-scan
 * selects `codex-app` only so a machine never registers two duplicate Codex bots.
 */
export function detectLocalClis(): DetectedLocalCli[] {
  const detected: DetectedLocalCli[] = [];
  for (const meta of SUPPORTED_CLI_METADATA) {
    if (meta.autoScanHidden) continue;
    const executable = resolveCliBinary(meta.id);
    if (executable) {
      detected.push({
        cliId: meta.id,
        displayName: meta.displayName,
        defaultBotName: meta.defaultBotName,
        executable,
      });
    }
  }
  return detected;
}

/**
 * Resolve explicit `--cli <id1,id2>` values. Unlike auto-scan, explicit
 * `--cli codex` is honored directly.
 */
export function resolveRequestedClis(rawCliFlag: string): DetectedLocalCli[] {
  const tokens = rawCliFlag
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (tokens.length === 0) {
    throw new Error('Expected at least one CLI id after --cli (e.g. --cli claude,codex-app).');
  }
  const seen = new Set<CliId>();
  const resolved: DetectedLocalCli[] = [];
  for (const raw of tokens) {
    const cliId = resolveCliId(raw);
    if (!cliId) {
      throw new Error(
        `Unsupported CLI "${raw}". Supported CLIs: ${supportedCliIds.join(', ')}.`,
      );
    }
    if (seen.has(cliId)) continue;
    seen.add(cliId);
    const meta = getCliMetadata(cliId);
    const executable = resolveCliBinary(cliId);
    if (!executable) {
      const label = meta ? `${meta.displayName} (${cliId})` : cliId;
      const binHint = meta ? ` (expected executable "${meta.executable}")` : '';
      throw new Error(`CLI ${label} is not installed or not found on PATH${binHint}.`);
    }
    resolved.push({
      cliId,
      displayName: meta?.displayName ?? cliId,
      defaultBotName: meta?.defaultBotName ?? defaultBotNameForCli(cliId),
      executable,
    });
  }
  return resolved;
}

export function parseCliSelectionInput(
  input: string,
  detected: DetectedLocalCli[],
): DetectedLocalCli[] {
  const trimmed = input.trim();
  if (!trimmed || trimmed.toLowerCase() === 'all' || trimmed === '*') {
    return [...detected];
  }
  const tokens = trimmed
    .split(/[,\s]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  const chosen: DetectedLocalCli[] = [];
  const chosenIds = new Set<CliId>();

  for (const token of tokens) {
    if (/^\d+$/.test(token)) {
      const idx = Number(token);
      if (idx < 1 || idx > detected.length) {
        throw new Error(`Selection "${token}" is out of range (1-${detected.length}).`);
      }
      const item = detected[idx - 1]!;
      if (!chosenIds.has(item.cliId)) {
        chosenIds.add(item.cliId);
        chosen.push(item);
      }
      continue;
    }

    const byAlias = resolveCliId(token);
    const lower = token.toLowerCase();
    const match = detected.find(
      (item) =>
        item.cliId === byAlias ||
        item.cliId.toLowerCase() === lower ||
        item.displayName.toLowerCase() === lower ||
        path.basename(item.executable).toLowerCase() === lower,
    );
    if (!match) {
      throw new Error(
        `Unknown selection "${token}". Choose numbers 1-${detected.length} or detected CLI ids (${detected.map((d) => d.cliId).join(', ')}).`,
      );
    }
    if (!chosenIds.has(match.cliId)) {
      chosenIds.add(match.cliId);
      chosen.push(match);
    }
  }

  if (chosen.length === 0) {
    throw new Error('Select at least one local Agent CLI.');
  }
  return chosen;
}

export function parseCommunitySelectionInput(
  input: string,
  communities: CliCommunity[],
): CliCommunity {
  const trimmed = input.trim();
  if (!trimmed) {
    return communities[0]!;
  }
  if (/^\d+$/.test(trimmed)) {
    const idx = Number(trimmed);
    if (idx < 1 || idx > communities.length) {
      throw new Error(`Community selection "${trimmed}" is out of range (1-${communities.length}).`);
    }
    return communities[idx - 1]!;
  }
  const matched = matchCommunity(communities, trimmed);
  if (!matched) {
    throw new Error(
      `Community "${trimmed}" not found. Enter a number 1-${communities.length} or a community slug.`,
    );
  }
  return matched;
}

async function fetchInstanceAuthInfo(
  serverUrl: string,
  fetchImpl: typeof fetch,
): Promise<{ name?: string; authRequired: boolean; officialLlm: OfficialLlmInfo | null }> {
  const url = `${serverUrl.replace(/\/+$/, '')}/api/instance?authOnly=1`;
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    throw new Error(
      `Unable to reach BubAI server at ${serverUrl}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(
      `BubAI server at ${serverUrl} returned HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`,
    );
  }
  const body = (await res.json().catch(() => ({}))) as {
    name?: string;
    authRequired?: boolean;
    officialLlm?: Partial<OfficialLlmInfo>;
  };
  const info = body.officialLlm;
  const officialLlm: OfficialLlmInfo | null =
    info && typeof info.enabled === 'boolean'
      ? {
          enabled: info.enabled,
          provider: 'bubai',
          defaultModel: info.defaultModel || 'bubai-default',
          displayName: info.displayName || 'BubAI Assistant',
          baseUrl: info.baseUrl || '/api/auth/llm/v1',
          vision: info.vision === true,
        }
      : null;
  return {
    name: body.name,
    authRequired: body.authRequired !== false,
    officialLlm,
  };
}

async function validateExistingToken(
  serverUrl: string,
  token: string,
  fetchImpl: typeof fetch,
): Promise<{ valid: boolean; communities?: CliCommunity[] }> {
  const baseUrl = serverUrl.replace(/\/+$/, '');
  try {
    const res = await fetchImpl(`${baseUrl}/api/auth/organization/list`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) {
      const body = (await res.json().catch(() => [])) as
        | CliCommunity[]
        | { organizations?: CliCommunity[]; data?: CliCommunity[] };
      const communities = Array.isArray(body)
        ? body
        : Array.isArray(body.organizations)
          ? body.organizations
          : Array.isArray(body.data)
            ? body.data
            : [];
      return { valid: true, communities };
    }
    if (res.status === 401 || res.status === 403) {
      return { valid: false };
    }
  } catch {
    // Fall through to SDK agents check.
  }

  try {
    const sdk = new BubaiClient({ baseUrl: serverUrl, token, fetchImpl });
    await sdk.listAgents();
    return { valid: true };
  } catch {
    return { valid: false };
  }
}

function printNoLocalCliHelp(log: (line: string) => void): void {
  log('No supported local Agent CLI was detected on your PATH.');
  log('');
  log('Install one or more supported coding agents, then run "bub setup" again:');
  log('  - Claude Code   (claude)        https://docs.anthropic.com/en/docs/claude-code');
  log('  - Codex App     (codex)         https://github.com/openai/codex');
  log('  - Antigravity   (agy)');
  log('  - Cursor Agent  (cursor-agent)  https://cursor.com');
  log('  - OpenCode      (opencode)      https://opencode.ai');
  log('  - Also supported: grok, kimi, copilot, kiro-cli, hermes, minimax (mcode), mimocode (mimo), pi, oh-my-pi (omp), dsh');
}

function chooseBotName(
  cli: DetectedLocalCli,
  existing: DirectCliAgentConfig | undefined,
  usedNames: Set<string>,
): string {
  if (existing?.name) {
    usedNames.add(existing.name);
    return existing.name;
  }
  let candidate = cli.defaultBotName;
  if (usedNames.has(candidate)) {
    const alt = `Local ${cli.displayName}`;
    candidate = usedNames.has(alt) ? `${cli.defaultBotName} (${cli.cliId})` : alt;
  }
  usedNames.add(candidate);
  return candidate;
}

function formatSetupSummary(result: SetupResult): string {
  const lines: string[] = [];
  if (result.dryRun) {
    lines.push('BubAI setup dry run (no changes written).');
  } else {
    lines.push('BubAI setup complete.');
  }
  lines.push('');
  lines.push(
    formatTable(
      ['BOT', 'CLI', 'STATUS', 'PERMISSION', 'DIRECTORY'],
      result.configured.map((item) => [
        item.name,
        `${item.displayName} (${item.cliId})`,
        item.status,
        item.permissionMode,
        item.workingDir,
      ]),
    ),
  );
  lines.push('');
  if (result.community) {
    lines.push(`Community: ${result.community.name} (${result.community.slug})`);
  }
  if (result.daemon?.skipped && result.daemon.reason === 'no-start') {
    lines.push('Local bridge not started (--no-start). Run "bub start" when ready.');
  } else if (result.daemon?.started && result.daemon.pid) {
    lines.push(`Local bridge: online (PID ${result.daemon.pid})`);
  }
  if (result.workspaceUrl) {
    lines.push(`Workspace: ${result.workspaceUrl}`);
  }
  return lines.join('\n');
}

async function defaultActivateBridge(
  ids: string[],
  flags: Flags,
  prepareBridgeArgs: (connectionFlags: Flags, args: string[]) => Promise<string[]>,
): Promise<DaemonStatus> {
  const connectionFlags: Flags = {};
  const args: string[] = [];
  for (const key of [
    'server',
    'token',
    'bot-token',
    'botmux',
    'botmux-token',
    'community',
    'channel',
    'auto-reply',
    'concurrency',
    'turn-timeout-ms',
  ]) {
    const value = flags[key];
    if (value === undefined) continue;
    connectionFlags[key] = value;
    args.push('--' + key);
    if (typeof value === 'string') args.push(value);
  }
  let running = await daemonRequest();
  if (!running) {
    await startDaemon(() => prepareBridgeArgs(connectionFlags, args), true);
    running = await daemonRequest();
  }
  if (!running) {
    throw new Error('The local bridge is no longer running.');
  }
  if (!running.supportsActivation) {
    throw new Error(
      'Restart the bridge with the updated bub CLI (bub stop && bub start) to activate configured agents.',
    );
  }
  await activateOnDaemon(ids);
  return (await daemonRequest()) ?? running;
}

export async function runSetup(
  flags: Flags,
  deps: SetupDeps = {},
  prepareBridgeArgs?: (connectionFlags: Flags, args: string[]) => Promise<string[]>,
): Promise<SetupOutcome> {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const log = deps.log ?? console.log;
  const warn = deps.warn ?? console.error;
  const isTTY = deps.isTTY ?? Boolean(process.stdin.isTTY);
  const dryRun = Boolean(flags['dry-run']);
  const jsonMode = Boolean(flags.json);
  const yesMode = Boolean(flags.yes);
  const noStart = Boolean(flags['no-start']);
  const interactive = isTTY && !yesMode && !jsonMode && !dryRun;

  if (flags.cwd !== undefined && typeof flags.cwd !== 'string') {
    throw new Error('Expected a directory after --cwd');
  }
  if (flags.cli !== undefined && typeof flags.cli !== 'string') {
    throw new Error('Expected one or more CLI ids after --cli');
  }

  const explicitPermission =
    flags.permission !== undefined ? parsePermissionMode(String(flags.permission)) : undefined;
  const initialConfig = loadCliConfig();
  const serverUrl = resolveSetupServerUrl(flags, initialConfig, env);
  const workspaceUrl = `${serverUrl.replace(/\/+$/, '')}/app`;

  // 1. Detect local supported Agent CLIs (or resolve explicit --cli list)
  const requestedCliRaw = getStringFlag(flags, 'cli');
  const detected = requestedCliRaw
    ? resolveRequestedClis(requestedCliRaw)
    : (deps.detectClis ?? detectLocalClis)();

  let prefetchedInstanceInfo:
    | { name?: string; authRequired: boolean; officialLlm: OfficialLlmInfo | null }
    | null = null;

  if (detected.length === 0) {
    const allowOfficialFallback =
      !dryRun &&
      !requestedCliRaw &&
      !flags['no-default-bot'] &&
      initialConfig.officialBotOptOut !== true;
    if (allowOfficialFallback) {
      prefetchedInstanceInfo = await fetchInstanceAuthInfo(serverUrl, fetchImpl).catch(() => null);
    }
    if (!prefetchedInstanceInfo?.officialLlm?.enabled) {
      const result: SetupResult = {
        ok: false,
        reason: 'no_local_cli',
        serverUrl,
        detected: [],
        configured: [],
      };
      if (jsonMode) {
        log(JSON.stringify(result, null, 2));
      } else {
        printNoLocalCliHelp(log);
      }
      return { exitCode: 1, result };
    }
  }

  // Prepare interactive prompter if needed
  const rlRef: { current: ReturnType<typeof createInterface> | null } = { current: null };
  const ask = async (question: string): Promise<string> => {
    if (deps.prompt) return deps.prompt(question);
    if (!rlRef.current) {
      rlRef.current = createInterface({ input: process.stdin, output: process.stdout });
    }
    return rlRef.current.question(question);
  };

  try {
    // 2. Authentication & server check (skipped in --dry-run to guarantee zero network login / writes)
    let authStatus: SetupResult['authStatus'] = 'skipped_dry_run';
    let activeCommunity: CliCommunity | undefined;
    let effectiveToken: string | undefined;
    let instanceInfo = prefetchedInstanceInfo;
    const requestedCommunity = getStringFlag(flags, 'community');

    if (!dryRun) {
      instanceInfo = instanceInfo ?? (await fetchInstanceAuthInfo(serverUrl, fetchImpl));
      if (!instanceInfo.authRequired) {
        saveCliConfig({ serverUrl }, undefined, { clearTokenOnServerChange: true });
        authStatus = 'not_required';
        if (!jsonMode) {
          log(`Connected to ${serverUrl} (no authentication required).`);
        }
      } else {
        const currentConfig = loadCliConfig();
        const savedMatchesServer =
          Boolean(currentConfig.serverUrl) &&
          normalizeProfileServerKey(currentConfig.serverUrl!) === normalizeProfileServerKey(serverUrl);
        const candidateToken =
          getStringFlag(flags, 'token') ||
          env.BUBAI_TOKEN ||
          env.BUBAI_BOT_TOKEN ||
          (savedMatchesServer ? currentConfig.token : undefined);

        let tokenValid = false;
        let verifiedCommunities: CliCommunity[] | undefined;
        if (candidateToken) {
          const check = await validateExistingToken(serverUrl, candidateToken, fetchImpl);
          tokenValid = check.valid;
          verifiedCommunities = check.communities;
        }

        if (tokenValid && candidateToken) {
          saveCliConfig(
            { serverUrl, token: candidateToken },
            undefined,
            { clearTokenOnServerChange: true },
          );
          effectiveToken = candidateToken;
          authStatus = 'reused';
          if (requestedCommunity) {
            const res = await resolveAndActivateCommunity(serverUrl, candidateToken, requestedCommunity);
            if (res.status === 'activated') activeCommunity = res.community;
          } else if (verifiedCommunities && verifiedCommunities.length === 1) {
            const only = verifiedCommunities[0]!;
            await setActiveCommunity(serverUrl, candidateToken, only.id).catch(() => {});
            activeCommunity = only;
          }
          if (!jsonMode) {
            log(`Authenticated with ${serverUrl}.`);
          }
        } else {
          const loginFn = deps.deviceLogin ?? runDeviceLogin;
          const loginResult = await loginFn(serverUrl, flags, {
            deferMultipleCommunityNotice: interactive,
            fetchImpl,
            log,
          });
          effectiveToken = loginResult.token;
          authStatus = 'logged_in';

          const communityRes = loginResult.communityResult;
          if (communityRes?.status === 'activated') {
            activeCommunity = communityRes.community;
          } else if (communityRes?.status === 'multiple' && communityRes.communities.length > 0) {
            if (interactive && !requestedCommunity) {
              log('');
              log('Multiple communities found:');
              communityRes.communities.forEach((c, i) => {
                log(`  ${i + 1}. ${c.name} (${c.slug})`);
              });
              const answer = await ask('Select community [1]: ');
              const chosen = parseCommunitySelectionInput(answer, communityRes.communities);
              await setActiveCommunity(serverUrl, loginResult.token, chosen.id);
              activeCommunity = chosen;
              log(`Active community: ${chosen.name} (${chosen.slug})`);
            } else {
              const first = communityRes.communities[0]!;
              await setActiveCommunity(serverUrl, loginResult.token, first.id).catch(() => {});
              activeCommunity = first;
            }
          }
        }
      }
    }

    // 3. Interactive or non-interactive selection of CLIs, cwd, and permission
    let selectedClis: DetectedLocalCli[] = [...detected];
    let targetCwdRaw = getStringFlag(flags, 'cwd') ?? deps.cwd ?? process.cwd();
    let targetPermission: PermissionMode = explicitPermission ?? 'workspace-write';
    let permissionExplicitOrPrompted = explicitPermission !== undefined;

    if (interactive) {
      if (!requestedCliRaw && detected.length > 0) {
        log('');
        log('Detected local Agent CLIs:');
        detected.forEach((item, idx) => {
          log(`  ${idx + 1}. ${item.displayName} (${item.cliId}) -> ${item.defaultBotName}`);
        });
        const cliAnswer = await ask(
          'Select agents to configure (Enter for all, or comma-separated numbers/names) [all]: ',
        );
        selectedClis = parseCliSelectionInput(cliAnswer, detected);
      }

      if (!getStringFlag(flags, 'cwd')) {
        const cwdAnswer = await ask(`Working directory [${targetCwdRaw}]: `);
        if (cwdAnswer.trim()) {
          targetCwdRaw = cwdAnswer.trim();
        }
      }

      if (!explicitPermission) {
        const permAnswer = await ask(
          'Permission mode (read-only / workspace-write / full-access) [workspace-write]: ',
        );
        if (permAnswer.trim()) {
          targetPermission = parsePermissionMode(permAnswer);
          permissionExplicitOrPrompted = true;
        }
      }
    }

    const workingDir = resolveExistingDirectory(targetCwdRaw);

    // 4. Dry-run preview OR idempotent configuration save
    if (dryRun) {
      const existingAgents = loadCliConfig().localAgents ?? [];
      const usedNames = new Set<string>(existingAgents.map((a) => a.name));
      const planned: SetupConfiguredAgent[] = selectedClis.map((cli) => {
        const existing = existingAgents.find(
          (a) => a.cliId === cli.cliId && a.workingDir === workingDir && !a.hydration,
        );
        const botName = chooseBotName(cli, existing, usedNames);
        const effPermission =
          (permissionExplicitOrPrompted ? targetPermission : existing?.permissionMode) ??
          'workspace-write';
        return {
          ...(existing?.externalId ? { externalId: existing.externalId } : {}),
          cliId: cli.cliId,
          displayName: cli.displayName,
          name: botName,
          workingDir,
          permissionMode: effPermission,
          action: existing ? 'reuse' : 'create',
          status: 'planned',
        };
      });

      const result: SetupResult = {
        ok: true,
        dryRun: true,
        serverUrl,
        workspaceUrl,
        authStatus,
        workingDir,
        permissionMode: targetPermission,
        detected,
        configured: planned,
        daemon: { started: false, skipped: true, reason: 'dry-run' },
      };
      if (jsonMode) {
        log(JSON.stringify(result, null, 2));
      } else {
        log(formatSetupSummary(result));
      }
      return { exitCode: 0, result };
    }

    const warnings: string[] = [];
    const configuredEntries = await withAgentAddLock(async () => {
      const entries: Array<{
        cli: DetectedLocalCli;
        saved: DirectCliAgentConfig;
        action: 'created' | 'reused';
      }> = [];
      const currentExisting = loadCliConfig().localAgents ?? [];
      const usedNames = new Set<string>(currentExisting.map((a) => a.name));

      for (const cli of selectedClis) {
        const latestAgents = loadCliConfig().localAgents ?? [];
        const existing = latestAgents.find(
          (a) => a.cliId === cli.cliId && a.workingDir === workingDir && !a.hydration,
        );
        const botName = chooseBotName(cli, existing, usedNames);
        const [savedAgent] = configureAgents(
          {
            cli: cli.cliId,
            cwd: workingDir,
            name: botName,
            ...(permissionExplicitOrPrompted ? { permission: targetPermission } : {}),
          },
          warnings,
        );
        if (!savedAgent) {
          throw new Error(`Failed to configure local agent for ${cli.cliId}`);
        }
        entries.push({
          cli,
          saved: savedAgent,
          action: existing ? 'reused' : 'created',
        });
      }
      return entries;
    });

    for (const w of warnings) {
      warn(`Warning: ${w}`);
    }

    const officialBot = await ensureOfficialBot({
      serverUrl,
      token: effectiveToken,
      cwd: workingDir,
      source: 'cli',
      optOutFlag: Boolean(flags['no-default-bot']),
      fetchImpl,
      officialLlm: instanceInfo?.officialLlm ?? null,
    });

    if (configuredEntries.length === 0 && officialBot.action === 'skipped') {
      const result: SetupResult = {
        ok: false,
        reason: 'no_local_cli',
        serverUrl,
        detected: [],
        configured: [],
      };
      if (jsonMode) {
        log(JSON.stringify(result, null, 2));
      } else {
        printNoLocalCliHelp(log);
      }
      return { exitCode: 1, result };
    }

    // 5. Auto-start / hot-activate local bridge daemon unless --no-start
    let daemonSummary: SetupDaemonSummary;
    let bridgeStatus: DaemonStatus | undefined;

    if (noStart) {
      daemonSummary = { started: false, skipped: true, reason: 'no-start' };
    } else {
      const ids = [
        ...configuredEntries.map((entry) => entry.saved.externalId),
        ...(officialBot.action === 'created' || officialBot.action === 'reused'
          ? [officialBot.agent.externalId]
          : []),
      ];
      const activationFlags: Flags = { ...flags, server: serverUrl };
      if (deps.activateBridge) {
        bridgeStatus = await deps.activateBridge(ids, activationFlags);
      } else if (prepareBridgeArgs) {
        bridgeStatus = await defaultActivateBridge(ids, activationFlags, prepareBridgeArgs);
      } else {
        throw new Error('Bridge activation handler is not configured.');
      }
      daemonSummary = {
        started: true,
        state: bridgeStatus.state,
        pid: bridgeStatus.pid,
        online: bridgeStatus.online,
      };
    }

    const configured: SetupConfiguredAgent[] = configuredEntries.map(({ cli, saved, action }) => ({
      externalId: saved.externalId,
      cliId: cli.cliId,
      displayName: cli.displayName,
      name: saved.name,
      workingDir: saved.workingDir,
      permissionMode: saved.permissionMode ?? targetPermission,
      action,
      status: bridgeStatus?.state === 'online' ? 'online' : 'configured',
    }));

    if (officialBot.action === 'created' || officialBot.action === 'reused') {
      configured.push({
        externalId: officialBot.agent.externalId,
        cliId: 'pi',
        displayName: 'BubAI Official',
        name: officialBot.agent.name,
        workingDir: officialBot.agent.workingDir ?? workingDir,
        permissionMode: officialBot.agent.permissionMode ?? 'workspace-write',
        action: officialBot.action,
        status: bridgeStatus?.state === 'online' ? 'online' : 'configured',
      });
    }

    const result: SetupResult = {
      ok: true,
      dryRun: false,
      serverUrl,
      workspaceUrl,
      authStatus,
      ...(activeCommunity ? { community: activeCommunity } : {}),
      workingDir,
      permissionMode: targetPermission,
      detected,
      configured,
      daemon: daemonSummary,
    };

    if (jsonMode) {
      log(JSON.stringify(result, null, 2));
    } else {
      log('');
      log(formatSetupSummary(result));
    }
    return { exitCode: 0, result };
  } finally {
    rlRef.current?.close();
  }
}
