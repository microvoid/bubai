import { describe, expect, test } from 'bun:test';
import { EditorState, TextSelection } from 'prosemirror-state';
import type { Node as PMNode } from 'prosemirror-model';
import type { DecorationSet } from 'prosemirror-view';
import {
  canIndentListItems,
  canOutdentListItems,
  computeDocListMetadata,
  createOrderedListNumberingPlugin,
  exitEmptyBlockOnBackspace,
  formatOrderedMarker,
  indentListItems,
  insertBlockBreak,
  MAX_LIST_INDENT,
  outdentListItems,
  parseMarkdownToSlice,
  serializeSliceToMarkdown,
} from './composer-markdown';
import { composerSchema, serializeDoc } from './ProseMirrorComposer';
import { protectMentionsBeforeMarkdown } from './BuzzMessageMarkdown';

function createState(blocks: PMNode[], anchor: number, head = anchor): EditorState {
  const doc = composerSchema.node('doc', null, blocks);
  return EditorState.create({
    schema: composerSchema,
    doc,
    selection: TextSelection.create(doc, anchor, head),
  });
}

function applyBlockBreak(state: EditorState): EditorState {
  let nextState = state;
  const handled = insertBlockBreak(state, (tr) => {
    nextState = state.apply(tr);
  });
  expect(handled).toBe(true);
  return nextState;
}

function blockTypes(doc: PMNode): string[] {
  const names: string[] = [];
  doc.forEach((node) => {
    names.push(node.type.name);
  });
  return names;
}

