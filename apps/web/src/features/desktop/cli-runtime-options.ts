import { translate } from '../../shared/i18n';
import type {
  DelegateVisibility,
  ResponseStyle,
  WorkspaceMode,
} from '../../shared/desktop-bridge';

export interface CliRuntimeCapabilities {
  supportsModel: boolean;
  efforts: readonly string[];
  serviceTiers: readonly string[];
}

export type CliPermissionMode = 'workspace-write' | 'read-only' | 'full-access';

export interface CliRuntimeDraft {
  permission: CliPermissionMode;
  model: string;
  reasoningEffort: string;
  serviceTier: string;
  workspaceMode: WorkspaceMode;
  worktreeBase: string;
  responseStyle: ResponseStyle;
  delegateVisibility: DelegateVisibility;
}

export const SUPPORTED_DESKTOP_CLI_LABELS: Readonly<Record<string, string>> = {
  claude: 'Claude Code',
  codex: 'Codex CLI',
  'codex-app': 'Codex App',
  grok: 'Grok CLI',
  antigravity: 'Antigravity',
  opencode: 'OpenCode',
  opencode2: 'OpenCode 2',
  mimocode: 'MiMo Code',
  cursor: 'Cursor Agent',
  kimi: 'Kimi CLI',
  copilot: 'GitHub Copilot',
  pi: 'Pi Coding Agent',
  'oh-my-pi': 'Oh My Pi',
  'kiro-cli': 'Kiro CLI',
  hermes: 'Hermes Agent',
  minimax: 'MiniMax Code',
  dsh: 'DSH CLI',
};

const DEFAULT_CAPABILITIES: CliRuntimeCapabilities = {
  supportsModel: false,
  efforts: [],
  serviceTiers: [],
};

const CAPABILITIES: Record<string, CliRuntimeCapabilities> = {
  claude: {
    supportsModel: true,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    serviceTiers: [],
  },
  codex: {
    supportsModel: true,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    serviceTiers: ['default', 'priority', 'ultrafast'],
  },
  'codex-app': {
    supportsModel: true,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    serviceTiers: ['default', 'priority', 'ultrafast'],
  },
  grok: {
    supportsModel: true,
    efforts: ['low', 'medium', 'high', 'xhigh'],
    serviceTiers: [],
  },
  antigravity: {
    supportsModel: true,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    serviceTiers: [],
  },
  opencode: DEFAULT_CAPABILITIES,
  opencode2: DEFAULT_CAPABILITIES,
  mimocode: DEFAULT_CAPABILITIES,
  cursor: DEFAULT_CAPABILITIES,
  kimi: DEFAULT_CAPABILITIES,
  copilot: DEFAULT_CAPABILITIES,
  pi: DEFAULT_CAPABILITIES,
  'oh-my-pi': DEFAULT_CAPABILITIES,
  'kiro-cli': DEFAULT_CAPABILITIES,
  hermes: DEFAULT_CAPABILITIES,
  minimax: DEFAULT_CAPABILITIES,
  dsh: DEFAULT_CAPABILITIES,
};

export function getCliRuntimeCapabilities(cliId: string): CliRuntimeCapabilities {
  return CAPABILITIES[cliId] ?? DEFAULT_CAPABILITIES;
}

export function defaultRuntimeDraft(): CliRuntimeDraft {
  return {
    permission: 'workspace-write',
    model: '',
    reasoningEffort: '',
    serviceTier: '',
    workspaceMode: 'local',
    worktreeBase: '',
    responseStyle: 'balanced',
    delegateVisibility: 'progress-only',
  };
}

