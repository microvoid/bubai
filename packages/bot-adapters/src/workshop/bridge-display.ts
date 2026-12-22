export interface ForwardedParticipant {
  alias: string;
  openId?: string;
  name?: string;
  type: 'user' | 'app' | 'unknown';
}

export interface ParsedForwardedItem {
  senderAlias: string;
  senderName?: string;
  senderType: 'user' | 'app' | 'unknown';
  content?: string;
  children?: ParsedForwardedItem[];
}

export interface ParsedForwardedContent {
  hasForwarded: boolean;
  truncated: boolean;
  participants: ForwardedParticipant[];
  participantNames: string[];
  items: ParsedForwardedItem[];
  leafCount: number;
  firstSnippet: string;
  firstSenderName?: string;
  userRequest: string;
  plainRemainder: string;
}

export interface MessagePreviewLabels {
  forwarded?: string;
  forwardedMessages?: string;
  forwardedCount?: (count: number) => string;
  attachment?: string;
  image?: string;
  video?: string;
  audio?: string;
  code?: string;
}

export interface MessagePreviewOptions {
  attachments?: unknown;
  bridgeSenderName?: string | null;
  maxLength?: number;
  labels?: MessagePreviewLabels;
}

export interface BridgeChatTitleLabels {
  dm?: string;
  group?: string;
  topicGroup?: string;
  previewLabels?: MessagePreviewLabels;
}

export interface BridgeChatTitleInput {
  externalChatId: string;
  externalChatName?: string | null;
  chatType?: string | null;
  participantNames?: readonly string[] | null;
  fallbackTopic?: string | null;
  lastMessagePreview?: string | null;
}

const DEFAULT_PREVIEW_MAX_LENGTH = 140;
const DEFAULT_TOPIC_TITLE_MAX_LENGTH = 26;

const RAW_EXTERNAL_ID_RE = /^(?:oc|ou|om|on|cli)_[a-zA-Z0-9_-]{8,}$/i;
const RAW_HEX_ID_RE = /^[0-9a-f]{24,}$/i;
const FORWARDED_TAG_START_RE = /^<(?:forwarded_context|forwarded_messages|user_request)(?:[\s/>]|$)/i;
const TRUNCATED_FORWARDED_TAG_RE = /^<(?:forwarded(?:_[a-z_]*)?|participants|user_request)\b/i;

function unescapeXmlEntities(input: string): string {
  return input
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function stripFencedCodeForDetection(raw: string): string {
  return raw.replace(/```[\s\S]*?(?:```|$)/g, ' ').replace(/~~~[\s\S]*?(?:~~~|$)/g, ' ');
}

function stripLeadingSenderPrefixIfForwarded(raw: string): string {
  const trimmed = raw.trimStart();
  const bracketMatch = /^\[([^\]\r\n]{1,64})\]\s+([\s\S]+)$/.exec(trimmed);
  if (!bracketMatch) return trimmed;
  const rest = bracketMatch[2]!.trimStart();
  if (FORWARDED_TAG_START_RE.test(rest) || TRUNCATED_FORWARDED_TAG_RE.test(rest)) {
    return rest;
  }
  return trimmed;
}

function parseXmlAttributes(attrText: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z_][\w:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(attrText)) !== null) {
    attrs[match[1]!] = unescapeXmlEntities(match[2] ?? match[3] ?? '');
  }
  return attrs;
}

function parseParticipantsBlock(xml: string): ForwardedParticipant[] {
  const blockMatch = /<participants>([\s\S]*?)<\/participants>/i.exec(xml);
  if (!blockMatch) return [];
  const participants: ForwardedParticipant[] = [];
  const tagRe = /<p\b([^>]*?)\/?\s*>/gi;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(blockMatch[1]!)) !== null) {
    const attrs = parseXmlAttributes(match[1] ?? '');
    const alias = attrs.id?.trim();
    if (!alias) continue;
    const rawType = attrs.type?.trim();
    const type: ForwardedParticipant['type'] =
      rawType === 'user' || rawType === 'app' ? rawType : 'unknown';
    const openId = attrs.open_id?.trim() || undefined;
    const name = attrs.name?.trim() || undefined;
    participants.push({
      alias,
      type,
      ...(openId ? { openId } : {}),
      ...(name ? { name } : {}),
    });
  }
  return participants;
}

