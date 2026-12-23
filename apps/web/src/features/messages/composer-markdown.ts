import { Fragment, Slice, type Mark, type Node as PMNode, type Schema } from 'prosemirror-model';
import { Plugin, TextSelection, type Command, type EditorState, type Transaction } from 'prosemirror-state';
import { Decoration, DecorationSet } from 'prosemirror-view';

export const MAX_LIST_INDENT = 4;

const HTTP_URL_RE = /^https?:\/\/[^\s<>()]+$/i;

const MARKDOWN_HINT_RE =
  /(^|\n)[ \t]*(```|> |[-*+] |\d+\. )|\*\*[^*\n]+\*\*|(?<!\*)\*[^*\n]+\*(?!\*)|~~[^~\n]+~~|\|\|[^|\n]+\|\||`[^`\n]+`|\[[^\]]+\]\(https?:\/\/[^)\s]+\)/;

const ROMAN_NUMERALS: ReadonlyArray<readonly [number, string]> = [
  [1000, 'm'],
  [900, 'cm'],
  [500, 'd'],
  [400, 'cd'],
  [100, 'c'],
  [90, 'xc'],
  [50, 'l'],
  [40, 'xl'],
  [10, 'x'],
  [9, 'ix'],
  [5, 'v'],
  [4, 'iv'],
  [1, 'i'],
];

export type ListKind = 'ordered' | 'bullet';

export interface ListBlockMeta {
  index: number;
  offset: number;
  node: PMNode;
  kind: ListKind | null;
  rawIndent: number;
  effectiveIndent: number;
  orderedDepth: number;
  orderIndex: number;
  marker: string;
  prefixSpaces: number;
  childSpaces: number;
}

interface ListStackFrame {
  kind: ListKind;
  count: number;
  prefixSpaces: number;
  childSpaces: number;
}

export function isListItemType(typeName: string): boolean {
  return typeName === 'ordered_list_item' || typeName === 'bullet_list_item';
}

export function clampListIndent(value: unknown): number {
  const raw = Number(value ?? 0);
  if (!Number.isFinite(raw)) return 0;
  return Math.max(0, Math.min(MAX_LIST_INDENT, Math.trunc(raw)));
}

export function getListItemIndent(node: PMNode): number {
  return clampListIndent(node.attrs?.indent);
}

function toLowerAlpha(index: number): string {
  let num = Math.max(1, Math.trunc(index));
  let result = '';
  while (num > 0) {
    num -= 1;
    result = String.fromCharCode(97 + (num % 26)) + result;
    num = Math.floor(num / 26);
  }
  return result;
}

function toLowerRoman(index: number): string {
  let num = Math.max(1, Math.trunc(index));
  if (num >= 4000) return String(num);
  let result = '';
  for (const [value, symbol] of ROMAN_NUMERALS) {
    while (num >= value) {
      result += symbol;
      num -= value;
    }
  }
  return result;
}

/**
 * Formats an ordered list marker matching standard CSS nested `<ol>` cycles:
 * depth 0 -> decimal (`1`), depth 1 -> lower-alpha (`a`), depth 2 -> lower-roman (`i`),
 * then repeats (`1` -> `a` -> `i`).
 */
export function formatOrderedMarker(index: number, orderedDepth: number): string {
  const safeIndex = Math.max(1, Math.trunc(index));
  const cycle = ((orderedDepth % 3) + 3) % 3;
  if (cycle === 1) return toLowerAlpha(safeIndex);
  if (cycle === 2) return toLowerRoman(safeIndex);
  return String(safeIndex);
}

/**
 * Single source of truth for effective list depth, per-level counters, display markers,
 * and CommonMark-compliant indentation columns across both composer decorations and
 * Markdown serialization.
 */
