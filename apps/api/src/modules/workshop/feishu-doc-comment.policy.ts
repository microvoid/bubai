import { Injectable } from '@nestjs/common';
import type { InboundContextMessage, OutboundAttachmentPayload } from './im-bridge-adapter.interface.js';

export type FeishuDocCommentFileType = 'doc' | 'docx' | 'sheet' | 'bitable' | 'slides' | 'file' | 'apps';
export type FeishuDocCommentNoticeType = 'add_comment' | 'add_reply';

export interface FeishuDocCommentChatTarget {
  fileType: FeishuDocCommentFileType;
  fileToken: string;
}

export interface FeishuDocCommentMessageTarget {
  commentId: string;
  replyId: string;
}

export interface FeishuDocCommentElement {
  type: 'text_run' | 'docs_link' | 'person' | string;
  text_run?: { text?: string };
  docs_link?: { url?: string };
  person?: { user_id?: string };
}

export interface FeishuDocCommentReplyRecord {
  reply_id?: string;
  user_id?: string;
  create_time?: number | string;
  update_time?: number | string;
  content?: { elements?: FeishuDocCommentElement[] };
  extra?: { image_list?: string[] };
}

export interface FeishuDocCommentRecord {
  comment_id?: string;
  user_id?: string;
  create_time?: number | string;
  update_time?: number | string;
  is_solved?: boolean;
  has_more?: boolean;
  page_token?: string;
  is_whole?: boolean;
  quote?: string;
  reply_list?: { replies?: FeishuDocCommentReplyRecord[] };
}

export interface ParsedDocCommentEnvelope {
  appId?: string;
  fileType: FeishuDocCommentFileType;
  fileToken: string;
  commentId: string;
  replyId?: string;
  noticeType: FeishuDocCommentNoticeType;
  isMentioned?: boolean;
  fromOpenId?: string;
  fromUserId?: string;
  createTimeRaw?: string | number;
}

export type ParseDocCommentEnvelopeResult =
  | { ok: true; envelope: ParsedDocCommentEnvelope }
  | { ok: false; reason: string };

export interface ExtractedDocReplyContent {
  text: string;
  mentionedUserIds: string[];
  mentionsBot: boolean;
  mentionsOtherPerson: boolean;
  hasImageFallback: boolean;
}

const DOC_COMMENT_PREFIX = 'doc_comment';
const ALLOWED_FILE_TYPES = new Set<FeishuDocCommentFileType>(['doc', 'docx', 'sheet', 'bitable', 'slides', 'file', 'apps']);
const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const FEISHU_DOCS_DOMAINS = ['feishu.cn', 'larksuite.com', 'larkoffice.com', 'feishu.net'] as const;
const DEFAULT_MAX_CHUNK_CHARS = 3500;
const DEFAULT_MAX_CHUNKS = 3;
const TRUNCATION_SUFFIX = '\n…（内容过长，已截断）';
const LINK_TOKEN_RE = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>()]+)/g;
const TRAILING_URL_PUNCT_RE = /[.,;:!?）\]}。，；：！？、》」』]+$/;

@Injectable()
export class FeishuDocCommentPolicy {
  private static isRecord(v: unknown): v is Record<string, unknown> {
    return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  }

  private static str(v: unknown): string | undefined {
    return typeof v === 'string' && v.trim() ? v.trim() : undefined;
  }

  static isValidFileType(value: unknown): value is FeishuDocCommentFileType {
    return typeof value === 'string' && ALLOWED_FILE_TYPES.has(value as FeishuDocCommentFileType);
  }

  static isValidSafeId(value: unknown): value is string {
    return typeof value === 'string' && SAFE_ID_RE.test(value);
  }

  static encodeChatId(fileType: FeishuDocCommentFileType, fileToken: string): string {
    if (!FeishuDocCommentPolicy.isValidFileType(fileType) || !FeishuDocCommentPolicy.isValidSafeId(fileToken)) {
      throw new Error('Invalid Feishu doc comment chat target');
    }
    return `${DOC_COMMENT_PREFIX}:${fileType}:${fileToken}`;
  }