describe('insertBlockBreak', () => {
  test('ordered_list_item splits non-empty item into sibling ordered_list_item and exits when empty', () => {
    const item = composerSchema.node('ordered_list_item', null, [composerSchema.text('first')]);
    // Cursor at end of "first": pos 1 ("f") .. pos 6 (after "t")
    let state = createState([item], 6);

    state = applyBlockBreak(state);
    expect(blockTypes(state.doc)).toEqual(['ordered_list_item', 'ordered_list_item']);
    expect(state.selection.$from.parent.type.name).toBe('ordered_list_item');
    expect(state.selection.$from.parent.textContent).toBe('');

    // Type text in second item and verify serialization
    state = state.apply(state.tr.insertText('second'));
    expect(serializeDoc(state.doc)).toBe('1. first\n2. second');

    // Break at end -> empty third ordered_list_item, then break again -> exits to paragraph
    state = applyBlockBreak(state);
    expect(blockTypes(state.doc)).toEqual([
      'ordered_list_item',
      'ordered_list_item',
      'ordered_list_item',
    ]);
    state = applyBlockBreak(state);
    expect(blockTypes(state.doc)).toEqual([
      'ordered_list_item',
      'ordered_list_item',
      'paragraph',
    ]);
    expect(state.selection.$from.parent.type.name).toBe('paragraph');
  });

  test('ordered_list_item deletes selection before splitting into sibling item', () => {
    const item = composerSchema.node('ordered_list_item', null, [composerSchema.text('hello world')]);
    // Select "lo wo" (pos 4..9)
    let state = createState([item], 4, 9);
    state = applyBlockBreak(state);
    expect(blockTypes(state.doc)).toEqual(['ordered_list_item', 'ordered_list_item']);
    expect(state.doc.child(0).textContent).toBe('hel');
    expect(state.doc.child(1).textContent).toBe('rld');
    expect(serializeDoc(state.doc)).toBe('1. hel\n2. rld');
  });

  test('ordered_list_item numbering restarts after a non-ordered block', () => {
    const doc = composerSchema.node('doc', null, [
      composerSchema.node('ordered_list_item', null, [composerSchema.text('a')]),
      composerSchema.node('ordered_list_item', null, [composerSchema.text('b')]),
      composerSchema.node('paragraph', null, [composerSchema.text('gap')]),
      composerSchema.node('ordered_list_item', null, [composerSchema.text('c')]),
    ]);
    expect(serializeDoc(doc)).toBe('1. a\n2. b\n\ngap\n1. c');
  });

  test('bullet_list_item splits non-empty item and exits empty item to paragraph', () => {
    const item = composerSchema.node('bullet_list_item', null, [composerSchema.text('alpha beta')]);
    // Select " " at pos 6..7
    let state = createState([item], 6, 7);
    state = applyBlockBreak(state);
    expect(blockTypes(state.doc)).toEqual(['bullet_list_item', 'bullet_list_item']);
    expect(serializeDoc(state.doc)).toBe('- alpha\n- beta');

    // Empty bullet_list_item exits to paragraph
    const emptyBullet = composerSchema.node('bullet_list_item');
    let emptyState = createState([emptyBullet], 1);
    emptyState = applyBlockBreak(emptyState);
    expect(blockTypes(emptyState.doc)).toEqual(['paragraph']);
  });

  test('blockquote splits non-empty block and exits empty block to paragraph', () => {
    const quote = composerSchema.node('blockquote', null, [composerSchema.text('line1XXline2')]);
    // Select "XX" at pos 6..8
    let state = createState([quote], 6, 8);
    state = applyBlockBreak(state);
    expect(blockTypes(state.doc)).toEqual(['blockquote', 'blockquote']);
    expect(serializeDoc(state.doc)).toBe('> line1\n> line2');

    // Empty blockquote exits to paragraph
    const emptyQuote = composerSchema.node('blockquote');
    let emptyState = createState([emptyQuote], 1);
    emptyState = applyBlockBreak(emptyState);
    expect(blockTypes(emptyState.doc)).toEqual(['paragraph']);
  });

  test('code_block exits when empty, inserts newline inside, and exits on trailing newline at end', () => {
    // 1. Empty code_block -> converts to paragraph
    let emptyState = createState([composerSchema.node('code_block')], 1);
    emptyState = applyBlockBreak(emptyState);
    expect(blockTypes(emptyState.doc)).toEqual(['paragraph']);

    // 2. Non-empty code_block without trailing '\n' -> inserts '\n'
    let state = createState(
      [composerSchema.node('code_block', null, [composerSchema.text('const x = 1;')])],
      13,
    );
    state = applyBlockBreak(state);
    expect(blockTypes(state.doc)).toEqual(['code_block']);
    expect(state.doc.child(0).textContent).toBe('const x = 1;\n');

    // 3. Cursor at end with trailing '\n' -> strips trailing '\n' and inserts new paragraph after
    state = applyBlockBreak(state);
    expect(blockTypes(state.doc)).toEqual(['code_block', 'paragraph']);
    expect(state.doc.child(0).textContent).toBe('const x = 1;');
    expect(state.selection.$from.parent.type.name).toBe('paragraph');
    state = state.apply(state.tr.insertText('after'));
    expect(serializeDoc(state.doc)).toBe('```\nconst x = 1;\n```\nafter');

    // 4. Cursor NOT at end (even if text ends with '\n') -> inserts '\n'
    let midState = createState(
      [composerSchema.node('code_block', null, [composerSchema.text('ab\n')])],
      2,
    );
    midState = applyBlockBreak(midState);
    expect(blockTypes(midState.doc)).toEqual(['code_block']);
    expect(midState.doc.child(0).textContent).toBe('a\nb\n');
  });

  test('paragraph deletes selection and splits into a new paragraph without inserting hard_break', () => {
    const para = composerSchema.node('paragraph', null, [composerSchema.text('foo---bar')]);
    // Select "---" at pos 4..7
    let state = createState([para], 4, 7);
    state = applyBlockBreak(state);

    expect(blockTypes(state.doc)).toEqual(['paragraph', 'paragraph']);
    expect(state.doc.child(0).textContent).toBe('foo');
    expect(state.doc.child(1).textContent).toBe('bar');

    let hasHardBreak = false;
    state.doc.descendants((node) => {
      if (node.type.name === 'hard_break') hasHardBreak = true;
    });
    expect(hasHardBreak).toBe(false);
    expect(serializeDoc(state.doc)).toBe('foo\nbar');
  });

  test('preserves hard_break schema node and serializeDoc compatibility', () => {
    expect(composerSchema.nodes.hard_break).toBeDefined();
    const doc = composerSchema.node('doc', null, [
      composerSchema.node('paragraph', null, [
        composerSchema.text('line 1'),
        composerSchema.nodes.hard_break.create(),
        composerSchema.text('line 2'),
      ]),
    ]);
    expect(serializeDoc(doc)).toBe('line 1\nline 2');
  });
});

function getOrderedListOrders(state: EditorState, plugin: ReturnType<typeof createOrderedListNumberingPlugin>): string[] {
  const decoSet = plugin.props.decorations?.(state) as DecorationSet | undefined;
  expect(decoSet).toBeDefined();
  const orders: string[] = [];
  state.doc.forEach((node, offset) => {
    if (node.type.name === 'ordered_list_item') {
      const end = offset + node.nodeSize;
      const found = decoSet!
        .find(offset, end)
        .filter((d) => d.from === offset && d.to === end);
      expect(found).toHaveLength(1);
      const attrs = (found[0] as unknown as { type: { attrs: Record<string, string> } }).type.attrs;
      orders.push(attrs['data-order']!);
    }
  });
  return orders;
}

