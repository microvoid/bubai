import { Injectable } from '@nestjs/common';
import { extractSubstantiveTextFromMessage } from '@bubx/bot-adapters/workshop';
import type { ChannelAutoTitleConfig } from '../../../config/app-config.service.js';
import { ChannelNamePolicy } from './channel-name.policy.js';

export interface ChannelTitleSummarizeInput {
  content: string;
  attachments?: unknown;
}

export interface ChannelTitleSummarizeResult {
  title: string;
  source: 'llm' | 'heuristic';
}

const AUTO_TITLE_MAX_LENGTH = 32;
const CJK_TARGET_LENGTH = 18;
const MAX_SHORT_CJK_EXTENSION_LENGTH = 3;
const LATIN_MAX_WORDS = 5;

const LEADING_MENTION_RE =
  /^(?:@\[[^\]\r\n]{1,40}\][ \t]*[^\s,，:：;；!！?？。]+|@[^\s,，:：;；!！?？。]+)(?:[,，:：;；!！?？。]+|\s+|$)/u;

const INLINE_MENTION_RE =
  /(^|[\s,，:：;；(（])(?:@\[[^\]\r\n]{1,40}\][ \t]*[^\s,，:：;；!！?？。]+|@[^\s,，:：;；!！?？。]+)/gu;

const CJK_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

// Characters that commonly form a real compound word after `下` (e.g. 下游, 下载, 下单, 下线, 下拉).
const DOWN_COMPOUND_NEXT =
  '游|载|单|线|拉|降|发|沉|架|钻|推|移|放|传|达|属|级|层|限|标|划|面|方|边|端|角|文|班|午|周|月|次|步|一|跌|半|去|来|头|潜|置|调|溢';

const ACTION_VERBS_PATTERN =
  '排查|修复|检查|分析|优化|确认|定位|处理|解决|调试|测试|整理|重构|升级|更新|部署|配置|调整|清理|核对|验证|补充|修改|审查|评审|梳理|汇总|总结|解释|说明|对比|同步|迁移|回滚|重启|安装|卸载|执行|运行|编译|构建|发布|设计|实现|编写|查看';

const POLITE_PREFIX_RES: readonly RegExp[] = [
  /^(?:你好|您好|嗨|哈喽|hello|hi|hey)(?:\s+there)?[\s,，!！:：~～]+/iu,
  /^(?:could\s+you|can\s+you|would\s+you)\s+(?:please\s+)?/i,
  /^please\s+/i,
  /^help\s+me\s+(?:to\s+)?/i,
  /^(?:i\s+want\s+to|i\s+would\s+like\s+to|i['’]d\s+like\s+to|i\s+need\s+(?:you\s+)?to|let['’]s)\s+/i,
  /^(?:请帮我|请帮忙|麻烦你帮我|麻烦帮我|能不能帮我|能否帮我|可以帮我|帮我|帮忙|麻烦你|麻烦|请问一下|请问|能不能|能否|我想问一下|我想了解|我想知道|我想|请)[\s,，:：]*/u,
  new RegExp(
    `^(?:看看|看一看|看一下|看下(?!${DOWN_COMPOUND_NEXT})|查一下|查查)[\\s,，:：]*`,
    'u',
  ),
];

const VERB_FILLER_RES: readonly RegExp[] = [
  new RegExp(`(${ACTION_VERBS_PATTERN})\\s*一下`, 'gu'),
  /^(修|改|测)\s*一下/u,
  new RegExp(`(${ACTION_VERBS_PATTERN})\\s*下(?!${DOWN_COMPOUND_NEXT})`, 'gu'),
  new RegExp(`^(修|改|测)\\s*下(?!${DOWN_COMPOUND_NEXT})`, 'u'),
];
const INLINE_LOOK_FILLER_RE = new RegExp(`(?:看一下|看下(?!${DOWN_COMPOUND_NEXT}))`, 'gu');

const TRAILING_PUNCT_RE = /[\s,，:：~～…]+$/u;
const TRAILING_MODAL_PARTICLE_RE = /(?<!贴|酒|网|水|清|氧)(?:吧|呢|吗|呀|啊|嘛)[\s,，:：~～…]*$/u;
const TRAILING_LOOK_OR_YIXIA_RE = /(?:看一下|看下|(?<!看)一下)[\s,，:：~～…]*$/u;
const TRAILING_DE_SUFFIX_RE = /(?:的问题|的情况)[\s,，:：~～…]*$/u;
const TRAILING_WENTI_RE =
  /(?<!的|这|这个|该|此|那|那个|什么|啥|哪些|几个|一个|有个|有|没|没有|出|报|遇到|出现|存在|常见|主要|关键|核心|已知|遗留|历史)问题[\s,，:：~～…]*$/u;