  static parseChatId(chatId: string | undefined | null): FeishuDocCommentChatTarget | null {
    if (typeof chatId !== 'string') return null;
    const parts = chatId.split(':');
    if (parts.length !== 3 || parts[0] !== DOC_COMMENT_PREFIX) return null;
    if (!FeishuDocCommentPolicy.isValidFileType(parts[1]) || !FeishuDocCommentPolicy.isValidSafeId(parts[2])) return null;
    return { fileType: parts[1], fileToken: parts[2] };
  }

  static isDocCommentChatId(chatId: string | undefined | null): boolean {
    return FeishuDocCommentPolicy.parseChatId(chatId) !== null;
  }

  static encodeMessageId(commentId: string, replyId: string): string {
    if (!FeishuDocCommentPolicy.isValidSafeId(commentId) || !FeishuDocCommentPolicy.isValidSafeId(replyId)) {
      throw new Error('Invalid Feishu doc comment message target');
    }
    return `${DOC_COMMENT_PREFIX}:${commentId}:${replyId}`;
  }

  static parseMessageId(messageId: string | undefined | null): FeishuDocCommentMessageTarget | null {
    if (typeof messageId !== 'string') return null;
    const parts = messageId.split(':');
    if (parts.length !== 3 || parts[0] !== DOC_COMMENT_PREFIX) return null;
    if (!FeishuDocCommentPolicy.isValidSafeId(parts[1]) || !FeishuDocCommentPolicy.isValidSafeId(parts[2])) return null;
    return { commentId: parts[1], replyId: parts[2] };
  }

  static isDocCommentMessageId(messageId: string | undefined | null): boolean {
    return typeof messageId === 'string' && messageId.startsWith(`${DOC_COMMENT_PREFIX}:`);
  }

  static parseEventEnvelope(rawEvent: Record<string, unknown>, expectedAppId?: string): ParseDocCommentEnvelopeResult {
    const header = FeishuDocCommentPolicy.isRecord(rawEvent.header) ? rawEvent.header : undefined;
    const event = FeishuDocCommentPolicy.isRecord(rawEvent.event) ? rawEvent.event : rawEvent;

    const incomingAppId = FeishuDocCommentPolicy.str(header?.app_id) || FeishuDocCommentPolicy.str(rawEvent.app_id) || FeishuDocCommentPolicy.str(event.app_id);
    const expected = expectedAppId?.trim();
    if (expected && incomingAppId && incomingAppId !== expected) return { ok: false, reason: 'app_id_mismatch' };

    const noticeMeta = FeishuDocCommentPolicy.isRecord(event.notice_meta) ? event.notice_meta : undefined;
    const rawFileType = noticeMeta?.file_type ?? event.file_type;
    if (!FeishuDocCommentPolicy.isValidFileType(rawFileType)) return { ok: false, reason: 'invalid_doc_comment_file_type' };

    const rawFileToken = noticeMeta?.file_token ?? event.file_token;
    if (!FeishuDocCommentPolicy.isValidSafeId(rawFileToken)) return { ok: false, reason: 'invalid_doc_comment_file_token' };

    const rawCommentId = event.comment_id;
    if (!FeishuDocCommentPolicy.isValidSafeId(rawCommentId)) return { ok: false, reason: 'invalid_doc_comment_id' };

    let replyId: string | undefined;
    if (event.reply_id !== undefined && event.reply_id !== null && event.reply_id !== '') {
      if (!FeishuDocCommentPolicy.isValidSafeId(event.reply_id)) return { ok: false, reason: 'invalid_doc_comment_reply_id' };
      replyId = event.reply_id;
    }

    const rawNoticeType = noticeMeta?.notice_type ?? event.notice_type;
    if (rawNoticeType !== 'add_comment' && rawNoticeType !== 'add_reply') {
      return { ok: false, reason: 'invalid_doc_comment_notice_type' };
    }

    const fromUser = FeishuDocCommentPolicy.isRecord(noticeMeta?.from_user_id)
      ? noticeMeta.from_user_id
      : FeishuDocCommentPolicy.isRecord(event.user_id) ? event.user_id : undefined;
    const isMentioned =
      typeof event.is_mentioned === 'boolean' ? event.is_mentioned
        : typeof noticeMeta?.is_mentioned === 'boolean' ? noticeMeta.is_mentioned
          : typeof event.is_mention === 'boolean' ? event.is_mention : undefined;
    const rawCreate = event.create_time ?? rawEvent.create_time ?? header?.create_time;
    const createTimeRaw = typeof rawCreate === 'string' || typeof rawCreate === 'number' ? rawCreate : undefined;

    return {
      ok: true,
      envelope: {
        appId: incomingAppId, fileType: rawFileType, fileToken: rawFileToken, commentId: rawCommentId,
        replyId, noticeType: rawNoticeType, isMentioned,
        fromOpenId: FeishuDocCommentPolicy.str(fromUser?.open_id),
        fromUserId: FeishuDocCommentPolicy.str(fromUser?.user_id),
        createTimeRaw,
      },
    };
  }