describe('createOrderedListNumberingPlugin', () => {
  test('resets data-order to 1 across a separating paragraph', () => {
    const plugin = createOrderedListNumberingPlugin();
    const doc = composerSchema.node('doc', null, [
      composerSchema.node('ordered_list_item', null, [composerSchema.text('one')]),
      composerSchema.node('ordered_list_item', null, [composerSchema.text('two')]),
      composerSchema.node('paragraph', null, [composerSchema.text('gap')]),
      composerSchema.node('ordered_list_item', null, [composerSchema.text('next one')]),
      composerSchema.node('ordered_list_item', null, [composerSchema.text('next two')]),
    ]);
    const state = EditorState.create({
      schema: composerSchema,
      doc,
      plugins: [plugin],
    });

    expect(getOrderedListOrders(state, plugin)).toEqual(['1', '2', '1', '2']);
  });

  test('resets data-order to 1 across an adjacent bullet_list_item', () => {
    const plugin = createOrderedListNumberingPlugin();
    const doc = composerSchema.node('doc', null, [
      composerSchema.node('ordered_list_item', null, [composerSchema.text('first')]),
      composerSchema.node('ordered_list_item', null, [composerSchema.text('second')]),
      composerSchema.node('bullet_list_item', null, [composerSchema.text('bullet')]),
      composerSchema.node('ordered_list_item', null, [composerSchema.text('restarted')]),
    ]);
    const state = EditorState.create({
      schema: composerSchema,
      doc,
      plugins: [plugin],
    });

    expect(getOrderedListOrders(state, plugin)).toEqual(['1', '2', '1']);
  });

  test('merges and renumbers to 1..4 when the separating paragraph is deleted', () => {
    const plugin = createOrderedListNumberingPlugin();
    const doc = composerSchema.node('doc', null, [
      composerSchema.node('ordered_list_item', null, [composerSchema.text('a')]),
      composerSchema.node('ordered_list_item', null, [composerSchema.text('b')]),
      composerSchema.node('paragraph', null, [composerSchema.text('gap')]),
      composerSchema.node('ordered_list_item', null, [composerSchema.text('c')]),
      composerSchema.node('ordered_list_item', null, [composerSchema.text('d')]),
    ]);
    let state = EditorState.create({
      schema: composerSchema,
      doc,
      plugins: [plugin],
    });
    expect(getOrderedListOrders(state, plugin)).toEqual(['1', '2', '1', '2']);

    // Locate the separating paragraph and delete it
    let paraStart = -1;
    let paraEnd = -1;
    state.doc.forEach((node, offset) => {
      if (node.type.name === 'paragraph') {
        paraStart = offset;
        paraEnd = offset + node.nodeSize;
      }
    });
    expect(paraStart).toBeGreaterThanOrEqual(0);
    state = state.apply(state.tr.delete(paraStart, paraEnd));

    expect(getOrderedListOrders(state, plugin)).toEqual(['1', '2', '3', '4']);
  });
});

function applyCommand(
  state: EditorState,
  cmd: (state: EditorState, dispatch?: (tr: EditorState['tr']) => void) => boolean,
): { handled: boolean; state: EditorState } {
  let nextState = state;
  const handled = cmd(state, (tr) => {
    nextState = state.apply(tr);
  });
  return { handled, state: nextState };
}

function getListSummary(doc: PMNode): Array<[string, number, string]> {
  const out: Array<[string, number, string]> = [];
  doc.forEach((node) => {
    out.push([node.type.name, Number(node.attrs?.indent ?? 0), node.textContent]);
  });
  return out;
}

