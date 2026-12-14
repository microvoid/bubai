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

export const CARD_UPGRADE_FALLBACK = '请升级至最新版本客户端';
export const CARD_EMBEDDED_PLACEHOLDER = '[卡片内嵌组件，需在飞书客户端展开查看]';

function firstNonEmptyString(...candidates: unknown[]): string | undefined {
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  return undefined;
}

function pushUniqueMediaRef(mediaRefs: FeishuMediaRef[], ref: FeishuMediaRef): void {
  if (!ref.key || mediaRefs.some((m) => m.kind === ref.kind && m.key === ref.key)) return;
  mediaRefs.push(ref);
}

function buttonOpenUrl(el: Record<string, unknown>): string | undefined {
  const multiUrl = el.multi_url as Record<string, unknown> | undefined;
  const direct = firstNonEmptyString(
    el.url, multiUrl?.url, multiUrl?.pc_url, multiUrl?.android_url, multiUrl?.ios_url,
  );
  if (direct) return direct;
  if (!Array.isArray(el.behaviors)) return undefined;
  for (const rawBehavior of el.behaviors) {
    if (!rawBehavior || typeof rawBehavior !== 'object') continue;
    const b = rawBehavior as Record<string, unknown>;
    if (b.type !== 'open_url') continue;
    const url = firstNonEmptyString(b.default_url, b.pc_url, b.url, b.android_url, b.ios_url);
    if (url) return url;
  }
  return undefined;
}

function nestedCardText(value: unknown): string | undefined {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    const str = String(value);
    return str.trim() ? str : undefined;
  }
  if (Array.isArray(value)) {
    const parts = value.map(nestedCardText).filter((part): part is string => Boolean(part));
    return parts.length > 0 ? parts.join('') : undefined;
  }
  if (!value || typeof value !== 'object') return undefined;

  const rec = value as Record<string, unknown>;
  const textObj = rec.text && typeof rec.text === 'object' ? (rec.text as Record<string, unknown>) : undefined;
  const propObj = rec.property && typeof rec.property === 'object' ? (rec.property as Record<string, unknown>) : undefined;
  const direct = firstNonEmptyString(
    textObj?.content, textObj?.text, rec.content, propObj?.content,
    typeof rec.text === 'string' ? rec.text : undefined,
  );
  if (direct) return direct;

  for (const children of [propObj?.elements, rec.elements, propObj?.markdownElements, rec.markdownElements]) {
    if (!Array.isArray(children) || children.length === 0) continue;
    const nested = nestedCardText(children);
    if (nested) return nested;
  }
  return undefined;
}

function extractCardHeaderTagTexts(header: unknown): string[] {
  if (!header || typeof header !== 'object') return [];
  const rec = header as Record<string, unknown>;
  const groups: unknown[] = [rec.text_tag_list];
  if (rec.i18n_text_tag_list && typeof rec.i18n_text_tag_list === 'object') {
    groups.push(...Object.values(rec.i18n_text_tag_list as Record<string, unknown>));
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    if (!Array.isArray(group)) continue;
    for (const tag of group) {
      const tagObj = tag && typeof tag === 'object' ? (tag as Record<string, unknown>) : undefined;
      const text = nestedCardText(tagObj?.text ?? tag)?.trim();
      if (!text || seen.has(text)) continue;
      seen.add(text);
      result.push(text);
    }
  }
  return result;
}

function cardTableCellText(value: unknown): string {
  return (nestedCardText(value) ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/\n/g, '<br>');
}

function extractTableMarkdown(el: Record<string, unknown>): string | null {
  if (!Array.isArray(el.columns) || el.columns.length === 0) return null;
  const columns = el.columns.map((column: unknown, index: number) => {
    const col = column && typeof column === 'object' ? (column as Record<string, unknown>) : {};
    return {
      key: typeof col.name === 'string' && col.name ? col.name : `c${index}`,
      label: cardTableCellText(col.display_name) || `列 ${index + 1}`,
    };
  });
  const lines = [
    `| ${columns.map((c) => c.label).join(' | ')} |`,
    `| ${columns.map(() => '---').join(' | ')} |`,
  ];
  for (const row of Array.isArray(el.rows) ? el.rows : []) {
    const cells = columns.map((col, idx) =>
      cardTableCellText(
        Array.isArray(row) ? row[idx] : row && typeof row === 'object' ? (row as Record<string, unknown>)[col.key] : undefined,
      ),
    );
    lines.push(`| ${cells.join(' | ')} |`);
  }
  return lines.join('\n');
}