export function computeDocListMetadata(
  doc: Pick<PMNode, 'forEach'>,
): ListBlockMeta[] {
  const metas: ListBlockMeta[] = [];
  const stack: ListStackFrame[] = [];

  doc.forEach((node, offset, index) => {
    if (!isListItemType(node.type.name)) {
      stack.length = 0;
      metas.push({
        index,
        offset,
        node,
        kind: null,
        rawIndent: -1,
        effectiveIndent: -1,
        orderedDepth: 0,
        orderIndex: 0,
        marker: '',
        prefixSpaces: 0,
        childSpaces: 0,
      });
      return;
    }

    const kind: ListKind = node.type.name === 'ordered_list_item' ? 'ordered' : 'bullet';
    const rawIndent = getListItemIndent(node);
    const effectiveIndent = Math.min(rawIndent, stack.length, MAX_LIST_INDENT);

    if (effectiveIndent < stack.length) {
      stack.length = effectiveIndent + 1;
      if (stack[effectiveIndent]!.kind !== kind) {
        const prefixSpaces =
          effectiveIndent === 0 ? 0 : stack[effectiveIndent - 1]!.childSpaces;
        stack[effectiveIndent] = {
          kind,
          count: 0,
          prefixSpaces,
          childSpaces: prefixSpaces,
        };
      }
    } else {
      const prefixSpaces =
        effectiveIndent === 0 ? 0 : stack[effectiveIndent - 1]!.childSpaces;
      stack.push({
        kind,
        count: 0,
        prefixSpaces,
        childSpaces: prefixSpaces,
      });
    }

    const frame = stack[effectiveIndent]!;
    let orderedDepth = 0;
    for (let d = 0; d < effectiveIndent; d += 1) {
      if (stack[d]!.kind === 'ordered') orderedDepth += 1;
    }

    if (kind === 'ordered') {
      frame.count += 1;
      const marker = formatOrderedMarker(frame.count, orderedDepth);
      const mdMarkerLength = String(frame.count).length + 2; // e.g. "1. " (3), "10. " (4)
      frame.childSpaces = frame.prefixSpaces + mdMarkerLength;
      metas.push({
        index,
        offset,
        node,
        kind,
        rawIndent,
        effectiveIndent,
        orderedDepth,
        orderIndex: frame.count,
        marker,
        prefixSpaces: frame.prefixSpaces,
        childSpaces: frame.childSpaces,
      });
    } else {
      frame.childSpaces = frame.prefixSpaces + 2; // "- "
      metas.push({
        index,
        offset,
        node,
        kind,
        rawIndent,
        effectiveIndent,
        orderedDepth,
        orderIndex: 0,
        marker: '-',
        prefixSpaces: frame.prefixSpaces,
        childSpaces: frame.childSpaces,
      });
    }
  });

  return metas;
}

function measureLeadingColumns(whitespace: string): number {
  let col = 0;
  for (const ch of whitespace) {
    if (ch === '\t') {
      col += 4 - (col % 4);
    } else {
      col += 1;
    }
  }
  return col;
}

function parseInlineMarkdown(text: string, schema: Schema): PMNode[] {
  const nodes: PMNode[] = [];
  const pattern =
    /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(~~[^~\n]+~~)|(\|\|[^|\n]+\|\|)|(\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\))|((?<!\*)\*[^*\n]+\*(?!\*))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  const pushText = (value: string, marks?: readonly Mark[]) => {
    if (!value) return;
    nodes.push(schema.text(value, marks));
  };

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      pushText(text.slice(lastIndex, match.index));
    }
    const [full, codeRaw, boldRaw, strikeRaw, spoilerRaw, , linkLabel, linkHref, italicRaw] = match;
    if (codeRaw && schema.marks.code) {
      pushText(codeRaw.slice(1, -1), [schema.marks.code.create()]);
    } else if (boldRaw && schema.marks.bold) {
      pushText(boldRaw.slice(2, -2), [schema.marks.bold.create()]);
    } else if (strikeRaw && schema.marks.strike) {
      pushText(strikeRaw.slice(2, -2), [schema.marks.strike.create()]);
    } else if (spoilerRaw && schema.marks.spoiler) {
      pushText(spoilerRaw.slice(2, -2), [schema.marks.spoiler.create()]);
    } else if (linkLabel && linkHref && schema.marks.link) {
      pushText(linkLabel, [schema.marks.link.create({ href: linkHref })]);
    } else if (italicRaw && schema.marks.italic) {
      pushText(italicRaw.slice(1, -1), [schema.marks.italic.create()]);
    } else {
      pushText(full);
    }
    lastIndex = match.index + full.length;
  }

  if (lastIndex < text.length) {
    pushText(text.slice(lastIndex));
  }
  return nodes;
}

export function looksLikeMarkdown(text: string): boolean {
  return MARKDOWN_HINT_RE.test(text);
}

export function isHttpUrl(text: string): boolean {
  return HTTP_URL_RE.test(text.trim());
}