function dedentMultilineText(raw: string): string {
  const normalized = raw.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  while (lines.length > 0 && lines[0]!.trim() === '') lines.shift();
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === '') lines.pop();
  if (lines.length === 0) return '';
  let minIndent = Infinity;
  for (const line of lines) {
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    if (indent < minIndent) minIndent = indent;
  }
  if (!Number.isFinite(minIndent) || minIndent <= 0) {
    return lines.join('\n').trim();
  }
  return lines.map((line) => (line.trim() ? line.slice(minIndent) : '')).join('\n').trim();
}

function parseForwardedMsgNodes(
  body: string,
  participantByAlias: ReadonlyMap<string, ForwardedParticipant>,
  depth = 0,
): ParsedForwardedItem[] {
  if (depth > 8 || !body) return [];
  const items: ParsedForwardedItem[] = [];
  const openRe = /<msg\b([^>]*)>/gi;
  let cursor = 0;

  while (cursor < body.length) {
    openRe.lastIndex = cursor;
    const openMatch = openRe.exec(body);
    if (!openMatch) break;

    const attrs = parseXmlAttributes(openMatch[1] ?? '');
    const senderAlias = attrs.from?.trim() || '?';
    const participant = participantByAlias.get(senderAlias);
    const isMerged = attrs.type === 'merged_forward';
    const contentStart = openMatch.index + openMatch[0].length;

    // Find matching </msg>, respecting nested <msg ...> ... </msg>
    const tokenRe = /<msg\b[^>]*>|<\/msg>/gi;
    tokenRe.lastIndex = contentStart;
    let nesting = 1;
    let closeStart = -1;
    let closeEnd = body.length;
    let token: RegExpExecArray | null;
    while ((token = tokenRe.exec(body)) !== null) {
      if (token[0]!.toLowerCase().startsWith('</msg')) {
        nesting -= 1;
        if (nesting === 0) {
          closeStart = token.index;
          closeEnd = token.index + token[0]!.length;
          break;
        }
      } else {
        nesting += 1;
      }
    }

    const inner = closeStart === -1 ? body.slice(contentStart) : body.slice(contentStart, closeStart);
    cursor = closeStart === -1 ? body.length : closeEnd;

    if (isMerged) {
      const children = parseForwardedMsgNodes(inner, participantByAlias, depth + 1);
      items.push({
        senderAlias,
        ...(participant?.name ? { senderName: participant.name } : {}),
        senderType: participant?.type ?? 'unknown',
        children,
      });
    } else {
      const text = unescapeXmlEntities(dedentMultilineText(inner));
      items.push({
        senderAlias,
        ...(participant?.name ? { senderName: participant.name } : {}),
        senderType: participant?.type ?? 'unknown',
        content: text,
      });
    }
  }

  return items;
}

function summarizeForwardedItems(items: readonly ParsedForwardedItem[]): {
  leafCount: number;
  firstSnippet: string;
  firstSenderName?: string;
} {
  let leafCount = 0;
  let firstSnippet = '';
  let firstSenderName: string | undefined;

  const walk = (nodes: readonly ParsedForwardedItem[]) => {
    for (const node of nodes) {
      if (node.children) {
        walk(node.children);
        continue;
      }
      leafCount += 1;
      const cleaned = node.content?.trim() ?? '';
      if (!firstSnippet && cleaned) {
        firstSnippet = cleaned;
        firstSenderName = node.senderName;
      }
    }
  };

  walk(items);
  return { leafCount, firstSnippet, firstSenderName };
}