const TRAILING_MODAL_RES: readonly RegExp[] = [TRAILING_PUNCT_RE, TRAILING_MODAL_PARTICLE_RE];
const TRAILING_FILLER_RES: readonly RegExp[] = [
  TRAILING_PUNCT_RE,
  TRAILING_MODAL_PARTICLE_RE,
  TRAILING_LOOK_OR_YIXIA_RE,
  TRAILING_DE_SUFFIX_RE,
  TRAILING_WENTI_RE,
];
const BARE_ACTION_VERB_RE = new RegExp(`^(?:${ACTION_VERBS_PATTERN}|看|查|修|改|测)$`, 'u');
const DANGLING_CJK_PARTICLE_RE = /^[的地得和与及或在把被将对从向给让于为之按就]$/u;

function hasSubstantiveChars(text: string): boolean {
  return text.replace(/[\s\p{P}\p{S}]+/gu, '').length > 0;
}

function isNonCjkWordChar(ch: string): boolean {
  return ch.length > 0 && ch !== '-' && !CJK_SCRIPT_RE.test(ch);
}

function computeVisualWeight(chars: readonly string[], end: number): number {
  let weight = 0;
  for (let i = 0; i < end; i += 1) {
    weight += CJK_SCRIPT_RE.test(chars[i]!) ? 1 : 0.5;
  }
  return weight;
}

function stripLeadingMentions(raw: string): string {
  let text = raw.trimStart();
  while (text.startsWith('@')) {
    const match = LEADING_MENTION_RE.exec(text);
    if (!match) break;
    text = text.slice(match[0].length).trimStart();
  }
  return text;
}

function extractFirstAttachmentHint(attachments: unknown): string {
  if (!Array.isArray(attachments)) return '';
  for (const item of attachments) {
    if (!item || typeof item !== 'object') continue;
    const record = item as { name?: unknown; filename?: unknown };
    const rawName = typeof record.name === 'string' ? record.name : record.filename;
    if (typeof rawName !== 'string') continue;
    const base = rawName.trim().split(/[/\\]/).pop()?.trim() ?? '';
    if (!base) continue;
    const lastDot = base.lastIndexOf('.');
    const stem = lastDot > 0 ? base.slice(0, lastDot).trim() : base;
    const candidate = stem || base;
    if (hasSubstantiveChars(candidate)) {
      return candidate.replace(/\s+/g, ' ').trim();
    }
  }
  return '';
}

function stripByPatterns(
  sentence: string,
  patterns: readonly RegExp[],
  maxPasses: number,
  canAccept?: (next: string, pattern: RegExp) => boolean,
): string {
  let current = sentence.trim();
  for (let pass = 0; pass < maxPasses; pass += 1) {
    let changed = false;
    for (const pattern of patterns) {
      const next = current.replace(pattern, '').trim();
      if (next === current || !hasSubstantiveChars(next)) continue;
      if (canAccept && !canAccept(next, pattern)) continue;
      current = next;
      changed = true;
    }
    if (!changed) break;
  }
  return current;
}

function stripColloquialFillers(sentence: string): string {
  let current = sentence.trim();
  for (const pattern of VERB_FILLER_RES) {
    const next = current.replace(pattern, '$1').replace(/[ \t]{2,}/g, ' ').trim();
    if (next !== current && hasSubstantiveChars(next)) current = next;
  }
  const withoutLook = current
    .replace(INLINE_LOOK_FILLER_RE, (match, offset: number, source: string) => {
      const prevChar = offset > 0 ? (source[offset - 1] ?? '') : '';
      const nextChar = source[offset + match.length] ?? '';
      return /[a-z0-9_]/i.test(prevChar) && /[a-z0-9_]/i.test(nextChar) ? ' ' : '';
    })
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
  return withoutLook !== current && hasSubstantiveChars(withoutLook) ? withoutLook : current;
}

function cleanHeuristicSubject(sentence: string): string {
  const withoutTrailingModal = stripByPatterns(sentence, TRAILING_MODAL_RES, 4);
  const withoutPrefixes = stripByPatterns(withoutTrailingModal, POLITE_PREFIX_RES, 6);
  const withoutColloquial = stripColloquialFillers(withoutPrefixes);
  return stripByPatterns(
    withoutColloquial,
    TRAILING_FILLER_RES,
    6,
    (next, pattern) => !(pattern === TRAILING_WENTI_RE && BARE_ACTION_VERB_RE.test(next)),
  );
}