export function parseMarkdownToSlice(rawText: string, schema: Schema): Slice {
  const normalized = rawText.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const blocks: PMNode[] = [];
  const indentStack: number[] = [];
  let i = 0;

  const resolveListIndent = (leadingWhitespace: string): number => {
    const col = measureLeadingColumns(leadingWhitespace);
    while (indentStack.length > 0 && col < indentStack[indentStack.length - 1]!) {
      indentStack.pop();
    }
    if (indentStack.length === 0) {
      indentStack.push(col);
      return 0;
    }
    const top = indentStack[indentStack.length - 1]!;
    if (col === top) {
      return indentStack.length - 1;
    }
    if (indentStack.length - 1 < MAX_LIST_INDENT) {
      indentStack.push(col);
      return indentStack.length - 1;
    }
    return MAX_LIST_INDENT;
  };

  while (i < lines.length) {
    const line = lines[i]!;
    const fenceMatch = line.match(/^```(.*)$/);
    if (fenceMatch && schema.nodes.code_block) {
      indentStack.length = 0;
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i]!)) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const codeText = codeLines.join('\n');
      blocks.push(
        schema.nodes.code_block.create(
          null,
          codeText ? [schema.text(codeText)] : [],
        ),
      );
      continue;
    }

    const quoteMatch = line.match(/^>\s?(.*)$/);
    if (quoteMatch && schema.nodes.blockquote) {
      indentStack.length = 0;
      const inner = parseInlineMarkdown(quoteMatch[1] ?? '', schema);
      blocks.push(schema.nodes.blockquote.create(null, inner));
      i += 1;
      continue;
    }

    const bulletMatch = line.match(/^([ \t]*)[-*+]\s+(.*)$/);
    if (bulletMatch && schema.nodes.bullet_list_item) {
      const indent = resolveListIndent(bulletMatch[1] ?? '');
      const inner = parseInlineMarkdown(bulletMatch[2] ?? '', schema);
      blocks.push(schema.nodes.bullet_list_item.create({ indent }, inner));
      i += 1;
      continue;
    }

    const orderedMatch = line.match(/^([ \t]*)\d+\.\s+(.*)$/);
    if (orderedMatch && schema.nodes.ordered_list_item) {
      const indent = resolveListIndent(orderedMatch[1] ?? '');
      const inner = parseInlineMarkdown(orderedMatch[2] ?? '', schema);
      blocks.push(schema.nodes.ordered_list_item.create({ indent }, inner));
      i += 1;
      continue;
    }

    indentStack.length = 0;
    const inner = parseInlineMarkdown(line, schema);
    blocks.push(schema.nodes.paragraph.create(null, inner));
    i += 1;
  }

  if (blocks.length === 0) {
    return Slice.empty;
  }
  const openDepth = blocks.length === 1 && blocks[0]!.type.name === 'paragraph' ? 1 : 0;
  return new Slice(Fragment.fromArray(blocks), openDepth, openDepth);
}

export function serializeSliceToMarkdown(
  slice: Slice,
  serializeInline: (block: PMNode) => string,
  serializeDoc: (doc: PMNode) => string,
): string {
  const fragment = slice.content;
  if (fragment.childCount === 0) return '';
  const first = fragment.firstChild!;
  if (first.isInline) {
    let out = '';
    fragment.forEach((child) => {
      if (child.isText) {
        let piece = (child.text ?? '').replace(/\u00a0/g, ' ');
        const marks = child.marks;
        if (marks.some((m) => m.type.name === 'code')) {
          piece = `\`${piece}\``;
        } else {
          if (marks.some((m) => m.type.name === 'bold')) piece = `**${piece}**`;
          if (marks.some((m) => m.type.name === 'italic')) piece = `*${piece}*`;
          if (marks.some((m) => m.type.name === 'strike')) piece = `~~${piece}~~`;
          if (marks.some((m) => m.type.name === 'spoiler')) piece = `||${piece}||`;
          const linkMark = marks.find((m) => m.type.name === 'link');
          if (linkMark?.attrs.href) piece = `[${piece}](${linkMark.attrs.href})`;
        }
        out += piece;
      } else if (child.type.name === 'mention') {
        out += `@${child.attrs.label}`;
      } else if (child.type.name === 'hard_break') {
        out += '\n';
      }
    });
    return out;
  }
  if (fragment.childCount === 1 && first.type.name === 'paragraph') {
    return serializeInline(first);
  }
  const blocks: PMNode[] = [];
  fragment.forEach((node) => {
    blocks.push(node);
  });
  const fakeDoc = {
    forEach(cb: (node: PMNode, offset: number, index: number) => void) {
      let pos = 0;
      for (let idx = 0; idx < blocks.length; idx += 1) {
        const b = blocks[idx]!;
        cb(b, pos, idx);
        pos += b.nodeSize;
      }
    },
  } as unknown as PMNode;
  return serializeDoc(fakeDoc);
}

