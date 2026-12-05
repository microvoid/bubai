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
}

const CAPABILITIES: Record<string, CliRuntimeCapabilities> = {
  'codex-app': {
    supportsModel: true,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    serviceTiers: ['default', 'priority', 'ultrafast'],
  },
  codex: {
    supportsModel: true,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    serviceTiers: ['default', 'priority', 'ultrafast'],
  },
  claude: {
    supportsModel: true,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    serviceTiers: [],
  },
  antigravity: {
    supportsModel: true,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    serviceTiers: [],
  },
  grok: {
    supportsModel: true,
    efforts: ['low', 'medium', 'high', 'xhigh'],
    serviceTiers: [],
  },
};

export function getCliRuntimeCapabilities(cliId: string): CliRuntimeCapabilities {
  return CAPABILITIES[cliId] ?? { supportsModel: false, efforts: [], serviceTiers: [] };
}

export function defaultRuntimeDraft(): CliRuntimeDraft {
  return {
    permission: 'workspace-write',
    model: '',
    reasoningEffort: '',
    serviceTier: '',
  };
}

export function summarizeRuntimeDraft(cliId: string, draft: CliRuntimeDraft): string {
  const caps = getCliRuntimeCapabilities(cliId);
  if (!caps.supportsModel && !caps.efforts.length && !caps.serviceTiers.length) {
    return `使用 ${cliId.toUpperCase()} 默认模型 · ${draft.permission}`;
  }
  const parts: string[] = [];
  if (draft.model.trim()) parts.push(draft.model.trim());
  else parts.push('跟随 CLI 默认');
  if (draft.reasoningEffort) parts.push(`推理: ${draft.reasoningEffort}`);
  if (draft.serviceTier) parts.push(`档位: ${draft.serviceTier}`);
  parts.push(draft.permission);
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
    'codex-app': 'Local Codex',
    codex: 'Local Codex',
    antigravity: 'Local AGY',
    grok: 'Local Grok',
    cursor: 'Local Cursor',
    pi: 'Local Pi',
    opencode: 'Local OpenCode',
    kimi: 'Local Kimi',
    copilot: 'Local Copilot',
  };
  return map[cliId] ?? `Local ${displayName}`;
}