  static extractBatchQueryComment(data: Record<string, unknown> | undefined, commentId: string): FeishuDocCommentRecord | null {
    const items = Array.isArray(data?.items) ? (data.items as FeishuDocCommentRecord[]) : [];
    const exact = items.find((item) => item?.comment_id === commentId);
    if (exact) return exact;
    return items.length === 1 && items[0] && !items[0].comment_id ? items[0] : null;
  }

  static mergeReplies(
    existing: readonly FeishuDocCommentReplyRecord[],
    incoming: readonly FeishuDocCommentReplyRecord[],
  ): FeishuDocCommentReplyRecord[] {
    const merged: FeishuDocCommentReplyRecord[] = [];
    const seen = new Set<string>();
    for (const list of [existing, incoming]) {
      for (const reply of list) {
        if (!reply || typeof reply !== 'object') continue;
        const id = typeof reply.reply_id === 'string' ? reply.reply_id.trim() : '';
        if (id) {
          if (seen.has(id)) continue;
          seen.add(id);
        }
        merged.push(reply);
      }
    }
    return merged;
  }

  static collectReplyMentionIds(reply: FeishuDocCommentReplyRecord): string[] {
    const elements = Array.isArray(reply.content?.elements) ? reply.content.elements : [];
    const ids = new Set<string>();
    for (const el of elements) {
      if (el?.type === 'person') {
        const uid = FeishuDocCommentPolicy.str(el.person?.user_id);
        if (uid) ids.add(uid);
      }
    }
    return [...ids];
  }