function getSelectedListBlockRange(
  state: EditorState,
): { startIdx: number; endIdx: number } | null {
  const { $from, $to, empty } = state.selection;
  if ($from.depth < 1 || $to.depth < 1) return null;
  const startIdx = $from.index(0);
  let endIdx = $to.index(0);
  if (!empty && $to.parentOffset === 0 && endIdx > startIdx) {
    endIdx -= 1;
  }
  for (let i = startIdx; i <= endIdx; i += 1) {
    if (!isListItemType(state.doc.child(i).type.name)) {
      return null;
    }
  }
  return { startIdx, endIdx };
}

function findTrailingDescendantEnd(
  metas: readonly ListBlockMeta[],
  anchorIdx: number,
): number {
  const anchorIndent = metas[anchorIdx]!.effectiveIndent;
  let end = anchorIdx;
  while (
    end + 1 < metas.length &&
    metas[end + 1]!.kind !== null &&
    metas[end + 1]!.effectiveIndent > anchorIndent
  ) {
    end += 1;
  }
  return end;
}

function computeIndentPlan(
  state: EditorState,
): { range: { startIdx: number; endIdx: number }; changes: Array<{ offset: number; nextIndent: number }> } | null {
  const range = getSelectedListBlockRange(state);
  if (!range) return null;

  const metas = computeDocListMetadata(state.doc);
  const trailingEnd = findTrailingDescendantEnd(metas, range.endIdx);
  const changes: Array<{ offset: number; nextIndent: number }> = [];

  let prevNewIndent =
    range.startIdx > 0 && metas[range.startIdx - 1]!.kind !== null
      ? metas[range.startIdx - 1]!.effectiveIndent
      : -1;

  // Guard: if the last selected item has trailing descendants already at MAX_LIST_INDENT,
  // avoid flattening its subtree by capping whether the last selected item can shift deeper.
  let maxTrailingIndent = -1;
  for (let j = range.endIdx + 1; j <= trailingEnd; j += 1) {
    if (metas[j]!.effectiveIndent > maxTrailingIndent) {
      maxTrailingIndent = metas[j]!.effectiveIndent;
    }
  }
  const canShiftEndSubtree =
    trailingEnd === range.endIdx || maxTrailingIndent < MAX_LIST_INDENT;

  let endIncreased = false;
  for (let i = range.startIdx; i <= range.endIdx; i += 1) {
    const meta = metas[i]!;
    const maxAllowed = Math.min(prevNewIndent + 1, MAX_LIST_INDENT);
    const allowShift = i < range.endIdx || canShiftEndSubtree;
    const nextIndent = allowShift
      ? Math.min(meta.effectiveIndent + 1, maxAllowed)
      : meta.effectiveIndent;
    if (nextIndent !== meta.rawIndent) {
      changes.push({ offset: meta.offset, nextIndent });
    }
    if (i === range.endIdx && nextIndent > meta.effectiveIndent) {
      endIncreased = true;
    }
    prevNewIndent = nextIndent;
  }

  if (endIncreased) {
    for (let j = range.endIdx + 1; j <= trailingEnd; j += 1) {
      const meta = metas[j]!;
      const nextIndent = Math.min(meta.effectiveIndent + 1, MAX_LIST_INDENT);
      if (nextIndent !== meta.rawIndent) {
        changes.push({ offset: meta.offset, nextIndent });
      }
    }
  }

  return { range, changes };
}

export function canIndentListItems(state: EditorState): boolean {
  const plan = computeIndentPlan(state);
  return Boolean(plan && plan.changes.length > 0);
}

export function canOutdentListItems(state: EditorState): boolean {
  return getSelectedListBlockRange(state) !== null;
}

/**
 * Indents selected list item(s) (and their nested subtree).
 * Returns `false` outside list items so Tab continues normal keyboard focus navigation;
 * returns `true` inside list items even at the root/max boundary so Tab never ejects
 * focus out of an active list to surrounding toolbar buttons.
 */
