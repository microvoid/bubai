export type DeliverableKind = 'preview' | 'pr' | 'ci' | 'doc';

export interface MessageDeliverable {
  kind: DeliverableKind;
  url: string;
  label: string;
  host: string;
}

const MAX_DELIVERABLES = 4;

const PRIVATE_PREVIEW_HOST_RE =
  /^(?:localhost|127(?:\.\d{1,3}){3}|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})$/i;

const KNOWN_PREVIEW_HOST_RE =
  /(?:^|\.)(?:bubai\.app|workers\.dev|pages\.dev|vercel\.app|netlify\.app|aiforce\.cloud|onrender\.com|fly\.dev)$/i;

const STATIC_PREVIEW_HOST_RE = /(?:^|\.)static\.bubai\.app$/i;
const STATIC_OPEN_PATH_RE = /^\/api\/static\/(?:open|upload|bundle)\/[^\s]+/i;
const STATIC_GATEWAY_PATH_RE = /^\/(?:s|u|b|__static\/(?:s|u|b))\/[^\s]+/i;
const STATIC_DOC_EXT_RE = /\.(?:md|markdown|mdx|txt|pdf|csv|tsv|docx?|xlsx?|pptx?)$/i;
const STATIC_SUBASSET_EXT_RE = /\.(?:css|js|mjs|cjs|map|woff2?|ttf|eot|ico)$/i;

const FEISHU_DOC_HOST_RE =
  /(?:^|\.)(?:feishu\.cn|larkoffice\.com|larksuite\.com|bytedance\.larkoffice\.com)$/i;

const FEISHU_DOC_PATH_RE = /^\/(?:docx|docs|wiki|base|sheets|slides|minutes|file)\/[A-Za-z0-9_-]+/i;

const PREVIEW_HINT_RE = /\b(?:preview|live|demo|staging|deploy|healthz?)\b|预览|线上|体验|演示/i;