  static extractReplyContent(
    reply: FeishuDocCommentReplyRecord,
    options?: { botOpenId?: string | null; userNames?: ReadonlyMap<string, string> },
  ): ExtractedDocReplyContent {
    const botOpenId = options?.botOpenId?.trim() || null;
    const elements = Array.isArray(reply.content?.elements) ? reply.content.elements : [];
    const mentionedUserIds: string[] = [];
    const parts: string[] = [];

    const appendToken = (token: string) => {
      if (!token) return;
      const prev = parts.length > 0 ? parts[parts.length - 1]! : '';
      if (prev && !/[\s([{"'「『（]$/.test(prev) && !/^[\s.,;:!?)\]}"'」』）]/.test(token)) parts.push(' ');
      parts.push(token);
    };

    for (const el of elements) {
      if (!el || typeof el !== 'object') continue;
      if (el.type === 'text_run' && typeof el.text_run?.text === 'string') {
        parts.push(el.text_run.text);
      } else if (el.type === 'docs_link') {
        const url = FeishuDocCommentPolicy.str(el.docs_link?.url);
        if (url) appendToken(url);
      } else if (el.type === 'person') {
        const uid = FeishuDocCommentPolicy.str(el.person?.user_id);
        if (!uid) continue;
        if (!mentionedUserIds.includes(uid)) mentionedUserIds.push(uid);
        if (botOpenId && uid === botOpenId) continue;
        appendToken(`@${options?.userNames?.get(uid)?.trim() || uid}`);
      }
    }

    let text = parts.join('').replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').replace(/[ \t]{2,}/g, ' ').trim();
    let hasImageFallback = false;
    if (!text && Array.isArray(reply.extra?.image_list) && reply.extra.image_list.length > 0) {
      text = '[评论图片]';
      hasImageFallback = true;
    }

    const mentionsBot = Boolean(botOpenId && mentionedUserIds.includes(botOpenId));
    const mentionsOtherPerson = mentionedUserIds.some((uid) => !botOpenId || uid !== botOpenId);
    return { text, mentionedUserIds, mentionsBot, mentionsOtherPerson, hasImageFallback };
  }

  static buildFallbackDocTitle(fileType: FeishuDocCommentFileType, fileToken: string): string {
    return `飞书文档 (${fileType}:${fileToken.slice(0, 8)})`;
  }

  static buildCommentHeader(params: { title: string; url?: string; isWhole?: boolean; quote?: string }): string {
    const title = params.title.trim();
    const url = params.url?.trim();
    const lines = [`[飞书文档] ${title}${url ? ` (${url})` : ''}`];
    const quote = typeof params.quote === 'string' ? params.quote.trim() : '';
    if (params.isWhole !== true && quote) lines.push(`> 划词引用：${quote.replace(/\r?\n/g, '\n> ')}`);
    return lines.join('\n');
  }

  static attachHeaderToContext(
    header: string,
    triggerText: string,
    contextMessages: InboundContextMessage[],
  ): { content: string; contextMessages: InboundContextMessage[] } {
    const cleanHeader = header.trim();
    if (!cleanHeader) return { content: triggerText, contextMessages };
    if (contextMessages.length > 0) {
      const updated = contextMessages.map((item, idx) =>
        idx === 0 ? { ...item, content: `${cleanHeader}\n\n${item.content}` } : item,
      );
      return { content: triggerText, contextMessages: updated };
    }
    return { content: triggerText ? `${cleanHeader}\n\n${triggerText}` : cleanHeader, contextMessages };
  }

  static isFeishuDocsUrl(rawUrl: string): boolean {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
      const host = parsed.hostname.toLowerCase();
      return FEISHU_DOCS_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
    } catch {
      return false;
    }
  }

  static formatOutboundText(content: string, attachments?: OutboundAttachmentPayload[]): string {
    const cleaned = content
      .replace(/\r\n/g, '\n')
      .replace(/^[ \t]*```[A-Za-z0-9_-]*[ \t]*$/gm, '')
      .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
      .replace(/\*\*\*([^*\n]+)\*\*\*/g, '$1')
      .replace(/\*\*([^*\n]+)\*\*/g, '$1')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    if (attachments && attachments.length > 0) {
      const names = attachments.map((a) => a.name?.trim() || '未命名文件').join('、');
      const note = `[附件] ${names}（飞书文档评论暂不支持直接上传文件，请前往 BubAI 查看）`;
      return cleaned ? `${cleaned}\n\n${note}` : note;
    }
    return cleaned;
  }

  static chunkReplyText(text: string, maxChars = DEFAULT_MAX_CHUNK_CHARS, maxChunks = DEFAULT_MAX_CHUNKS): string[] {
    const trimmed = text.trim();
    if (!trimmed) return [];
    if (trimmed.length <= maxChars) return [trimmed];

    const units: string[] = [];
    for (const para of trimmed.split(/\n{2,}/)) {
      if (para.length <= maxChars) { units.push(para); continue; }
      for (const line of para.split('\n')) {
        if (line.length <= maxChars) units.push(line);
        else for (let i = 0; i < line.length; i += maxChars) units.push(line.slice(i, i + maxChars));
      }
    }

    const chunks: string[] = [];
    let current = '';
    for (const unit of units) {
      const candidate = current ? `${current}\n\n${unit}` : unit;
      if (candidate.length <= maxChars) current = candidate;
      else { if (current) chunks.push(current); current = unit; }
    }
    if (current) chunks.push(current);

    if (chunks.length <= maxChunks) return chunks;
    const bounded = chunks.slice(0, maxChunks);
    const keepLen = Math.max(0, maxChars - TRUNCATION_SUFFIX.length);
    bounded[maxChunks - 1] = `${bounded[maxChunks - 1]!.slice(0, keepLen).trimEnd()}${TRUNCATION_SUFFIX}`;
    return bounded;
  }

  static buildReplyElements(chunkText: string): { elements: FeishuDocCommentElement[]; hasDocsLink: boolean } {
    const rawElements: FeishuDocCommentElement[] = [];
    let hasDocsLink = false;
    let lastIndex = 0;

    const pushText = (text: string) => {
      if (!text) return;
      const prev = rawElements[rawElements.length - 1];
      if (prev?.type === 'text_run' && prev.text_run) prev.text_run.text = `${prev.text_run.text ?? ''}${text}`;
      else rawElements.push({ type: 'text_run', text_run: { text } });
    };

    LINK_TOKEN_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = LINK_TOKEN_RE.exec(chunkText)) !== null) {
      if (match.index > lastIndex) pushText(chunkText.slice(lastIndex, match.index));
      const [, mdLabel, mdUrl, bareRaw] = match;
      if (mdUrl !== undefined) {
        const cleanLabel = (mdLabel ?? '').trim();
        if (FeishuDocCommentPolicy.isFeishuDocsUrl(mdUrl)) {
          if (cleanLabel && cleanLabel !== mdUrl) pushText(`${cleanLabel} `);
          rawElements.push({ type: 'docs_link', docs_link: { url: mdUrl } });
          hasDocsLink = true;
        } else {
          pushText(cleanLabel && cleanLabel !== mdUrl ? `${cleanLabel} (${mdUrl})` : mdUrl);
        }
      } else if (bareRaw !== undefined) {
        const trailing = bareRaw.match(TRAILING_URL_PUNCT_RE)?.[0] ?? '';
        const cleanUrl = trailing ? bareRaw.slice(0, -trailing.length) : bareRaw;
        if (FeishuDocCommentPolicy.isFeishuDocsUrl(cleanUrl)) {
          rawElements.push({ type: 'docs_link', docs_link: { url: cleanUrl } });
          hasDocsLink = true;
        } else {
          pushText(cleanUrl);
        }
        if (trailing) pushText(trailing);
      }
      lastIndex = match.index + match[0].length;
    }

    if (lastIndex < chunkText.length) pushText(chunkText.slice(lastIndex));
    if (rawElements.length === 0) rawElements.push({ type: 'text_run', text_run: { text: chunkText } });
    return { elements: rawElements, hasDocsLink };
  }

  static flattenElementsToTextRun(elements: readonly FeishuDocCommentElement[]): FeishuDocCommentElement[] {
    const text = elements
      .map((el) =>
        el.type === 'text_run' ? (el.text_run?.text ?? '')
          : el.type === 'docs_link' ? (el.docs_link?.url ?? '')
            : el.type === 'person' && el.person?.user_id ? `@${el.person.user_id}` : '',
      )
      .join('');
    return [{ type: 'text_run', text_run: { text } }];
  }

  static parseTimestampMs(raw: number | string | undefined): number | undefined {
    if (raw === undefined || raw === null || raw === '') return undefined;
    const num = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isFinite(num) || num <= 0) return undefined;
    return num < 1_000_000_000_000 ? Math.floor(num * 1000) : Math.floor(num);
  }
}