function formatSelectElement(node: Record<string, unknown>): string {
  const ph = nestedCardText(node.placeholder)?.trim();
  const opts = Array.isArray(node.options)
    ? node.options.map((o) => nestedCardText((o as Record<string, unknown>)?.text)?.trim()).filter(Boolean)
    : [];
  const head = ph ? `[下拉: ${ph}` : '[下拉';
  return opts.length > 0 ? `${head} | 选项: ${opts.join(' / ')}]` : `${head}]`;
}

function stripInlineMarkup(s: string): string {
  return s.replace(/<\/?[a-z_]+[^>]*>/gi, '').replace(/\*\*/g, '');
}

function normalizeForDedup(s: string): string {
  return stripInlineMarkup(s)
    .replace(/\((https?:[^)]+)\)/g, '')
    .replace(/\s+/g, '')
    .replace(/[，,：:。.[\]()（）|/、]/g, '');
}

function findLabelValue(strippedA: string, label: string): string {
  const idx = strippedA.indexOf(label);
  return idx < 0 ? '' : (strippedA.slice(idx + label.length).split('\n')[0]?.trim() ?? '');
}

function extractFormatALines(
  rootElements: unknown[],
  lines: string[],
  mediaRefs: FeishuMediaRef[],
  botOpenId: string | null,
): void {
  for (const paragraph of rootElements) {
    if (!Array.isArray(paragraph)) continue;
    const textNodes: string[] = [];
    const buttons: string[] = [];
    for (const rawNode of paragraph) {
      if (!rawNode || typeof rawNode !== 'object') continue;
      const node = rawNode as Record<string, unknown>;
      const tag = typeof node.tag === 'string' ? node.tag : '';
      if (tag === 'text' && typeof node.text === 'string') {
        textNodes.push(node.text);
      } else if (tag === 'a') {
        const t = typeof node.text === 'string' ? node.text : '';
        const href = typeof node.href === 'string' ? node.href : '';
        if (t && href && t !== href) textNodes.push(`[${t}](${href})`);
        else if (t || href) textNodes.push(t || href);
      } else if (tag === 'at') {
        const userId = typeof node.user_id === 'string' ? node.user_id.trim() : '';
        if (botOpenId && userId === botOpenId) continue;
        if (userId === 'all') textNodes.push('@所有人');
        else textNodes.push(`@${firstNonEmptyString(node.user_name) ?? 'unknown'}`);
      } else if (tag === 'img' || tag === 'image') {
        const key = firstNonEmptyString(node.image_key, node.img_key);
        if (key) pushUniqueMediaRef(mediaRefs, { kind: 'image', key });
      } else if (tag === 'button') {
        const btnText = nestedCardText(node.text)?.trim();
        if (btnText) {
          const url = buttonOpenUrl(node);
          buttons.push(url ? `[${btnText}](${url})` : `[${btnText}]`);
        }
      } else if (tag === 'input') {
        const ph = nestedCardText(node.placeholder)?.trim();
        if (ph) buttons.push(`[输入框: ${ph}]`);
      } else if (tag === 'select_static' || tag === 'multi_select_static' || tag === 'overflow') {
        buttons.push(formatSelectElement(node));
      }
    }
    const line = textNodes.join('').trim();
    if (line) lines.push(line);
    if (buttons.length > 0) lines.push(buttons.join(' '));
  }
}

