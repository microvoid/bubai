import type { Channel, ChatMessage, Participant } from '@buzz-botmux/chat-client';

export interface MessageSegment {
  kind: 'markdown' | 'image';
  text: string;
  alt?: string;
  url?: string;
}

const STANDALONE_IMAGE_RE = /^!\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)$/;

/**
 * Splits standalone top-level Markdown images out of text bubbles without
 * breaking fenced code blocks, lists, or blockquotes (aligned with Buzz bubble_segments.dart).
 */
export function splitMessageSegments(content: string): MessageSegment[] {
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
    const imageMatch = !inFence && topLevel ? STANDALONE_IMAGE_RE.exec(line.trim()) : null;
    if (imageMatch) {
      flushText();
      result.push({
        kind: 'image',
        text: line.trim(),
        alt: imageMatch[1] || '图片',
        url: imageMatch[2],
      });
    } else {
      lines.push(line);
    }
  }
  flushText();
  return result;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface InlineTokenContext {
  participants: ReadonlyArray<Pick<Participant, 'id' | 'name' | 'role'>>;
  channels: ReadonlyArray<Pick<Channel, 'id' | 'name' | 'kind'>>;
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
  if (!markdown || (!ctx.participants.length && !ctx.channels.length)) return markdown;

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

  const transformPlainChunk = (chunk: string): string => {
    let out = chunk;
    if (mentionRe) {
      out = out.replace(mentionRe, (full, prefix: string, name: string) => {
        const hit = participantByLower.get(name.toLowerCase());
        if (!hit) return full;
        return `${prefix}[@${hit.name}](bubai-mention://${encodeURIComponent(hit.id)}?role=${hit.role})`;
      });
    }
    if (channelRe) {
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
      alt.trim() ? `[${alt.trim()}]` : '[图片]',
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
