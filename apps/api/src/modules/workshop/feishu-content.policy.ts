import { Injectable } from '@nestjs/common';

export interface FeishuMention {
  key?: string;
  name?: string;
  id?: string | { open_id?: string; user_id?: string };
}

export interface FeishuMediaRef {
  kind: 'image' | 'file';
  key: string;
  fileName?: string;
}

export interface FeishuExtractedPayload {
  text: string;
  mediaRefs: FeishuMediaRef[];
}

export interface FeishuExtractOptions {
  mentions?: FeishuMention[];
  botOpenId?: string | null;
}

@Injectable()
export class FeishuContentParser {
  static resolveMentionOpenId(mention: FeishuMention): string | undefined {
    if (typeof mention.id === 'string') return mention.id.trim() || undefined;
    return mention.id?.open_id?.trim() || mention.id?.user_id?.trim() || undefined;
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

  static extractInteractiveLines(
    node: unknown,
    lines: string[],
    mediaRefs: FeishuMediaRef[],
    depth = 0,
  ): void {
    if (depth > 8 || node == null) return;
    if (Array.isArray(node)) {
      const inlineParts: string[] = [];
      for (const item of node) {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          const rec = item as Record<string, unknown>;
          if (rec.tag === 'text' && typeof rec.text === 'string') {
            inlineParts.push(rec.text);
            continue;
          }
          if (rec.tag === 'a' && typeof rec.href === 'string') {
            inlineParts.push(typeof rec.text === 'string' ? `[${rec.text}](${rec.href})` : rec.href);
            continue;
          }
        }
        if (inlineParts.length > 0) {
          const joined = inlineParts.join('').trim();
          if (joined) lines.push(joined);
          inlineParts.length = 0;
        }
        FeishuContentParser.extractInteractiveLines(item, lines, mediaRefs, depth + 1);
      }
      if (inlineParts.length > 0) {
        const joined = inlineParts.join('').trim();
        if (joined) lines.push(joined);
      }
      return;
    }
    if (typeof node !== 'object') return;
    const rec = node as Record<string, unknown>;
    const tag = typeof rec.tag === 'string' ? rec.tag : '';

    if (tag === 'img' && typeof rec.img_key === 'string' && rec.img_key.trim()) {
      mediaRefs.push({ kind: 'image', key: rec.img_key.trim() });
      return;
    }
    if (tag === 'markdown' || tag === 'lark_md' || tag === 'plain_text') {
      if (typeof rec.content === 'string' && rec.content.trim()) {
        lines.push(rec.content.trim());
      }
      return;
    }
    if (tag === 'text' && typeof rec.text === 'string' && rec.text.trim()) {
      lines.push(rec.text.trim());
      return;
    }
    if (rec.text && typeof rec.text === 'object') {
      const textObj = rec.text as Record<string, unknown>;
      const val =
        (typeof textObj.content === 'string' && textObj.content.trim()) ||
        (typeof textObj.text === 'string' && textObj.text.trim()) ||
        '';
      if (val) lines.push(val);
    }
    if (Array.isArray(rec.fields)) {
      FeishuContentParser.extractInteractiveLines(rec.fields, lines, mediaRefs, depth + 1);
    }
    if (Array.isArray(rec.columns)) {
      FeishuContentParser.extractInteractiveLines(rec.columns, lines, mediaRefs, depth + 1);
    }
    if (Array.isArray(rec.elements)) {
      FeishuContentParser.extractInteractiveLines(rec.elements, lines, mediaRefs, depth + 1);
    }
  }

