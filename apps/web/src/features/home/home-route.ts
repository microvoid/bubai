export const WORKSPACE_ENTRY_PATH = '/app';
export const BUBAI_DOCS_ORIGIN = 'https://docs.bubai.app';
export const BUBAI_OFFICIAL_ORIGIN = 'https://bubai.app';

export type DesktopPlatform = 'macos' | 'windows' | 'linux' | 'unknown';

export function getBubaiDocsUrl(locale?: string | null, slug?: string | null): string {
  const normalized = locale?.trim().toLowerCase() ?? '';
  const baseUrl =
    normalized === 'zh' || normalized.startsWith('zh-') || normalized.startsWith('zh_')
      ? `${BUBAI_DOCS_ORIGIN}/zh/`
      : `${BUBAI_DOCS_ORIGIN}/`;
  const normalizedSlug = (slug ?? '').trim().replace(/^\/+|\/+$/g, '');
  if (!normalizedSlug) {
    return baseUrl;
  }
  return `${baseUrl}${normalizedSlug}/`;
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

export function buildCliInstallCommand(origin?: string | null): string {
  const raw = origin?.trim();
  if (!raw) {
    return `curl -fsSL ${BUBAI_OFFICIAL_ORIGIN}/install.sh | bash`;
  }
  try {
    const parsed = new URL(raw);
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      !parsed.hostname
    ) {
      return `curl -fsSL ${BUBAI_OFFICIAL_ORIGIN}/install.sh | bash`;
    }
    const normalizedOrigin = parsed.origin;
    if (normalizedOrigin === BUBAI_OFFICIAL_ORIGIN) {
      return `curl -fsSL ${BUBAI_OFFICIAL_ORIGIN}/install.sh | bash`;
    }
    return `curl -fsSL ${normalizedOrigin}/install.sh | bash -s -- --server ${normalizedOrigin}`;
  } catch {
    return `curl -fsSL ${BUBAI_OFFICIAL_ORIGIN}/install.sh | bash`;
  }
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
