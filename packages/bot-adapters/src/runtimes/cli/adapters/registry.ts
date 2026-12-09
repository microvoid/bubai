import type { CliAdapter, CliId } from '../types.js';
import { antigravity, createAntigravityAdapter } from './antigravity.js';
import { claude } from './claude.js';
import { codexApp } from './codex-app.js';
import { codex } from './codex.js';
import { copilot } from './copilot.js';
import { cursor } from './cursor.js';
import { dsh } from './dsh.js';
import { createGrokAdapter } from './grok.js';
import { hermes } from './hermes.js';
import { kimi } from './kimi.js';
import { kiroCli } from './kiro-cli.js';
import { mimocode } from './mimocode.js';
import { minimax } from './minimax.js';
import { ohMyPi } from './oh-my-pi.js';
import { opencode } from './opencode.js';
import { opencode2 } from './opencode2.js';
import { pi } from './pi.js';

const STATIC_ADAPTERS: Readonly<Record<Exclude<CliId, 'grok' | 'antigravity'>, CliAdapter>> = {
  claude,
  codex,
  'codex-app': codexApp,
  opencode,
  opencode2,
  mimocode,
  cursor,
  kimi,
  copilot,
  pi,
  'oh-my-pi': ohMyPi,
  'kiro-cli': kiroCli,
  hermes,
  minimax,
  dsh,
};

const CLI_EXECUTABLES: Readonly<Record<CliId, string>> = {
  claude: 'claude',
  codex: 'codex',
  'codex-app': 'codex',
  grok: 'grok',
  antigravity: 'agy',
  opencode: 'opencode',
  opencode2: 'opencode2',
  mimocode: 'mimo',
  cursor: 'cursor-agent',
  kimi: 'kimi',
  copilot: 'copilot',
  pi: 'pi',
  'oh-my-pi': 'omp',
  'kiro-cli': 'kiro-cli',
  hermes: 'hermes',
  minimax: 'mcode',
  dsh: 'dsh',
};

const CLI_ALIASES: Readonly<Record<string, CliId>> = {
  'claude-code': 'claude',
  agy: 'antigravity',
  'cursor-agent': 'cursor',
  kiro: 'kiro-cli',
  omp: 'oh-my-pi',
  mimo: 'mimocode',
  mcode: 'minimax',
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
  if (cliId === 'antigravity') return createAntigravityAdapter();
  return STATIC_ADAPTERS[cliId];
}

export {
  antigravity,
  claude,
  codex,
  codexApp,
  copilot,
  createAntigravityAdapter,
  createGrokAdapter,
  cursor,
  dsh,
  hermes,
  kimi,
  kiroCli,
  mimocode,
  minimax,
  ohMyPi,
  opencode,
  opencode2,
  pi,
};