  static extractMessagePayload(
    messageType: string | undefined,
    rawContent: string | undefined,
    options?: FeishuExtractOptions,
  ): FeishuExtractedPayload {
    if (!rawContent) return { text: '', mediaRefs: [] };
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawContent) as Record<string, unknown>;
    } catch {
      return { text: FeishuContentParser.applyMentions(rawContent.trim(), options), mediaRefs: [] };
    }

    const mediaRefs: FeishuMediaRef[] = [];
    const botOpenId = options?.botOpenId?.trim() || null;

    if (messageType === 'image') {
      const imageKey = typeof parsed.image_key === 'string' ? parsed.image_key.trim() : '';
      if (imageKey) mediaRefs.push({ kind: 'image', key: imageKey });
      return { text: '', mediaRefs };
    }

    if (messageType === 'file') {
      const fileKey = typeof parsed.file_key === 'string' ? parsed.file_key.trim() : '';
      const fileName = typeof parsed.file_name === 'string' ? parsed.file_name.trim() : undefined;
      if (fileKey) {
        mediaRefs.push({ kind: 'file', key: fileKey, ...(fileName ? { fileName } : {}) });
      }
      return { text: '', mediaRefs };
    }

    if (messageType === 'post') {
      const body =
        (parsed.zh_cn as Record<string, unknown> | undefined) ??
        (parsed.en_us as Record<string, unknown> | undefined) ??
        (parsed.ja_jp as Record<string, unknown> | undefined) ??
        parsed;
      const title = typeof body?.title === 'string' ? body.title.trim() : '';
      const paragraphs = Array.isArray(body?.content) ? body.content : [];
      const lines: string[] = [];
      if (title) lines.push(title);
      for (const para of paragraphs) {
        if (!Array.isArray(para)) continue;
        const line = para
          .map((node) => {
            if (!node || typeof node !== 'object') return '';
            const rec = node as Record<string, unknown>;
            if (rec.tag === 'img' && typeof rec.image_key === 'string' && rec.image_key.trim()) {
              mediaRefs.push({ kind: 'image', key: rec.image_key.trim() });
              return '';
            }
            if (rec.tag === 'media') {
              if (typeof rec.image_key === 'string' && rec.image_key.trim()) {
                mediaRefs.push({ kind: 'image', key: rec.image_key.trim() });
              }
              return '[视频]';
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
              return typeof rec.text === 'string' ? `[${rec.text}](${rec.href})` : rec.href;
            }
            if (typeof rec.text === 'string') return rec.text;
            return '';
          })
          .join('');
        const cleaned = FeishuContentParser.applyMentions(line, options);
        if (cleaned) lines.push(cleaned);
      }
      return { text: lines.join('\n').trim(), mediaRefs };
    }

    if (messageType === 'interactive') {
      const lines: string[] = [];
      const header = parsed.header as { title?: { content?: unknown; text?: unknown } } | undefined;
      const title =
        (typeof parsed.title === 'string' && parsed.title.trim()) ||
        (typeof header?.title?.content === 'string' && header.title.content.trim()) ||
        (typeof header?.title?.text === 'string' && header.title.text.trim()) ||
        '';
      if (title) lines.push(title);
      const body = parsed.body as { elements?: unknown } | undefined;
      FeishuContentParser.extractInteractiveLines(body?.elements ?? parsed.elements, lines, mediaRefs);
      const deduped = lines.filter((l, idx) => l && l !== lines[idx - 1]);
      return {
        text: FeishuContentParser.applyMentions(deduped.join('\n'), options) || '[交互卡片]',
        mediaRefs,
      };
    }

    if (messageType === 'sticker') return { text: '[贴图]', mediaRefs };
    if (messageType === 'audio') return { text: '[语音]', mediaRefs };
    if (messageType === 'merge_forward') return { text: '[合并转发消息]', mediaRefs };
    if (messageType === 'media') {
      const imageKey = typeof parsed.image_key === 'string' ? parsed.image_key.trim() : '';
      if (imageKey) mediaRefs.push({ kind: 'image', key: imageKey });
      return { text: '[视频]', mediaRefs };
    }

    if (messageType === 'text' || typeof parsed.text === 'string') {
      const rawText = typeof parsed.text === 'string' ? parsed.text : '';
      return { text: FeishuContentParser.applyMentions(rawText, options), mediaRefs };
    }

    return {
      text: `[Unsupported Feishu message type: ${messageType || 'unknown'}]`,
      mediaRefs,
    };
  }
}
