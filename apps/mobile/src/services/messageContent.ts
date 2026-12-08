import { getActiveLocale, mobileI18n } from '@/i18n';
import type { Channel, ChatMessage, MessageAttachment, Participant } from '@bubai/chat-client';

export interface MessageSegment {
  kind: 'markdown' | 'image';
  text: string;
  alt?: string;
  url?: string;
  attachmentId?: string;
}

const LRU_MAX_ENTRIES = 300;

class LruCache<K, V> {
  private readonly map = new Map<K, V>();
  constructor(private readonly maxEntries: number) {}

  get(key: K): V | undefined {
    const value = this.map.get(key);
    if (value === undefined) return undefined;
    // Refresh recency
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  set(key: K, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
    this.map.set(key, value);
  }
}

const segmentsCache = new LruCache<string, MessageSegment[]>(LRU_MAX_ENTRIES);
const inlineTokensCache = new LruCache<string, string>(LRU_MAX_ENTRIES);

const arrayIds = new WeakMap<object, number>();
let nextArrayId = 1;
function getRefId(obj: object): number {
  let id = arrayIds.get(obj);
  if (id === undefined) {
    id = nextArrayId++;
    arrayIds.set(obj, id);
  }
  return id;
}

const PLAIN_TEXT_FORBIDDEN_CHARS_RE = /[`*_#[\]<>|~@\\]/;
const PLAIN_TEXT_BLOCK_PREFIX_RE =
  /^(?:[ \t]*(?:[-+]\s|\d+[.)]\s|[-=]{2,}[ \t]*$|(?:-[ \t]*){3,}$)| {4}|\t)/m;
const PLAIN_TEXT_LINK_OR_DOMAIN_RE =
  /(?:(?:https?|file|ftp):\/\/|mailto:|\bwww\.|[a-z0-9-]\.[a-z]{2,12}(?=$|[/?#:\s)\]}"'.,!?;:，。！？：；、]))/i;

/**
 * Strictly determines whether a message body is pure plain text that can bypass
 * Markdown parsing (`react-native-markdown-display` / `markdown-it`) without
 * losing any Markdown formatting, links, mentions, or channel references.
 * Multi-line plain text with newlines is allowed.
 */
export function isPlainTextMessage(content: string): boolean {
  if (!content) return true;
  if (PLAIN_TEXT_FORBIDDEN_CHARS_RE.test(content)) return false;
  if (PLAIN_TEXT_BLOCK_PREFIX_RE.test(content)) return false;
  if (PLAIN_TEXT_LINK_OR_DOMAIN_RE.test(content)) return false;
  return true;
}

const STANDALONE_IMAGE_RE =
  /^!\[((?:\\.|[^\]\\])*)\]\((?:<([^>\n]+)>|([^\s)]+))(?:\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'))?\s*\)$/;
const REMOTE_OR_UPLOAD_IMAGE_RE = /^(?:https?:\/\/|\/api\/uploads\/)/i;

function extractImageBasename(rawTarget: string): string {
  let target = rawTarget.trim();
  if (/^file:\/\//i.test(target)) {
    target = target.replace(/^file:\/\/(?:localhost)?/i, '');
  }
  const qIdx = target.search(/[?#]/);
  if (qIdx >= 0) target = target.slice(0, qIdx);
  try {
    target = decodeURIComponent(target);
  } catch {
    // Keep raw target when percent-encoding is malformed
  }
  target = target.replace(/\\/g, '/').replace(/\/+$/, '');
  const slash = target.lastIndexOf('/');
  return slash >= 0 ? target.slice(slash + 1) : target;
}

/**
 * Splits standalone top-level Markdown images out of text bubbles without
 * breaking fenced code blocks, lists, or blockquotes (aligned with Buzz bubble_segments.dart).
 */
export function splitMessageSegments(
  content: string,
  attachments?: readonly MessageAttachment[],
): MessageSegment[] {
  const hasAttachments = Boolean(attachments && attachments.length > 0);
  const cacheKey = hasAttachments
    ? `${getActiveLocale()}\0${getRefId(attachments!)}\0${content}`
    : `${getActiveLocale()}\0${content}`;
  const cached = segmentsCache.get(cacheKey);
  if (cached) return cached;

  let byUrl: Map<string, MessageAttachment> | undefined;
  let byNameExact: Map<string, MessageAttachment> | undefined;
  let byNameLower: Map<string, MessageAttachment> | undefined;
  if (hasAttachments) {
    byUrl = new Map();
    byNameExact = new Map();
    byNameLower = new Map();
    for (const att of attachments!) {
      if (!att.mimeType.startsWith('image/')) continue;
      if (!byUrl.has(att.url)) byUrl.set(att.url, att);
      const baseName = extractImageBasename(att.name);
      if (baseName) {
        if (!byNameExact.has(baseName)) byNameExact.set(baseName, att);
        const lower = baseName.toLowerCase();
        if (!byNameLower.has(lower)) byNameLower.set(lower, att);
      }
    }
  }

  const result: MessageSegment[] = [];
  const lines: string[] = [];
  let fence: string | null = null;
  let nestedBlock = false;

  const flushText = () => {
    const joined = lines.join('\n').trim();
    if (joined) result.push({ kind: 'markdown', text: joined });
    lines.length = 0;
  };

  for (const line of content.split('\n')) {
    const trimmed = line.trimLeft();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    const marker = fenceMatch?.[1] ?? null;
    const inFence = fence !== null || marker !== null || line.startsWith('    ');
    if (marker) {
      if (fence === null) {
        fence = marker;
      } else if (marker[0] === fence[0] && marker.length >= fence.length) {
        fence = null;
      }
    }

    if (trimmed.length === 0) {
      nestedBlock = false;
    } else if (/^(?:>|[-+*]\s|\d+[.)]\s)/.test(trimmed)) {
      nestedBlock = true;
    }

    const topLevel = line === trimmed && !nestedBlock;
    const trimmedBoth = line.trim();
    const imageMatch = !inFence && topLevel ? STANDALONE_IMAGE_RE.exec(trimmedBoth) : null;
    if (imageMatch) {
      const altText = imageMatch[1] || mobileI18n.t('chat:message.imageAlt', 'Image');
      const rawTarget = (imageMatch[2] ?? imageMatch[3] ?? '').trim();
      let resolvedUrl: string | undefined;
      let attachmentId: string | undefined;

      if (REMOTE_OR_UPLOAD_IMAGE_RE.test(rawTarget)) {
        resolvedUrl = rawTarget;
        const matched = byUrl?.get(rawTarget);
        if (matched) attachmentId = matched.id;
      } else if (hasAttachments && rawTarget) {
        const baseName = extractImageBasename(rawTarget);
        const matched =
          (baseName ? byNameExact?.get(baseName) : undefined) ??
          (baseName ? byNameLower?.get(baseName.toLowerCase()) : undefined);
        if (matched) {
          resolvedUrl = matched.url;
          attachmentId = matched.id;
        }
      }

      if (resolvedUrl) {
        flushText();
        const seg: MessageSegment = {
          kind: 'image',
          text: trimmedBoth,
          alt: altText,
          url: resolvedUrl,
        };
        if (attachmentId) seg.attachmentId = attachmentId;
        result.push(seg);
        continue;
      }
    }
    lines.push(line);
  }
  flushText();
  segmentsCache.set(cacheKey, result);
  return result;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface InlineTokenContext {
  participants: ReadonlyArray<Pick<Participant, 'id' | 'name' | 'role'>>;
  channels: ReadonlyArray<Pick<Channel, 'id' | 'name' | 'kind'>>;
}

interface CompiledTokenMatchers {
  mentionRe: RegExp | null;
  channelRe: RegExp | null;
  participantByLower: Map<string, Pick<Participant, 'id' | 'name' | 'role'>>;
  channelByLower: Map<string, Pick<Channel, 'id' | 'name' | 'kind'>>;
}

const matcherCache = new LruCache<string, CompiledTokenMatchers>(32);

function getCompiledMatchers(
  ctx: InlineTokenContext,
  ctxKey: string,
): CompiledTokenMatchers {
  const cached = matcherCache.get(ctxKey);
  if (cached) return cached;

  const participantEntries = [...ctx.participants]
    .filter((p) => p.name.trim().length > 0)
    .sort((a, b) => b.name.length - a.name.length);
  const channelEntries = [...ctx.channels]
    .filter((c) => c.kind !== 'dm' && c.name.trim().length > 0)
    .sort((a, b) => b.name.length - a.name.length);

  const participantByLower = new Map(
    participantEntries.map((p) => [p.name.toLowerCase(), p]),
  );
  const channelByLower = new Map(
    channelEntries.map((c) => [c.name.toLowerCase(), c]),
  );

  const mentionRe = participantEntries.length
    ? new RegExp(
        `(^|[\\s([{"'，。！？：；、])@(${participantEntries.map((p) => escapeRegExp(p.name)).join('|')})(?=$|[\\s)\\]}"'.,!?;:，。！？：；、])`,
        'gi',
      )
    : null;
  const channelRe = channelEntries.length
    ? new RegExp(
        `(^|[\\s([{"'，。！？：；、])#(${channelEntries.map((c) => escapeRegExp(c.name)).join('|')})(?=$|[\\s)\\]}"'.,!?;:，。！？：；、])`,
        'gi',
      )
    : null;

  const compiled: CompiledTokenMatchers = {
    mentionRe,
    channelRe,
    participantByLower,
    channelByLower,
  };
  matcherCache.set(ctxKey, compiled);
  return compiled;
}

/**
 * Converts recognized @mentions and #channel tokens in plain Markdown text into
 * internal bubai-mention:// and bubai-channel:// links so the Markdown renderer
 * can style them as interactive Buzz token pills while leaving fenced code,
 * inline code, and existing Markdown links untouched.
 */
export function preprocessInlineTokens(
  markdown: string,
  ctx: InlineTokenContext,
): string {
  if (!markdown) return markdown;
  const hasAt = markdown.includes('@');
  const hasHash = markdown.includes('#');
  if (!hasAt && !hasHash) return markdown;
  if (!ctx.participants.length && !ctx.channels.length) return markdown;

  const ctxKey = `${getRefId(ctx.participants)}:${getRefId(ctx.channels)}`;
  const cacheKey = `${ctxKey}\0${markdown}`;
  const cached = inlineTokensCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const { mentionRe, channelRe, participantByLower, channelByLower } =
    getCompiledMatchers(ctx, ctxKey);

  const transformPlainChunk = (chunk: string): string => {
    let out = chunk;
    if (hasAt && mentionRe) {
      mentionRe.lastIndex = 0;
      out = out.replace(mentionRe, (full, prefix: string, name: string) => {
        const hit = participantByLower.get(name.toLowerCase());
        if (!hit) return full;
        return `${prefix}[@${hit.name}](bubai-mention://${encodeURIComponent(hit.id)}?role=${hit.role})`;
      });
    }
    if (hasHash && channelRe) {
      channelRe.lastIndex = 0;
      out = out.replace(channelRe, (full, prefix: string, name: string) => {
        const hit = channelByLower.get(name.toLowerCase());
        if (!hit) return full;
        return `${prefix}[#${hit.name}](bubai-channel://${encodeURIComponent(hit.id)})`;
      });
    }
    return out;
  };

  // Preserve fenced code blocks, inline code spans, and existing Markdown links.
  const protectedRe = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`|!?\[[^\]]*\]\([^)]+\))/g;
  let lastIndex = 0;
  let result = '';
  let match: RegExpExecArray | null;
  while ((match = protectedRe.exec(markdown)) !== null) {
    if (match.index > lastIndex) {
      result += transformPlainChunk(markdown.slice(lastIndex, match.index));
    }
    result += match[0];
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < markdown.length) {
    result += transformPlainChunk(markdown.slice(lastIndex));
  }
  inlineTokensCache.set(cacheKey, result);
  return result;
}

export function isMessageEdited(
  message: Pick<ChatMessage, 'createdAt' | 'updatedAt'>,
): boolean {
  return Boolean(message.updatedAt && message.updatedAt > message.createdAt + 1000);
}

export interface ParsedFileLink {
  /** Clean local path (including optional #L... anchor) suitable for copying. */
  copyPath: string;
  /** Short filename (plus optional #L... anchor) for compact display or toast feedback. */
  basename: string;
}

/**
 * Extracts a human-readable path and short basename from a `file://` URL
 * emitted by agent replies (e.g. `file:///Users/me/repo/App.tsx#L10-L20`).
 */
export function parseFileLink(href: string): ParsedFileLink {
  const withoutScheme = href.replace(/^file:\/\//i, '');
  const hashIdx = withoutScheme.indexOf('#');
  const rawPath = hashIdx >= 0 ? withoutScheme.slice(0, hashIdx) : withoutScheme;
  const anchor = hashIdx >= 0 ? withoutScheme.slice(hashIdx) : '';

  let decodedPath = rawPath;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    decodedPath = rawPath;
  }

  const trimmed = decodedPath.replace(/\/+$/, '');
  const lastSlash = trimmed.lastIndexOf('/');
  const filePart = lastSlash >= 0 ? trimmed.slice(lastSlash + 1) : trimmed;
  const basename = (filePart || decodedPath || href) + anchor;

  return {
    copyPath: (decodedPath || href) + anchor,
    basename,
  };
}

/**
 * Strips raw Markdown syntax from message excerpts for secondary lists and previews
 * (activity feeds, agent recent messages, pinned message previews).
 */
export function stripMarkdownPreview(raw?: string | null): string {
  if (!raw) return '';
  return raw
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, (_, alt: string) =>
      alt.trim()
        ? `[${alt.trim()}]`
        : mobileI18n.t('chat:message.imagePlaceholder', '[Image]'),
    )
    .replace(/\[([^\]]+)\]\((?:https?|file|mailto|bubai-[a-z-]+):[^)]+\)/gi, '$1')
    .replace(/```[^\n]*\n?/g, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(\*\*|__|~~)(.*?)\1/g, '$2')
    .replace(/(^|\s)\*([^*\n]+)\*(?=\s|$)/g, '$1$2')
    .replace(/(^|\n)\s*#{1,6}\s+/g, '$1')
    .replace(/(^|\n)\s*>\s?/g, '$1')
    .replace(/(^|\n)\s*[-*+]\s+/g, '$1')
    .replace(/\s*\n+\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}
