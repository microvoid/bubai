#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { waitForProcessGroups } from '@bubx/bot-adapters/process';
import { configurePiAgent, detectedProfiles } from './pi-profiles';
import { BubaiClient } from '@bubai/chat-client';
import { version } from '../package.json';
import { getConfigPath, loadCliConfig, saveCliConfig, resolvePiModel } from './config';
import {
  activateOnDaemon,
  canvasViaDaemon,
  currentCliVersion,
  daemonEntryForRestart,
  daemonRequest,
  delegateViaDaemon,
  drainDaemon,
  handoffViaDaemon,
  historyViaDaemon,
  imChatsViaDaemon,
  imSendViaDaemon,
  pinsViaDaemon,
  postViaDaemon,
  readViaDaemon,
  restartDaemon,
  runDaemon,
  scheduleViaDaemon,
  searchViaDaemon,
  signLocalCliDelegateToken,
  startDaemon,
  stopDaemonAndWait,
  threadsViaDaemon,
} from './daemon';
import { withAgentAddLock } from './agent-add-lock';
import { configureAgents, configureHydratedAgent, selectRuntime, type RuntimeMode } from './direct-config';
import { effectiveDirectSettings } from './direct-preset';
import { startRuntime } from './runtime';
import {
  findStdinAliasPath,
  isValidWorktreeBaseRef,
  listManagedWorktrees,
  pruneManagedWorktrees,
  runDirectTurnWorker,
  superviseDirectCli,
  supportedCliIds,
  type WorkspaceMode,
} from '@bubx/bot-adapters/runtimes/cli';
import { listCommunities, resolveAndActivateCommunity } from './community';
import { desktopCommand } from './desktop';
import { runDeviceLogin } from './device-login';
import { ensureOfficialBot, fetchOfficialLlmCapability } from './official-bot';
import { runSetup } from './setup';
import { runStaticCommand } from './static-serve';
import { resolveFlagOrStdinText } from './stdin-text';
import { runWorkshopCommand } from './workshop';
import {
  formatAddedAgents,
  formatAgentCreate,
  formatAgentJoin,
  formatAgentList,
  formatAgentWrap,
  formatChatSend,
  formatCliError,
  formatCommunities,
  formatConfigSet,
  formatTable,
} from './format';
import { uploadCliDiagnostics } from './telemetry/diagnostics';
import { shutdownCliTelemetry } from './telemetry/reporter';

interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

const BOOLEAN_FLAGS = new Set([
  'json',
  'version',
  'help',
  'auto-reply',
  'issue-key',
  'include-pi',
  'include-desktop-botmux',
  'stdin',
  'top-level',
  'silent',
  'mirror',
  'copy-outputs',
  'force',
  'drain',
  'list',
  'confirm',
  'no-activate',
  'skip-preflight',
  'configured-only',
  'dry-run',
  'yes',
  'no-start',
  'no-default-bot',
  'writable',
]);

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (!BOOLEAN_FLAGS.has(key) && next && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else if (arg === '-y') {
      flags.yes = true;
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function getStringFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const val = flags[key];
  return typeof val === 'string' ? val : undefined;
}

function getRepeatedFlag(argv: string[], key: string): string[] {
  const values: string[] = [];
  const flag = '--' + key;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === flag && argv[i + 1] && !argv[i + 1]!.startsWith('--')) {
      values.push(argv[i + 1]!);
      i += 1;
    }
  }
  return values;
}

function parseDurationSeconds(raw: string): number {
  const trimmed = raw.trim().toLowerCase();
  const match = trimmed.match(/^(\d+)\s*(s|sec|secs|m|min|mins|h|hr|hrs|d|day|days)?$/);
  if (!match) throw new Error(`Invalid duration "${raw}". Examples: 60s, 1m, 10m, 1h.`);
  const value = Number(match[1]);
  const unit = match[2] || 's';
  if (!Number.isFinite(value) || value <= 0) throw new Error(`Duration must be positive: "${raw}"`);
  if (unit.startsWith('m')) return value * 60;
  if (unit.startsWith('h')) return value * 3600;
  if (unit.startsWith('d')) return value * 86400;
  return value;
}

function resolveConnection(flags: Record<string, string | boolean>) {
  const saved = loadCliConfig();
  const serverUrl =
    getStringFlag(flags, 'server') ||
    process.env.BUBAI_URL ||
    saved.serverUrl ||
    'https://bubai.app/';
  const token =
    getStringFlag(flags, 'token') ||
    process.env.BUBAI_TOKEN ||
    process.env.BUBAI_BOT_TOKEN ||
    saved.token;
  return { serverUrl, token };
}

function printHelp() {
  console.log(`BubaiCLI — Unified BubAI client & Agent Adapter bridge

Running “bub agent add” saves and connects the agent. “bub start” defaults to auto.
Pass --json to print raw JSON output for scripting.

Usage:
  bub setup [--server <url>] [--cwd <dir>] [--cli <id1,id2>] [--permission read-only|workspace-write|full-access] [--community <name|slug|id>] [--yes|-y] [--no-start] [--no-default-bot] [--dry-run] [--json]
  bub --version
  bub login [--server <url>] [--client-id <id>] [--community <name|slug|id>] [--no-default-bot] [--no-start] [--json]
  bub community list [--server <url>] [--token <token>] [--json]
  bub community use <name|slug|id> [--server <url>] [--token <token>] [--json]
  bub workshop list [--server <url>] [--token <token>] [--json]
  bub workshop apply <installationId> [--cli <driver>] [--cwd <dir>] [--no-activate] [--skip-preflight] [--json]
  bub static mount <list|add|remove> [dir|rootId] --agent <id> [--id <rootId>] [--writable] [--json]
  bub static expose <file-or-dir> [--mount out|workspace] [--entry index.html] [--name <label>] [--json]
  bub config set [--server <url>] [--token <token>] [--llm-provider <provider> --llm-model <model> --llm-base-url <url> --llm-api-key <key>] [--json]
  bub start [--mode auto|botmux|direct|pi] [--cli ${supportedCliIds.join(',')}] [--cwd <dir>] [--permission read-only|workspace-write|full-access] [--workspace local|worktree|worktree-auto] [--worktree-base <ref>] [--turn-mode serial|parallel] [--concurrency <n>]
  bub bridge pi
  bub bridge direct [--cli ${supportedCliIds.join(',')}] [--cwd <dir>]
  bub agent add --profile default|official|dreamina|libtv [--adapter <${supportedCliIds.join('|')}>] [--skill <SKILL.md>] [--cwd <dir>] [--permission <mode>] [--timeout-ms <ms>] [--json]
  bub agent wrap --bin <executable> --name <name> [--adapter <${supportedCliIds.join('|')}>] [--skill <SKILL.md>] [--instructions <text>] [--cwd <directory>] [--permission <mode>] [--workspace local|worktree|worktree-auto] [--worktree-base <ref>] [--response-style concise|balanced|detailed] [--delegate-visibility progress-only|thread] [--turn-mode serial|parallel] [--concurrency <n>] [--timeout-ms <ms>] [--json]
  bub agent add --cli <${supportedCliIds.join('|')}> [--name <name>] [--cwd <dir>] [--permission <mode>] [--workspace local|worktree|worktree-auto] [--worktree-base <ref>] [--response-style concise|balanced|detailed] [--delegate-visibility progress-only|thread] [--fallback-cli <cliId>] [--fallback-model <id>] [--turn-mode serial|parallel] [--concurrency <n>] [--json]
  bub agent add --preset <codex-review|codex-dev|file.json> [--name <name>] [--cwd <dir>] [--permission read-only|workspace-write] [--workspace local|worktree|worktree-auto] [--worktree-base <ref>] [--response-style concise|balanced|detailed] [--delegate-visibility progress-only|thread] [--turn-mode serial|parallel] [--concurrency <n>]
                [--model <id>] [--reasoning-effort <effort>] [--service-tier <tier>] [--fallback-cli <cliId>] [--fallback-model <id>] [--fallback-reasoning-effort <effort>] [--fallback-service-tier <tier>] [--json]
  bub agent remove <externalId|name> [--json]
  bub agent delegate --list [--json]
  bub agent delegate --agent <name|id> --prompt <task|-> [--title <summary>] [--session <key>] [--workspace inherit|local|worktree|worktree-auto] [--worktree-base <ref>] [--reasoning-effort <effort>] [--model <id>] [--mirror] [--silent] [--copy-outputs] [--output-dir <dir>] [--channel <id>] [--thread <id>] [--idle-timeout-ms <ms>] [--timeout-ms <ms>] [--stdin] [--json]
  bub worktree list [--json]
  bub worktree prune [--dry-run] [--max-age-hours <n>] [--force] [--json]
  bub reload [--json]
  bub restart [--force] [--timeout-ms <ms>] [--json]
  bub stop [--drain] [--timeout-ms <ms>] [--json]
  bub status [--server <url>] [--token <token>] [--json]
  bub agent create --name <name> [--id <id>] [--external-id <ext>] [--community <name|slug|id>] [--channel <name|id>] [--auto-reply] [--issue-key] [--json]
  bub agent list [--server <url>] [--token <token>] [--json]
  bub agent join --agent <id> --channel <name|id> [--auto-reply] [--json]
  bub agent policy get --agent <id> [--json]
  bub agent policy set --agent <id> [--channel <name|id>] [--mode mention|always|smart|inherit] [--smart-guide <text>] [--accept-users all|owner_only|allowlist] [--allow-users <id,id>] [--block-users <id,id>] [--acting-turn <turnId>] [--confirm] [--json]
  bub bridge botmux [--server <url>] [--token <token>] [--botmux <url>] [--bots <id,id>] [--community <name|slug|id>] [--channel <name|id>] [--auto-reply]
  bub chat send --channel <name|id> --text <text|-> [--bot <agentId>] [--thread <threadId>] [--stdin] [--json]
  bub chat history [--limit <n>] [--scope current|ambient|channel] [--thread <threadId>] [--before <id>] [--json]
  bub chat search [query] [--limit <n>] [--thread <threadId>] [--sender <name>] [--has-attachments] [--json]
  bub chat threads [--limit <n>] [--json]
  bub chat pins [--limit <n>] [--json]
  bub chat canvas [--json]
  bub chat handoff [--summary <text|->] [--stdin] [--json]
  bub chat read <messageId> [--json]
  bub chat post --text <text|-> [--file <path>...] [--kind progress|auxiliary|final] [--top-level | --thread <messageId|self>] [--reply-to <messageId>] [--stdin] [--json]
  bub im chats [--platform <feishu|...>] [--json]
  bub im send --chat <name|chatId|bindingId> [--text <text|->] [--file <path>...] [--platform <feishu|...>] [--idempotency-key <key>] [--stdin] [--json]
  bub diagnostics upload [--endpoint <url>] [--token <token>] [--dry-run] [--json]
`);
}

