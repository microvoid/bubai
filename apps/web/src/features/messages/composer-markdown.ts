import { Fragment, Slice, type Mark, type Node as PMNode, type Schema } from 'prosemirror-model';
import { Plugin, TextSelection, type Command } from 'prosemirror-state';
import { Decoration, DecorationSet } from 'prosemirror-view';

const HTTP_URL_RE = /^https?:\/\/[^\s<>()]+$/i;

const MARKDOWN_HINT_RE =
  /(^|\n)\s*(```|> |[-*+] |\d+\. )|\*\*[^*\n]+\*\*|(?<!\*)\*[^*\n]+\*(?!\*)|~~[^~\n]+~~|\|\|[^|\n]+\|\||`[^`\n]+`|\[[^\]]+\]\(https?:\/\/[^)\s]+\)/;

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
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const fenceMatch = line.match(/^```(.*)$/);
    if (fenceMatch && schema.nodes.code_block) {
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
      const inner = parseInlineMarkdown(quoteMatch[1] ?? '', schema);
      blocks.push(schema.nodes.blockquote.create(null, inner));
      i += 1;
      continue;
    }

    const bulletMatch = line.match(/^[-*+]\s+(.*)$/);
    if (bulletMatch && schema.nodes.bullet_list_item) {
      const inner = parseInlineMarkdown(bulletMatch[1] ?? '', schema);
      blocks.push(schema.nodes.bullet_list_item.create(null, inner));
      i += 1;
      continue;
    }

    const orderedMatch = line.match(/^\d+\.\s+(.*)$/);
    if (orderedMatch && schema.nodes.ordered_list_item) {
      const inner = parseInlineMarkdown(orderedMatch[1] ?? '', schema);
      blocks.push(schema.nodes.ordered_list_item.create(null, inner));
      i += 1;
      continue;
    }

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
    forEach(cb: (node: PMNode) => void) {
      for (const b of blocks) cb(b);
    },
  } as unknown as PMNode;
  return serializeDoc(fakeDoc);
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

  if (
    parentName === 'ordered_list_item' ||
    parentName === 'bullet_list_item' ||
    parentName === 'blockquote'
  ) {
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
 * Real-time Markdown input rules (inline marks + block prefixes) modeled after
 * Buzz's composer-inline-input.ts and composer-blocks.ts.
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

        // 1. Block prefix rules when typing Space at start of paragraph
        if (parent.type.name === 'paragraph' && text === ' ') {
          let targetNode: typeof schema.nodes.blockquote | null = null;
          if (/^[-*+]\s$/.test(combined) && schema.nodes.bullet_list_item) {
            targetNode = schema.nodes.bullet_list_item;
          } else if (/^1\.\s$/.test(combined) && schema.nodes.ordered_list_item) {
            targetNode = schema.nodes.ordered_list_item;
          } else if (/^>\s$/.test(combined) && schema.nodes.blockquote) {
            targetNode = schema.nodes.blockquote;
          } else if (/^```\s$/.test(combined) && schema.nodes.code_block) {
            targetNode = schema.nodes.code_block;
          }
          if (targetNode) {
            const tr = state.tr.delete(blockStart, from);
            const mappedStart = tr.mapping.map(blockStart);
            tr.setBlockType(mappedStart, mappedStart, targetNode);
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
  let orderedIndex = 0;
  doc.forEach((node, offset) => {
    if (node.type.name === 'ordered_list_item') {
      orderedIndex += 1;
      decorations.push(
        Decoration.node(offset, offset + node.nodeSize, {
          'data-order': String(orderedIndex),
        }),
      );
    } else {
      orderedIndex = 0;
    }
  });
  return DecorationSet.create(doc, decorations);
}

/**
 * Assigns explicit `data-order` attributes to consecutive top-level
 * `ordered_list_item` nodes (matching `serializeDoc`) so CSS `::marker`
 * renders accurate numbers without relying on Blink's dynamic CSS
 * `list-item` counter reset.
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
    props: {
      decorations(state) {
        return this.getState(state);
      },
    },
  });
}
