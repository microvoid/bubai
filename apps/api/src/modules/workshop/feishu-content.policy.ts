import { Injectable } from '@nestjs/common';
import {
  CARD_EMBEDDED_PLACEHOLDER,
  CARD_UPGRADE_FALLBACK,
  FeishuCardPolicy,
  cardContentHasUpgradeFallback,
  isPureCardUpgradeFallback,
  mergeCardText,
  unwrapUserDslContent,
  type FeishuExtractOptions,
  type FeishuExtractedPayload,
  type FeishuMediaRef,
  type FeishuMention,
} from './feishu-card.policy.js';

export {
  CARD_EMBEDDED_PLACEHOLDER,
  CARD_UPGRADE_FALLBACK,
  cardContentHasUpgradeFallback,
  isPureCardUpgradeFallback,
  mergeCardText,
  unwrapUserDslContent,
};
export type { FeishuExtractOptions, FeishuExtractedPayload, FeishuMediaRef, FeishuMention };

function pushUniqueMediaRef(mediaRefs: FeishuMediaRef[], ref: FeishuMediaRef): void {
  if (!ref.key) return;
  if (mediaRefs.some((m) => m.kind === ref.kind && m.key === ref.key)) return;
  mediaRefs.push(ref);
}

function renderPostCodeBlock(rec: Record<string, unknown>): string {
  const raw =
    typeof rec.text === 'string'
      ? rec.text
      : typeof rec.content === 'string'
        ? rec.content
        : typeof rec.code === 'string'
          ? rec.code
          : '';
  const code = raw.replace(/\n+$/, '');
  const rawLang = rec.language ?? rec.lang;
  const lang = typeof rawLang === 'string' ? rawLang.trim().replace(/\s+/g, '_') : '';
  const longestFence = Math.max(2, ...[...code.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(longestFence + 1);
  return `\n${fence}${lang}\n${code}\n${fence}\n`;
}

function extractMediaNodeRef(rec: Record<string, unknown>): FeishuMediaRef | null {
  const fileKey = typeof rec.file_key === 'string' ? rec.file_key.trim() : '';
  if (fileKey) {
    const fileName =
      typeof rec.file_name === 'string' && rec.file_name.trim()
        ? rec.file_name.trim()
        : `${fileKey}.mp4`;
    return { kind: 'file', key: fileKey, fileName };
  }
  const imageKey = typeof rec.image_key === 'string' ? rec.image_key.trim() : '';
  if (imageKey) {
    return { kind: 'image', key: imageKey };
  }
  return null;
}

@Injectable()
export class FeishuContentParser {
  static resolveMentionOpenId(mention: FeishuMention): string | undefined {
    if (typeof mention.id === 'string') return mention.id.trim() || undefined;
    return mention.id?.open_id?.trim() || mention.id?.user_id?.trim() || undefined;
  }

  /**
   * Unwrap Feishu edited text payloads (`<p>...</p>`).
   * Only unwraps when the entire text consists strictly of one or more `<p>...</p>` blocks
   * with no non-whitespace residual outside them, converting inner `<br>` / `<br/>` to newlines
   * while keeping normal messages mentioning `<p>` intact.
   */
  static unwrapParagraphHtmlText(text: string): string {
    if (typeof text !== 'string' || !text.includes('<p>')) return text;
    const paragraphs = [...text.matchAll(/<p>([\s\S]*?)<\/p>/g)].map((m) =>
      (m[1] ?? '').replace(/<br\s*\/?>/gi, '\n'),
    );
    const residual = text.replace(/<p>[\s\S]*?<\/p>/g, '').trim();
    if (paragraphs.length === 0 || residual !== '') return text;
    return paragraphs.join('\n');
  }

  static resolvePostBody(parsed: Record<string, unknown>): { title: string; content: unknown[] } {
    if (Array.isArray(parsed.content)) {
      return {
        title: typeof parsed.title === 'string' ? parsed.title.trim() : '',
        content: parsed.content,
      };
    }
    for (const key of Object.keys(parsed)) {
      const val = parsed[key];
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        const rec = val as Record<string, unknown>;
        if (Array.isArray(rec.content)) {
          return {
            title: typeof rec.title === 'string' ? rec.title.trim() : '',
            content: rec.content,
          };
        }
      }
    }
    return { title: '', content: [] };
  }

  static applyMentions(raw: string, options?: FeishuExtractOptions): string {
    if (!raw) return '';
    const mentions = options?.mentions;
    if (!mentions || mentions.length === 0) {
      return raw.replace(/@_user_\d+\s*/g, '').trim();
    }
    const byKey = new Map<string, FeishuMention>();
    for (const m of mentions) {
      if (typeof m.key === 'string' && m.key.trim()) {
        byKey.set(m.key.trim(), m);
      }
    }
    const botOpenId = options.botOpenId?.trim() || null;
    const replaced = raw.replace(/(@_user_\d+)([ \t]*)/g, (_full, key: string, spaces: string) => {
      const mention = byKey.get(key);
      if (!mention) return '';
      const mentionId = FeishuContentParser.resolveMentionOpenId(mention);
      if (botOpenId && mentionId === botOpenId) return '';
      const name = mention.name?.trim();
      if (!name) return '';
      return `@${name}${spaces}`;
    });
    return replaced
      .split('\n')
      .map((line) => line.replace(/[ \t]{2,}/g, ' ').trim())
      .join('\n')
      .trim();
  }

  static extractMessagePayload(
    messageType: string | undefined,
    rawContent: string | undefined,
    options?: FeishuExtractOptions,
  ): FeishuExtractedPayload {
    // Handle non-JSON / placeholder-only types BEFORE JSON.parse so non-JSON literals
    // such as "Merged and Forwarded Message" never leak through as raw text.
    if (messageType === 'merge_forward') return { text: '[合并转发消息]', mediaRefs: [] };
    if (messageType === 'sticker') return { text: '[贴图]', mediaRefs: [] };
    if (messageType === 'audio') return { text: '[语音]', mediaRefs: [] };
    if (!rawContent) return { text: '', mediaRefs: [] };

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawContent) as Record<string, unknown>;
    } catch {
      const unwrapped = FeishuContentParser.unwrapParagraphHtmlText(rawContent.trim());
      return { text: FeishuContentParser.applyMentions(unwrapped, options), mediaRefs: [] };
    }

    const mediaRefs: FeishuMediaRef[] = [];
    const botOpenId = options?.botOpenId?.trim() || null;

    if (messageType === 'image') {
      const imageKey = typeof parsed.image_key === 'string' ? parsed.image_key.trim() : '';
      if (imageKey) pushUniqueMediaRef(mediaRefs, { kind: 'image', key: imageKey });
      return { text: '', mediaRefs };
    }

    if (messageType === 'file') {
      const fileKey = typeof parsed.file_key === 'string' ? parsed.file_key.trim() : '';
      const fileName =
        typeof parsed.file_name === 'string' && parsed.file_name.trim()
          ? parsed.file_name.trim()
          : undefined;
      if (fileKey) {
        pushUniqueMediaRef(mediaRefs, {
          kind: 'file',
          key: fileKey,
          ...(fileName ? { fileName } : {}),
        });
      }
      return { text: '', mediaRefs };
    }

    if (messageType === 'media') {
      const ref = extractMediaNodeRef(parsed);
      if (ref) pushUniqueMediaRef(mediaRefs, ref);
      return { text: '[视频]', mediaRefs };
    }

    if (messageType === 'post') {
      return FeishuContentParser.extractPostPayload(parsed, options, botOpenId);
    }

    if (messageType === 'interactive') {
      try {
        const card = FeishuCardPolicy.extractInteractiveCard(rawContent, botOpenId);
        return {
          text: FeishuContentParser.applyMentions(card.lines.join('\n'), options) || '[交互卡片]',
          mediaRefs: card.mediaRefs,
        };
      } catch {
        return { text: '[交互卡片]', mediaRefs: [] };
      }
    }

    if (messageType === 'text' || typeof parsed.text === 'string') {
      const rawText =
        typeof parsed.text === 'string'
          ? FeishuContentParser.unwrapParagraphHtmlText(parsed.text)
          : '';
      return { text: FeishuContentParser.applyMentions(rawText, options), mediaRefs };
    }

    return {
      text: `[Unsupported Feishu message type: ${messageType || 'unknown'}]`,
      mediaRefs,
    };
  }

  private static extractPostPayload(
    parsed: Record<string, unknown>,
    options: FeishuExtractOptions | undefined,
    botOpenId: string | null,
  ): FeishuExtractedPayload {
    const mediaRefs: FeishuMediaRef[] = [];
    const { title, content: paragraphs } = FeishuContentParser.resolvePostBody(parsed);
    const lines: string[] = [];
    if (title) lines.push(title);

    for (const para of paragraphs) {
      const nodes = Array.isArray(para) ? para : [para];
      const hasCodeBlock = nodes.some(
        (n) => Boolean(n && typeof n === 'object' && (n as Record<string, unknown>).tag === 'code_block'),
      );
      const rendered = nodes
        .map((node) => {
          if (!node || typeof node !== 'object') return '';
          const rec = node as Record<string, unknown>;
          if (rec.tag === 'img' && typeof rec.image_key === 'string' && rec.image_key.trim()) {
            pushUniqueMediaRef(mediaRefs, { kind: 'image', key: rec.image_key.trim() });
            return '';
          }
          if (rec.tag === 'media') {
            const ref = extractMediaNodeRef(rec);
            if (ref) pushUniqueMediaRef(mediaRefs, ref);
            return '[视频]';
          }
          if (rec.tag === 'file') {
            const fileKey = typeof rec.file_key === 'string' ? rec.file_key.trim() : '';
            const fileName =
              typeof rec.file_name === 'string' && rec.file_name.trim()
                ? rec.file_name.trim()
                : undefined;
            if (fileKey) {
              pushUniqueMediaRef(mediaRefs, {
                kind: 'file',
                key: fileKey,
                ...(fileName ? { fileName } : {}),
              });
            }
            return fileName ? `[文件: ${fileName}]` : '[文件]';
          }
          if (rec.tag === 'code_block') {
            return renderPostCodeBlock(rec);
          }
          if (rec.tag === 'at') {
            const userId = typeof rec.user_id === 'string' ? rec.user_id.trim() : '';
            if (botOpenId && userId === botOpenId) return '';
            if (userId === 'all') return '@所有人';
            const directName =
              (typeof rec.user_name === 'string' && rec.user_name.trim()) ||
              (typeof rec.text === 'string' && rec.text.trim()) ||
              '';
            const matchedMention = options?.mentions?.find(
              (m) => FeishuContentParser.resolveMentionOpenId(m) === userId,
            );
            const name = (directName || matchedMention?.name?.trim() || userId).replace(/^@/, '');
            return name ? `@${name}` : '';
          }
          if (rec.tag === 'a' && typeof rec.href === 'string') {
            const label = typeof rec.text === 'string' ? rec.text : '';
            return label && label !== rec.href ? `[${label}](${rec.href})` : label || rec.href;
          }
          if (typeof rec.text === 'string') {
            return hasCodeBlock ? FeishuContentParser.applyMentions(rec.text, options) : rec.text;
          }
          return '';
        })
        .join('');

      const cleaned = hasCodeBlock
        ? rendered.replace(/\n{3,}/g, '\n\n').trim()
        : FeishuContentParser.applyMentions(rendered, options);
      if (cleaned) lines.push(cleaned);
    }

    if (Array.isArray(parsed.files)) {
      for (const rawFile of parsed.files) {
        if (!rawFile || typeof rawFile !== 'object') continue;
        const f = rawFile as Record<string, unknown>;
        const fileKey = typeof f.file_key === 'string' ? f.file_key.trim() : '';
        if (!fileKey) continue;
        const fileName =
          typeof f.file_name === 'string' && f.file_name.trim() ? f.file_name.trim() : undefined;
        pushUniqueMediaRef(mediaRefs, {
          kind: 'file',
          key: fileKey,
          ...(fileName ? { fileName } : {}),
        });
      }
    }

    return { text: lines.join('\n').trim(), mediaRefs };
  }
}

export const unwrapParagraphHtmlText = FeishuContentParser.unwrapParagraphHtmlText;
export const resolvePostBody = FeishuContentParser.resolvePostBody;
