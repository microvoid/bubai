import { describe, expect, test } from 'bun:test';
import { EditorState, TextSelection } from 'prosemirror-state';
import type { Node as PMNode } from 'prosemirror-model';
import type { DecorationSet } from 'prosemirror-view';
import { createOrderedListNumberingPlugin, insertBlockBreak } from './composer-markdown';
import { composerSchema, serializeDoc } from './ProseMirrorComposer';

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
    expect(serializeDoc(doc)).toBe('1. a\n2. b\ngap\n1. c');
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