function stripIncompleteForwardedXml(raw: string): string {
  return raw
    .replace(/<\/?(?:forwarded_context|forwarded_messages|participants|user_request|msg|p)\b[^>]*>/gi, ' ')
    .replace(/<\/?(?:forwarded(?:_[a-z_]*)?|participants|user_request|msg|p)(?:[^<>]*$)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseForwardedMessageContent(raw: string | null | undefined): ParsedForwardedContent {
  const empty: ParsedForwardedContent = {
    hasForwarded: false,
    truncated: false,
    participants: [],
    participantNames: [],
    items: [],
    leafCount: 0,
    firstSnippet: '',
    userRequest: '',
    plainRemainder: typeof raw === 'string' ? raw.trim() : '',
  };
  if (typeof raw !== 'string' || !raw.trim()) return empty;

  const normalized = stripLeadingSenderPrefixIfForwarded(raw);
  const outsideCode = stripFencedCodeForDetection(normalized);
  const startsWithForwarded =
    FORWARDED_TAG_START_RE.test(normalized) || TRUNCATED_FORWARDED_TAG_RE.test(normalized);
  const containsFullForwardedBlock =
    /<forwarded_context>[\s\S]*?<\/forwarded_context>/i.test(outsideCode) ||
    /<forwarded_messages>[\s\S]*?<\/forwarded_messages>/i.test(outsideCode) ||
    /<forwarded_messages\s*\/>/i.test(outsideCode);

  if (!startsWithForwarded && !containsFullForwardedBlock) {
    return empty;
  }

  // Extract <user_request>...</user_request>
  const userReqMatch = /<user_request>([\s\S]*?)(?:<\/user_request>|$)/i.exec(normalized);
  const userRequest = userReqMatch ? userReqMatch[1]!.trim() : '';

  // Extract forwarded context inner block
  const ctxMatch = /<forwarded_context>([\s\S]*?)(?:<\/forwarded_context>|$)/i.exec(normalized);
  const ctxClosed = /<\/forwarded_context>/i.test(normalized);
  const fwdSource = ctxMatch ? ctxMatch[1]! : normalized;

  const selfClosingFwd = /<forwarded_messages\s*\/>/i.test(fwdSource);
  const fwdMatch = /<forwarded_messages>([\s\S]*?)(?:<\/forwarded_messages>|$)/i.exec(fwdSource);
  const fwdClosed = selfClosingFwd || /<\/forwarded_messages>/i.test(fwdSource);

  const truncated = Boolean(
    (ctxMatch && !ctxClosed) ||
      (fwdMatch && !fwdClosed) ||
      (!ctxMatch && !fwdMatch && !selfClosingFwd && TRUNCATED_FORWARDED_TAG_RE.test(normalized)),
  );

  const fwdInner = fwdMatch ? fwdMatch[1]! : '';
  const participants = fwdInner ? parseParticipantsBlock(fwdInner) : [];
  const participantByAlias = new Map(participants.map((p) => [p.alias, p]));
  const bodyWithoutParticipants = fwdInner.replace(/<participants>[\s\S]*?(?:<\/participants>|$)/i, '');
  const items = bodyWithoutParticipants
    ? parseForwardedMsgNodes(bodyWithoutParticipants, participantByAlias)
    : [];

  const participantNames = [
    ...new Set(
      participants
        .map((p) => p.name?.trim() || '')
        .filter((name) => name.length > 0 && !isRawExternalChatId(name)),
    ),
  ];

  const { leafCount, firstSnippet, firstSenderName } = summarizeForwardedItems(items);

  // Extract non-XML remainder (e.g., if forwarded_context contained plain text interactive card instead of <forwarded_messages>)
  let plainRemainder = '';
  if (ctxMatch && !fwdMatch && !selfClosingFwd) {
    plainRemainder = stripIncompleteForwardedXml(ctxMatch[1]!);
  } else {
    const stripped = normalized
      .replace(/<forwarded_context>[\s\S]*?(?:<\/forwarded_context>|$)/gi, ' ')
      .replace(/<forwarded_messages>[\s\S]*?(?:<\/forwarded_messages>|$)/gi, ' ')
      .replace(/<forwarded_messages\s*\/>/gi, ' ')
      .replace(/<user_request>[\s\S]*?(?:<\/user_request>|$)/gi, ' ');
    plainRemainder = stripIncompleteForwardedXml(stripped);
  }

  return {
    hasForwarded: true,
    truncated,
    participants,
    participantNames,
    items,
    leafCount,
    firstSnippet: firstSnippet || (ctxMatch && !fwdMatch ? plainRemainder : ''),
    ...(firstSenderName ? { firstSenderName } : {}),
    userRequest,
    plainRemainder,
  };
}

export function stripMarkdownForPreview(
  raw: string | null | undefined,
  labels?: Pick<MessagePreviewLabels, 'image' | 'code'>,
): string {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const imageLabel = labels?.image ?? '[图片]';
  const codeLabel = labels?.code ?? '[代码]';

  let text = raw
    .replace(/\r\n?/g, '\n')
    // Markdown images: ![alt](url) -> [alt] or [图片]
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt: string) =>
      alt.trim() ? `[${alt.trim()}]` : imageLabel,
    )
    // Markdown links: [label](url) -> label
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    // Fenced code blocks: extract concise inline snippet or [代码]
    .replace(/```[^\n]*\n?([\s\S]*?)```/g, (_m, body: string) => {
      const firstLine = body
        .split('\n')
        .map((line) => line.trim())
        .find(Boolean);
      return firstLine ? ` ${firstLine} ` : ` ${codeLabel} `;
    })
    .replace(/```[^\n]*\n?/g, ' ')
    // Inline code
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/`/g, '')
    // Headings, blockquotes, unordered/ordered list prefixes
    .replace(/(^|\n)\s*#{1,6}\s+/g, '$1')
    .replace(/(^|\n)\s*>\s?/g, '$1')
    .replace(/(^|\n)\s*[-*+]\s+/g, '$1')
    // Paired bold / underline / strikethrough
    .replace(/(\*\*|__|~~)([\s\S]*?)\1/g, '$2')
    // Stray bold/strike markers left over from mid-token truncation (never touch single `_` in snake_case)
    .replace(/\*\*|__|~~/g, '')
    // Paired single-asterisk italic (*text*) without eating standalone `*`
    .replace(/(^|[\s([{"'，。！？、：:])\*([^*\n]+)\*(?=$|[\s)\]}"'，。！？、：:,.;!?])/g, '$1$2')
    // Paired single-underscore italic (_text_) strictly outside word characters (preserves FOO_BAR_BAZ)
    .replace(/(^|[\s([{"'，。！？、：:])_([^_\n]+)_(?=$|[\s)\]}"'，。！？、：:,.;!?])/g, '$1$2')
    // Collapse whitespace/newlines
    .replace(/\s+/g, ' ')
    .trim();

  // Defense-in-depth: strip any leaked forwarded XML wrapper fragments
  if (/<(?:forwarded_context|forwarded_messages|participants|user_request|msg)\b/i.test(text)) {
    text = stripIncompleteForwardedXml(text);
  }

  return text;
}

function summarizeAttachmentsPreview(
  attachments: unknown,
  labels?: Pick<MessagePreviewLabels, 'attachment' | 'image' | 'video' | 'audio'>,
): string | null {
  if (!Array.isArray(attachments) || attachments.length === 0) return null;
  const fallback = labels?.attachment ?? '[附件]';
  if (attachments.length === 1) {
    const first = attachments[0] as { mimeType?: unknown; name?: unknown } | null;
    const mime = typeof first?.mimeType === 'string' ? first.mimeType.toLowerCase() : '';
    const name = typeof first?.name === 'string' ? first.name.trim() : '';
    if (mime.startsWith('image/')) return labels?.image ?? '[图片]';
    if (mime.startsWith('video/')) return labels?.video ?? '[视频]';
    if (mime.startsWith('audio/')) return labels?.audio ?? '[语音]';
    if (name) return `[${name}]`;
  }
  return fallback;
}

function clampPreview(text: string, maxLength: number): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  if (trimmed.length <= maxLength) return trimmed;
  return trimmed.slice(0, maxLength).trimEnd();
}

export function serializeMessagePreview(
  rawContent: string | null | undefined,
  options: MessagePreviewOptions = {},
): string | null {
  const maxLength = options.maxLength ?? DEFAULT_PREVIEW_MAX_LENGTH;
  const labels = options.labels;
  const forwardedTag = labels?.forwarded ?? '转发';
  const forwardedMessagesLabel = labels?.forwardedMessages ?? '转发消息';
  const forwardedCountLabel =
    labels?.forwardedCount ?? ((count: number) => `转发 ${count} 条消息`);

  let content = typeof rawContent === 'string' ? rawContent.trim() : '';
  const senderPrefix = options.bridgeSenderName?.trim()
    ? `[${options.bridgeSenderName.trim()}] `
    : null;
  if (senderPrefix && content.startsWith(senderPrefix) && content.length > senderPrefix.length) {
    content = content.slice(senderPrefix.length).trim();
  }

  if (content) {
    const forwarded = parseForwardedMessageContent(content);
    if (forwarded.hasForwarded) {
      const cleanRequest = stripMarkdownForPreview(forwarded.userRequest, labels);
      if (cleanRequest) {
        return clampPreview(`[${forwardedTag}] ${cleanRequest}`, maxLength);
      }
      const cleanSnippet = stripMarkdownForPreview(forwarded.firstSnippet, labels);
      if (cleanSnippet) {
        const tag =
          forwarded.leafCount > 1 ? forwardedCountLabel(forwarded.leafCount) : forwardedTag;
        const sender = forwarded.firstSenderName?.trim();
        const body = sender ? `${sender}: ${cleanSnippet}` : cleanSnippet;
        return clampPreview(`[${tag}] ${body}`, maxLength);
      }
      if (forwarded.leafCount > 0) {
        return clampPreview(`[${forwardedCountLabel(forwarded.leafCount)}]`, maxLength);
      }
      return clampPreview(`[${forwardedMessagesLabel}]`, maxLength);
    }

    const cleaned = stripMarkdownForPreview(content, labels);
    if (cleaned) return clampPreview(cleaned, maxLength);
  }

  return summarizeAttachmentsPreview(options.attachments, labels);
}

/**
 * Extracts human-meaningful text from raw message content for title summarization
 * (used by Channel Auto-Title and unnamed bridge chat fallback titles).
 */
export function extractSubstantiveTextFromMessage(rawContent: string | null | undefined): string {
  if (typeof rawContent !== 'string' || !rawContent.trim()) return '';
  const forwarded = parseForwardedMessageContent(rawContent);
  if (forwarded.hasForwarded) {
    if (forwarded.userRequest) return stripMarkdownForPreview(forwarded.userRequest);
    if (forwarded.firstSnippet) return stripMarkdownForPreview(forwarded.firstSnippet);
    if (forwarded.plainRemainder) return stripMarkdownForPreview(forwarded.plainRemainder);
    return '';
  }
  return stripMarkdownForPreview(rawContent);
}

export function isRawExternalChatId(
  name: string | null | undefined,
  externalChatId?: string | null,
): boolean {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!trimmed) return true;
  if (externalChatId && trimmed.toLowerCase() === externalChatId.trim().toLowerCase()) {
    return true;
  }
  if (RAW_EXTERNAL_ID_RE.test(trimmed) || RAW_HEX_ID_RE.test(trimmed)) {
    return true;
  }
  return false;
}

export function formatShortExternalChatId(externalChatId: string): string {
  const trimmed = externalChatId.trim();
  if (!trimmed) return '';
  const withoutPrefix = trimmed.replace(/^(?:oc|ou|om|on|cli)_/i, '').replace(/^doc:/i, '');
  if (withoutPrefix.length <= 8) return withoutPrefix;
  return withoutPrefix.slice(0, 6);
}

function normalizeBridgeChatKind(chatType: string | null | undefined): 'dm' | 'group' | 'topic_group' {
  if (chatType === 'dm' || chatType === 'p2p') return 'dm';
  if (chatType === 'topic_group' || chatType === 'topic') return 'topic_group';
  return 'group';
}

function resolveChatKindLabel(
  kind: 'dm' | 'group' | 'topic_group',
  labels?: BridgeChatTitleLabels,
): string {
  if (kind === 'dm') return labels?.dm ?? '私聊';
  if (kind === 'topic_group') return labels?.topicGroup ?? '话题群';
  return labels?.group ?? '群聊';
}

function sanitizeExplicitChatTitle(
  raw: string,
  labels?: BridgeChatTitleLabels,
): string {
  const forwarded = parseForwardedMessageContent(raw);
  if (forwarded.hasForwarded) {
    return (
      serializeMessagePreview(raw, {
        maxLength: 60,
        labels: labels?.previewLabels,
      }) ?? ''
    );
  }
  return raw.replace(/\s+/g, ' ').trim();
}

/**
 * Unified deterministic title serializer for IM Bridge chats:
 * 1. Explicit non-ID `externalChatName`
 * 2. Resolved human participant name(s) (DM: `私聊 · Alice`; unnamed group: `Alice, Bob`)
 * 3. Clean serialized topic from first/latest message (never raw XML or Markdown)
 * 4. Compact chat-kind + short external ID (`私聊 · 569b91`)
 */
export function serializeBridgeChatTitle(
  input: BridgeChatTitleInput,
  labels?: BridgeChatTitleLabels,
): string {
  const kind = normalizeBridgeChatKind(input.chatType);
  const kindLabel = resolveChatKindLabel(kind, labels);

  if (!isRawExternalChatId(input.externalChatName, input.externalChatId)) {
    const cleaned = sanitizeExplicitChatTitle(input.externalChatName!, labels);
    if (cleaned && !isRawExternalChatId(cleaned, input.externalChatId)) {
      return cleaned;
    }
  }

  const participants = (input.participantNames ?? [])
    .map((n) => n.trim())
    .filter((n) => n.length > 0 && !isRawExternalChatId(n, input.externalChatId));
  const uniqueParticipants = [...new Set(participants)];

  if (uniqueParticipants.length > 0) {
    if (kind === 'dm') {
      return `${kindLabel} · ${uniqueParticipants[0]!}`;
    }
    const shown = uniqueParticipants.slice(0, 3).join(', ');
    return uniqueParticipants.length > 3 ? `${shown}…` : shown;
  }

  const topicSource = input.fallbackTopic?.trim() || input.lastMessagePreview?.trim() || '';
  if (topicSource) {
    const topic = serializeMessagePreview(topicSource, {
      maxLength: DEFAULT_TOPIC_TITLE_MAX_LENGTH,
      labels: labels?.previewLabels,
    });
    if (topic) {
      const normalizedTopic = topic.replace(/^\[([^\]]+)\]\s*/, (_m, tag: string) =>
        topic.length > tag.length + 3 ? '' : `${tag}`,
      ).trim();
      const finalTopic = normalizedTopic || topic;
      return `${kindLabel} · ${finalTopic}`;
    }
  }

  const shortId = formatShortExternalChatId(input.externalChatId);
  return shortId ? `${kindLabel} · ${shortId}` : kindLabel;
}
