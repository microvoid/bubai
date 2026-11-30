import type { CliAdapter, CliId } from '../types.js';
import { antigravity } from './antigravity.js';
import { claude } from './claude.js';
import { codex } from './codex.js';
import { copilot } from './copilot.js';
import { cursor } from './cursor.js';
import { createGrokAdapter } from './grok.js';
import { kimi } from './kimi.js';
import { kiroCli } from './kiro-cli.js';
import { opencode } from './opencode.js';
import { pi } from './pi.js';

const STATIC_ADAPTERS: Readonly<Record<Exclude<CliId, 'grok'>, CliAdapter>> = {
  claude,
  codex,
  antigravity,
  opencode,
  cursor,
  kimi,
  copilot,
  pi,
  'kiro-cli': kiroCli,
};

const CLI_EXECUTABLES: Readonly<Record<CliId, string>> = {
  claude: 'claude',
  codex: 'codex',
  grok: 'grok',
  antigravity: 'agy',
  opencode: 'opencode',
  cursor: 'cursor-agent',
  kimi: 'kimi',
  copilot: 'copilot',
  pi: 'pi',
  'kiro-cli': 'kiro-cli',
};

const CLI_ALIASES: Readonly<Record<string, CliId>> = {
  'claude-code': 'claude',
  agy: 'antigravity',
  'cursor-agent': 'cursor',
  kiro: 'kiro-cli',
};

export function resolveCliId(raw: string): CliId | undefined {
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized in CLI_EXECUTABLES) return normalized as CliId;
  return CLI_ALIASES[normalized];
}

export function cliExecutable(cliId: CliId): string {
  return CLI_EXECUTABLES[cliId];
}

export function createCliAdapter(cliId: CliId): CliAdapter {
  if (cliId === 'grok') return createGrokAdapter();
  return STATIC_ADAPTERS[cliId];
}

export {
  antigravity,
  claude,
  codex,
  copilot,
  createGrokAdapter,
  cursor,
  kimi,
  kiroCli,
  opencode,
  pi,
};