async function resolveChannelId(sdk: BubaiClient, channelRef: string): Promise<string> {
  if (/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(channelRef)) {
    return channelRef;
  }
  const cleanName = channelRef.replace(/^#/, '');
  const boot = await sdk.bootstrap('u-owner');
  const match = boot.channels.find((c) => c.name === cleanName);
  if (!match) {
    throw new Error(`Channel "${channelRef}" not found`);
  }
  return match.id;
}

async function prepareBridgeStart(flags: ParsedArgs['flags'], args: string[], forAgentAdd = false) {
  const configured = loadCliConfig().piAgents ?? [];
  if (!forAgentAdd) {
    for (const id of detectedProfiles().filter(id => !configured.some(a => a.profile === id))) {
      console.log('Detected ' + id + '. Add with: bub agent add --profile ' + id);
    }
  }
  const endpoint = getStringFlag(flags, 'botmux') || process.env.BOTMUX_ENDPOINT || 'http://127.0.0.1:7891';
  const { mode, selectedAgents } = await selectRuntime(flags, endpoint, forAgentAdd ? false : process.stdin.isTTY);
  const includePi = (!flags.mode || flags.mode === 'auto') && configured.length > 0 && mode !== 'pi';
  if (includePi || flags['include-pi']) {
    const cliConfig = loadCliConfig();
    resolvePiModel({
      ...cliConfig,
      serverUrl: getStringFlag(flags, 'server') || process.env.BUBAI_URL || cliConfig.serverUrl,
      token:
        getStringFlag(flags, 'bot-token') ||
        getStringFlag(flags, 'token') ||
        process.env.BUBAI_BOT_TOKEN ||
        process.env.BUBAI_TOKEN ||
        cliConfig.token,
    });
  }
  return [...args, '--runtime', mode, ...(includePi ? ['--include-pi'] : []), ...(selectedAgents ? ['--selected-agents', selectedAgents.join(',')] : [])];
}

async function addAgents(flags: ParsedArgs['flags']) {
  const warnings: string[] = [];
  const directHydration =
    Boolean(flags.adapter && flags.adapter !== 'pi') && (Boolean(flags.profile) || Boolean(flags.bin));
  if (flags.profile && !directHydration && ['preset', 'model', 'reasoning-effort', 'service-tier', 'fallback-cli', 'fallback-model', 'fallback-reasoning-effort', 'fallback-service-tier', 'workspace', 'workspace-mode', 'worktree-base', 'response-style', 'delegate-visibility'].some(key => flags[key] !== undefined))
    throw new Error('--profile selects a Pi agent. Use --adapter <cliId> or a separate agent add for Direct settings.');
  if (flags.preset !== undefined) {
    const options = ['preset', 'cli', 'cwd', 'name', 'permission', 'turn-mode', 'model', 'reasoning-effort', 'service-tier', 'fallback-cli', 'fallback-model', 'fallback-reasoning-effort', 'fallback-service-tier', 'workspace', 'workspace-mode', 'worktree-base', 'response-style', 'delegate-visibility', 'json',
      'server', 'token', 'bot-token', 'botmux', 'botmux-token', 'community', 'channel', 'auto-reply', 'concurrency', 'turn-timeout-ms'];
    const unknown = Object.keys(flags).find(key => !options.includes(key));
    if (unknown) throw new Error('Unknown Direct preset option --' + unknown.split('=')[0]);
  }
  const saved = directHydration
    ? [configureHydratedAgent(flags, warnings)]
    : flags.profile
      ? configurePiAgent(flags, false)
      : configureAgents(flags, warnings);
  if (!directHydration && flags.profile === 'official') {
    const cfg = loadCliConfig();
    const targetServer = getStringFlag(flags, 'server') || process.env.BUBAI_URL || cfg.serverUrl;
    if (targetServer && (!cfg.piModel || cfg.piModel.auth === 'bub-login')) {
      const probe = await fetchOfficialLlmCapability(targetServer);
      if (probe.officialLlm?.enabled) {
        saveCliConfig({
          piModel: {
            auth: 'bub-login',
            provider: probe.officialLlm.provider || 'bubai',
            model: probe.officialLlm.defaultModel || 'bubai-default',
            baseUrl: new URL(probe.officialLlm.baseUrl || '/api/auth/llm/v1', targetServer)
              .href.replace(/\/+$/, ''),
            vision: probe.officialLlm.vision === true,
          },
        });
      }
    }
  }
  const hasDirectSettings = Array.isArray(saved) && (flags.preset !== undefined || saved.some(agent => agent.runtime || agent.agent));
  for (const warning of warnings) console.error('Warning: ' + warning);
  const ids = (Array.isArray(saved) ? saved : [saved]).map(agent => agent.externalId);
  try {
    // --cli identifies what to add. Forwarding it to start would force Direct-only mode.
    const connectionFlags: ParsedArgs['flags'] = {};
    const args: string[] = [];
    for (const key of ['server', 'token', 'bot-token', 'botmux', 'botmux-token', 'community', 'channel', 'auto-reply', 'concurrency', 'turn-timeout-ms']) {
      const value = flags[key];
      if (value === undefined) continue;
      connectionFlags[key] = value;
      args.push('--' + key);
      if (typeof value === 'string') args.push(value);
    }
    let running = await daemonRequest();
    if (!running) {
      await startDaemon(() => prepareBridgeStart(connectionFlags, args, true), true);
      running = await daemonRequest();
    }
    if (!running) throw new Error('The local bridge is no longer running.');
    if (directHydration && !running.supportsToolHydration)
      throw new Error('Restart the bridge with the updated bub CLI (bub stop && bub start) to apply the tool configuration.');
    if (hasDirectSettings && !running.supportsDirectPresets)
      throw new Error('Restart the bridge with the updated bub CLI (bub stop && bub start) to apply Direct presets.');
    if (!running.supportsActivation)
      throw new Error('Restart the bridge with the updated bub CLI (bub stop && bub start) to activate added agents.');
    await activateOnDaemon(ids);
  } catch (error) {
    throw new Error('Agent configuration saved, but activation failed: ' + (error instanceof Error ? error.message : String(error)));
  }
  if (flags.json) {
    const output = Array.isArray(saved) && hasDirectSettings
      ? { agents: saved.map(effectiveDirectSettings), warnings }
      : saved;
    console.log(JSON.stringify(output, null, 2));
  } else {
    console.log(formatAddedAgents(saved));
  }
}

async function main() {
  if (process.argv[2] === '_direct-worker') return superviseDirectCli(process.argv.slice(3));
  if (process.argv[2] === '_direct-turn') return runDirectTurnWorker();
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const [cmd, sub] = positionals;

  if (cmd === '_desktop') {
    const result = await desktopCommand(sub, positionals.slice(2), flags);
    if (result !== undefined) console.log(JSON.stringify(result));
    return;
  }

  if (flags.version || cmd === '-V') {
    console.log(version);
    return;
  }

  if (!cmd || cmd === 'help' || flags.help) {
    printHelp();
    return;
  }

  if (cmd === 'setup') {
    const outcome = await runSetup(flags, {}, (connectionFlags, args) =>
      prepareBridgeStart(connectionFlags, args, true),
    );
    if (outcome.exitCode !== 0) {
      process.exitCode = outcome.exitCode;
    }
    return;
  }

  if (cmd === 'diagnostics' && sub === 'upload') {
    const result = await uploadCliDiagnostics({
      endpoint: getStringFlag(flags, 'endpoint'),
      token: getStringFlag(flags, 'token'),
      dryRun: Boolean(flags['dry-run']),
    });
    if (flags.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if ('dryRun' in result) {
      console.log(
        `Dry run diagnostics bundle ready (${result.files.length} file(s), ${result.rawBytes} B raw, ${result.gzipBytes} B gzip)`,
      );
      for (const file of result.files) {
        console.log(`- ${file.name}: ${file.bytes} B${file.truncated ? ' (truncated)' : ''}`);
      }
      console.log(`Target: ${result.endpoint} (valid: ${result.valid})`);
    } else {
      console.log(`Diagnostics uploaded: ticket=${result.ticketId} (${result.uploadedBytes} B)`);
      console.log(`Key: ${result.key}`);
    }
    return;
  }

  if (flags.preset !== undefined && !(cmd === 'agent' && sub === 'add'))
    throw new Error('Use --preset with bub agent add');
  if (cmd === 'config' && sub === 'set') {
    const serverUrl = getStringFlag(flags, 'server');
    const token = getStringFlag(flags, 'token');
    const prev = loadCliConfig().piModel;
    const provider = getStringFlag(flags, 'llm-provider') || prev?.provider || 'openai';
    const previous = prev?.provider === provider ? prev : undefined;
    const baseUrl = getStringFlag(flags, 'llm-base-url') || previous?.baseUrl;
    const llm = Object.keys(flags).some(key => key.startsWith('llm-'));
    const model = getStringFlag(flags, 'llm-model') || previous?.model;
    if (llm && !model) throw new Error('Specify --llm-model');
    const next = saveCliConfig(
      {
        ...(llm && model ? { piModel: { provider, model, baseUrl, apiKey: getStringFlag(flags, 'llm-api-key') || (previous?.baseUrl === baseUrl ? previous?.apiKey : undefined) } } : {}),
        ...(serverUrl ? { serverUrl } : {}),
        ...(token ? { token } : {}),
      },
      undefined,
      { clearTokenOnServerChange: true },
    );
    if (flags.json) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            config: {
              serverUrl: next.serverUrl,
              tokenSet: Boolean(next.token),
              ...(next.piModel ? { llmProvider: next.piModel.provider, llmModel: next.piModel.model, llmKeySet: Boolean(next.piModel.apiKey) } : {}),
            },
          },
          null,
          2,
        ),
      );
    } else {
      console.log(formatConfigSet(next));
    }
    return;
  }

  if (cmd === 'start') {
    await startDaemon(() => prepareBridgeStart(flags, process.argv.slice(3)));
    return;
  }
  if (cmd === 'reload') {
    const running = await daemonRequest();
    if (!running) throw new Error('Local bridge is not running. Start it with "bub start".');
    if (!running.supportsActivation) {
      throw new Error('Running bridge does not support live reload. Restart with "bub stop && bub start".');
    }
    const config = loadCliConfig();
    const ids = [
      ...(config.localAgents ?? []).map((agent) => agent.externalId),
      ...(config.piAgents ?? []).map((agent) => agent.externalId),
    ];
    if (!ids.length) throw new Error('No local agents configured to reload.');
    await activateOnDaemon(ids);
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, reloaded: ids }, null, 2));
    } else {
      console.log(`Reloaded ${ids.length} local agent(s) on PID ${running.pid}. Changes apply on the next message.`);
    }
    return;
  }
  if (cmd === 'restart') {
    const force = Boolean(flags.force);
    let timeoutMs: number | undefined;
    if (flags['timeout-ms'] !== undefined) {
      const raw = typeof flags['timeout-ms'] === 'string' ? flags['timeout-ms'].trim() : '';
      const parsed = raw ? Number(raw) : Number.NaN;
      if (!Number.isFinite(parsed) || parsed < 0) throw new Error('Invalid --timeout-ms');
      timeoutMs = Math.floor(parsed);
    }
    const running = await daemonRequest();
    const startArgs = await prepareBridgeStart(flags, process.argv.slice(3), Boolean(flags.json));
    if (!running) {
      await startDaemon(async () => startArgs);
      if (flags.json) {
        console.log(JSON.stringify({ ok: true, restarted: true, draining: false, activeTurns: 0 }, null, 2));
      }
      return;
    }
    if (!force && running.supportsDrain) {
      const res = await restartDaemon({
        execPath: process.execPath,
        entry: daemonEntryForRestart(),
        args: startArgs,
        timeoutMs,
        version: currentCliVersion(),
        allowDowngrade: true,
      });
      if (flags.json) {
        console.log(
          JSON.stringify(
            {
              ok: true,
              restarted: true,
              draining: Boolean(res?.draining ?? true),
              restartScheduled: Boolean(res?.restartScheduled ?? true),
              previousPid: running.pid,
              activeTurns: res?.activeTurns ?? running.activeTurns ?? 0,
            },
            null,
            2,
          ),
        );
      } else {
        const active = res?.activeTurns ?? running.activeTurns ?? 0;
        console.log(
          active > 0
            ? `Graceful restart scheduled on PID ${running.pid} (new daemon taking over while draining ${active} active turn(s)).`
            : `Restarting bridge PID ${running.pid}…`,
        );
      }
      return;
    }
    await stopDaemonAndWait({ source: 'cli', allowDowngrade: true });
    await startDaemon(async () => startArgs);
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, restarted: true, draining: false, forced: force, previousPid: running.pid }, null, 2));
    }
    return;
  }
  if (cmd === 'stop') {
    const drain = Boolean(flags.drain);
    let timeoutMs: number | undefined;
    if (flags['timeout-ms'] !== undefined) {
      const raw = typeof flags['timeout-ms'] === 'string' ? flags['timeout-ms'].trim() : '';
      const parsed = raw ? Number(raw) : Number.NaN;
      if (!Number.isFinite(parsed) || parsed < 0) throw new Error('Invalid --timeout-ms');
      timeoutMs = Math.floor(parsed);
    }
    if (drain) {
      const running = await daemonRequest();
      if (!running) {
        if (flags.json) console.log(JSON.stringify({ ok: true, stopped: false, draining: false }, null, 2));
        else console.log('Bridge is already stopped.');
        return;
      }
      if (running.supportsDrain) {
        const res = await drainDaemon(timeoutMs);
        if (flags.json) {
          console.log(JSON.stringify({ ok: true, stopped: true, draining: true, pid: running.pid, activeTurns: res?.activeTurns ?? 0 }, null, 2));
        } else {
          console.log(`Graceful stop scheduled on PID ${running.pid} (draining ${res?.activeTurns ?? 0} active turn(s)).`);
        }
        return;
      }
    }
    const bridge = await stopDaemonAndWait({ source: 'cli', allowDowngrade: true });
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, stopped: Boolean(bridge) }, null, 2));
    } else {
      console.log(bridge ? 'Bridge stopped.' : 'Bridge is already stopped.');
    }
    return;
  }

  if (cmd === 'agent' && sub === 'wrap') {
    const wrapped = await withAgentAddLock(async () =>
      flags.adapter && flags.adapter !== 'pi'
        ? configureHydratedAgent(flags)
        : configurePiAgent(flags, true),
    );
    if (flags.json) {
      const result = 'cliId' in wrapped && wrapped.runtime?.env
        ? { ...wrapped, runtime: { ...wrapped.runtime, env: undefined, envKeys: Object.keys(wrapped.runtime.env) } }
        : wrapped;
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(formatAgentWrap(wrapped));
    }
    return;
  }
  if (cmd === 'agent' && sub === 'add') {
    await withAgentAddLock(() => addAgents(flags));
    return;
  }
  if (cmd === 'agent' && sub === 'remove') {
    const removed = await withAgentAddLock(async () => {
      const config = loadCliConfig();
      const agents = config.localAgents ?? [];
      const piAgents = config.piAgents ?? [];
      const matches = [...agents, ...piAgents].filter(agent => agent.externalId === positionals[2] || agent.name === positionals[2]);
      if (matches.length !== 1) throw new Error('Specify a unique local agent name or external ID');
      const target = matches[0]!;
      const nextBindings = config.desktopBindings ? { ...config.desktopBindings } : undefined;
      if (nextBindings && target.externalId in nextBindings) {
        delete nextBindings[target.externalId];
      }
      const isOfficialPi =
        piAgents.includes(target as (typeof piAgents)[number]) &&
        'origin' in target &&
        target.origin === 'official-default';
      saveCliConfig({
        localAgents: agents.filter(agent => agent !== target),
        piAgents: piAgents.filter(agent => agent !== target),
        ...(nextBindings ? { desktopBindings: nextBindings } : {}),
        ...(isOfficialPi ? { officialBotOptOut: true } : {}),
      });
      return target;
    });
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, removed }, null, 2));
    } else {
      console.log(`Removed local agent "${removed.name}" (${removed.externalId}). Restart the bridge to apply.`);
    }
    return;
  }