export const indentListItems: Command = (state, dispatch) => {
  const plan = computeIndentPlan(state);
  if (!plan) return false;
  if (plan.changes.length === 0) return true;
  if (dispatch) {
    const tr = state.tr;
    for (const { offset, nextIndent } of plan.changes) {
      const node = tr.doc.nodeAt(offset);
      if (!node || !isListItemType(node.type.name)) continue;
      tr.setNodeMarkup(offset, undefined, { ...node.attrs, indent: nextIndent });
    }
    dispatch(tr.scrollIntoView());
  }
  return true;
};

function applyOutdentTrailingChildren(
  tr: Transaction,
  metas: readonly ListBlockMeta[],
  fromIdx: number,
  endIdx: number,
): void {
  for (let j = fromIdx; j <= endIdx; j += 1) {
    const meta = metas[j]!;
    if (meta.kind === null) break;
    const nextIndent = Math.max(0, meta.effectiveIndent - 1);
    if (nextIndent !== meta.rawIndent) {
      tr.setNodeMarkup(meta.offset, undefined, {
        ...meta.node.attrs,
        indent: nextIndent,
      });
    }
  }
}

/**
 * Outdents selected list item(s) by one level (keeping nested descendants attached).
 * When all selected items are already at depth 0, lifts them back into paragraphs
 * (matching Slack, Feishu, and ProseMirror's standard `liftListItem`), after which
 * Tab/Shift+Tab resume normal document focus traversal.
 */
export const outdentListItems: Command = (state, dispatch) => {
  const range = getSelectedListBlockRange(state);
  if (!range) return false;
  const paragraphType = state.schema.nodes.paragraph;
  if (!paragraphType) return false;

  const metas = computeDocListMetadata(state.doc);
  let hasIndented = false;
  for (let i = range.startIdx; i <= range.endIdx; i += 1) {
    if (metas[i]!.effectiveIndent > 0) {
      hasIndented = true;
      break;
    }
  }

  if (dispatch) {
    const tr = state.tr;
    const trailingEnd = findTrailingDescendantEnd(metas, range.endIdx);
    if (hasIndented) {
      const endWasIndented = metas[range.endIdx]!.effectiveIndent > 0;
      for (let i = range.startIdx; i <= range.endIdx; i += 1) {
        const meta = metas[i]!;
        if (meta.effectiveIndent > 0) {
          tr.setNodeMarkup(meta.offset, undefined, {
            ...meta.node.attrs,
            indent: meta.effectiveIndent - 1,
          });
        }
      }
      if (endWasIndented) {
        applyOutdentTrailingChildren(tr, metas, range.endIdx + 1, trailingEnd);
      }
    } else {
      for (let i = range.startIdx; i <= range.endIdx; i += 1) {
        tr.setNodeMarkup(metas[i]!.offset, paragraphType, null);
      }
      applyOutdentTrailingChildren(tr, metas, range.endIdx + 1, trailingEnd);
    }
    dispatch(tr.scrollIntoView());
  }
  return true;
};

/**
 * Normalizes any list item whose stored `attrs.indent` exceeds its structurally valid
 * effective depth (e.g. after a parent item is deleted or converted into a paragraph).
 */
export function createListIndentNormalizationTransaction(
  state: EditorState,
): Transaction | null {
  const metas = computeDocListMetadata(state.doc);
  let tr: Transaction | null = null;
  for (const meta of metas) {
    if (meta.kind !== null && meta.rawIndent !== meta.effectiveIndent) {
      if (!tr) tr = state.tr;
      tr.setNodeMarkup(meta.offset, undefined, {
        ...meta.node.attrs,
        indent: meta.effectiveIndent,
      });
    }
  }
  return tr;
}