export function summarizeRuntimeDraft(cliId: string, draft: CliRuntimeDraft): string {
  const caps = getCliRuntimeCapabilities(cliId);
  const workspaceSummary =
    draft.workspaceMode === 'worktree'
      ? translate('desktop:runtime.workspaceModeShort.worktree', 'Worktree')
      : draft.workspaceMode === 'worktree-auto'
        ? translate('desktop:runtime.workspaceModeShort.worktreeAuto', 'Worktree Auto')
        : null;
  const responseStyleSummary =
    draft.responseStyle === 'concise'
      ? translate('desktop:runtime.responseStyleShort.concise', 'Concise')
      : draft.responseStyle === 'detailed'
        ? translate('desktop:runtime.responseStyleShort.detailed', 'Detailed')
        : null;
  const delegateVisibilitySummary =
    draft.delegateVisibility === 'thread'
      ? translate('desktop:runtime.delegateVisibilityShort.thread', 'Mirror in thread')
      : null;
  if (!caps.supportsModel && !caps.efforts.length && !caps.serviceTiers.length) {
    const base = translate(
      'desktop:runtime.summaryDefaultModel',
      'Use {cli} default model · {permission}',
      { cli: cliId.toUpperCase(), permission: draft.permission },
    );
    return [base, workspaceSummary, responseStyleSummary, delegateVisibilitySummary]
      .filter(Boolean)
      .join(' · ');
  }
  const parts: string[] = [];
  if (draft.model.trim()) parts.push(draft.model.trim());
  else parts.push(translate('desktop:runtime.followCliDefault', 'Follow CLI default'));
  if (draft.reasoningEffort) {
    parts.push(
      translate('desktop:runtime.summaryEffort', 'Effort: {effort}', {
        effort: draft.reasoningEffort,
      }),
    );
  }
  if (draft.serviceTier) {
    parts.push(
      translate('desktop:runtime.summaryTier', 'Tier: {tier}', {
        tier: draft.serviceTier,
      }),
    );
  }
  parts.push(draft.permission);
  if (workspaceSummary) {
    parts.push(workspaceSummary);
  }
  if (responseStyleSummary) {
    parts.push(responseStyleSummary);
  }
  if (delegateVisibilitySummary) {
    parts.push(delegateVisibilitySummary);
  }
  return parts.join(' · ');
}

export function onboardingStorageKey(serverUrl: string, userId: string): string {
  return `bubai:desktop_onboarding_done:${serverUrl.trim().replace(/\/+$/, '')}:${userId}`;
}

export function readDesktopOnboardingStatus(serverUrl: string, userId: string): 'pending' | 'legacy' | 'done' {
  if (typeof window !== 'undefined' && (window as { __BUBAI_SKIP_DESKTOP_ONBOARDING__?: boolean }).__BUBAI_SKIP_DESKTOP_ONBOARDING__) {
    return 'done';
  }
  try {
    const value = localStorage.getItem(onboardingStorageKey(serverUrl, userId));
    if (value === '2') return 'done';
    if (value === '1') return 'legacy';
  } catch {
    // Storage may be unavailable.
  }
  return 'pending';
}

export function markDesktopOnboardingDone(serverUrl: string, userId: string): void {
  try {
    localStorage.setItem(onboardingStorageKey(serverUrl, userId), '2');
  } catch {
    // ignore storage errors
  }
}

export function defaultBotNameForCli(cliId: string, displayName: string): string {
  const map: Record<string, string> = {
    claude: 'Local Claude',
    codex: 'Local Codex',
    'codex-app': 'Local Codex',
    grok: 'Local Grok',
    antigravity: 'Local AGY',
    opencode: 'Local OpenCode',
    opencode2: 'Local OpenCode 2',
    mimocode: 'Local MiMo',
    cursor: 'Local Cursor',
    kimi: 'Local Kimi',
    copilot: 'Local Copilot',
    pi: 'Local Pi',
    'oh-my-pi': 'Local Oh My Pi',
    'kiro-cli': 'Local Kiro',
    hermes: 'Local Hermes',
    minimax: 'Local MiniMax',
    dsh: 'Local DSH',
  };
  return map[cliId] ?? `Local ${SUPPORTED_DESKTOP_CLI_LABELS[cliId] ?? displayName}`;
}