describe('multi-level Markdown lists (Tab/Shift+Tab, serialization, paste, mentions)', () => {
  test('formatOrderedMarker cycles decimal -> lower-alpha -> lower-roman -> decimal', () => {
    expect(formatOrderedMarker(1, 0)).toBe('1');
    expect(formatOrderedMarker(12, 0)).toBe('12');
    expect(formatOrderedMarker(1, 1)).toBe('a');
    expect(formatOrderedMarker(26, 1)).toBe('z');
    expect(formatOrderedMarker(27, 1)).toBe('aa');
    expect(formatOrderedMarker(1, 2)).toBe('i');
    expect(formatOrderedMarker(4, 2)).toBe('iv');
    expect(formatOrderedMarker(9, 2)).toBe('ix');
    expect(formatOrderedMarker(2, 3)).toBe('2');
    expect(formatOrderedMarker(2, 4)).toBe('b');
  });

  test('Tab indents list items up to prevIndent + 1 and MAX_LIST_INDENT, and keeps subtrees attached', () => {
    const doc = composerSchema.node('doc', null, [
      composerSchema.node('ordered_list_item', { indent: 0 }, [composerSchema.text('first')]),
      composerSchema.node('ordered_list_item', { indent: 0 }, [composerSchema.text('second')]),
      composerSchema.node('ordered_list_item', { indent: 1 }, [composerSchema.text('sub')]),
      composerSchema.node('ordered_list_item', { indent: 0 }, [composerSchema.text('third')]),
    ]);
    // Cursor inside "first" (pos 2): cannot indent root item, yet Tab is consumed (returns true)
    const rootState = EditorState.create({
      schema: composerSchema,
      doc,
      selection: TextSelection.create(doc, 2),
    });
    expect(canIndentListItems(rootState)).toBe(false);
    const rootRes = applyCommand(rootState, indentListItems);
    expect(rootRes.handled).toBe(true);
    expect(getListSummary(rootRes.state.doc)).toEqual([
      ['ordered_list_item', 0, 'first'],
      ['ordered_list_item', 0, 'second'],
      ['ordered_list_item', 1, 'sub'],
      ['ordered_list_item', 0, 'third'],
    ]);

    // Cursor inside "second" (block 1): indents "second" (0->1) AND its child "sub" (1->2)
    let block1Pos = 0;
    doc.forEach((n, off, i) => {
      if (i === 1) block1Pos = off + 1;
    });
    const secondState = EditorState.create({
      schema: composerSchema,
      doc,
      selection: TextSelection.create(doc, block1Pos),
    });
    expect(canIndentListItems(secondState)).toBe(true);
    const secondRes = applyCommand(secondState, indentListItems);
    expect(secondRes.handled).toBe(true);
    expect(getListSummary(secondRes.state.doc)).toEqual([
      ['ordered_list_item', 0, 'first'],
      ['ordered_list_item', 1, 'second'],
      ['ordered_list_item', 2, 'sub'],
      ['ordered_list_item', 0, 'third'],
    ]);
    expect(serializeDoc(secondRes.state.doc)).toBe(
      ['1. first', '   1. second', '      1. sub', '2. third'].join('\n'),
    );

    // Anti-case: Tab/Shift+Tab in a normal paragraph returns false so focus traversal is never trapped
    const paraDoc = composerSchema.node('doc', null, [
      composerSchema.node('paragraph', null, [composerSchema.text('plain')]),
    ]);
    const paraState = EditorState.create({
      schema: composerSchema,
      doc: paraDoc,
      selection: TextSelection.create(paraDoc, 3),
    });
    expect(canIndentListItems(paraState)).toBe(false);
    expect(canOutdentListItems(paraState)).toBe(false);
    expect(applyCommand(paraState, indentListItems).handled).toBe(false);
    expect(applyCommand(paraState, outdentListItems).handled).toBe(false);
  });

  test('Tab refuses to flatten descendants already at MAX_LIST_INDENT', () => {
    const blocks: PMNode[] = [];
    for (let d = 0; d <= MAX_LIST_INDENT; d += 1) {
      blocks.push(
        composerSchema.node('ordered_list_item', { indent: d }, [composerSchema.text(`d${d}`)]),
      );
    }
    const doc = composerSchema.node('doc', null, blocks);
    // Select item at depth MAX_LIST_INDENT - 1 (whose child is at MAX_LIST_INDENT)
    let pos = 0;
    doc.forEach((n, off, i) => {
      if (i === MAX_LIST_INDENT - 1) pos = off + 1;
    });
    const state = EditorState.create({
      schema: composerSchema,
      doc,
      selection: TextSelection.create(doc, pos),
    });
    expect(canIndentListItems(state)).toBe(false);
  });

  test('Shift+Tab outdents nested items with children, then lifts depth-0 items to paragraphs', () => {
    const doc = composerSchema.node('doc', null, [
      composerSchema.node('ordered_list_item', { indent: 0 }, [composerSchema.text('root')]),
      composerSchema.node('ordered_list_item', { indent: 1 }, [composerSchema.text('child')]),
      composerSchema.node('ordered_list_item', { indent: 2 }, [composerSchema.text('grand')]),
    ]);
    let childPos = 0;
    doc.forEach((n, off, i) => {
      if (i === 1) childPos = off + 1;
    });
    let state = EditorState.create({
      schema: composerSchema,
      doc,
      selection: TextSelection.create(doc, childPos),
    });

    // First Shift+Tab: child 1->0, grand 2->1
    state = applyCommand(state, outdentListItems).state;
    expect(getListSummary(state.doc)).toEqual([
      ['ordered_list_item', 0, 'root'],
      ['ordered_list_item', 0, 'child'],
      ['ordered_list_item', 1, 'grand'],
    ]);

    // Second Shift+Tab on depth-0 child: lifts child to paragraph AND normalizes grand 1->0
    state = applyCommand(state, outdentListItems).state;
    expect(getListSummary(state.doc)).toEqual([
      ['ordered_list_item', 0, 'root'],
      ['paragraph', 0, 'child'],
      ['ordered_list_item', 0, 'grand'],
    ]);
  });

  test('Shift+Enter preserves indent on split and steps out empty nested item adopting enclosing list type', () => {
    const doc = composerSchema.node('doc', null, [
      composerSchema.node('ordered_list_item', { indent: 0 }, [composerSchema.text('step 1')]),
      composerSchema.node('bullet_list_item', { indent: 1 }, [composerSchema.text('note')]),
    ]);
    // Cursor at end of "note"
    let noteEnd = 0;
    doc.forEach((n, off, i) => {
      if (i === 1) noteEnd = off + n.nodeSize - 1;
    });
    let state = EditorState.create({
      schema: composerSchema,
      doc,
      selection: TextSelection.create(doc, noteEnd),
    });

    // Split non-empty bullet at indent 1 -> new empty bullet at indent 1
    state = applyBlockBreak(state);
    expect(getListSummary(state.doc)).toEqual([
      ['ordered_list_item', 0, 'step 1'],
      ['bullet_list_item', 1, 'note'],
      ['bullet_list_item', 1, ''],
    ]);

    // Shift+Enter on empty depth-1 bullet under depth-0 ordered -> steps out to depth-0 ordered (`2.`)!
    state = applyBlockBreak(state);
    expect(getListSummary(state.doc)).toEqual([
      ['ordered_list_item', 0, 'step 1'],
      ['bullet_list_item', 1, 'note'],
      ['ordered_list_item', 0, ''],
    ]);

    // Shift+Enter again on empty depth-0 ordered -> exits to paragraph
    state = applyBlockBreak(state);
    expect(getListSummary(state.doc)).toEqual([
      ['ordered_list_item', 0, 'step 1'],
      ['bullet_list_item', 1, 'note'],
      ['paragraph', 0, ''],
    ]);
  });

  test('Backspace at start of nested list item outdents one level before exiting to paragraph', () => {
    const doc = composerSchema.node('doc', null, [
      composerSchema.node('ordered_list_item', { indent: 0 }, [composerSchema.text('parent')]),
      composerSchema.node('ordered_list_item', { indent: 1 }, [composerSchema.text('keep text')]),
    ]);
    let childStart = 0;
    doc.forEach((n, off, i) => {
      if (i === 1) childStart = off + 1;
    });
    let state = EditorState.create({
      schema: composerSchema,
      doc,
      selection: TextSelection.create(doc, childStart),
    });

    state = applyCommand(state, exitEmptyBlockOnBackspace).state;
    expect(getListSummary(state.doc)).toEqual([
      ['ordered_list_item', 0, 'parent'],
      ['ordered_list_item', 0, 'keep text'],
    ]);

    state = applyCommand(state, exitEmptyBlockOnBackspace).state;
    expect(getListSummary(state.doc)).toEqual([
      ['ordered_list_item', 0, 'parent'],
      ['paragraph', 0, 'keep text'],
    ]);
  });

  test('appendTransaction normalizes orphaned descendant indents when parent item is deleted', () => {
    const plugin = createOrderedListNumberingPlugin();
    const doc = composerSchema.node('doc', null, [
      composerSchema.node('ordered_list_item', { indent: 0 }, [composerSchema.text('p')]),
      composerSchema.node('ordered_list_item', { indent: 1 }, [composerSchema.text('c')]),
      composerSchema.node('ordered_list_item', { indent: 2 }, [composerSchema.text('g')]),
    ]);
    let state = EditorState.create({ schema: composerSchema, doc, plugins: [plugin] });
    const firstSize = state.doc.child(0).nodeSize;
    state = state.apply(state.tr.delete(0, firstSize));

    expect(getListSummary(state.doc)).toEqual([
      ['ordered_list_item', 0, 'c'],
      ['ordered_list_item', 1, 'g'],
    ]);
    expect(getOrderedListOrders(state, plugin)).toEqual(['1', 'a']);
    expect(serializeDoc(state.doc)).toBe('1. c\n   1. g');
  });

  test('serializes CommonMark-exact indentation for 2-digit parents (10. -> 4 spaces) and mixed nested lists', () => {
    const items: PMNode[] = [];
    for (let i = 1; i <= 10; i += 1) {
      items.push(
        composerSchema.node('ordered_list_item', { indent: 0 }, [composerSchema.text(`item ${i}`)]),
      );
    }
    items.push(
      composerSchema.node('ordered_list_item', { indent: 1 }, [composerSchema.text('sub under 10')]),
      composerSchema.node('ordered_list_item', { indent: 2 }, [composerSchema.text('grand under 10')]),
      composerSchema.node('bullet_list_item', { indent: 1 }, [composerSchema.text('bullet under 10')]),
      composerSchema.node('ordered_list_item', { indent: 2 }, [composerSchema.text('ordered under bullet')]),
      composerSchema.node('ordered_list_item', { indent: 0 }, [composerSchema.text('item 11')]),
    );
    const doc = composerSchema.node('doc', null, items);
    const serialized = serializeDoc(doc).split('\n');
    expect(serialized[9]).toBe('10. item 10');
    expect(serialized[10]).toBe('    1. sub under 10');
    expect(serialized[11]).toBe('       1. grand under 10');
    expect(serialized[12]).toBe('    - bullet under 10');
    expect(serialized[13]).toBe('      1. ordered under bullet');
    expect(serialized[14]).toBe('11. item 11');

    // Ordered inside bullet under ordered still gets orderedDepth=1 (`a.`)
    const metas = computeDocListMetadata(doc);
    expect(metas[10]!.marker).toBe('a');
    expect(metas[11]!.marker).toBe('i');
    expect(metas[13]!.marker).toBe('a');
    expect(metas[14]!.marker).toBe('11');
  });

  test('parseMarkdownToSlice and serializeSliceToMarkdown round-trip 3-space, 2-space, and tab nested lists', () => {
    const md = [
      '1. root',
      '   1. child a',
      '      1. grand i',
      '   - mixed bullet',
      '     - deeper bullet',
      '2. second',
    ].join('\n');
    const slice = parseMarkdownToSlice(md, composerSchema);
    const nodes: PMNode[] = [];
    slice.content.forEach((n) => nodes.push(n));
    const doc = composerSchema.node('doc', null, nodes);
    expect(getListSummary(doc)).toEqual([
      ['ordered_list_item', 0, 'root'],
      ['ordered_list_item', 1, 'child a'],
      ['ordered_list_item', 2, 'grand i'],
      ['bullet_list_item', 1, 'mixed bullet'],
      ['bullet_list_item', 2, 'deeper bullet'],
      ['ordered_list_item', 0, 'second'],
    ]);
    expect(serializeDoc(doc)).toBe(md);

    // Tab-indented input also parses accurately
    const tabMd = '1. a\n\t1. b\n\t\t1. c';
    const tabSlice = parseMarkdownToSlice(tabMd, composerSchema);
    expect(serializeSliceToMarkdown(tabSlice, (b) => b.textContent, serializeDoc)).toBe(
      '1. a\n   1. b\n      1. c',
    );
  });

  test('protectMentionsBeforeMarkdown preserves @mentions inside deeply indented nested lists but skips real indented code', () => {
    const targets = [{ id: 'bot-1', name: 'bubai-team-leader', role: 'agent' as const, isSelf: false }];
    const nestedMd = [
      '1. 一级',
      '   1. @bubai-team-leader 二级',
      '      1. @bubai-team-leader 三级',
      '    - @bubai-team-leader 四空格无序',
      '',
      '    const code = "@bubai-team-leader";',
    ].join('\n');

    const { text, tokens } = protectMentionsBeforeMarkdown(nestedMd, targets);
    expect(tokens).toHaveLength(3);
    expect(text).toContain('    const code = "@bubai-team-leader";');
    expect(text).not.toContain('      1. @bubai-team-leader');
  });
});