export const exitEmptyBlockOnBackspace: Command = (state, dispatch) => {
  const { $from, empty } = state.selection;
  if (!empty || $from.parentOffset !== 0) return false;
  const parentName = $from.parent.type.name;
  if (
    parentName !== 'blockquote' &&
    parentName !== 'bullet_list_item' &&
    parentName !== 'ordered_list_item' &&
    parentName !== 'code_block'
  ) {
    return false;
  }

  if (isListItemType(parentName) && $from.depth >= 1) {
    const metas = computeDocListMetadata(state.doc);
    const idx = $from.index(0);
    const meta = metas[idx];
    if (!meta) return false;
    const trailingEnd = findTrailingDescendantEnd(metas, idx);
    if (dispatch) {
      const tr = state.tr;
      if (meta.effectiveIndent > 0) {
        tr.setNodeMarkup(meta.offset, undefined, {
          ...meta.node.attrs,
          indent: meta.effectiveIndent - 1,
        });
      } else {
        tr.setNodeMarkup(meta.offset, state.schema.nodes.paragraph, null);
      }
      applyOutdentTrailingChildren(tr, metas, idx + 1, trailingEnd);
      dispatch(tr.scrollIntoView());
    }
    return true;
  }

  if (dispatch) {
    const start = $from.before($from.depth);
    const end = $from.after($from.depth);
    const tr = state.tr.setBlockType(start, end, state.schema.nodes.paragraph);
    dispatch(tr.scrollIntoView());
  }
  return true;
};

export const insertBlockBreak: Command = (state, dispatch) => {
  const paragraphType = state.schema.nodes.paragraph;
  const { $from, empty } = state.selection;
  if (!paragraphType || $from.depth === 0) return false;

  const parent = $from.parent;
  const parentName = parent.type.name;

  if (parentName === 'code_block') {
    if (empty && parent.content.size === 0) {
      if (dispatch) {
        const start = $from.before($from.depth);
        const end = $from.after($from.depth);
        dispatch(state.tr.setBlockType(start, end, paragraphType).scrollIntoView());
      }
      return true;
    }

    if (empty && $from.parentOffset === parent.content.size && parent.textContent.endsWith('\n')) {
      if (dispatch) {
        const tr = state.tr.delete($from.pos - 1, $from.pos);
        const afterBlock = tr.mapping.map($from.after($from.depth));
        tr.insert(afterBlock, paragraphType.create());
        tr.setSelection(TextSelection.create(tr.doc, afterBlock + 1));
        dispatch(tr.scrollIntoView());
      }
      return true;
    }

    if (dispatch) {
      dispatch(state.tr.insertText('\n').scrollIntoView());
    }
    return true;
  }

  if (isListItemType(parentName)) {
    if (empty && parent.content.size === 0) {
      const metas = computeDocListMetadata(state.doc);
      const idx = $from.index(0);
      const meta = metas[idx];
      if (!meta) return false;
      const trailingEnd = findTrailingDescendantEnd(metas, idx);

      if (dispatch) {
        const tr = state.tr;
        if (meta.effectiveIndent > 0) {
          const targetIndent = meta.effectiveIndent - 1;
          let targetType = parent.type;
          for (let prev = idx - 1; prev >= 0; prev -= 1) {
            const prevMeta = metas[prev]!;
            if (prevMeta.kind === null) break;
            if (prevMeta.effectiveIndent === targetIndent) {
              targetType = prevMeta.node.type;
              break;
            }
          }
          tr.setNodeMarkup(meta.offset, targetType, { indent: targetIndent });
        } else {
          tr.setNodeMarkup(meta.offset, paragraphType, null);
        }
        applyOutdentTrailingChildren(tr, metas, idx + 1, trailingEnd);
        dispatch(tr.scrollIntoView());
      }
      return true;
    }

    if (dispatch) {
      const tr = state.tr.deleteSelection();
      const splitParent = tr.selection.$from.parent;
      tr.split(tr.selection.from, 1, [
        { type: splitParent.type, attrs: splitParent.attrs },
      ]);
      dispatch(tr.scrollIntoView());
    }
    return true;
  }

  if (parentName === 'blockquote') {
    if (empty && parent.content.size === 0) {
      if (dispatch) {
        const start = $from.before($from.depth);
        const end = $from.after($from.depth);
        dispatch(state.tr.setBlockType(start, end, paragraphType).scrollIntoView());
      }
      return true;
    }

    if (dispatch) {
      const tr = state.tr.deleteSelection();
      const targetType = tr.selection.$from.parent.type;
      tr.split(tr.selection.from, 1, [{ type: targetType }]);
      dispatch(tr.scrollIntoView());
    }
    return true;
  }

  if (dispatch) {
    const tr = state.tr.deleteSelection();
    tr.split(tr.selection.from, 1, [{ type: paragraphType }]);
    dispatch(tr.scrollIntoView());
  }
  return true;
};

/**
 * Real-time Markdown input rules (inline marks + block prefixes, including indented
 * list prefixes and in-place bullet/ordered conversion inside an empty list item).
 */