function truncateCjkSubject(core: string): string {
  const normalized = ChannelNamePolicy.normalizeChannelName(core, 96);
  const chars = Array.from(normalized);
  if (chars.length === 0) return '';

  let weight = 0;
  let end = 0;
  while (end < chars.length && end < AUTO_TITLE_MAX_LENGTH) {
    const charWeight = CJK_SCRIPT_RE.test(chars[end]!) ? 1 : 0.5;
    if (weight + charWeight > CJK_TARGET_LENGTH) break;
    weight += charWeight;
    end += 1;
  }
  if (end >= chars.length) return normalized;

  // 1. Cut inside a non-CJK word (e.g. English/numeric token): complete within max length;
  //    if the token still overflows, roll back to the previous boundary when prefix is substantial.
  if (isNonCjkWordChar(chars[end - 1] ?? '') && isNonCjkWordChar(chars[end] ?? '')) {
    let extended = end;
    while (
      extended < chars.length &&
      extended < AUTO_TITLE_MAX_LENGTH &&
      isNonCjkWordChar(chars[extended] ?? '')
    ) {
      extended += 1;
    }
    const stillCutMidToken = extended < chars.length && isNonCjkWordChar(chars[extended] ?? '');
    if (stillCutMidToken) {
      let tokenStart = end - 1;
      while (tokenStart > 0 && isNonCjkWordChar(chars[tokenStart - 1] ?? '')) tokenStart -= 1;
      let prefixEnd = tokenStart;
      while (prefixEnd > 0 && chars[prefixEnd - 1] === '-') prefixEnd -= 1;
      end = prefixEnd > 0 && computeVisualWeight(chars, prefixEnd) >= 4 ? prefixEnd : extended;
    } else {
      end = extended;
    }
  } else if (CJK_SCRIPT_RE.test(chars[end - 1] ?? '') && CJK_SCRIPT_RE.test(chars[end] ?? '')) {
    // 2. Cut mid-CJK run: never leave an orphaned single CJK char (e.g. "-超" from "-超时").
    //    Complete short CJK fragments (<= 3 chars, <= max length); else roll back cleanly.
    let cjkRunStart = end - 1;
    while (cjkRunStart > 0 && CJK_SCRIPT_RE.test(chars[cjkRunStart - 1] ?? '')) cjkRunStart -= 1;
    let cjkRunEnd = end;
    while (cjkRunEnd < chars.length && CJK_SCRIPT_RE.test(chars[cjkRunEnd] ?? '')) cjkRunEnd += 1;
    const cjkRunLen = end - cjkRunStart;
    const fullCjkRunLen = cjkRunEnd - cjkRunStart;

    if (cjkRunLen === 1) {
      if (fullCjkRunLen <= MAX_SHORT_CJK_EXTENSION_LENGTH && cjkRunEnd <= AUTO_TITLE_MAX_LENGTH) {
        end = cjkRunEnd;
      } else if (cjkRunStart > 0) {
        end = cjkRunStart;
      }
    } else if (
      cjkRunStart > 0 &&
      cjkRunLen === 2 &&
      fullCjkRunLen === MAX_SHORT_CJK_EXTENSION_LENGTH &&
      cjkRunEnd <= AUTO_TITLE_MAX_LENGTH
    ) {
      end = cjkRunEnd;
    }
  }

  while (end > 0 && chars[end - 1] === '-') end -= 1;
  if (end >= 2 && chars[end - 2] === '-' && DANGLING_CJK_PARTICLE_RE.test(chars[end - 1] ?? '')) {
    end -= 2;
    while (end > 0 && chars[end - 1] === '-') end -= 1;
  }

  return chars.slice(0, end).join('').replace(/-+$/g, '');
}

@Injectable()
export class ChannelTitleSummarizerPolicy {
  static extractSubstantiveMessageText(content: string, attachments?: unknown): string {
    const raw = typeof content === 'string' ? content : '';
    const unwrapped = extractSubstantiveTextFromMessage(raw) || raw;
    const stripped = stripLeadingMentions(unwrapped)
      .replace(/\r\n?/g, '\n')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    if (stripped && hasSubstantiveChars(stripped)) {
      return stripped;
    }
    return extractFirstAttachmentHint(attachments);
  }

