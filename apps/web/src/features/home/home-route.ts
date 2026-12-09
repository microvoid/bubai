export const WORKSPACE_ENTRY_PATH = '/app';
export const BUBAI_DOCS_ORIGIN = 'https://docs.bubai.app';
export const BUBAI_OFFICIAL_ORIGIN = 'https://bubai.app';

export type DesktopPlatform = 'macos' | 'windows' | 'linux' | 'unknown';

export type CliPromptTargetId =
  | 'auto'
  | 'claude'
  | 'codex-app'
  | 'antigravity'
  | 'cursor'
  | 'opencode';

export type CliPromptPermissionMode = 'workspace-write' | 'read-only' | 'full-access';

export interface CliPromptTargetSpec {
  id: CliPromptTargetId;
  cliId: string | null;
  binary: string | null;
  defaultLabel: string;
}

const DEFAULT_CLI_PROMPT_TARGET: CliPromptTargetSpec = {
  id: 'auto',
  cliId: null,
  binary: null,
  defaultLabel: 'Auto-detect',
};

export const CLI_PROMPT_TARGETS: readonly CliPromptTargetSpec[] = [
  DEFAULT_CLI_PROMPT_TARGET,
  { id: 'claude', cliId: 'claude', binary: 'claude', defaultLabel: 'Claude Code' },
  { id: 'codex-app', cliId: 'codex-app', binary: 'codex', defaultLabel: 'Codex' },
  { id: 'antigravity', cliId: 'antigravity', binary: 'agy', defaultLabel: 'Antigravity' },
  { id: 'cursor', cliId: 'cursor', binary: 'cursor-agent', defaultLabel: 'Cursor Agent' },
  { id: 'opencode', cliId: 'opencode', binary: 'opencode', defaultLabel: 'OpenCode' },
] as const;

const DEFAULT_CLI_PROMPT_PERMISSION: CliPromptPermissionMode = 'workspace-write';

export const CLI_PROMPT_PERMISSIONS: readonly CliPromptPermissionMode[] = [
  'workspace-write',
  'read-only',
  'full-access',
] as const;

export interface CliSetupPromptPlan {
  target: CliPromptTargetSpec;
  permission: CliPromptPermissionMode;
  serverUrl: string;
  isCustomServer: boolean;
  workspaceUrl: string;
  docsLlmsUrl: string;
  installCmd: string;
  setupCmd: string;
  statusCmd: string;
}

function isChineseDocsLocale(locale?: string | null): boolean {
  const normalized = locale?.trim().toLowerCase() ?? '';
  return normalized === 'zh' || normalized.startsWith('zh-') || normalized.startsWith('zh_');
}

export function getBubaiDocsUrl(locale?: string | null, slug?: string | null): string {
  const baseUrl = isChineseDocsLocale(locale)
    ? `${BUBAI_DOCS_ORIGIN}/zh/`
    : `${BUBAI_DOCS_ORIGIN}/`;
  const normalizedSlug = (slug ?? '').trim().replace(/^\/+|\/+$/g, '');
  if (!normalizedSlug) {
    return baseUrl;
  }
  return `${baseUrl}${normalizedSlug}/`;
}

export function getBubaiDocsLlmsUrl(locale?: string | null): string {
  return isChineseDocsLocale(locale)
    ? `${BUBAI_DOCS_ORIGIN}/zh/llms.txt`
    : `${BUBAI_DOCS_ORIGIN}/llms.txt`;
}

export function detectDesktopPlatform(
  userAgent?: string | null,
  platform?: string | null,
): DesktopPlatform {
  const ua = (userAgent ?? '').trim().toLowerCase();
  const plat = (platform ?? '').trim().toLowerCase();
  if (!ua && !plat) return 'unknown';

  // Exclude mobile and tablet devices before desktop OS matching
  // (iOS UAs contain "like Mac OS X" and Android UAs contain "Linux").
  if (
    /\b(iphone|ipad|ipod|android|ios|windows phone|iemobile|blackberry|bb10|webos|opera mini|mobile)\b/.test(ua) ||
    /\b(iphone|ipad|ipod|android|ios)\b/.test(plat)
  ) {
    return 'unknown';
  }

  if (
    /\b(macintosh|mac os x|macos|macintel|macarm64|macppc|mac68k|darwin)\b/.test(plat) ||
    /\b(macintosh|mac os x|macos)\b/.test(ua)
  ) {
    return 'macos';
  }
  if (
    /\b(win32|win64|windows|wow64|winnt)\b/.test(plat) ||
    /\b(windows|win32|win64|wow64)\b/.test(ua)
  ) {
    return 'windows';
  }
  if (/\blinux\b/.test(plat) || /\blinux\b/.test(ua)) {
    return 'linux';
  }
  return 'unknown';
}