function extractFormatBElement(
  el: unknown,
  lines: string[],
  mediaRefs: FeishuMediaRef[],
  depth = 0,
): void {
  if (depth > 10 || !el || typeof el !== 'object') return;
  if (Array.isArray(el)) {
    for (const child of el) extractFormatBElement(child, lines, mediaRefs, depth + 1);
    return;
  }
  const rec = el as Record<string, unknown>;
  const tag = typeof rec.tag === 'string' ? rec.tag : '';

  if (tag === 'div' || tag === 'markdown' || tag === 'lark_md' || tag === 'plain_text') {
    const textObj = rec.text && typeof rec.text === 'object' ? (rec.text as Record<string, unknown>) : undefined;
    const text = firstNonEmptyString(
      textObj?.content, textObj?.text, rec.content, typeof rec.text === 'string' ? rec.text : undefined,
    );
    if (text) lines.push(text);
  } else if (tag === 'text' && typeof rec.text === 'string' && rec.text.trim()) {
    lines.push(rec.text.trim());
  } else if (tag === 'table') {
    const table = extractTableMarkdown(rec);
    if (table) lines.push(table);
  } else if (tag === 'button') {
    const btnText = nestedCardText(rec.text)?.trim();
    if (btnText) {
      const url = buttonOpenUrl(rec);
      lines.push(url ? `[${btnText}](${url})` : `[${btnText}]`);
    }
  } else if (tag === 'input') {
    const ph = nestedCardText(rec.placeholder)?.trim();
    if (ph) lines.push(`[输入框: ${ph}]`);
  } else if (tag === 'select_static' || tag === 'multi_select_static' || tag === 'overflow') {
    lines.push(formatSelectElement(rec));
  } else if (tag === 'img' || tag === 'image') {
    const key = firstNonEmptyString(rec.image_key, rec.img_key);
    if (key) pushUniqueMediaRef(mediaRefs, { kind: 'image', key });
    const alt = nestedCardText(rec.alt)?.trim();
    if (alt) lines.push(`[图片: ${alt}]`);
  } else if (tag === 'note' && Array.isArray(rec.elements)) {
    const noteTexts: string[] = [];
    for (const item of rec.elements) {
      if (!item || typeof item !== 'object') continue;
      const n = item as Record<string, unknown>;
      if (n.tag === 'img' || n.tag === 'image') {
        const key = firstNonEmptyString(n.image_key, n.img_key);
        if (key) pushUniqueMediaRef(mediaRefs, { kind: 'image', key });
        continue;
      }
      const txt = nestedCardText(n)?.trim();
      if (txt) noteTexts.push(txt);
    }
    if (noteTexts.length > 0) lines.push(noteTexts.join(' '));
  } else if (!tag && rec.text && typeof rec.text === 'object') {
    const val = nestedCardText(rec.text)?.trim();
    if (val) lines.push(val);
  }

  if (Array.isArray(rec.fields)) {
    for (const field of rec.fields) {
      if (!field || typeof field !== 'object') continue;
      const f = field as Record<string, unknown>;
      const t = nestedCardText(f.text ?? f)?.trim();
      if (t) lines.push(t);
    }
  }
  if (rec.extra) extractFormatBElement(rec.extra, lines, mediaRefs, depth + 1);
  if (tag !== 'table' && Array.isArray(rec.columns)) {
    for (const col of rec.columns) {
      if (col && typeof col === 'object' && Array.isArray((col as Record<string, unknown>).elements)) {
        extractFormatBElement((col as Record<string, unknown>).elements, lines, mediaRefs, depth + 1);
      }
    }
  }
  if (Array.isArray(rec.actions)) extractFormatBElement(rec.actions, lines, mediaRefs, depth + 1);
  if (Array.isArray(rec.elements) && tag !== 'note') extractFormatBElement(rec.elements, lines, mediaRefs, depth + 1);
}

@Injectable()
export class FeishuCardPolicy {
  static unwrapUserDslContent(rawContent: string): string | null {
    try {
      const outer = JSON.parse(rawContent) as { user_dsl?: unknown };
      if (typeof outer?.user_dsl !== 'string') return null;
      const inner = JSON.parse(outer.user_dsl) as Record<string, unknown> | null;
      if (!inner || typeof inner !== 'object') return null;
      if (!inner.body && !inner.elements && !inner.header) return null;
      return JSON.stringify(inner);
    } catch {
      return null;
    }
  }

  static cardContentHasUpgradeFallback(content: string): boolean {
    return typeof content === 'string' && content.includes(CARD_UPGRADE_FALLBACK);
  }