function resolveTurnPostToken(): string | undefined {
  const ctxFile = process.env.BUBAI_TURN_CONTEXT_FILE?.trim();
  if (ctxFile) {
    try {
      const parsed = JSON.parse(readFileSync(ctxFile, 'utf8')) as { postToken?: unknown };
      if (typeof parsed.postToken === 'string' && parsed.postToken.trim()) {
        return parsed.postToken.trim();
      }
    } catch {
      // Fall back to static process.env token if context file is unavailable.
    }
  }
  return process.env.BUBAI_POST_TOKEN?.trim() || undefined;
}

  if (cmd === 'agent' && sub === 'delegate') {
    const envToken = resolveTurnPostToken();
    const token = envToken || signLocalCliDelegateToken(dirname(getConfigPath()));
    const ipcSocket = process.env.BUBAI_IPC_SOCKET;
    const depth = Number(process.env.BUBAI_DELEGATE_DEPTH || '0');
    if (flags.list) {
      const res = await delegateViaDaemon({ token, action: 'list', depth }, ipcSocket);
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        const list = res.agents ?? [];
        if (!list.length) {
          console.log('No agents available.');
        } else {
          for (const a of list) {
            const workspaceLabel =
              a.workspaceMode && a.workspaceMode !== 'local'
                ? (a.worktreeBase ? `workspace:${a.workspaceMode}(${a.worktreeBase})` : `workspace:${a.workspaceMode}`)
                : undefined;
            const styleLabel =
              a.responseStyle && a.responseStyle !== 'balanced'
                ? `style:${a.responseStyle}`
                : undefined;
            const delegateLabel =
              a.delegateVisibility && a.delegateVisibility !== 'progress-only'
                ? `delegate:${a.delegateVisibility}`
                : undefined;
            const localityLabel =
              a.locality === 'remote'
                ? (a.online && a.supportsRemoteDelegate === false ? 'remote · upgrade bub CLI' : 'remote')
                : 'local';
            const meta = [
              localityLabel,
              a.cliId,
              a.permissionMode !== 'remote' ? a.permissionMode : undefined,
              a.model,
              a.reasoningEffort,
              workspaceLabel,
              styleLabel,
              delegateLabel,
            ].filter(Boolean).join(' · ');
            console.log(`${a.online ? '●' : '○'} ${a.name} (${a.externalId}) [${meta}]`);
          }
        }
      }
      return;
    }
    const agent = getStringFlag(flags, 'agent') || positionals[2];
    const hasPromptFlag = flags.prompt !== undefined;
    const { text: prompt } = await resolveFlagOrStdinText({
      rawFlag: hasPromptFlag ? flags.prompt : flags.text,
      flagName: hasPromptFlag ? '--prompt' : '--text',
      useStdinFlag: Boolean(flags.stdin),
    });
    if (!agent || !prompt?.trim()) {
      throw new Error(
        'Usage: bub agent delegate --agent <name|id> --prompt <task|-> [--title <summary>] [--session <key>] [--workspace <inherit|local|worktree|worktree-auto>] [--worktree-base <ref>] [--reasoning-effort <effort>] [--model <id>] [--mirror] [--silent] [--copy-outputs] [--output-dir <dir>] [--idle-timeout-ms <ms>] [--timeout-ms <ms>] [--stdin] [--json]',
      );
    }
    const title = getStringFlag(flags, 'title');
    const session = getStringFlag(flags, 'session');
    const reasoningEffort = getStringFlag(flags, 'reasoning-effort') || getStringFlag(flags, 'effort');
    const model = getStringFlag(flags, 'model');
    const rawWorkspaceFlag = flags.workspace !== undefined ? flags.workspace : flags['workspace-mode'];
    if (rawWorkspaceFlag !== undefined && typeof rawWorkspaceFlag !== 'string') {
      throw new Error('Expected --workspace inherit|local|worktree|worktree-auto');
    }
    const workspace = rawWorkspaceFlag?.trim() || undefined;
    if (workspace !== undefined && !['inherit', 'local', 'worktree', 'worktree-auto'].includes(workspace)) {
      throw new Error('Expected --workspace inherit|local|worktree|worktree-auto');
    }
    if (flags['worktree-base'] !== undefined && typeof flags['worktree-base'] !== 'string') {
      throw new Error('Expected --worktree-base <ref>');
    }
    const worktreeBase = getStringFlag(flags, 'worktree-base')?.trim() || undefined;
    if (worktreeBase !== undefined && !isValidWorktreeBaseRef(worktreeBase)) {
      throw new Error('Invalid --worktree-base git ref');
    }
    const parentWorkdir = process.env.BUBAI_ACTIVE_WORKDIR?.trim() || undefined;
    const explicitOutputDir = getStringFlag(flags, 'output-dir')?.trim() || undefined;
    const copyOutputs = Boolean(flags['copy-outputs']);
    const outputDir =
      explicitOutputDir || (copyOutputs ? process.env.BUBAI_OUTPUT_DIR?.trim() || undefined : undefined);
    const channelId = getStringFlag(flags, 'channel');
    const threadId = getStringFlag(flags, 'thread');
    const silent = Boolean(flags.silent);
    const mirror = Boolean(flags.mirror);
    const timeoutRaw = getStringFlag(flags, 'timeout-ms');
    const timeoutMs = timeoutRaw !== undefined ? Number(timeoutRaw) : undefined;
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
      throw new Error('Invalid --timeout-ms');
    }
    const idleTimeoutRaw = getStringFlag(flags, 'idle-timeout-ms');
    const idleTimeoutMs = idleTimeoutRaw !== undefined ? Number(idleTimeoutRaw) : undefined;
    if (idleTimeoutMs !== undefined && (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0)) {
      throw new Error('Invalid --idle-timeout-ms');
    }
    const res = await delegateViaDaemon(
      {
        token,
        action: 'run',
        agent,
        prompt: prompt.trim(),
        ...(title ? { title } : {}),
        ...(session ? { session } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(model ? { model } : {}),
        ...(workspace ? { workspace: workspace as 'inherit' | WorkspaceMode } : {}),
        ...(worktreeBase ? { worktreeBase } : {}),
        ...(parentWorkdir ? { parentWorkdir } : {}),
        ...(outputDir ? { outputDir } : {}),
        ...(copyOutputs ? { copyOutputs: true } : {}),
        ...(channelId ? { channelId } : {}),
        ...(threadId ? { threadId } : {}),
        ...(silent ? { silent: true } : {}),
        ...(mirror ? { mirror: true } : {}),
        ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        depth: Number.isFinite(depth) ? depth : 0,
      },
      ipcSocket,
    );
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      const content = res.content ?? '';
      const sections: string[] = [];
      if (content) sections.push(content);
      if (res.artifacts?.length) {
        sections.push(`[Child output files]:\n${res.artifacts.map((p) => `- ${p}`).join('\n')}`);
      }
      if (res.outputDir && res.copiedArtifacts?.length) {
        sections.push(`[Persisted delegate outputs]: ${res.outputDir}`);
      }
      if (res.runRecordPath) {
        sections.push(`[Delegate run record]: ${res.runRecordPath}`);
      }
      console.log(sections.join('\n\n'));
    }
    return;
  }

  if (cmd === 'worktree') {
    const stateDir = dirname(getConfigPath());
    if (sub === 'list') {
      const worktrees = await listManagedWorktrees(stateDir);
      if (flags.json) {
        console.log(JSON.stringify({ ok: true, worktrees }, null, 2));
      } else if (worktrees.length === 0) {
        console.log('No managed worktrees found.');
      } else {
        console.log(
          formatTable(
            ['ID', 'BRANCH', 'STATE', 'AGENT', 'PATH'],
            worktrees.map((w) => {
              const state = !w.exists
                ? 'missing'
                : [
                    w.dirty ? 'dirty' : 'clean',
                    w.merged ? 'merged' : `${w.unmergedCommits} unmerged`,
                  ].join(', ');
              return [w.id, w.branch, state, w.agentName || w.agentExternalId || '-', w.worktreePath];
            }),
          ),
        );
      }
      return;
    }
    if (sub === 'prune') {
      let maxAgeHours: number | undefined;
      if (flags['max-age-hours'] !== undefined) {
        const raw = getStringFlag(flags, 'max-age-hours');
        const parsed = raw !== undefined && raw.trim() ? Number(raw) : Number.NaN;
        if (!Number.isFinite(parsed) || parsed < 0) {
          throw new Error('Expected --max-age-hours <non-negative number>');
        }
        maxAgeHours = parsed;
      }
      const result = await pruneManagedWorktrees(stateDir, {
        dryRun: Boolean(flags['dry-run']),
        force: Boolean(flags.force),
        maxAgeHours,
      });
      if (flags.json) {
        console.log(JSON.stringify({ ok: true, ...result }, null, 2));
      } else {
        console.log(
          `${result.dryRun ? '[dry-run] Would remove' : 'Removed'} ${result.removed.length} worktree(s), skipped ${result.skipped.length}.`,
        );
        for (const item of result.removed) {
          console.log(
            `- ${item.id} (${item.branch}, ${item.reason}${item.branchDeleted ? ', branch deleted' : ''}): ${item.worktreePath}`,
          );
        }
        for (const item of result.skipped) {
          console.log(
            `- [skipped:${item.reason}] ${item.id} (${item.branch}): ${item.worktreePath}${item.error ? ` — ${item.error}` : ''}`,
          );
        }
      }
      return;
    }
    throw new Error('Usage: bub worktree <list|prune> [--dry-run] [--max-age-hours <n>] [--force] [--json]');
  }
  const { serverUrl, token } = resolveConnection(flags);

  if (cmd === 'login') {
    const loginResult = await runDeviceLogin(serverUrl, flags);
    const communityResolved = loginResult.communityResult?.status !== 'multiple';
    if (communityResolved && !flags['no-default-bot']) {
      const official = await ensureOfficialBot({
        serverUrl: loginResult.serverUrl,
        token: loginResult.token,
        cwd: process.cwd(),
        source: 'cli',
        optOutFlag: Boolean(flags['no-default-bot']),
      });
      if (official.action === 'created' || official.action === 'reused') {
        let online = false;
        let bridgeError: string | undefined;
        if (!flags['no-start']) {
          try {
            const connectionFlags: ParsedArgs['flags'] = { server: loginResult.serverUrl };
            const connectionArgs: string[] = ['--server', loginResult.serverUrl];
            const comm = getStringFlag(flags, 'community');
            if (comm) {
              connectionFlags.community = comm;
              connectionArgs.push('--community', comm);
            }
            let running = await daemonRequest();
            if (!running) {
              await startDaemon(() => prepareBridgeStart(connectionFlags, connectionArgs, true), true);
              running = await daemonRequest();
            } else if (running.supportsActivation) {
              await activateOnDaemon([official.agent.externalId]);
              running = (await daemonRequest()) ?? running;
            }
            online = Boolean(running && running.state === 'online');
          } catch (err) {
            bridgeError = err instanceof Error ? err.message : String(err);
          }
        }
        if (flags.json) {
          console.log(
            JSON.stringify({
              event: 'official_bot',
              action: official.action,
              agent: official.agent,
              online,
              ...(bridgeError ? { error: bridgeError } : {}),
            }),
          );
        } else if (online) {
          console.log(`Official bot online: ${official.agent.name} (${official.agent.externalId})`);
        } else if (flags['no-start']) {
          console.log(
            `Official bot configured: ${official.agent.name} (${official.agent.externalId}). Run "bub start" when ready.`,
          );
        } else if (bridgeError) {
          console.error(`Warning: Official bot saved, but local bridge could not start: ${bridgeError}`);
        }
      }
    }
    return;
  }

  if (cmd === 'community' && sub === 'list') {
    if (!token) {
      throw new Error('Not authenticated. Run "bub login" first.');
    }
    const communities = await listCommunities(serverUrl, token);
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, communities }, null, 2));
    } else {
      console.log(formatCommunities(communities));
    }
    return;
  }

  if (cmd === 'community' && sub === 'use') {
    if (!token) {
      throw new Error('Not authenticated. Run "bub login" first.');
    }
    const ref = positionals[2] || getStringFlag(flags, 'community');
    if (!ref) {
      console.error('Error: community name, slug, or id is required');
      process.exit(1);
    }
    const result = await resolveAndActivateCommunity(serverUrl, token, ref);
    if (result.status !== 'activated') {
      throw new Error(`Failed to activate community "${ref}"`);
    }
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, community: result.community }, null, 2));
    } else {
      console.log(`Active community set to ${result.community.name} (${result.community.slug})`);
    }
    return;
  }

  const sdk = new BubaiClient({ baseUrl: serverUrl, token });

  if (cmd === 'status') {
    const bridge = await daemonRequest();
    if (!flags.json) console.log(`Local bridge: ${bridge?.state ?? 'stopped'}`);
    if (bridge?.piAgents?.length && !flags.json) console.log('Pi agents online: ' + bridge.piAgents.join(', '));
    if (bridge?.mode && !flags.json) console.log(`Mode: ${bridge.mode}; direct agents online: ${bridge.directAgents.join(', ') || 'none'}`);
    if (bridge?.skippedAgents?.length && !flags.json) {
      console.log(
        `Skipped local agents (${bridge.skippedAgents.length}): ` +
          bridge.skippedAgents.map((a) => `${a.name} (${a.error})`).join('; '),
      );
    }
    const [instance, { agents }] = await Promise.all([sdk.getInstance(), sdk.listAgents()]);
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, serverUrl, instance, agents, bridge }, null, 2));
    } else {
      const activeAgents = agents.filter((agent) => !agent.archived);
      const online = activeAgents.filter((agent) => agent.status === 'online').length;
      console.log(`Server: ${sdk.baseUrl} (reachable)`);
      console.log(`Agents: ${online} online, ${activeAgents.length - online} offline`);
    }
    return;
  }

  if (cmd === 'agent' && sub === 'list') {
    const res = await sdk.listAgents();
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(formatAgentList(res.agents));
    }
    return;
  }

  if (cmd === 'agent' && sub === 'create') {
    const name = getStringFlag(flags, 'name');
    if (!name) {
      console.error('Error: --name is required');
      process.exit(1);
    }
    const channelRef = getStringFlag(flags, 'channel');
    const isUuid =
      channelRef && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(channelRef);
    const result = await sdk.provisionAgent({
      agentId: getStringFlag(flags, 'id'),
      externalId: getStringFlag(flags, 'external-id'),
      adapterType: (getStringFlag(flags, 'adapter') as 'gateway' | 'webhook' | 'botmux') || 'gateway',
      name,
      description: getStringFlag(flags, 'description'),
      cliId: getStringFlag(flags, 'cli-id'),
      webhookUrl: getStringFlag(flags, 'webhook-url'),
      webhookSecret: getStringFlag(flags, 'webhook-secret'),
      ...(isUuid ? { channelId: channelRef } : channelRef ? { channelName: channelRef } : {}),
      ...(getStringFlag(flags, 'community') ? { community: getStringFlag(flags, 'community') } : {}),
      autoReply: Boolean(flags['auto-reply']),
      issueKey: Boolean(flags['issue-key']),
    });
    if (flags.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(formatAgentCreate(result));
    }
    return;
  }

  if (cmd === 'agent' && sub === 'join') {
    const agentId = getStringFlag(flags, 'agent');
    const channelRef = getStringFlag(flags, 'channel');
    if (!agentId || !channelRef) {
      console.error('Error: --agent and --channel are required');
      process.exit(1);
    }
    const channelId = await resolveChannelId(sdk, channelRef);
    const res = await sdk.addChannelMember(channelId, {
      agentId,
      autoReply: Boolean(flags['auto-reply']),
    });
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, channelId, member: res.member }, null, 2));
    } else {
      console.log(formatAgentJoin(agentId, channelRef, channelId, res.member));
    }
    return;
  }

  if (cmd === 'agent' && sub === 'policy') {
    const action = positionals[2];
    const agentId = getStringFlag(flags, 'agent') || process.env.BUBAI_BOT_ID || process.env.BUBAI_AGENT_ID;
    if (!agentId) {
      console.error('Error: --agent <id> is required');
      process.exit(1);
    }
    if (action === 'get' || !action) {
      const res = await sdk.getAgentReplyPolicies(agentId);
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (action === 'set') {
      const channelRef = getStringFlag(flags, 'channel');
      const modeRaw = getStringFlag(flags, 'mode');
      const smartGuideRaw = getStringFlag(flags, 'smart-guide');
      const acceptUsersMode = getStringFlag(flags, 'accept-users');
      const allowUsersRaw = getStringFlag(flags, 'allow-users');
      const blockUsersRaw = getStringFlag(flags, 'block-users');
      const actingTurnId = getStringFlag(flags, 'acting-turn') || process.env.BUBAI_TURN_ID;

      const acceptUsers = acceptUsersMode
        ? {
            mode: acceptUsersMode as 'all' | 'owner_only' | 'allowlist',
            ...(allowUsersRaw ? { allowedUserIds: allowUsersRaw.split(',').map((s) => s.trim()).filter(Boolean) } : {}),
            ...(blockUsersRaw ? { blockedUserIds: blockUsersRaw.split(',').map((s) => s.trim()).filter(Boolean) } : {}),
          }
        : undefined;

      if (!channelRef) {
        const res = await sdk.updateAgentDefaultReplyPolicy(agentId, {
          ...(modeRaw ? { defaultTriggerMode: modeRaw as 'mention' | 'always' | 'smart' } : {}),
          ...(smartGuideRaw !== undefined ? { defaultSmartGuide: smartGuideRaw === 'clear' ? null : smartGuideRaw } : {}),
          ...(acceptUsers ? { defaultAcceptUsers: acceptUsers } : {}),
        });
        console.log(JSON.stringify(res, null, 2));
        return;
      }

      const patch = {
        ...(modeRaw ? { triggerMode: modeRaw === 'inherit' ? null : (modeRaw as 'mention' | 'always' | 'smart') } : {}),
        ...(smartGuideRaw !== undefined ? { smartGuide: smartGuideRaw === 'clear' ? null : smartGuideRaw } : {}),
        ...(acceptUsers ? { acceptUsers } : {}),
        ...(flags.confirm ? { confirmed: true } : {}),
      };
      const res = actingTurnId
        ? await sdk.updateBotChannelReplyPolicy(agentId, channelRef, { actingTurnId, ...patch })
        : await sdk.updateAgentChannelReplyPolicy(agentId, channelRef, patch);
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    throw new Error('Expected: bub agent policy get|set --agent <id>');
  }

  if (cmd === 'schedule') {
    const token = resolveTurnPostToken();
    const ipcSocket = process.env.BUBAI_IPC_SOCKET;
    if (!token) {
      throw new Error('Missing BUBAI_POST_TOKEN. "bub schedule" can only be used inside a Direct agent turn.');
    }
    const action = sub as 'add' | 'list' | 'update' | 'pause' | 'resume' | 'remove' | 'run' | undefined;
    if (!action || !['add', 'list', 'update', 'pause', 'resume', 'remove', 'run'].includes(action)) {
      throw new Error('Usage: bub schedule <add|list|update|pause|resume|remove|run> [options]');
    }
    const id = positionals[2];
    const every = getStringFlag(flags, 'every');
    const cron = getStringFlag(flags, 'cron');
    const at = getStringFlag(flags, 'at');
    const inDur = getStringFlag(flags, 'in');
    const tz = getStringFlag(flags, 'tz') ?? getStringFlag(flags, 'timezone');
    const title = getStringFlag(flags, 'title');
    const { text: promptFlag } =
      action === 'add' || action === 'update'
        ? await resolveFlagOrStdinText({
            rawFlag: flags.prompt,
            flagName: '--prompt',
            useStdinFlag: Boolean(flags.stdin),
          })
        : { text: getStringFlag(flags, 'prompt') };
    const maxRunsRaw = getStringFlag(flags, 'max-runs');
    const hostTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';

    const timingFlagsCount = Number(Boolean(every)) + Number(Boolean(cron)) + Number(Boolean(at)) + Number(Boolean(inDur));
    if (action === 'add' && timingFlagsCount !== 1) {
      throw new Error('Specify exactly one of --every <duration>, --cron "<5-field>", --at "<ISO>", or --in <duration>');
    }
    if (action === 'update' && timingFlagsCount > 1) {
      throw new Error('Specify at most one of --every, --cron, --at, or --in');
    }

    const timingPayload = {
      ...(every ? { scheduleKind: 'interval' as const, intervalSec: parseDurationSeconds(every) } : {}),
      ...(cron ? { scheduleKind: 'cron' as const, cronExpr: cron } : {}),
      ...(at ? { scheduleKind: 'once' as const, runAt: at } : {}),
      ...(inDur ? { scheduleKind: 'once' as const, delaySec: parseDurationSeconds(inDur) } : {}),
      ...(tz ? { timezone: tz } : (cron || at || action === 'add') ? { timezone: hostTz } : {}),
    };

    const res = await scheduleViaDaemon(
      {
        token,
        action,
        ...(id ? { id } : {}),
        ...(action === 'add' ? {
          ...(title ? { title } : {}),
          prompt: promptFlag ?? '',
          ...timingPayload,
          silent: Boolean(flags.silent),
          topLevel: Boolean(flags['top-level']),
          ...(maxRunsRaw ? { maxRuns: Number(maxRunsRaw) } : {}),
        } : {}),
        ...(action === 'update' ? {
          ...(title !== undefined ? { title } : {}),
          ...(promptFlag !== undefined ? { prompt: promptFlag } : {}),
          ...timingPayload,
          ...(flags.silent !== undefined ? { silent: Boolean(flags.silent) } : {}),
          ...(maxRunsRaw ? { maxRuns: Number(maxRunsRaw) } : {}),
        } : {}),
      },
      ipcSocket,
    );
    const describeSchedule = (s: {
      id: string;
      scheduleKind?: string;
      intervalSec?: number;
      cronExpr?: string | null;
      timezone?: string | null;
      runAt?: string | null;
      nextRunAt?: string | null;
      enabled?: boolean;
    }) => {
      const spec = s.scheduleKind === 'cron'
        ? `cron "${s.cronExpr}" (${s.timezone ?? 'UTC'})`
        : s.scheduleKind === 'once'
          ? `once at ${s.runAt ?? s.nextRunAt ?? 'pending'}`
          : `every ${s.intervalSec ?? 0}s`;
      return `${s.id} (${spec}, next run ${s.nextRunAt ?? 'none'}${s.enabled === false ? ', paused' : ''})`;
    };
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else if ((action === 'add' || action === 'update') && res.schedule && typeof res.schedule === 'object') {
      const s = res.schedule as {
        id: string;
        scheduleKind?: string;
        intervalSec?: number;
        cronExpr?: string | null;
        timezone?: string | null;
        runAt?: string | null;
        nextRunAt?: string | null;
        enabled?: boolean;
      };
      console.log(`${action === 'add' ? 'Scheduled' : 'Updated'} ${describeSchedule(s)}`);
    } else if (action === 'list' && Array.isArray(res.schedules)) {
      console.log(`Found ${res.schedules.length} schedule(s)`);
      for (const item of res.schedules) {
        if (item && typeof item === 'object') {
          console.log(`- ${describeSchedule(item as Parameters<typeof describeSchedule>[0])}`);
        }
      }
    } else {
      console.log(JSON.stringify(res));
    }
    return;
  }

  if (cmd === 'chat' && sub === 'history') {
    const token = resolveTurnPostToken();
    const ipcSocket = process.env.BUBAI_IPC_SOCKET;
    if (!token) {
      throw new Error('Missing BUBAI_POST_TOKEN. "bub chat history" can only be used inside a Direct agent turn.');
    }
    const rawLimit = getStringFlag(flags, 'limit');
    let limit: number | undefined;
    if (rawLimit !== undefined) {
      const parsed = Number(rawLimit);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error('Invalid --limit (expected positive integer)');
      }
      limit = Math.floor(parsed);
    }
    const rawScope = getStringFlag(flags, 'scope');
    if (rawScope !== undefined && rawScope !== 'current' && rawScope !== 'ambient' && rawScope !== 'channel') {
      throw new Error('Invalid --scope (expected current, ambient, or channel)');
    }
    const threadId = getStringFlag(flags, 'thread')?.trim() || undefined;
    const before = getStringFlag(flags, 'before');
    const res = await historyViaDaemon(
      {
        token,
        ...(limit !== undefined ? { limit } : {}),
        ...(rawScope ? { scope: rawScope } : {}),
        ...(threadId ? { threadId } : {}),
        ...(before ? { before } : {}),
      },
      ipcSocket,
    );
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.messages.length === 0) {
      console.log('No messages found.');
    } else {
      for (const msg of res.messages) {
        const sender = msg.senderName || msg.senderId;
        const attSuffix = msg.attachments?.length
          ? ` [attachments: ${msg.attachments.map((a) => `${a.name} (${a.mimeType})`).join(', ')}]`
          : '';
        console.log(`[${msg.id}] ${sender} (${msg.senderRole}): ${msg.content}${attSuffix}`);
      }
    }
    return;
  }

  if (cmd === 'chat' && sub === 'search') {
    const token = resolveTurnPostToken();
    const ipcSocket = process.env.BUBAI_IPC_SOCKET;
    if (!token) {
      throw new Error('Missing BUBAI_POST_TOKEN. "bub chat search" can only be used inside a Direct agent turn.');
    }
    const query = positionals.slice(2).join(' ').trim() || getStringFlag(flags, 'query')?.trim() || getStringFlag(flags, 'q')?.trim() || undefined;
    const sender = getStringFlag(flags, 'sender')?.trim() || undefined;
    const hasAttachments = Boolean(flags['has-attachments']);
    if (!query && !sender && !hasAttachments) {
      throw new Error('Usage: bub chat search <query> [--limit <n>] [--thread <id>] [--sender <name>] [--has-attachments] [--json]');
    }
    const rawLimit = getStringFlag(flags, 'limit');
    let limit: number | undefined;
    if (rawLimit !== undefined) {
      const parsed = Number(rawLimit);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error('Invalid --limit (expected positive integer)');
      }
      limit = Math.floor(parsed);
    }
    const threadId = getStringFlag(flags, 'thread')?.trim() || undefined;
    const res = await searchViaDaemon(
      {
        token,
        ...(query ? { query } : {}),
        ...(threadId ? { threadId } : {}),
        ...(sender ? { sender } : {}),
        ...(hasAttachments ? { hasAttachments: true } : {}),
        ...(limit !== undefined ? { limit } : {}),
      },
      ipcSocket,
    );
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.results.length === 0) {
      console.log('No matching messages found.');
    } else {
      for (const msg of res.results) {
        const senderLabel = msg.senderName || msg.senderId;
        const threadSuffix = msg.threadId ? ` [thread=${msg.threadId}]` : '';
        console.log(`[${msg.id}] ${senderLabel} (${msg.senderRole})${threadSuffix}: ${msg.content}`);
      }
    }
    return;
  }

  if (cmd === 'chat' && sub === 'threads') {
    const token = resolveTurnPostToken();
    const ipcSocket = process.env.BUBAI_IPC_SOCKET;
    if (!token) {
      throw new Error('Missing BUBAI_POST_TOKEN. "bub chat threads" can only be used inside a Direct agent turn.');
    }
    const rawLimit = getStringFlag(flags, 'limit');
    let limit: number | undefined;
    if (rawLimit !== undefined) {
      const parsed = Number(rawLimit);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error('Invalid --limit (expected positive integer)');
      }
      limit = Math.floor(parsed);
    }
    const res = await threadsViaDaemon(
      {
        token,
        ...(limit !== undefined ? { limit } : {}),
      },
      ipcSocket,
    );
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.threads.length === 0) {
      console.log('No active threads found.');
    } else {
      for (const t of res.threads) {
        const summaryPart = t.summary ? ` => ${t.summary}` : '';
        console.log(`[${t.threadId}] (${t.replyCount} replies) ${t.rootSender}: ${t.rootPreview}${summaryPart}`);
      }
    }
    return;
  }

  if (cmd === 'chat' && sub === 'pins') {
    const token = resolveTurnPostToken();
    const ipcSocket = process.env.BUBAI_IPC_SOCKET;
    if (!token) {
      throw new Error('Missing BUBAI_POST_TOKEN. "bub chat pins" can only be used inside a Direct agent turn.');
    }
    const rawLimit = getStringFlag(flags, 'limit');
    let limit: number | undefined;
    if (rawLimit !== undefined) {
      const parsed = Number(rawLimit);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error('Invalid --limit (expected positive integer)');
      }
      limit = Math.floor(parsed);
    }
    const res = await pinsViaDaemon(
      {
        token,
        ...(limit !== undefined ? { limit } : {}),
      },
      ipcSocket,
    );
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.pins.length === 0) {
      console.log('No pinned messages in this channel.');
    } else {
      for (const pin of res.pins) {
        const threadSuffix = pin.threadId ? ` [thread=${pin.threadId}]` : '';
        console.log(`[${pin.id}] ${pin.sender} (${pin.role})${threadSuffix}: ${pin.content}`);
      }
    }
    return;
  }

  if (cmd === 'chat' && sub === 'canvas') {
    const token = resolveTurnPostToken();
    const ipcSocket = process.env.BUBAI_IPC_SOCKET;
    if (!token) {
      throw new Error('Missing BUBAI_POST_TOKEN. "bub chat canvas" can only be used inside a Direct agent turn.');
    }
    const res = await canvasViaDaemon({ token }, ipcSocket);
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else if (!res.content.trim()) {
      console.log(`(empty canvas, revision=${res.revision})`);
    } else {
      console.log(`[Canvas revision=${res.revision}]\n${res.content}`);
    }
    return;
  }

  if (cmd === 'chat' && sub === 'handoff') {
    const token = resolveTurnPostToken();
    const ipcSocket = process.env.BUBAI_IPC_SOCKET;
    if (!token) {
      throw new Error('Missing BUBAI_POST_TOKEN. "bub chat handoff" can only be used inside a Direct agent turn.');
    }
    const { text: summaryFlag } = await resolveFlagOrStdinText({
      rawFlag: flags.summary,
      flagName: '--summary',
      useStdinFlag: Boolean(flags.stdin),
    });
    const summary = summaryFlag?.trim() || positionals.slice(2).join(' ').trim() || undefined;
    const res = await handoffViaDaemon(
      {
        token,
        ...(summary ? { summary } : {}),
      },
      ipcSocket,
    );
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`Scheduled clean session handoff for next turn.${res.summary ? ` Summary: ${res.summary}` : ''}`);
    }
    return;
  }

  if (cmd === 'chat' && sub === 'read') {
    const token = resolveTurnPostToken();
    const ipcSocket = process.env.BUBAI_IPC_SOCKET;
    if (!token) {
      throw new Error('Missing BUBAI_POST_TOKEN. "bub chat read" can only be used inside a Direct agent turn.');
    }
    const messageId = positionals[2] || getStringFlag(flags, 'id') || getStringFlag(flags, 'message-id');
    if (!messageId?.trim()) {
      throw new Error('Usage: bub chat read <messageId> [--json]');
    }
    const res = await readViaDaemon(
      {
        token,
        messageId: messageId.trim(),
      },
      ipcSocket,
    );
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      const m = res.message;
      const lines = [
        `[${m.id}] ${m.sender} (${m.role})`,
        ...(m.replyToId ? [`replyTo: ${m.replyToId}`] : []),
        ...(m.threadId ? [`threadId: ${m.threadId}`] : []),
        '',
        m.content,
      ];
      if (res.localAttachments.length > 0) {
        lines.push('', '[Attachments]');
        for (const att of res.localAttachments) {
          lines.push(`- ${att.name} (${att.mimeType}): ${att.localPath}`);
        }
      }
      console.log(lines.join('\n').trim());
    }
    return;
  }

  if (cmd === 'im' && sub === 'chats') {
    const token = resolveTurnPostToken();
    const ipcSocket = process.env.BUBAI_IPC_SOCKET;
    if (!token) {
      throw new Error('Missing BUBAI_POST_TOKEN. "bub im chats" can only be used inside a Direct agent turn.');
    }
    const platform = getStringFlag(flags, 'platform')?.trim() || undefined;
    const installationId = (getStringFlag(flags, 'installation-id') || getStringFlag(flags, 'installation'))?.trim() || undefined;
    const res = await imChatsViaDaemon(
      {
        token,
        ...(platform ? { platform } : {}),
        ...(installationId ? { installationId } : {}),
      },
      ipcSocket,
    );
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.chats.length === 0) {
      console.log('No authorized IM chats found.');
    } else {
      console.log(
        formatTable(
          ['PLATFORM', 'NAME', 'CHAT ID', 'TYPE', 'SYNC', 'BINDING ID'],
          res.chats.map((c) => [c.platform, c.name, c.externalChatId, c.chatType, c.syncMode, c.id]),
        ),
      );
    }
    return;
  }

  if (cmd === 'im' && sub === 'send') {
    const token = resolveTurnPostToken();
    const ipcSocket = process.env.BUBAI_IPC_SOCKET;
    if (!token) {
      throw new Error('Missing BUBAI_POST_TOKEN. "bub im send" can only be used inside a Direct agent turn.');
    }
    const chat = getStringFlag(flags, 'chat')?.trim() || undefined;
    const bindingId = getStringFlag(flags, 'binding-id')?.trim() || undefined;
    const externalChatId = getStringFlag(flags, 'external-chat-id')?.trim() || undefined;
    const chatName = getStringFlag(flags, 'chat-name')?.trim() || undefined;
    if (!chat && !bindingId && !externalChatId && !chatName) {
      throw new Error(
        'Usage: bub im send --chat <name|chatId|bindingId> [--text <text|->] [--file <path>...] [--platform <feishu|...>] [--idempotency-key <key>] [--stdin] [--json]',
      );
    }
    const files = getRepeatedFlag(process.argv.slice(2), 'file');
    const stdinAlias = findStdinAliasPath(files);
    if (stdinAlias) {
      throw new Error(`Cannot attach stdin alias "${stdinAlias}" via --file`);
    }
    const { text } = await resolveFlagOrStdinText({
      rawFlag: flags.text,
      flagName: '--text',
      useStdinFlag: Boolean(flags.stdin),
      allowImplicitStdin: !files.length,
    });
    if (!text?.trim() && !files.length) {
      throw new Error('Message --text or --file is required');
    }
    const platform = getStringFlag(flags, 'platform')?.trim() || undefined;
    const installationId = (getStringFlag(flags, 'installation-id') || getStringFlag(flags, 'installation'))?.trim() || undefined;
    const idempotencyKey = getStringFlag(flags, 'idempotency-key')?.trim() || undefined;
    const res = await imSendViaDaemon(
      {
        token,
        ...(chat ? { chat } : {}),
        ...(bindingId ? { bindingId } : {}),
        ...(externalChatId ? { externalChatId } : {}),
        ...(chatName ? { chatName } : {}),
        ...(platform ? { platform } : {}),
        ...(installationId ? { installationId } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
        text: text ?? '',
        files: files.length ? files : undefined,
      },
      ipcSocket,
    );
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      const replayTag = res.replayed ? ' (replayed)' : '';
      const msgTag = res.externalMessageId ? ` [${res.externalMessageId}]` : '';
      console.log(
        `Sent IM message to ${res.platform}:${res.externalChatId}${res.chatName && res.chatName !== res.externalChatId ? ` (${res.chatName})` : ''}${msgTag}${replayTag}`,
      );
    }
    return;
  }

  if (cmd === 'im') {
    throw new Error(
      'Usage: bub im <chats|send> (run "bub --help" for options)',
    );
  }

  if (cmd === 'chat' && sub === 'post') {
    const token = resolveTurnPostToken();
    const ipcSocket = process.env.BUBAI_IPC_SOCKET;
    if (!token) {
      throw new Error('Missing BUBAI_POST_TOKEN. "bub chat post" can only be used inside a Direct agent turn.');
    }
    const files = getRepeatedFlag(process.argv.slice(2), 'file');
    const stdinAlias = findStdinAliasPath(files);
    if (stdinAlias) {
      throw new Error(`Cannot attach stdin alias "${stdinAlias}" via --file`);
    }
    const rawKind = getStringFlag(flags, 'kind');
    const kind = rawKind ?? 'auxiliary';
    if (kind !== 'progress' && kind !== 'auxiliary' && kind !== 'final') {
      throw new Error(`Invalid --kind "${rawKind}". Expected progress, auxiliary, or final.`);
    }
    if (flags.thread === true) {
      throw new Error('Missing value for --thread. Expected a message ID or "self".');
    }
    const threadId = getStringFlag(flags, 'thread')?.trim() || undefined;
    if (threadId && flags['top-level']) {
      throw new Error('Cannot combine --thread with --top-level.');
    }
    const replyToId = getStringFlag(flags, 'reply-to');
    const { text } = await resolveFlagOrStdinText({
      rawFlag: flags.text,
      flagName: '--text',
      useStdinFlag: Boolean(flags.stdin),
      allowImplicitStdin: !files.length,
    });
    const res = await postViaDaemon(
      {
        token,
        text: text ?? '',
        files: files.length ? files : undefined,
        topLevel: Boolean(flags['top-level']),
        ...(threadId ? { threadId } : {}),
        kind,
        ...(replyToId ? { replyToId } : {}),
      },
      ipcSocket,
    );
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.deliveredVia === 'progress_track') {
      console.log(`Updated turn progress ${res.message.id} in channel ${res.message.channelId}`);
    } else {
      const replayTag = res.replayed ? ' (replayed)' : '';
      console.log(
        `Posted (${res.kind ?? kind}) message ${res.message.id} to channel ${res.message.channelId}${res.message.threadId ? ` (thread ${res.message.threadId})` : ''}${replayTag}`,
      );
    }
    return;
  }

  if (cmd === 'chat' && sub === 'send') {
    const channelRef = getStringFlag(flags, 'channel');
    const { text } = await resolveFlagOrStdinText({
      rawFlag: flags.text,
      flagName: '--text',
      useStdinFlag: Boolean(flags.stdin),
    });
    const botId = getStringFlag(flags, 'bot');
    const threadId = getStringFlag(flags, 'thread');
    if (!channelRef || !text?.trim()) {
      console.error('Error: --channel and --text are required');
      process.exit(1);
    }
    if (!botId) {
      console.error('Error: --bot <agentId> is required for CLI bot send');
      process.exit(1);
    }
    const channelId = await resolveChannelId(sdk, channelRef);
    const res = await sdk.sendBotMessage({
      botId,
      channelId,
      threadId: threadId || null,
      content: text.trim(),
    });
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, ...res }, null, 2));
    } else {
      console.log(formatChatSend(botId, channelId, res, threadId));
    }
    return;
  }

  if (cmd === 'static') {
    await runStaticCommand({
      sub,
      rest: positionals.slice(2),
      flags,
      onRefreshAgent: async (externalId) => {
        const running = await daemonRequest();
        if (running?.supportsActivation) {
          await activateOnDaemon([externalId]);
        }
      },
    });
    return;
  }

  if (cmd === 'workshop') {
    await runWorkshopCommand({
      sub,
      rest: positionals.slice(2),
      flags,
      serverUrl,
      token,
      onActivateAgents: async (ids) => {
        const connectionFlags: ParsedArgs['flags'] = {};
        const args: string[] = [];
        for (const key of ['server', 'token', 'bot-token', 'botmux', 'botmux-token', 'community', 'channel', 'auto-reply', 'concurrency', 'turn-timeout-ms']) {
          const value = flags[key];
          if (value === undefined) continue;
          connectionFlags[key] = value;
          args.push('--' + key);
          if (typeof value === 'string') args.push(value);
        }
        let running = await daemonRequest();
        if (!running) {
          await startDaemon(() => prepareBridgeStart(connectionFlags, args, true), true);
          running = await daemonRequest();
        }
        if (!running) throw new Error('The local bridge is no longer running.');
        if (!running.supportsToolHydration) {
          throw new Error('Restart the bridge with the updated bub CLI (bub stop && bub start) to apply the tool configuration.');
        }
        if (!running.supportsActivation) {
          throw new Error('Restart the bridge with the updated bub CLI (bub stop && bub start) to activate added agents.');
        }
        await activateOnDaemon(ids);
      },
    });
    return;
  }

  if ((cmd === 'bridge' && ['botmux', 'direct', 'pi'].includes(sub)) || cmd === '_bridge-daemon') {
    const botmuxEndpoint =
      getStringFlag(flags, 'botmux') || process.env.BOTMUX_ENDPOINT || 'http://127.0.0.1:7891';
    const botmuxToken = getStringFlag(flags, 'botmux-token') || process.env.BOTMUX_TOKEN;
    const botToken = getStringFlag(flags, 'bot-token');
    const botIds = getStringFlag(flags, 'bots')?.split(',').map((id) => id.trim());
    if (flags.bots !== undefined && (!botIds || botIds.some((id) => !id))) {
      throw new Error('--bots requires a comma-separated list of Botmux bot IDs');
    }
    const channelRef = getStringFlag(flags, 'channel');
    const community = getStringFlag(flags, 'community');
    const pollMsRaw = getStringFlag(flags, 'poll-ms');
    const pollMs = pollMsRaw ? Number(pollMsRaw) : undefined;

    const options = {
      stateDir: dirname(getConfigPath()),
      serverUrl,
      token,
      botToken,
      botmuxEndpoint,
      botmuxToken,
      botIds,
      channelRef,
      community,
      autoReply: flags['auto-reply'] !== undefined ? Boolean(flags['auto-reply']) : undefined,
      pollMs,
    };
    const timeout = flags['turn-timeout-ms'] === undefined ? undefined : Number(flags['turn-timeout-ms']);
    const concurrency = Number(flags.concurrency ?? 10);
    if (!Number.isSafeInteger(concurrency) || concurrency < 1 || (timeout !== undefined && (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2147483647)))
      throw new Error('Expected positive integer concurrency and turn timeout');
    const runtimeOptions = {
      ...options,
      turnTimeoutMs: timeout,
      includePi: Boolean(flags['include-pi']),
      includeDesktopBotmux: Boolean(flags['include-desktop-botmux']) || Boolean(loadCliConfig().desktopBotmuxAgents?.length),
    };
    if (cmd === '_bridge-daemon') {
      const mode = getStringFlag(flags, 'runtime') as RuntimeMode | undefined;
      if (!mode || !['botmux', 'hybrid', 'pi', 'direct'].includes(mode)) throw new Error('Missing or invalid daemon runtime');
      const selectedFlag = flags['selected-agents'];
      const selected = typeof selectedFlag === 'string'
        ? selectedFlag.split(',').filter(Boolean)
        : selectedFlag === true
          ? []
          : undefined;
      keepTelemetryOpen = true;
      return runDaemon(runtimeOptions, mode, concurrency, selected);
    }
    const selection = await selectRuntime({ ...flags, mode: sub }, botmuxEndpoint);
    const bridge = await startRuntime(runtimeOptions, selection.mode, concurrency, selection.selectedAgents);
    keepTelemetryOpen = true;

    const shutdown = () => {
      bridge.stop();
      void Promise.allSettled([waitForProcessGroups(), shutdownCliTelemetry()]).then(() => process.exit(0));
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }

  console.error(`Unknown command: ${positionals.join(' ')}`);
  printHelp();
  await shutdownCliTelemetry();
  process.exit(1);
}

let keepTelemetryOpen = false;

main()
  .then(async () => {
    if (!keepTelemetryOpen) {
      await shutdownCliTelemetry();
    }
  })
  .catch(async (err) => {
    const formatted = formatCliError(err);
    if (process.connected && process.send) process.send(formatted);
    console.error(formatted);
    await shutdownCliTelemetry();
    process.exit(1);
  });