export function createMarkdownInputRulesPlugin(schema: Schema): Plugin {
  return new Plugin({
    props: {
      handleTextInput(view, from, to, rawText) {
        if (from !== to) return false;
        const { state } = view;
        const $from = state.selection.$from;
        const parent = $from.parent;
        if (parent.type.spec.code) return false;

        // Chrome contenteditable often emits NBSP (\u00a0) when pressing Space.
        const text = rawText.replace(/\u00a0/g, ' ');
        const textBefore = parent
          .textBetween(0, $from.parentOffset, undefined, '\ufffc')
          .replace(/\u00a0/g, ' ');
        const combined = textBefore + text;
        const blockStart = $from.start();

        // 1. Block prefix rules when typing Space (or batch-inserting e.g. `1. ` / `- ` via IME/touch)
        if (parent.type.name === 'paragraph' && text.endsWith(' ')) {
          let targetNode: typeof schema.nodes.blockquote | null = null;
          let targetAttrs: Record<string, unknown> | null = null;

          if (/^[-*+]\s$/.test(combined) && schema.nodes.bullet_list_item) {
            targetNode = schema.nodes.bullet_list_item;
            targetAttrs = { indent: 0 };
          } else if (/^1\.\s$/.test(combined) && schema.nodes.ordered_list_item) {
            targetNode = schema.nodes.ordered_list_item;
            targetAttrs = { indent: 0 };
          } else if (/^>\s$/.test(combined) && schema.nodes.blockquote) {
            targetNode = schema.nodes.blockquote;
          } else if (/^```\s$/.test(combined) && schema.nodes.code_block) {
            targetNode = schema.nodes.code_block;
          } else if ($from.depth >= 1 && $from.index(0) > 0) {
            const indentedBullet = combined.match(/^( {2,})[-*+]\s$/);
            const indentedOrdered = combined.match(/^( {2,})1\.\s$/);
            if (indentedBullet || indentedOrdered) {
              const metas = computeDocListMetadata(state.doc);
              const prevMeta = metas[$from.index(0) - 1];
              if (prevMeta && prevMeta.kind !== null) {
                const spaces = (indentedBullet?.[1] ?? indentedOrdered?.[1] ?? '').length;
                const indent = Math.min(
                  Math.max(1, Math.floor(spaces / 2)),
                  prevMeta.effectiveIndent + 1,
                  MAX_LIST_INDENT,
                );
                if (indentedBullet && schema.nodes.bullet_list_item) {
                  targetNode = schema.nodes.bullet_list_item;
                  targetAttrs = { indent };
                } else if (indentedOrdered && schema.nodes.ordered_list_item) {
                  targetNode = schema.nodes.ordered_list_item;
                  targetAttrs = { indent };
                }
              }
            }
          }

          if (targetNode) {
            const tr = state.tr.delete(blockStart, from);
            const mappedStart = tr.mapping.map(blockStart);
            tr.setBlockType(mappedStart, mappedStart, targetNode, targetAttrs);
            view.dispatch(tr.scrollIntoView());
            return true;
          }
        }

        // Allow switching between ordered and bullet at the current indent by typing `- ` or `1. `
        if (isListItemType(parent.type.name) && text.endsWith(' ')) {
          const currentIndent = getListItemIndent(parent);
          if (
            parent.type.name === 'ordered_list_item' &&
            /^[-*+]\s$/.test(combined) &&
            schema.nodes.bullet_list_item
          ) {
            const tr = state.tr.delete(blockStart, from);
            const mappedStart = tr.mapping.map(blockStart);
            tr.setBlockType(mappedStart, mappedStart, schema.nodes.bullet_list_item, {
              indent: currentIndent,
            });
            view.dispatch(tr.scrollIntoView());
            return true;
          }
          if (
            parent.type.name === 'bullet_list_item' &&
            /^1\.\s$/.test(combined) &&
            schema.nodes.ordered_list_item
          ) {
            const tr = state.tr.delete(blockStart, from);
            const mappedStart = tr.mapping.map(blockStart);
            tr.setBlockType(mappedStart, mappedStart, schema.nodes.ordered_list_item, {
              indent: currentIndent,
            });
            view.dispatch(tr.scrollIntoView());
            return true;
          }
        }

        // Triple backtick immediately creates a code block at start of paragraph
        if (parent.type.name === 'paragraph' && text === '`' && combined === '```' && schema.nodes.code_block) {
          const tr = state.tr.delete(blockStart, from);
          const mappedStart = tr.mapping.map(blockStart);
          tr.setBlockType(mappedStart, mappedStart, schema.nodes.code_block);
          view.dispatch(tr.scrollIntoView());
          return true;
        }

        // 2. Inline mark rules on closing delimiter
        const inlineRules: Array<{
          trigger: string;
          regex: RegExp;
          apply: (match: RegExpMatchArray) => { label: string; mark: Mark } | null;
        }> = [
          {
            trigger: '`',
            regex: /(?:^|[\s([{"'，。！？、])(`([^`\n]+)`)$/,
            apply: (m) => (schema.marks.code ? { label: m[2]!, mark: schema.marks.code.create() } : null),
          },
          {
            trigger: '*',
            regex: /(?:^|[\s([{"'，。！？、])(\*\*([^*\n]+)\*\*)$/,
            apply: (m) => (schema.marks.bold ? { label: m[2]!, mark: schema.marks.bold.create() } : null),
          },
          {
            trigger: '*',
            regex: /(?:^|[\s([{"'，。！？、])(\*([^*\n]+)\*)$/,
            apply: (m) => (schema.marks.italic ? { label: m[2]!, mark: schema.marks.italic.create() } : null),
          },
          {
            trigger: '~',
            regex: /(?:^|[\s([{"'，。！？、])(~~([^~\n]+)~~)$/,
            apply: (m) => (schema.marks.strike ? { label: m[2]!, mark: schema.marks.strike.create() } : null),
          },
          {
            trigger: '|',
            regex: /(?:^|[\s([{"'，。！？、])(\|\|([^|\n]+)\|\|)$/,
            apply: (m) => (schema.marks.spoiler ? { label: m[2]!, mark: schema.marks.spoiler.create() } : null),
          },
          {
            trigger: ')',
            regex: /(\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\))$/,
            apply: (m) =>
              schema.marks.link
                ? { label: m[2]!, mark: schema.marks.link.create({ href: m[3]! }) }
                : null,
          },
        ];

        for (const rule of inlineRules) {
          if (text !== rule.trigger) continue;
          const match = combined.match(rule.regex);
          if (!match) continue;
          const result = rule.apply(match);
          if (!result) continue;
          const fullMatched = match[1]!;
          const replaceFrom = from - (fullMatched.length - text.length);
          if (replaceFrom < blockStart) continue;
          const tr = state.tr
            .replaceWith(replaceFrom, to, schema.text(result.label, [result.mark]))
            .removeStoredMark(result.mark.type);
          view.dispatch(tr.scrollIntoView());
          return true;
        }

        return false;
      },
    },
  });
}

function buildOrderedListDecorations(doc: PMNode): DecorationSet {
  const decorations: Decoration[] = [];
  const metas = computeDocListMetadata(doc);
  for (const meta of metas) {
    if (meta.kind === 'ordered') {
      decorations.push(
        Decoration.node(meta.offset, meta.offset + meta.node.nodeSize, {
          'data-order': meta.marker,
          'data-list-depth': String(meta.effectiveIndent),
        }),
      );
    } else if (meta.kind === 'bullet') {
      decorations.push(
        Decoration.node(meta.offset, meta.offset + meta.node.nodeSize, {
          'data-list-depth': String(meta.effectiveIndent),
        }),
      );
    }
  }
  return DecorationSet.create(doc, decorations);
}

/**
 * Assigns explicit `data-order` (with `1. -> a. -> i.` multi-level cycling) and
 * `data-list-depth` decorations to list items (matching `serializeDoc` and rendered
 * Markdown), and normalizes any orphaned `attrs.indent` values after deletions.
 */
export function createOrderedListNumberingPlugin(): Plugin<DecorationSet> {
  return new Plugin<DecorationSet>({
    state: {
      init(_, { doc }) {
        return buildOrderedListDecorations(doc);
      },
      apply(tr, prev, _, newState) {
        return tr.docChanged ? buildOrderedListDecorations(newState.doc) : prev;
      },
    },
    appendTransaction(transactions, _oldState, newState) {
      if (!transactions.some((tr) => tr.docChanged)) return null;
      return createListIndentNormalizationTransaction(newState);
    },
    props: {
      decorations(state) {
        return this.getState(state);
      },
    },
  });
}