const MARKDOWN_LINK_RE = /\[([^\]\n]{1,80})\]\(([^)\s]+)\)/g;
const BARE_URL_RE = /\bhttps?:\/\/[^\s<>"'`\])]+/gi;
const BARE_STATIC_PATH_RE = /(?:^|[\s(])(\/api\/static\/(?:open|upload|bundle)\/[^\s<>"'`\])]+)/g;

interface ParsedSafeCandidate {
  href: string;
  host: string;
  hostname: string;
  pathname: string;
  relative: boolean;
}

function trimTrailingPunctuation(raw: string): string {
  let url = raw.trim();
  while (url.length > 0) {
    const last = url[url.length - 1]!;
    if (/[.,;:!?。，；！？》】」』]/.test(last)) {
      url = url.slice(0, -1);
      continue;
    }
    if (last === ')') {
      const opens = (url.match(/\(/g) ?? []).length;
      const closes = (url.match(/\)/g) ?? []).length;
      if (closes > opens) {
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return url;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function parseSafeUrl(raw: string): ParsedSafeCandidate | null {
  const cleaned = trimTrailingPunctuation(raw);
  if (!cleaned || hasControlChars(cleaned)) return null;
  if (
    cleaned.startsWith('/api/static/open/') ||
    cleaned.startsWith('/api/static/upload/') ||
    cleaned.startsWith('/api/static/bundle/')
  ) {
    if (cleaned.includes('..') || cleaned.includes('\\') || cleaned.startsWith('//')) {
      return null;
    }
    const pathname = cleaned.split(/[?#]/)[0] || cleaned;
    return {
      href: cleaned,
      host: 'static',
      hostname: 'static',
      pathname,
      relative: true,
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.protocol === 'http:' && !PRIVATE_PREVIEW_HOST_RE.test(parsed.hostname)) {
    return null;
  }
  if (/^\/api\/uploads\//i.test(parsed.pathname)) return null;
  return {
    href: parsed.href,
    host: parsed.host,
    hostname: parsed.hostname,
    pathname: parsed.pathname,
    relative: false,
  };
}

function truncateLabel(text: string, maxLen = 24): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

function deriveStaticPathLabel(pathname: string, fallbackHost: string): string {
  const segments = pathname
    .split('/')
    .filter(Boolean)
    .map((seg) => {
      try {
        return decodeURIComponent(seg);
      } catch {
        return seg;
      }
    });
  let candidate = segments[segments.length - 1] ?? '';
  if (candidate.toLowerCase() === 'index.html' && segments.length >= 2) {
    const parent = segments[segments.length - 2]!;
    if (parent !== 'out' && parent !== 'workspace' && parent !== 'open' && parent !== 's' && parent !== 'b' && parent !== 'bundle') {
      candidate = parent;
    }
  }
  if (candidate && candidate.length <= 24) return truncateLabel(candidate, 24);
  if (candidate) return truncateLabel(candidate, 24);
  return truncateLabel(fallbackHost, 24);
}

function classifyDeliverable(
  parsed: ParsedSafeCandidate,
  linkText?: string,
): Omit<MessageDeliverable, 'url'> | null {
  const host = parsed.host;
  const pathname = parsed.pathname;

  // 0. BubAI Static Serve preview / doc endpoints
  const isStaticOpenPath = STATIC_OPEN_PATH_RE.test(pathname);
  const isStaticHost = !parsed.relative && STATIC_PREVIEW_HOST_RE.test(parsed.hostname);
  const isPrivateStaticGateway =
    !parsed.relative &&
    PRIVATE_PREVIEW_HOST_RE.test(parsed.hostname) &&
    STATIC_GATEWAY_PATH_RE.test(pathname);

  if (isStaticOpenPath || isStaticHost || isPrivateStaticGateway) {
    if (STATIC_SUBASSET_EXT_RE.test(pathname)) {
      return null;
    }
    const kind: DeliverableKind = STATIC_DOC_EXT_RE.test(pathname) ? 'doc' : 'preview';
    const cleanLinkText = linkText?.trim();
    const label =
      cleanLinkText && !/^https?:\/\//i.test(cleanLinkText) && !cleanLinkText.startsWith('/')
        ? truncateLabel(cleanLinkText, 24)
        : deriveStaticPathLabel(pathname, host);
    return { kind, host, label };
  }

  if (parsed.relative) {
    return null;
  }

  // 1. PR / MR links
  const prMatch = /\/(?:pull|pulls|merge_requests|reviews)\/(\d+)\b/i.exec(pathname);
  if (prMatch?.[1]) {
    const isMr = pathname.toLowerCase().includes('merge_requests');
    return { kind: 'pr', host, label: isMr ? `MR #${prMatch[1]}` : `#${prMatch[1]}` };
  }

  // 2. CI / Workflow runs
  const ciMatch = /\/(?:actions\/runs|pipelines)\/(\d+)\b/i.exec(pathname);
  if (ciMatch?.[1]) {
    const runId = ciMatch[1];
    const shortId = runId.length > 7 ? `…${runId.slice(-6)}` : runId;
    return { kind: 'ci', host, label: `#${shortId}` };
  }

  // 3. Feishu / Lark docs
  if (FEISHU_DOC_HOST_RE.test(parsed.hostname) && FEISHU_DOC_PATH_RE.test(pathname)) {
    const cleanedTitle =
      linkText && !/^https?:\/\//i.test(linkText.trim()) ? truncateLabel(linkText, 24) : '';
    return { kind: 'doc', host, label: cleanedTitle || parsed.hostname };
  }

  // 4. Preview / Live endpoints
  const isPrivatePreview = PRIVATE_PREVIEW_HOST_RE.test(parsed.hostname);
  const isKnownPreview = KNOWN_PREVIEW_HOST_RE.test(parsed.hostname);
  const hasPreviewHint = Boolean(linkText && PREVIEW_HINT_RE.test(linkText));

  if (isPrivatePreview || isKnownPreview || hasPreviewHint) {
    if (/\.(?:png|jpe?g|gif|webp|svg|css|js|map|json|zip|tar|gz)$/i.test(pathname)) {
      return null;
    }
    const label =
      linkText && !/^https?:\/\//i.test(linkText.trim()) && linkText.trim().length <= 22
        ? truncateLabel(linkText, 22)
        : truncateLabel(host, 24);
    return { kind: 'preview', host, label };
  }

  return null;
}

export function extractMessageDeliverables(content: string): MessageDeliverable[] {
  if (!content || (!content.includes('://') && !content.includes('/api/static/'))) return [];

  // Strip fenced code blocks and inline code spans so shell commands / diagnostic URLs
  // such as `https://bubai.app/healthz` aren't misread as clickable deliverable chips.
  const proseOnly = content
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]+`/g, ' ');
  const candidates: Array<{ rawUrl: string; linkText?: string }> = [];

  for (const match of proseOnly.matchAll(MARKDOWN_LINK_RE)) {
    if (match[2]) {
      candidates.push({ rawUrl: match[2], linkText: match[1] });
    }
  }
  for (const match of proseOnly.matchAll(BARE_URL_RE)) {
    if (match[0]) {
      candidates.push({ rawUrl: match[0] });
    }
  }
  for (const match of proseOnly.matchAll(BARE_STATIC_PATH_RE)) {
    if (match[1]) {
      candidates.push({ rawUrl: match[1] });
    }
  }

  const seen = new Set<string>();
  const out: MessageDeliverable[] = [];

  for (const candidate of candidates) {
    if (out.length >= MAX_DELIVERABLES) break;
    const parsed = parseSafeUrl(candidate.rawUrl);
    if (!parsed) continue;
    const normalized = parsed.href.replace(/\/$/, '');
    if (seen.has(normalized)) continue;
    const classified = classifyDeliverable(parsed, candidate.linkText);
    if (!classified) continue;
    seen.add(normalized);
    out.push({
      ...classified,
      url: parsed.href,
    });
  }

  return out;
}
