import { supportedCliIds, type CliId } from './types.js';

export type BrowserCapabilityMode = 'off' | 'ask' | 'auto-origin';

export type WorkspaceMode = 'local' | 'worktree' | 'worktree-auto';
export const WORKSPACE_MODES = ['local', 'worktree', 'worktree-auto'] as const satisfies readonly WorkspaceMode[];

export type ResponseStyle = 'concise' | 'balanced' | 'detailed';
export const RESPONSE_STYLES = ['concise', 'balanced', 'detailed'] as const satisfies readonly ResponseStyle[];

export type DelegateVisibility = 'progress-only' | 'thread';
export const DELEGATE_VISIBILITIES = ['progress-only', 'thread'] as const satisfies readonly DelegateVisibility[];

export function isValidWorktreeBaseRef(ref: string): boolean {
  if (typeof ref !== 'string') return false;
  const trimmed = ref.trim();
  if (!trimmed || trimmed.length > 128) return false;
  if (trimmed.startsWith('-') || trimmed.startsWith('/')) return false;
  if (trimmed.endsWith('/') || trimmed.endsWith('.lock') || trimmed.endsWith('.')) return false;
  if (trimmed === '@' || trimmed.includes('..') || trimmed.includes('@{') || trimmed.includes('//')) return false;
  if (/[\s\u0000-\u001f\u007f~^:?*[\\]/.test(trimmed)) return false;
  return true;
}

export interface DirectCapabilities {
  browser?: BrowserCapabilityMode;
}

export interface DirectFallbackRuntime {
  cliId: CliId;
  model?: string;
  reasoningEffort?: string;
  serviceTier?: string;
  executable?: string;
}

export interface DirectRuntimeOptions {
  model?: string;
  reasoningEffort?: string;
  serviceTier?: string;
  workspaceMode?: WorkspaceMode;
  worktreeBase?: string;
  responseStyle?: ResponseStyle;
  delegateVisibility?: DelegateVisibility;
  env?: Record<string, string>;
  capabilities?: DirectCapabilities;
  fallbackRuntime?: DirectFallbackRuntime;
}

// Locale and timezone changes do not select executables, hooks, providers or credentials.
const envKeys = new Set([
  'LANG',
  'TZ',
  'LC_ALL',
  'LC_CTYPE',
  'LC_COLLATE',
  'LC_MESSAGES',
  'LC_MONETARY',
  'LC_NUMERIC',
  'LC_TIME',
  'LC_PAPER',
  'LC_NAME',
  'LC_ADDRESS',
  'LC_TELEPHONE',
  'LC_MEASUREMENT',
  'LC_IDENTIFICATION',
]);

export function isDirectEnvKey(key: string): boolean {
  return envKeys.has(key);
}

// Private records can supply provider URLs, credentials and application variables.
// Keep the runtime bootstrap, child process loader, shell and bridge controls host-owned.
export function isDirectLocalEnvKey(key: string): boolean {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return false;
  const upper = key.toUpperCase();
  if (/^(?:CODEX|GROK|CLAUDE(?:_CODE)?)_(?:API_KEY|AUTH_TOKEN|OAUTH_TOKEN|BASE_URL)$/.test(upper))
    return true;
  const reserved =
    /^(BUBAI|BUB|BUZZ|BOTMUX|CODEX|GROK|CLAUDE|NODE|BUN|DYLD|LD|XDG|GIT|SSH|SSL|CURL|NPM|PYTHON|RUBY|PERL|BASH|ZDOTDIR|ZSH|ELECTRON)(?:_|$)/;
  const processControl =
    /^(PATH|PATHEXT|HOME|SHELL|PWD|OLDPWD|USERPROFILE|COMSPEC|SYSTEMROOT|IFS|ENV|FPATH|CDPATH|SHLVL|SHELLOPTS|BASHOPTS|PS4|PROMPT_COMMAND|TMP|TEMP|TMPDIR|SSL_CERT_FILE|SSL_CERT_DIR|GCONV_PATH|LOCPATH|TZDIR|PERL5OPT|PERL5LIB|PYTHONPATH|PYTHONHOME|PYTHONSTARTUP|RUBYOPT|RUBYLIB|__PROTO__|CONSTRUCTOR|PROTOTYPE)$/;
  return !reserved.test(upper) && !processControl.test(upper);
}

const efforts: Partial<Record<CliId, readonly string[]>> = {
  codex: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  'codex-app': ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  antigravity: ['low', 'medium', 'high', 'xhigh', 'max'],
  grok: ['low', 'medium', 'high', 'xhigh'],
};

export function directRuntimeValues(
  cli: CliId,
  field: 'reasoningEffort' | 'serviceTier',
): readonly string[] {
  if (field === 'reasoningEffort') return efforts[cli] ?? [];
  return cli === 'codex' || cli === 'codex-app' ? ['default', 'priority', 'ultrafast'] : [];
}

export function validateDirectRuntime(cli: CliId, runtime?: DirectRuntimeOptions): void {
  if (runtime === undefined) return;
  if (!runtime || typeof runtime !== 'object' || Array.isArray(runtime))
    throw new Error('Expected runtime settings');
  if (
    Object.keys(runtime).some(
      (key) =>
        ![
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
        ].includes(key),
    )
  )
    throw new Error('Unknown Direct runtime setting');
  if (
    runtime.workspaceMode !== undefined &&
    (typeof runtime.workspaceMode !== 'string' ||
      !WORKSPACE_MODES.includes(runtime.workspaceMode as WorkspaceMode))
  ) {
    throw new Error(`Expected runtime.workspaceMode: ${WORKSPACE_MODES.join(', ')}`);
  }
  if (
    runtime.worktreeBase !== undefined &&
    (typeof runtime.worktreeBase !== 'string' || !isValidWorktreeBaseRef(runtime.worktreeBase))
  ) {
    throw new Error('Invalid Direct runtime.worktreeBase');
  }
  if (
    runtime.responseStyle !== undefined &&
    (typeof runtime.responseStyle !== 'string' ||
      !RESPONSE_STYLES.includes(runtime.responseStyle as ResponseStyle))
  ) {
    throw new Error(`Expected runtime.responseStyle: ${RESPONSE_STYLES.join(', ')}`);
  }
  if (
    runtime.delegateVisibility !== undefined &&
    (typeof runtime.delegateVisibility !== 'string' ||
      !DELEGATE_VISIBILITIES.includes(runtime.delegateVisibility as DelegateVisibility))
  ) {
    throw new Error(`Expected runtime.delegateVisibility: ${DELEGATE_VISIBILITIES.join(', ')}`);
  }
  if (
    runtime.model !== undefined &&
    (typeof runtime.model !== 'string' ||
      !runtime.model.trim() ||
      /^-|[\u0000-\u001f\u007f]/.test(runtime.model))
  )
    throw new Error('Invalid Direct runtime.model');
  if (runtime.model !== undefined && !efforts[cli]) throw new Error(`Direct ${cli} does not support model overrides`);
  const choices = directRuntimeValues(cli, 'reasoningEffort');
  if (runtime.reasoningEffort !== undefined && !choices.includes(runtime.reasoningEffort))
    throw new Error(`Expected ${cli} reasoning effort: ${choices.join(', ')}`);
  if (runtime.serviceTier !== undefined) {
    if (cli !== 'codex' && cli !== 'codex-app') throw new Error(`Direct ${cli} does not support serviceTier`);
    if (!directRuntimeValues(cli, 'serviceTier').includes(runtime.serviceTier))
      throw new Error('Expected Codex service tier: default, priority, ultrafast');
  }
  if (runtime.env !== undefined) {
    if (!runtime.env || typeof runtime.env !== 'object' || Array.isArray(runtime.env))
      throw new Error('Expected runtime.env object');
    for (const [key, value] of Object.entries(runtime.env)) {
      if (!isDirectLocalEnvKey(key) || typeof value !== 'string' || value.includes('\0'))
        throw new Error('Invalid or reserved local Direct runtime.env setting');
    }
  }
  if (runtime.capabilities !== undefined) {
    if (
      !runtime.capabilities ||
      typeof runtime.capabilities !== 'object' ||
      Array.isArray(runtime.capabilities)
    ) {
      throw new Error('Expected runtime.capabilities object');
    }
    if (Object.keys(runtime.capabilities).some((key) => key !== 'browser')) {
      throw new Error('Unknown Direct runtime.capabilities setting');
    }
    if (
      runtime.capabilities.browser !== undefined &&
      !['off', 'ask', 'auto-origin'].includes(runtime.capabilities.browser)
    ) {
      throw new Error('Expected runtime.capabilities.browser: off, ask, auto-origin');
    }
  }
  if (runtime.fallbackRuntime !== undefined) {
    const fb = runtime.fallbackRuntime;
    if (!fb || typeof fb !== 'object' || Array.isArray(fb)) {
      throw new Error('Expected runtime.fallbackRuntime object');
    }
    if (
      Object.keys(fb).some(
        (key) => !['cliId', 'model', 'reasoningEffort', 'serviceTier', 'executable'].includes(key),
      )
    ) {
      throw new Error('Unknown Direct runtime.fallbackRuntime setting');
    }
    if (typeof fb.cliId !== 'string' || !supportedCliIds.includes(fb.cliId as CliId)) {
      throw new Error(`Invalid Direct runtime.fallbackRuntime.cliId: expected ${supportedCliIds.join(', ')}`);
    }
    if (
      fb.cliId === cli &&
      (fb.model ?? undefined) === (runtime.model ?? undefined)
    ) {
      throw new Error('Direct runtime.fallbackRuntime must use a different cliId or model than the primary runtime');
    }
    if (
      fb.executable !== undefined &&
      (typeof fb.executable !== 'string' || !fb.executable.trim() || /[\u0000-\u001f\u007f]/.test(fb.executable))
    ) {
      throw new Error('Invalid Direct runtime.fallbackRuntime.executable');
    }
    validateDirectRuntime(fb.cliId, {
      ...(fb.model !== undefined ? { model: fb.model } : {}),
      ...(fb.reasoningEffort !== undefined ? { reasoningEffort: fb.reasoningEffort } : {}),
      ...(fb.serviceTier !== undefined ? { serviceTier: fb.serviceTier } : {}),
    });
  }
}