export function resolveBubaiServerOrigin(origin?: string | null): {
  serverUrl: string;
  isCustomServer: boolean;
} {
  const raw = origin?.trim();
  if (!raw) {
    return { serverUrl: BUBAI_OFFICIAL_ORIGIN, isCustomServer: false };
  }
  try {
    const parsed = new URL(raw);
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      !parsed.hostname
    ) {
      return { serverUrl: BUBAI_OFFICIAL_ORIGIN, isCustomServer: false };
    }
    const normalizedOrigin = parsed.origin;
    if (normalizedOrigin === BUBAI_OFFICIAL_ORIGIN) {
      return { serverUrl: BUBAI_OFFICIAL_ORIGIN, isCustomServer: false };
    }
    return { serverUrl: normalizedOrigin, isCustomServer: true };
  } catch {
    return { serverUrl: BUBAI_OFFICIAL_ORIGIN, isCustomServer: false };
  }
}

export function buildCliInstallCommand(origin?: string | null): string {
  const { serverUrl, isCustomServer } = resolveBubaiServerOrigin(origin);
  if (!isCustomServer) {
    return `curl -fsSL ${serverUrl}/install.sh | bash`;
  }
  return `curl -fsSL ${serverUrl}/install.sh | bash -s -- --server ${serverUrl}`;
}

export function buildCliSetupPromptPlan(options?: {
  origin?: string | null;
  locale?: string | null;
  target?: CliPromptTargetId;
  permission?: CliPromptPermissionMode;
}): CliSetupPromptPlan {
  const { serverUrl, isCustomServer } = resolveBubaiServerOrigin(options?.origin);
  const target =
    (options?.target
      ? CLI_PROMPT_TARGETS.find((item) => item.id === options.target)
      : undefined) ?? DEFAULT_CLI_PROMPT_TARGET;
  const permission =
    (options?.permission
      ? CLI_PROMPT_PERMISSIONS.find((item) => item === options.permission)
      : undefined) ?? DEFAULT_CLI_PROMPT_PERMISSION;

  const flags: string[] = [];
  if (isCustomServer) {
    flags.push('--server', serverUrl);
  }
  if (target.cliId) {
    flags.push('--cli', target.cliId);
  }
  flags.push('--cwd', '"$PWD"', '--permission', permission, '--yes');

  const flagsStr = flags.join(' ');
  const installCmd = `curl -fsSL ${serverUrl}/install.sh | bash -s -- ${flagsStr}`;
  const setupCmd = `bub setup ${flagsStr}`;
  const statusCmd = isCustomServer ? `bub status --server ${serverUrl}` : 'bub status';
  const workspaceUrl = `${serverUrl}${WORKSPACE_ENTRY_PATH}`;
  const docsLlmsUrl = getBubaiDocsLlmsUrl(options?.locale);

  return {
    target,
    permission,
    serverUrl,
    isCustomServer,
    workspaceUrl,
    docsLlmsUrl,
    installCmd,
    setupCmd,
    statusCmd,
  };
}

export function normalizeHomePathname(pathname: string): string {
  const cleaned = (pathname || '/').replace(/\/+$/, '');
  return cleaned || '/';
}

export function isHomePathname(pathname: string): boolean {
  return normalizeHomePathname(pathname) === '/';
}

export function isLoginPathname(pathname: string): boolean {
  return normalizeHomePathname(pathname) === '/login';
}

export function isHomeEnabledByEnv(raw?: string | null): boolean {
  return raw?.trim().toLowerCase() !== 'false';
}

export interface ShouldRenderHomePageOptions {
  isDesktop: boolean;
  pathname: string;
  deviceRouteActive: boolean;
  inviteId: string | null;
  signingOut: boolean;
  buildHomeEnabled: boolean;
  instanceHomeEnabled?: boolean | null;
}

export function shouldRenderHomePage(options: ShouldRenderHomePageOptions): boolean {
  if (!options.buildHomeEnabled) return false;
  if (options.instanceHomeEnabled !== true) return false;
  return (
    !options.isDesktop &&
    isHomePathname(options.pathname) &&
    !options.deviceRouteActive &&
    !options.inviteId &&
    !options.signingOut
  );
}