  static isPureCardUpgradeFallback(content: string): boolean {
    if (typeof content !== 'string') return false;
    const stripped = content.replace(/^(?:\s*\[(?:图片|文件)[^\]]*\])+/, '').trimStart();
    return stripped.startsWith(CARD_UPGRADE_FALLBACK);
  }

  static mergeCardText(textA: string, textB: string): string {
    const markHoles = (t: string) =>
      t.split('\n').map((l) => (FeishuCardPolicy.isPureCardUpgradeFallback(l) ? CARD_EMBEDDED_PLACEHOLDER : l)).join('\n');

    const a = (textA || '').trim();
    const b = (textB || '').trim();
    if (!b || FeishuCardPolicy.isPureCardUpgradeFallback(b)) return markHoles(a) || a;
    if (!a || FeishuCardPolicy.isPureCardUpgradeFallback(a)) return markHoles(b) || b;

    const aLines = a.split('\n');
    const aHoleCount = aLines.filter((l) => FeishuCardPolicy.isPureCardUpgradeFallback(l)).length;
    const strippedA = stripInlineMarkup(a);
    const baseLines = b.split('\n').filter((l) => !FeishuCardPolicy.isPureCardUpgradeFallback(l));
    const bAll = baseLines.map(normalizeForDedup).join('');

    const metadataKind = (line: string): 'card' | 'tag' | undefined =>
      /^\[卡片(?::[^\]]+)?\]$/.test(line.trim()) ? 'card' : /^\[标签:[^\]]+\]$/.test(line.trim()) ? 'tag' : undefined;
    const bHasCardMetadata = baseLines.some((line) => metadataKind(line) === 'card');
    const bTagMetadata = new Set(baseLines.filter((l) => metadataKind(l) === 'tag').map(normalizeForDedup).filter(Boolean));
    const seenMetadata = new Set<string>();
    const missingMetadata = aLines.filter((line) => {
      const kind = metadataKind(line);
      if (!kind) return false;
      const key = normalizeForDedup(line);
      if ((kind === 'card' && bHasCardMetadata) || (kind === 'tag' && bTagMetadata.has(key)) || !key || seenMetadata.has(key)) {
        return false;
      }
      seenMetadata.add(key);
      return true;
    });

    const filled = baseLines.map((line) => {
      const m = stripInlineMarkup(line).trimEnd().match(/^([^[\]\n]{1,16}?[:：])$/);
      if (!m?.[1]) return line;
      const value = findLabelValue(strippedA, m[1]);
      if (!value) return line;
      const normValue = normalizeForDedup(value);
      return normValue && bAll.includes(normValue) ? line : `${line.replace(/\s*$/, '')} ${value}`;
    });

    const missingCards = missingMetadata.filter((l) => metadataKind(l) === 'card');
    const missingTags = missingMetadata.filter((l) => metadataKind(l) === 'tag');
    if (missingCards.length > 0) filled.unshift(...missingCards);
    if (missingTags.length > 0) {
      let lastCardIdx = -1;
      for (let i = 0; i < filled.length; i += 1) {
        if (metadataKind(filled[i] ?? '') === 'card') lastCardIdx = i;
      }
      filled.splice(lastCardIdx + 1, 0, ...missingTags);
    }
    if (aHoleCount > 0) filled.push(CARD_EMBEDDED_PLACEHOLDER);
    return filled.join('\n');
  }

  static extractInteractiveCard(
    rawContent: string,
    botOpenId: string | null,
  ): { lines: string[]; mediaRefs: FeishuMediaRef[]; isTemplate: boolean } {
    const normalized = FeishuCardPolicy.unwrapUserDslContent(rawContent) ?? rawContent;
    const card = JSON.parse(normalized) as Record<string, unknown>;
    const mediaRefs: FeishuMediaRef[] = [];

    if (card.type === 'template' && !card.body && !card.elements) {
      return { lines: ['[卡片 (模板)]'], mediaRefs, isTemplate: true };
    }

    const lines: string[] = [];
    const header = card.header as Record<string, unknown> | undefined;
    const title = nestedCardText(card.title)?.trim() ?? nestedCardText(header?.title)?.trim();
    if (title) lines.push(title);
    for (const tagText of extractCardHeaderTagTexts(header)) lines.push(`[标签: ${tagText}]`);

    const body = card.body as { elements?: unknown } | undefined;
    const rootElements = Array.isArray(body?.elements)
      ? body.elements
      : Array.isArray(card.elements)
        ? card.elements
        : null;
    if (rootElements) {
      if (rootElements.length > 0 && Array.isArray(rootElements[0])) {
        extractFormatALines(rootElements, lines, mediaRefs, botOpenId);
      } else {
        extractFormatBElement(rootElements, lines, mediaRefs, 0);
      }
    }

    return {
      lines: lines.filter((l, idx) => Boolean(l) && l !== lines[idx - 1]),
      mediaRefs,
      isTemplate: false,
    };
  }
}

export const unwrapUserDslContent = FeishuCardPolicy.unwrapUserDslContent;
export const cardContentHasUpgradeFallback = FeishuCardPolicy.cardContentHasUpgradeFallback;
export const isPureCardUpgradeFallback = FeishuCardPolicy.isPureCardUpgradeFallback;
export const mergeCardText = FeishuCardPolicy.mergeCardText;