  static buildHeuristicChannelTitle(content: string, attachments?: unknown): string | null {
    const substantive = ChannelTitleSummarizerPolicy.extractSubstantiveMessageText(
      content,
      attachments,
    );
    if (!substantive) return null;

    const withoutFencedBlocks = substantive.replace(/```[\s\S]*?```/g, ' ');
    let text = hasSubstantiveChars(withoutFencedBlocks)
      ? withoutFencedBlocks
      : substantive.replace(/```[^\n]*\n?/g, ' ').replace(/```/g, ' ');

    text = text
      .replace(/`+/g, '')
      .replace(INLINE_MENTION_RE, '$1')
      .replace(/\bhttps?:\/\/(?:www\.)?/gi, '');

    const firstLine =
      text
        .split('\n')
        .map((line) => line.replace(/^\s*(?:[#>*+-]|\d+\.)\s+/g, '').trim())
        .find((line) => hasSubstantiveChars(line)) ?? '';
    if (!firstLine) return null;

    const firstSentence =
      firstLine
        .split(/[。！？!?；;]+|(?<!\d)\.(?:\s+|$)/)
        .map((part) => part.trim())
        .find((part) => hasSubstantiveChars(part)) ?? firstLine;

    const core = cleanHeuristicSubject(firstSentence);
    if (!hasSubstantiveChars(core)) return null;

    let rawTitle: string;
    if (CJK_SCRIPT_RE.test(core)) {
      rawTitle = truncateCjkSubject(core);
    } else {
      const words = core.match(/[\p{L}\p{N}_]+/gu) ?? [];
      const selected: string[] = [];
      let totalLen = 0;
      for (const word of words.slice(0, LATIN_MAX_WORDS)) {
        const wordLen = Array.from(word).length;
        const nextLen = selected.length === 0 ? wordLen : totalLen + 1 + wordLen;
        if (selected.length > 0 && nextLen > AUTO_TITLE_MAX_LENGTH) break;
        selected.push(word);
        totalLen = nextLen;
      }
      rawTitle = selected.join('-');
    }

    const normalized = ChannelNamePolicy.normalizeChannelName(rawTitle, AUTO_TITLE_MAX_LENGTH);
    return normalized || null;
  }

  static async summarizeChannelTitle(
    input: ChannelTitleSummarizeInput,
    config: Partial<ChannelAutoTitleConfig> = {},
    fetchImpl?: typeof fetch,
  ): Promise<ChannelTitleSummarizeResult | null> {
    const substantive = ChannelTitleSummarizerPolicy.extractSubstantiveMessageText(
      input.content,
      input.attachments,
    );
    if (!substantive) return null;

    if (config.endpoint && config.apiKey) {
      try {
        const fetchFn = fetchImpl ?? fetch;
        const timeoutMs =
          typeof config.timeoutMs === 'number' && Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
            ? config.timeoutMs
            : 5000;
        const res = await fetchFn(config.endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${config.apiKey}`,
          },
          body: JSON.stringify({
            model: config.model || 'gpt-4o-mini',
            temperature: 0.2,
            max_tokens: 40,
            messages: [
              {
                role: 'system',
                content:
                  'Generate a concise channel title summarizing the user message. ' +
                  'Follow the language of the message (4-12 characters for Chinese/CJK, 2-5 words for English/other languages). ' +
                  'Return ONLY the title text without quotes, #, markdown, or extra punctuation.',
              },
              {
                role: 'user',
                content: substantive.slice(0, 1000),
              },
            ],
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });

        if (res.ok) {
          const body = (await res.json()) as {
            choices?: Array<{ message?: { content?: string | null } }>;
          };
          const rawContent = body?.choices?.[0]?.message?.content?.trim() ?? '';
          const firstLine =
            rawContent
              .split(/\r?\n/)
              .map((line) => line.trim())
              .find(Boolean) ?? '';
          const normalized = ChannelNamePolicy.normalizeChannelName(
            firstLine,
            AUTO_TITLE_MAX_LENGTH,
          );
          if (normalized && !normalized.startsWith('untitled')) {
            return { title: normalized, source: 'llm' };
          }
        }
      } catch {
        // Silent fallback to heuristic summarizer below.
      }
    }

    const fallback = ChannelTitleSummarizerPolicy.buildHeuristicChannelTitle(
      input.content,
      input.attachments,
    );
    if (!fallback) return null;
    return { title: fallback, source: 'heuristic' };
  }
}
