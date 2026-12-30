/**
 * ProseMirror rich-text composer aligned with Buzz's MessageComposer layout
 * (.composerContext > .composerDock > form.composer > .composerReplySlot? +
 *  .composerContent/.composerInput + .composerActions/.composerToolRow).
 *
 * Includes:
 * - Reactive editable prop sync (fixes initial contenteditable=false after bootstrap)
 * - Rich inline & block formatting (Bold, Italic, Strikethrough, Code, Spoiler, Link,
 *   Code block, Bullet list, Ordered list, Quote) with Buzz's ComposerFormattingTools
 * - Buzz's emoji-mart picker (BuzzEmojiPicker)
 * - Buzz's MentionCompletions with ArrowUp/ArrowDown/Enter/Tab/Escape
 * - Mobile Return for a newline, desktop Enter to send, file/image uploads & Ctrl+V paste
 * - data-message-composer="" & dockRef for Buzz's inline ComposerSheet
 */
import { bytesToHex } from '@noble/hashes/utils.js';
import { useTranslation } from 'react-i18next';
import type {
  MessageAttachmentKind,
  MessageAttachmentPreviewKind,
  MessageAttachmentStaticMeta,
  MessageMention,
} from '@bubai/chat-client';
import { resolveAttachmentSource, UploadImage } from './upload-image';
import {
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type Ref,
} from 'react';
import {
  Schema,
  type MarkType,
  type Node as PMNode,
} from 'prosemirror-model';
import { EditorState, Selection, TextSelection } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { history, undo, redo } from 'prosemirror-history';
import { keymap } from 'prosemirror-keymap';
import { baseKeymap, toggleMark } from 'prosemirror-commands';
import {
  canIndentListItems,
  canOutdentListItems,
  clampListIndent,
  computeDocListMetadata,
  createMarkdownInputRulesPlugin,
  createOrderedListNumberingPlugin,
  exitEmptyBlockOnBackspace,
  getListItemIndent,
  indentListItems,
  insertBlockBreak,
  isHttpUrl,
  isListItemType,
  looksLikeMarkdown,
  outdentListItems,
  parseMarkdownToSlice,
  serializeSliceToMarkdown,
} from './composer-markdown';
import { IconButton } from '../../design-system/ui/IconButton';
import { Button } from '../../design-system/ui/Button';
import { Input } from '../../design-system/ui/Input';
import {
  ArrowUpIcon,
  CheckIcon,
  PaperclipIcon,
  SlashIcon,
  XIcon,
} from '../../design-system/icons/index';
import { accentButtonStyle } from '../../shared/theme/accent';
import {
  filterMentionCandidates,
  MentionCompletions,
  type MentionCandidate,
} from '../conversation/MentionCompletions';
import {
  extractSlashQuery,
  parseSlashInvocation,
  SlashCommandArgHint,
  SlashCommandMenu,
  useOptionalSlashCommandContext,
  type SlashCommandComposerLocation,
  type SlashCommandContext,
  type SlashCommandDefinition,
  type SlashQueryMatch,
} from '../slash-commands';
import { BuzzEmojiPicker } from './BuzzEmojiPicker';
import {
  ComposerFormattingTools,
  type BlockFormat,
  type ComposerFormat,
  type InlineFormat,
} from './ComposerFormattingTools';
import styles from './Messages.module.css';

export interface UploadedAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  url: string;
  kind?: MessageAttachmentKind;
  downloadUrl?: string;
  width?: number;
  height?: number;
  durationMs?: number;
  previewUrl?: string;
  previewKind?: MessageAttachmentPreviewKind;
  staticMeta?: MessageAttachmentStaticMeta;
}

export interface ReplyContextTarget {
  author: string;
  excerpt: string;
  onCancel: () => void;
}

function createMessageId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  // getRandomValues is also available on the Vite dev server's plain HTTP LAN URL.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytesToHex(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const composerSchema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: {
      group: 'block',
      content: 'inline*',
      parseDOM: [{ tag: 'p' }],
      toDOM() {
        return ['p', 0];
      },
    },
    code_block: {
      group: 'block',
      content: 'text*',
      code: true,
      defining: true,
      marks: '',
      parseDOM: [{ tag: 'pre', preserveWhitespace: 'full' }],
      toDOM() {
        return [
          'pre',
          {
            style:
              'margin: 4px 0; padding: 6px 8px; border-radius: 6px; background: var(--surface-inset); font-family: var(--font-mono); font-size: 0.9em;',
          },
          ['code', 0],
        ];
      },
    },
    blockquote: {
      group: 'block',
      content: 'inline*',
      defining: true,
      parseDOM: [{ tag: 'blockquote' }],
      toDOM() {
        return [
          'blockquote',
          {
            style:
              'margin: 2px 0; padding-inline-start: 10px; border-inline-start: 2px solid var(--border-standard); color: var(--text-subtle);',
          },
          0,
        ];
      },
    },
    bullet_list_item: {
      group: 'block',
      content: 'inline*',
      defining: true,
      attrs: { indent: { default: 0 } },
      parseDOM: [
        {
          tag: 'div[data-list="bullet"]',
          getAttrs(dom) {
            const el = dom as HTMLElement;
            return { indent: clampListIndent(el.getAttribute('data-indent')) };
          },
        },
      ],
      toDOM(node) {
        const indent = getListItemIndent(node);
        return [
          'div',
          {
            'data-list': 'bullet',
            ...(indent > 0 ? { 'data-indent': String(indent) } : {}),
            style: 'display: list-item;',
          },
          0,
        ];
      },
    },
    ordered_list_item: {
      group: 'block',
      content: 'inline*',
      defining: true,
      attrs: { indent: { default: 0 } },
      parseDOM: [
        {
          tag: 'div[data-list="ordered"]',
          getAttrs(dom) {
            const el = dom as HTMLElement;
            return { indent: clampListIndent(el.getAttribute('data-indent')) };
          },
        },
      ],
      toDOM(node) {
        const indent = getListItemIndent(node);
        return [
          'div',
          {
            'data-list': 'ordered',
            ...(indent > 0 ? { 'data-indent': String(indent) } : {}),
            style: 'display: list-item;',
          },
          0,
        ];
      },
    },
    text: { group: 'inline' },
    hard_break: {
      inline: true,
      group: 'inline',
      selectable: false,
      parseDOM: [{ tag: 'br' }],
      toDOM() {
        return ['br'];
      },
    },
    mention: {
      inline: true,
      group: 'inline',
      atom: true,
      attrs: { id: { default: '' }, label: { default: '' }, role: { default: '' } },
      leafText(node) {
        return `@${node.attrs.label}`;
      },
      toDOM(node) {
        return [
          'span',
          {
            class: 'spike-chip',
            'data-mention-id': node.attrs.id,
            ...(node.attrs.role ? { 'data-mention-role': node.attrs.role } : {}),
          },
          `@${node.attrs.label}`,
        ];
      },
      parseDOM: [
        {
          tag: 'span[data-mention-id]',
          getAttrs(dom) {
            const el = dom as HTMLElement;
            return {
              id: el.getAttribute('data-mention-id') || '',
              label: (el.textContent || '').replace(/^@/, ''),
              role: el.getAttribute('data-mention-role') || '',
            };
          },
        },
      ],
    },
  },
  marks: {
    bold: {
      parseDOM: [{ tag: 'strong' }, { tag: 'b' }],
      toDOM() {
        return ['strong', 0];
      },
    },
    italic: {
      parseDOM: [{ tag: 'em' }, { tag: 'i' }],
      toDOM() {
        return ['em', 0];
      },
    },
    strike: {
      parseDOM: [{ tag: 'del' }, { tag: 's' }],
      toDOM() {
        return ['del', 0];
      },
    },
    code: {
      excludes: '_',
      parseDOM: [{ tag: 'code' }],
      toDOM() {
        return [
          'code',
          {
            style:
              'padding: 0 4px; border-radius: 4px; background: var(--surface-inset); font-family: var(--font-mono); font-size: 0.9em;',
          },
          0,
        ];
      },
    },
    spoiler: {
      parseDOM: [{ tag: 'span[data-spoiler]' }],
      toDOM() {
        return [
          'span',
          {
            'data-spoiler': '',
            style:
              'padding: 0 4px; border-radius: 4px; background: var(--affordance-hover); color: var(--text-subtle);',
          },
          0,
        ];
      },
    },
    link: {
      attrs: { href: { default: '' } },
      inclusive: false,
      parseDOM: [
        {
          tag: 'a[href]',
          getAttrs(dom) {
            return { href: (dom as HTMLElement).getAttribute('href') || '' };
          },
        },
      ],
      toDOM(mark) {
        return [
          'a',
          {
            href: mark.attrs.href,
            style: 'color: var(--text-link, var(--accent-11)); text-decoration: underline;',
          },
          0,
        ];
      },
    },
  },
});

function serializeInline(block: PMNode): string {
  let out = '';
  block.forEach((child) => {
    if (child.isText) {
      let piece = (child.text ?? '').replace(/\u00a0/g, ' ');
      const marks = child.marks;
      const hasCode = marks.some((m) => m.type.name === 'code');
      if (hasCode) {
        piece = `\`${piece}\``;
      } else {
        const hasBold = marks.some((m) => m.type.name === 'bold');
        const hasItalic = marks.some((m) => m.type.name === 'italic');
        const hasStrike = marks.some((m) => m.type.name === 'strike');
        const hasSpoiler = marks.some((m) => m.type.name === 'spoiler');
        const linkMark = marks.find((m) => m.type.name === 'link');
        if (hasBold) piece = `**${piece}**`;
        if (hasItalic) piece = `*${piece}*`;
        if (hasStrike) piece = `~~${piece}~~`;
        if (hasSpoiler) piece = `||${piece}||`;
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

export function extractMentions(doc: PMNode): MessageMention[] {
  const seen = new Set<string>();
  const result: MessageMention[] = [];
  doc.descendants((node) => {
    if (node.type.name === 'mention') {
      const id = String(node.attrs.id || '').trim();
      const name = String(node.attrs.label || '').trim();
      const rawRole = String(node.attrs.role || '').trim();
      if (id && !seen.has(id)) {
        seen.add(id);
        result.push({
          id,
          ...(rawRole === 'agent' || rawRole === 'human' ? { role: rawRole } : {}),
          ...(name ? { name } : {}),
        });
      }
      return false;
    }
    return true;
  });
  return result;
}

export function serializeDoc(doc: PMNode): string {
  const blocks: string[] = [];
  const metas = computeDocListMetadata(doc);
  let prevWasList = false;
  for (const meta of metas) {
    const block = meta.node;
    const isList = meta.kind !== null;
    switch (block.type.name) {
      case 'code_block': {
        const code = block.textContent;
        blocks.push(`\`\`\`\n${code}\n\`\`\``);
        break;
      }
      case 'blockquote': {
        const inner = serializeInline(block);
        blocks.push(
          inner
            .split('\n')
            .map((line) => `> ${line}`)
            .join('\n'),
        );
        break;
      }
      case 'bullet_list_item': {
        const prefix = ' '.repeat(meta.prefixSpaces);
        const inner = serializeInline(block);
        blocks.push(
          inner
            .split('\n')
            .map((line) => `${prefix}- ${line}`)
            .join('\n'),
        );
        break;
      }
      case 'ordered_list_item': {
        const prefix = ' '.repeat(meta.prefixSpaces);
        const inner = serializeInline(block);
        const lines = inner.split('\n');
        if (lines.length === 1) {
          blocks.push(`${prefix}${meta.orderIndex}. ${lines[0]}`);
        } else {
          let lineOrder = meta.orderIndex;
          blocks.push(
            lines
              .map((line, lineIdx) => {
                if (lineIdx > 0) lineOrder += 1;
                return `${prefix}${lineOrder}. ${line}`;
              })
              .join('\n'),
          );
        }
        break;
      }
      default: {
        const inner = serializeInline(block);
        // CommonMark treats a non-empty paragraph immediately following a list
        // item with only a single `\n` as a lazy continuation line inside that
        // `<li>`. Separate with a blank line so exiting a list renders as `<p>`.
        if (prevWasList && inner.length > 0) {
          blocks.push('');
        }
        blocks.push(inner);
        break;
      }
    }
    prevWasList = isList;
  }
  return blocks.join('\n');
}

function getActiveFormats(state: EditorState): ComposerFormat[] {
  const active: ComposerFormat[] = [];
  const { $from, empty, from, to } = state.selection;
  const inlineMarks: InlineFormat[] = ['bold', 'italic', 'strike', 'code', 'spoiler'];
  for (const name of inlineMarks) {
    const type = state.schema.marks[name];
    if (!type) continue;
    if (empty) {
      const stored = state.storedMarks || $from.marks();
      if (type.isInSet(stored)) active.push(name);
    } else if (state.doc.rangeHasMark(from, to, type)) {
      active.push(name);
    }
  }
  const parentName = $from.parent.type.name;
  if (parentName === 'code_block') active.push('code_block');
  else if (parentName === 'blockquote') active.push('blockquote');
  else if (parentName === 'bullet_list_item') active.push('bullet_list');
  else if (parentName === 'ordered_list_item') active.push('ordered_list');
  return active;
}

function getActiveMentionAtCursor(
  state: EditorState,
): { from: number; to: number; query: string } | null {
  const { $from, empty } = state.selection;
  if (!empty || !$from.parent.isTextblock || $from.parent.type.name === 'code_block') {
    return null;
  }
  const textBefore = $from.parent.textBetween(0, $from.parentOffset, undefined, '\ufffc');
  const match = textBefore.match(/(?:^|[\s\ufffc])@([^\s@\ufffc]*)$/);
  if (!match) return null;
  const query = match[1] ?? '';
  const to = $from.pos;
  const from = to - query.length - 1;
  return { from, to, query };
}

type ActiveSlashState = SlashQueryMatch & { from: number; to: number };

function getActiveSlashAtCursor(state: EditorState): ActiveSlashState | null {
  const { $from, empty } = state.selection;
  if (
    !empty ||
    !$from.parent.isTextblock ||
    $from.parent.type.name !== 'paragraph' ||
    $from.depth !== 1 ||
    $from.index(0) !== 0
  ) {
    return null;
  }
  const fullText = serializeDoc(state.doc);
  const textBeforeCursor = $from.parent.textBetween(0, $from.parentOffset, undefined, '\ufffc');
  const match = extractSlashQuery(textBeforeCursor, fullText);
  if (!match) return null;
  const blockStart = $from.start();
  return {
    ...match,
    from: blockStart + match.fromOffset,
    to: blockStart + match.toOffset,
  };
}

function toggleBlockNode(
  state: EditorState,
  dispatch: ((tr: EditorState['tr']) => void) | undefined,
  format: BlockFormat,
): boolean {
  const nodeName =
    format === 'bullet_list'
      ? 'bullet_list_item'
      : format === 'ordered_list'
        ? 'ordered_list_item'
        : format;
  const targetType = state.schema.nodes[nodeName];
  const paragraphType = state.schema.nodes.paragraph;
  if (!targetType || !paragraphType) return false;
  const { $from, $to } = state.selection;
  const isAlreadyTarget = $from.parent.type === targetType;
  const nextType = isAlreadyTarget ? paragraphType : targetType;
  const range = $from.blockRange($to);
  if (!range) return false;
  if (dispatch) {
    const tr = state.tr;
    if (isListItemType(nextType.name)) {
      let pos = range.start;
      for (let i = range.startIndex; i < range.endIndex; i += 1) {
        const child = range.parent.child(i);
        const indent = isListItemType(child.type.name) ? getListItemIndent(child) : 0;
        tr.setNodeMarkup(pos, nextType, { indent });
        pos += child.nodeSize;
      }
    } else {
      tr.setBlockType(range.start, range.end, nextType);
    }
    dispatch(tr.scrollIntoView());
  }
  return true;
}

const DRAFT_STORAGE_PREFIX = 'buzz-draft.v1:';

interface SavedComposerDraft {
  doc?: Record<string, unknown>;
  attachments?: UploadedAttachment[];
  messageId?: string;
  updatedAt: number;
}

interface ComposerSendAttempt {
  messageId: string;
  scope: string;
  doc: PMNode;
  files: UploadedAttachment[];
}

function matchesDraft(attempt: ComposerSendAttempt, scope: string, doc: PMNode, files: UploadedAttachment[]) {
  return attempt.scope === scope && attempt.doc.eq(doc) && attempt.files.length === files.length &&
    attempt.files.every((file, index) => file.id === files[index].id);
}

function draftStorageKey(scope: string): string {
  return `${DRAFT_STORAGE_PREFIX}${scope}`;
}

function readSavedDraft(
  scope: string,
  schema: Schema = composerSchema,
): { doc?: PMNode; attachments: UploadedAttachment[]; messageId?: string } {
  if (!scope || typeof localStorage === 'undefined') return { attachments: [] };
  try {
    const raw = localStorage.getItem(draftStorageKey(scope));
    if (!raw) return { attachments: [] };
    const parsed = JSON.parse(raw) as SavedComposerDraft | null;
    if (!parsed || typeof parsed !== 'object') return { attachments: [] };
    let doc: PMNode | undefined;
    if (parsed.doc && typeof parsed.doc === 'object') {
      try {
        doc = schema.nodeFromJSON(parsed.doc);
      } catch {
        doc = undefined;
      }
    }
    const attachments = Array.isArray(parsed.attachments)
      ? parsed.attachments.filter(
          (item): item is UploadedAttachment =>
            Boolean(item && typeof item.id === 'string' && typeof item.url === 'string'),
        )
      : [];
    const messageId = typeof parsed.messageId === 'string' &&
      /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(parsed.messageId) ? parsed.messageId : undefined;
    return { doc, attachments, messageId };
  } catch {
    return { attachments: [] };
  }
}

function writeSavedDraft(scope: string, doc: PMNode, attachments: UploadedAttachment[], messageId?: string): void {
  if (!scope || typeof localStorage === 'undefined') return;
  try {
    const hasText = serializeDoc(doc).trim().length > 0;
    if (!hasText && attachments.length === 0) {
      localStorage.removeItem(draftStorageKey(scope));
      return;
    }
    const payload: SavedComposerDraft = {
      doc: doc.toJSON() as Record<string, unknown>,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(messageId ? { messageId } : {}),
      updatedAt: Date.now(),
    };
    localStorage.setItem(draftStorageKey(scope), JSON.stringify(payload));
  } catch {
    // Ignore storage quota / private-mode errors
  }
}

function clearSavedDraft(scope: string): void {
  if (!scope || typeof localStorage === 'undefined') return;
  try {
    localStorage.removeItem(draftStorageKey(scope));
  } catch {
    // Ignore storage errors
  }
}

export function seedSavedComposerDraft(scope: string, text: string): void {
  const trimmed = text.trim();
  if (!scope || !trimmed) return;
  const existing = readSavedDraft(scope);
  if (
    (existing.doc && serializeDoc(existing.doc).trim().length > 0) ||
    existing.attachments.length > 0
  ) {
    return;
  }
  const doc = composerSchema.node('doc', null, [
    composerSchema.node('paragraph', null, [composerSchema.text(trimmed)]),
  ]);
  writeSavedDraft(scope, doc, []);
}

export interface ProseMirrorComposerHandle {
  focus: () => void;
  insertMention: (candidate: Pick<MentionCandidate, 'id' | 'name'>) => void;
}

export function ProseMirrorComposer({
  placeholder = 'Send a message',
  disabled = false,
  candidates = [],
  draftScope,
  composerLocation = 'channel',
  onSend,
  isMessageAccepted,
  onDraftAccepted,
  onTyping,
  onUploadFile,
  serverHttp,
  dockRef,
  composerRef,
  replyContext,
  autoFocus = false,
}: {
  placeholder?: string;
  disabled?: boolean;
  candidates?: readonly MentionCandidate[];
  draftScope: string;
  composerLocation?: SlashCommandComposerLocation;
  onSend: (
    text: string,
    attachments: UploadedAttachment[],
    messageId: string,
    mentions: MessageMention[],
  ) => Promise<boolean | void>;
  isMessageAccepted: (messageId: string) => boolean;
  onDraftAccepted?: (draftCleared: boolean) => void;
  onTyping?: () => void;
  onUploadFile?: (file: File) => Promise<UploadedAttachment | null>;
  serverHttp: string;
  dockRef?: Ref<HTMLDivElement>;
  composerRef?: Ref<ProseMirrorComposerHandle>;
  replyContext?: ReplyContextTarget | null;
  autoFocus?: boolean;
}) {
  const { t } = useTranslation(['chat']);
  const fallbackMessageLabel = t('chat:message.fallbackLabel', 'Message');
  const slashCtx = useOptionalSlashCommandContext();
  const inputRef = useRef<HTMLDivElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const sendInProgress = useRef(false);
  const lastAttempt = useRef<ComposerSendAttempt | null>(null);
  const slashDismissedTextRef = useRef<string | null>(null);
  const prevSlashQueryRef = useRef<string | null>(null);

  const [isEmpty, setIsEmpty] = useState(true);
  const [activeFormats, setActiveFormats] = useState<ComposerFormat[]>([]);
  const [canIndent, setCanIndent] = useState(false);
  const [canOutdent, setCanOutdent] = useState(false);
  const [attachments, setAttachments] = useState<UploadedAttachment[]>(() => readSavedDraft(draftScope).attachments);
  const loadedScopeRef = useRef<string>(draftScope);
  const restoreCaretOnFocus = useRef(false);
  const skipNextAttachmentsPersistRef = useRef(false);
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [mentionState, setMentionState] = useState<{
    from: number;
    to: number;
    query: string;
  } | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [slashState, setSlashState] = useState<ActiveSlashState | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashShowAll, setSlashShowAll] = useState(false);
  const [linkDraft, setLinkDraft] = useState<{ open: boolean; url: string }>({
    open: false,
    url: '',
  });

  const effectiveSlashContext = useMemo<SlashCommandContext | null>(
    () =>
      slashCtx
        ? {
            ...slashCtx.baseContext,
            composerLocation,
          }
        : null,
    [slashCtx, composerLocation],
  );

  const slashQueryResult = useMemo(() => {
    if (!slashCtx || !effectiveSlashContext || slashState?.mode !== 'command') {
      return null;
    }
    return slashCtx.registry.query(slashState.query, effectiveSlashContext, {
      includeAll: slashShowAll,
    });
  }, [slashCtx, effectiveSlashContext, slashState, slashShowAll]);

  const slashArgsCommand = useMemo(() => {
    if (!slashCtx || !effectiveSlashContext || slashState?.mode !== 'args') {
      return null;
    }
    return slashCtx.registry.resolveExact(slashState.commandName, effectiveSlashContext);
  }, [slashCtx, effectiveSlashContext, slashState]);

  const mentionListId = useId();
  const slashListId = useId();

  const filteredMentions = useMemo(
    () => (mentionState ? filterMentionCandidates(candidates, mentionState.query) : []),
    [candidates, mentionState],
  );
  const mentionActive = Boolean(mentionState && filteredMentions.length > 0);
  const slashActive = Boolean(
    !mentionState && slashQueryResult && effectiveSlashContext && slashQueryResult.items.length > 0,
  );
  const clampedMentionIndex =
    filteredMentions.length > 0 ? Math.min(mentionIndex, filteredMentions.length - 1) : 0;
  const clampedSlashIndex =
    slashQueryResult && slashQueryResult.items.length > 0
      ? Math.min(slashIndex, slashQueryResult.items.length - 1)
      : 0;
  const mentionOptionId = useCallback(
    (index: number) => `${mentionListId}-${index}`,
    [mentionListId],
  );
  const slashOptionId = useCallback(
    (_index: number, cmd: SlashCommandDefinition) => `${slashListId}-${cmd.name}`,
    [slashListId],
  );
  const activeListId = mentionActive ? mentionListId : slashActive ? slashListId : undefined;
  const activeSlashCmd =
    slashActive && slashQueryResult ? slashQueryResult.items[clampedSlashIndex] : undefined;
  const activeOptionId = mentionActive
    ? mentionOptionId(clampedMentionIndex)
    : slashActive && activeSlashCmd
      ? slashOptionId(clampedSlashIndex, activeSlashCmd)
      : undefined;

  const stateRef = useRef({
    mentionState,
    mentionIndex,
    slashState,
    slashIndex,
    slashShowAll,
    slashQueryResult,
    slashCtx,
    effectiveSlashContext,
    candidates,
    attachments,
    disabled,
    draftScope,
    uploading,
    onSend,
    isMessageAccepted,
    onDraftAccepted,
    onTyping,
  });
  stateRef.current = {
    mentionState,
    mentionIndex,
    slashState,
    slashIndex,
    slashShowAll,
    slashQueryResult,
    slashCtx,
    effectiveSlashContext,
    candidates,
    attachments,
    disabled,
    draftScope,
    uploading,
    onSend,
    isMessageAccepted,
    onDraftAccepted,
    onTyping,
  };

  const persistDraft = useCallback((scope: string, doc: PMNode, files: UploadedAttachment[]) => {
    const attempt = lastAttempt.current;
    const messageId = attempt && matchesDraft(attempt, scope, doc, files) ? attempt.messageId : undefined;
    writeSavedDraft(scope, doc, files, messageId);
  }, []);

  const applyFormat = (format: ComposerFormat) => {
    const view = viewRef.current;
    if (!view || stateRef.current.disabled) return;
    if (
      format === 'bold' ||
      format === 'italic' ||
      format === 'strike' ||
      format === 'code' ||
      format === 'spoiler'
    ) {
      const markType: MarkType | undefined = view.state.schema.marks[format];
      if (markType) {
        toggleMark(markType)(view.state, view.dispatch);
      }
    } else {
      toggleBlockNode(view.state, view.dispatch, format);
    }
    view.focus();
  };

  const applyIndent = () => {
    const view = viewRef.current;
    if (!view || stateRef.current.disabled) return;
    indentListItems(view.state, view.dispatch);
    view.focus();
  };

  const applyOutdent = () => {
    const view = viewRef.current;
    if (!view || stateRef.current.disabled) return;
    outdentListItems(view.state, view.dispatch);
    view.focus();
  };

  const openLinkEditor = () => {
    const view = viewRef.current;
    if (!view || stateRef.current.disabled) return;
    const { $from } = view.state.selection;
    const existing = $from
      .marks()
      .find((m) => m.type === view.state.schema.marks.link);
    setLinkDraft({
      open: true,
      url: typeof existing?.attrs.href === 'string' ? existing.attrs.href : 'https://',
    });
  };

  const applyLink = (url: string) => {
    const view = viewRef.current;
    const trimmed = url.trim();
    setLinkDraft({ open: false, url: '' });
    if (!view || !trimmed) {
      view?.focus();
      return;
    }
    const schema = view.state.schema;
    const linkMark = schema.marks.link.create({ href: trimmed });
    const { from, to, empty } = view.state.selection;
    if (empty) {
      const tr = view.state.tr.insert(from, schema.text(trimmed, [linkMark]));
      view.dispatch(tr.scrollIntoView());
    } else {
      const tr = view.state.tr.addMark(from, to, linkMark);
      view.dispatch(tr.scrollIntoView());
    }
    view.focus();
  };

  const insertEmoji = (emoji: string) => {
    const view = viewRef.current;
    if (!view || stateRef.current.disabled) return;
    const tr = view.state.tr.insertText(emoji);
    view.dispatch(tr.scrollIntoView());
    view.focus();
  };

  const insertMention = (candidate: MentionCandidate) => {
    const view = viewRef.current;
    const ms = stateRef.current.mentionState;
    if (!view || !ms) return;
    const schema = view.state.schema;
    const mentionNode = schema.nodes.mention.create({
      id: candidate.id,
      label: candidate.name,
      role: candidate.role || '',
    });
    const tr = view.state.tr.replaceWith(ms.from, ms.to, [
      mentionNode,
      schema.text('\u00a0'),
    ]);
    tr.setSelection(TextSelection.create(tr.doc, ms.from + 2));
    view.dispatch(tr.scrollIntoView());
    view.focus();
    setMentionState(null);
    setMentionIndex(0);
  };

  useImperativeHandle(
    composerRef,
    () => ({
      focus() {
        const view = viewRef.current;
        if (!view || stateRef.current.disabled) return;
        view.focus();
      },
      insertMention(candidate: Pick<MentionCandidate, 'id' | 'name'> & { role?: MentionCandidate['role'] }) {
        const view = viewRef.current;
        if (!view || stateRef.current.disabled) return;
        const schema = view.state.schema;
        const firstParagraph = view.state.doc.firstChild;
        const firstInline = firstParagraph?.firstChild;
        const alreadyMentionedAtStart =
          (firstInline?.type === schema.nodes.mention &&
            firstInline.attrs.id === candidate.id) ||
          view.state.doc.textContent
            .trimStart()
            .toLowerCase()
            .startsWith(`@${candidate.name.toLowerCase()}`);
        if (alreadyMentionedAtStart) {
          view.focus();
          return;
        }
        const mentionNode = schema.nodes.mention.create({
          id: candidate.id,
          label: candidate.name,
          role: candidate.role || '',
        });
        const { from, to } = view.state.selection;
        const tr = view.state.tr.replaceWith(from, to, [
          mentionNode,
          schema.text('\u00a0'),
        ]);
        tr.setSelection(TextSelection.create(tr.doc, from + 2));
        view.dispatch(tr.scrollIntoView());
        view.focus();
      },
    }),
    [],
  );

  const clearComposerEditor = useCallback(() => {
    const view = viewRef.current;
    const scope = stateRef.current.draftScope;
    if (!view) return;
    const fresh = EditorState.create({
      schema: view.state.schema,
      plugins: view.state.plugins,
    });
    view.updateState(fresh);
    clearSavedDraft(scope);
    lastAttempt.current = null;
    slashDismissedTextRef.current = null;
    prevSlashQueryRef.current = null;
    setIsEmpty(true);
    setActiveFormats([]);
    setCanIndent(false);
    setCanOutdent(false);
    setMentionState(null);
    setMentionIndex(0);
    setSlashState(null);
    setSlashIndex(0);
    setSlashShowAll(false);
    setSendError(null);
  }, []);

  const openSlashMenuInComposer = useCallback(
    (showAll: boolean) => {
      const view = viewRef.current;
      if (!view) return;
      const schema = view.state.schema;
      const doc = schema.node('doc', null, [
        schema.node('paragraph', null, [schema.text('/')]),
      ]);
      const nextState = EditorState.create({
        schema,
        doc,
        selection: Selection.atEnd(doc),
        plugins: view.state.plugins,
      });
      view.updateState(nextState);
      slashDismissedTextRef.current = null;
      prevSlashQueryRef.current = '';
      setIsEmpty(false);
      setActiveFormats([]);
      setCanIndent(false);
      setCanOutdent(false);
      setMentionState(null);
      setMentionIndex(0);
      setSlashShowAll(showAll);
      setSlashIndex(0);
      setSlashState({
        mode: 'command',
        query: '',
        fromOffset: 0,
        toOffset: 1,
        from: 1,
        to: 2,
      });
      persistDraft(stateRef.current.draftScope, doc, stateRef.current.attachments);
      view.focus();
    },
    [persistDraft],
  );

  const openAllSlashMenuInComposer = useCallback(() => {
    openSlashMenuInComposer(true);
  }, [openSlashMenuInComposer]);

  const handleSlashTriggerClick = useCallback(() => {
    const view = viewRef.current;
    const ctx = stateRef.current.effectiveSlashContext;
    if (!view || stateRef.current.disabled || !ctx) return;

    const rawText = serializeDoc(view.state.doc);
    const trimmed = rawText.trim();

    if (stateRef.current.slashState && rawText === '/') {
      clearComposerEditor();
      viewRef.current?.focus();
      return;
    }

    if (trimmed === '') {
      openSlashMenuInComposer(false);
      return;
    }

    if (rawText.startsWith('/')) {
      slashDismissedTextRef.current = null;
      let active = getActiveSlashAtCursor(view.state);
      if (!active) {
        const firstParagraph = view.state.doc.firstChild;
        if (firstParagraph && firstParagraph.type.name === 'paragraph') {
          const whitespaceOffset = firstParagraph.textContent.search(/\s/);
          const targetOffset =
            whitespaceOffset === -1 ? firstParagraph.content.size : whitespaceOffset;
          const nextSel = TextSelection.create(view.state.doc, 1 + targetOffset);
          view.dispatch(view.state.tr.setSelection(nextSel));
          active = getActiveSlashAtCursor(view.state);
        }
      }
      if (active) {
        setMentionState(null);
        setMentionIndex(0);
        setSlashState(active);
        if (active.mode === 'command') {
          prevSlashQueryRef.current = active.query;
        }
      }
      view.focus();
      return;
    }

    ctx.notify(
      ctx.t(
        'chat:slashCommands.triggerRequiresEmpty',
        'Start a message with / to use slash commands',
      ),
      'info',
    );
    view.focus();
  }, [clearComposerEditor, openSlashMenuInComposer]);

  const executeSlashCommand = async (
    cmd: SlashCommandDefinition,
    args: string,
    invokedName?: string,
  ): Promise<boolean> => {
    const ctx = stateRef.current.effectiveSlashContext;
    if (!ctx) return false;
    const execCtx: SlashCommandContext = {
      ...ctx,
      invokedName: invokedName ?? cmd.name,
    };
    try {
      const result = await cmd.execute(args, execCtx);
      if (result?.keepMenuOpen === 'all') {
        openAllSlashMenuInComposer();
        return true;
      }
      if (result?.clearComposer !== false) {
        clearComposerEditor();
      } else {
        setSlashState(null);
        setSlashIndex(0);
        setSlashShowAll(false);
      }
      return true;
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : execCtx.t('chat:slashCommands.executionFailed', 'Command failed');
      execCtx.notify(message, 'error');
      return true;
    }
  };

  const completeActiveSlashCommand = (): boolean => {
    const ss = stateRef.current.slashState;
    const queryResult = stateRef.current.slashQueryResult;
    const view = viewRef.current;
    if (!view || ss?.mode !== 'command' || !queryResult || queryResult.items.length === 0) {
      return false;
    }
    const clamped = Math.min(stateRef.current.slashIndex, queryResult.items.length - 1);
    const picked = queryResult.items[clamped];
    if (!picked) return false;
    const replacement = `/${picked.name}${picked.acceptsArgs ? ' ' : ''}`;
    const tr = view.state.tr.replaceWith(ss.from, ss.to, view.state.schema.text(replacement));
    tr.setSelection(TextSelection.create(tr.doc, ss.from + replacement.length));
    view.dispatch(tr.scrollIntoView());
    view.focus();
    return true;
  };

  const executeActiveSlashSelection = (): boolean => {
    const ss = stateRef.current.slashState;
    const queryResult = stateRef.current.slashQueryResult;
    if (ss?.mode !== 'command' || !queryResult || queryResult.items.length === 0) {
      return false;
    }
    const clamped = Math.min(stateRef.current.slashIndex, queryResult.items.length - 1);
    const picked = queryResult.items[clamped];
    if (!picked) return false;
    const normalizedQuery = ss.query.trim().toLowerCase();
    const matchedAlias = picked.aliases?.find((alias) => alias.toLowerCase() === normalizedQuery);
    void executeSlashCommand(picked, '', matchedAlias ?? picked.name);
    return true;
  };

  const acceptActiveMention = (): boolean => {
    const ms = stateRef.current.mentionState;
    if (!ms) return false;
    const filtered = filterMentionCandidates(stateRef.current.candidates, ms.query);
    if (filtered.length === 0) return false;
    const clamped = Math.min(stateRef.current.mentionIndex, filtered.length - 1);
    const picked = filtered[clamped];
    if (!picked) return false;
    insertMention(picked);
    return true;
  };

  const acceptDraft = useCallback((attempt: ComposerSendAttempt) => {
    const { messageId, scope, doc, files } = attempt;
    const view = viewRef.current;
    const current = stateRef.current;
    if (!view || loadedScopeRef.current !== scope || current.draftScope !== scope) {
      if (readSavedDraft(scope).messageId === messageId) clearSavedDraft(scope);
      return;
    }
    if (lastAttempt.current?.messageId !== messageId) return;

    lastAttempt.current = null;
    const sentFileIds = new Set(files.map((file) => file.id));
    const remainingAttachments = current.attachments.filter((file) => !sentFileIds.has(file.id));
    const sentDocument = view.state.doc.eq(doc);
    if (sentDocument) {
      const fresh = EditorState.create({ schema: view.state.schema, plugins: view.state.plugins });
      view.updateState(fresh);
      setIsEmpty(true);
      setActiveFormats([]);
      setCanIndent(false);
      setCanOutdent(false);
      setMentionState(null);
      setMentionIndex(0);
      setSlashState(null);
      setSlashIndex(0);
      setSlashShowAll(false);
      slashDismissedTextRef.current = null;
      prevSlashQueryRef.current = null;
    }
    writeSavedDraft(scope, view.state.doc, remainingAttachments);
    if (files.length > 0) setAttachments((items) => items.filter((file) => !sentFileIds.has(file.id)));
    setSendError(null);
    current.onDraftAccepted?.(sentDocument && remainingAttachments.length === 0);
  }, []);

  const triggerSend = async () => {
    const view = viewRef.current;
    const {
      disabled,
      draftScope: scope,
      uploading,
      attachments: files,
      onSend,
      slashCtx: currentSlashCtx,
      effectiveSlashContext: currentSlashContext,
    } = stateRef.current;
    if (!view || disabled || uploading || sendInProgress.current) return;
    const doc = view.state.doc;
    const text = serializeDoc(doc).trim();
    if (!text && files.length === 0) return;

    // Intercept registered slash command invocations (when there are no attachments)
    if (files.length === 0 && currentSlashCtx && currentSlashContext) {
      const parsed = parseSlashInvocation(text);
      if (parsed) {
        const matchedCommand = currentSlashCtx.registry.resolveExact(
          parsed.commandName,
          currentSlashContext,
        );
        if (matchedCommand) {
          await executeSlashCommand(matchedCommand, parsed.args, parsed.commandName);
          return;
        }
      }
    }

    const previous = lastAttempt.current;
    const attempt = previous && matchesDraft(previous, scope, doc, files)
      ? previous
      : { messageId: createMessageId(), scope, doc, files };
    lastAttempt.current = attempt;
    if (stateRef.current.isMessageAccepted(attempt.messageId)) {
      acceptDraft(attempt);
      return;
    }
    writeSavedDraft(scope, doc, files, attempt.messageId);
    sendInProgress.current = true;
    setSending(true);
    setSendError(null);

    try {
      const mentions = extractMentions(doc);
      const sent = await onSend(text, files, attempt.messageId, mentions);
      if (sent === false) {
        if (lastAttempt.current?.messageId === attempt.messageId) lastAttempt.current = null;
        const saved = readSavedDraft(scope);
        if (saved.messageId === attempt.messageId && saved.doc) writeSavedDraft(scope, saved.doc, saved.attachments);
        return;
      }
      acceptDraft(attempt);
    } catch (error) {
      if (viewRef.current === view && loadedScopeRef.current === scope && stateRef.current.draftScope === scope &&
          lastAttempt.current?.messageId === attempt.messageId) {
        setSendError(error instanceof Error ? error.message : 'Could not send. Try again.');
      }
    } finally {
      sendInProgress.current = false;
      if (viewRef.current === view) setSending(false);
    }
  };

  const handleFiles = async (fileList: FileList | File[]) => {
    if (!onUploadFile) return;
    setUploading(true);
    try {
      for (const file of Array.from(fileList)) {
        const uploaded = await onUploadFile(file);
        if (uploaded) {
          setAttachments((prev) => [...prev, uploaded]);
        }
      }
    } finally {
      setUploading(false);
    }
  };

  // Keep refs to callbacks used inside ProseMirror keymap
  const formatActionRef = useRef({
    applyFormat,
    openLinkEditor,
    completeActiveSlashCommand,
    executeActiveSlashSelection,
    acceptActiveMention,
    triggerSend,
  });
  formatActionRef.current = {
    applyFormat,
    openLinkEditor,
    completeActiveSlashCommand,
    executeActiveSlashSelection,
    acceptActiveMention,
    triggerSend,
  };

  useEffect(() => {
    if (!hostRef.current) return;

    const customKeymap = keymap({
      'Mod-z': undo,
      'Mod-Shift-z': redo,
      'Mod-y': redo,
      'Mod-b': () => {
        formatActionRef.current.applyFormat('bold');
        return true;
      },
      'Mod-i': () => {
        formatActionRef.current.applyFormat('italic');
        return true;
      },
      'Mod-Shift-x': () => {
        formatActionRef.current.applyFormat('strike');
        return true;
      },
      'Mod-e': () => {
        formatActionRef.current.applyFormat('code');
        return true;
      },
      'Mod-Shift-p': () => {
        formatActionRef.current.applyFormat('spoiler');
        return true;
      },
      'Mod-Alt-c': () => {
        formatActionRef.current.applyFormat('code_block');
        return true;
      },
      'Mod-Shift-8': () => {
        formatActionRef.current.applyFormat('bullet_list');
        return true;
      },
      'Mod-Shift-7': () => {
        formatActionRef.current.applyFormat('ordered_list');
        return true;
      },
      'Mod-Shift-b': () => {
        formatActionRef.current.applyFormat('blockquote');
        return true;
      },
      'Mod-k': () => {
        formatActionRef.current.openLinkEditor();
        return true;
      },
      ArrowDown: () => {
        const ss = stateRef.current.slashState;
        const slashItems = stateRef.current.slashQueryResult?.items ?? [];
        if (ss?.mode === 'command' && slashItems.length > 0) {
          setSlashIndex((i) => (i + 1) % slashItems.length);
          return true;
        }
        const ms = stateRef.current.mentionState;
        if (!ms) return false;
        const filtered = filterMentionCandidates(stateRef.current.candidates, ms.query);
        if (filtered.length === 0) return false;
        setMentionIndex((i) => (i + 1) % filtered.length);
        return true;
      },
      ArrowUp: () => {
        const ss = stateRef.current.slashState;
        const slashItems = stateRef.current.slashQueryResult?.items ?? [];
        if (ss?.mode === 'command' && slashItems.length > 0) {
          setSlashIndex((i) => (i - 1 + slashItems.length) % slashItems.length);
          return true;
        }
        const ms = stateRef.current.mentionState;
        if (!ms) return false;
        const filtered = filterMentionCandidates(stateRef.current.candidates, ms.query);
        if (filtered.length === 0) return false;
        setMentionIndex((i) => (i - 1 + filtered.length) % filtered.length);
        return true;
      },
      Tab: (state, dispatch) => {
        if (formatActionRef.current.completeActiveSlashCommand()) return true;
        if (formatActionRef.current.acceptActiveMention()) return true;
        return indentListItems(state, dispatch);
      },
      'Shift-Tab': (state, dispatch) => {
        return outdentListItems(state, dispatch);
      },
      Escape: () => {
        if (stateRef.current.slashState) {
          const currentView = viewRef.current;
          if (currentView) {
            slashDismissedTextRef.current = serializeDoc(currentView.state.doc);
          }
          setSlashState(null);
          setSlashIndex(0);
          setSlashShowAll(false);
          return true;
        }
        if (!stateRef.current.mentionState) return false;
        setMentionState(null);
        setMentionIndex(0);
        return true;
      },
      Backspace: exitEmptyBlockOnBackspace,
      'Shift-Enter': insertBlockBreak,
      Enter: (state, dispatch) => {
        if (formatActionRef.current.executeActiveSlashSelection()) return true;
        if (formatActionRef.current.acceptActiveMention()) return true;
        // ProseMirror also invokes this binding for native mobile keyboard edits.
        if (window.matchMedia('(pointer: coarse)').matches) {
          return insertBlockBreak(state, dispatch);
        }
        void formatActionRef.current.triggerSend();
        return true;
      },
    });

    const initialDraft = readSavedDraft(stateRef.current.draftScope, composerSchema);
    loadedScopeRef.current = stateRef.current.draftScope;
    restoreCaretOnFocus.current = Boolean(initialDraft.doc);
    const state = EditorState.create({
      schema: composerSchema,
      ...(initialDraft.doc
        ? { doc: initialDraft.doc, selection: Selection.atEnd(initialDraft.doc) }
        : {}),
      plugins: [
        history(),
        createMarkdownInputRulesPlugin(composerSchema),
        createOrderedListNumberingPlugin(),
        customKeymap,
        keymap(baseKeymap),
      ],
    });
    if (initialDraft.messageId) {
      lastAttempt.current = {
        messageId: initialDraft.messageId,
        scope: loadedScopeRef.current,
        doc: state.doc,
        files: initialDraft.attachments,
      };
    }
    if (initialDraft.doc) {
      setIsEmpty(serializeDoc(initialDraft.doc).trim().length === 0);
      setActiveFormats(getActiveFormats(state));
      setCanIndent(canIndentListItems(state));
      setCanOutdent(canOutdentListItems(state));
    }

    const view = new EditorView(hostRef.current, {
      state,
      editable: () => !stateRef.current.disabled,
      attributes: {
        class: 'spike-editor',
        style: 'min-height: 1.5lh; outline: none; resize: none;',
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-label': placeholder || fallbackMessageLabel,
        ...(stateRef.current.disabled ? { 'aria-disabled': 'true' } : {}),
        enterkeyhint: 'enter',
      },
      dispatchTransaction(tr) {
        const nextState = view.state.apply(tr);
        view.updateState(nextState);
        const text = serializeDoc(nextState.doc);
        setIsEmpty(text.trim().length === 0);
        if (tr.docChanged) {
          setSendError(null);
          if (slashDismissedTextRef.current !== null && slashDismissedTextRef.current !== text) {
            slashDismissedTextRef.current = null;
          }
          persistDraft(
            stateRef.current.draftScope,
            nextState.doc,
            stateRef.current.attachments,
          );
          if (text.trim().length > 0) {
            stateRef.current.onTyping?.();
          }
        }
        setActiveFormats(getActiveFormats(nextState));
        setCanIndent(canIndentListItems(nextState));
        setCanOutdent(canOutdentListItems(nextState));
        const rawSlash = stateRef.current.slashCtx ? getActiveSlashAtCursor(nextState) : null;
        const nextSlash =
          rawSlash && slashDismissedTextRef.current !== text ? rawSlash : null;
        if (nextSlash?.mode === 'command') {
          setMentionState(null);
          setMentionIndex(0);
          setSlashState(nextSlash);
          if (prevSlashQueryRef.current !== nextSlash.query) {
            prevSlashQueryRef.current = nextSlash.query;
            setSlashIndex(0);
          }
        } else {
          const ms = getActiveMentionAtCursor(nextState);
          setMentionState(ms);
          if (!ms) setMentionIndex(0);
          const effectiveSlash = ms ? null : nextSlash;
          setSlashState(effectiveSlash);
          prevSlashQueryRef.current = null;
          setSlashIndex(0);
          if (!effectiveSlash) {
            setSlashShowAll(false);
          }
        }
      },
      handleDOMEvents: {
        keydown(_view, event) {
          if (
            event.key === 'Escape' &&
            !event.isComposing &&
            event.keyCode !== 229 &&
            !event.altKey &&
            !event.metaKey &&
            !event.ctrlKey
          ) {
            if (stateRef.current.slashState) {
              const currentView = viewRef.current;
              if (currentView) {
                slashDismissedTextRef.current = serializeDoc(currentView.state.doc);
              }
              event.preventDefault();
              setSlashState(null);
              setSlashIndex(0);
              setSlashShowAll(false);
              return true;
            }
            if (stateRef.current.mentionState) {
              event.preventDefault();
              setMentionState(null);
              setMentionIndex(0);
              return true;
            }
            // Skip ProseMirror's captureKeyDown (which unconditionally calls
            // event.preventDefault() on Escape) when no popup is open, so
            // enclosing overlays such as the Thread drawer can handle Escape.
            return true;
          }
          return false;
        },
        mousedown() {
          // A click selects the insertion point the user chose.
          restoreCaretOnFocus.current = false;
          return false;
        },
        focus(view) {
          if (restoreCaretOnFocus.current) {
            restoreCaretOnFocus.current = false;
            const applyEnd = () => {
              if (!view.hasFocus()) return;
              const end = Selection.atEnd(view.state.doc);
              if (!view.state.selection.eq(end)) {
                view.dispatch(view.state.tr.setSelection(end).scrollIntoView());
              }
              view.focus(); // Apply the restored ProseMirror selection to the newly focused DOM.
            };
            applyEnd();
            queueMicrotask(applyEnd);
          }
          return false;
        },
      },
      clipboardTextSerializer(slice) {
        return serializeSliceToMarkdown(slice, serializeInline, serializeDoc);
      },
      handlePaste(view, event) {
        const files = event.clipboardData?.files;
        if (files && files.length > 0 && onUploadFile) {
          event.preventDefault();
          void handleFiles(files);
          return true;
        }
        // Inside a code block, always paste as literal plain text.
        if (view.state.selection.$from.parent.type.spec.code) {
          return false;
        }
        const plain = event.clipboardData?.getData('text/plain') || '';
        const html = event.clipboardData?.getData('text/html') || '';
        // 1. Pasting an HTTP(S) URL over selected text turns the selection into a link.
        if (plain && isHttpUrl(plain) && !view.state.selection.empty && view.state.schema.marks.link) {
          event.preventDefault();
          const { from, to } = view.state.selection;
          const tr = view.state.tr.addMark(
            from,
            to,
            view.state.schema.marks.link.create({ href: plain.trim() }),
          );
          view.dispatch(tr.scrollIntoView());
          return true;
        }
        // 2. Pasting plain Markdown text (when not pasting internal rich HTML with chips) parses into rich nodes/marks.
        if (plain && (!html || !html.includes('data-mention-id')) && looksLikeMarkdown(plain)) {
          const slice = parseMarkdownToSlice(plain, view.state.schema);
          if (slice.size > 0) {
            event.preventDefault();
            view.dispatch(view.state.tr.replaceSelection(slice).scrollIntoView());
            return true;
          }
        }
        return false;
      },
    });

    viewRef.current = view;
    if (autoFocus && !stateRef.current.disabled) {
      queueMicrotask(() => view.focus());
    }
    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, []);

  // Restore saved draft whenever draftScope changes (e.g. switching channels or threads)
  useEffect(() => {
    const view = viewRef.current;
    if (!view || loadedScopeRef.current === draftScope) return;
    loadedScopeRef.current = draftScope;
    const restored = readSavedDraft(draftScope, view.state.schema);
    const nextState = EditorState.create({
      schema: view.state.schema,
      ...(restored.doc
        ? { doc: restored.doc, selection: Selection.atEnd(restored.doc) }
        : {}),
      plugins: view.state.plugins,
    });
    view.updateState(nextState);
    if (inputRef.current) inputRef.current.scrollTop = 0;
    restoreCaretOnFocus.current = Boolean(restored.doc) && !view.hasFocus();
    skipNextAttachmentsPersistRef.current = true;
    stateRef.current.attachments = restored.attachments;
    setAttachments(restored.attachments);
    setIsEmpty(serializeDoc(nextState.doc).trim().length === 0);
    setActiveFormats(getActiveFormats(nextState));
    setCanIndent(canIndentListItems(nextState));
    setCanOutdent(canOutdentListItems(nextState));
    setMentionState(null);
    setMentionIndex(0);
    setSlashState(null);
    setSlashIndex(0);
    setSlashShowAll(false);
    slashDismissedTextRef.current = null;
    prevSlashQueryRef.current = null;
    setSendError(null);
    lastAttempt.current = restored.messageId ? {
      messageId: restored.messageId, scope: draftScope, doc: nextState.doc, files: restored.attachments,
    } : null;
  }, [draftScope]);

  // Recover a draft whose message was already handed to the outbox or published.
  useEffect(() => {
    const attempt = lastAttempt.current;
    if (attempt?.scope === draftScope && isMessageAccepted(attempt.messageId)) acceptDraft(attempt);
  }, [acceptDraft, draftScope, isMessageAccepted]);

  // Keep localStorage synced when attachments are added/removed
  useEffect(() => {
    const view = viewRef.current;
    if (!view || loadedScopeRef.current !== draftScope) return;
    if (skipNextAttachmentsPersistRef.current) {
      skipNextAttachmentsPersistRef.current = false;
      return;
    }
    persistDraft(draftScope, view.state.doc, attachments);
  }, [attachments, draftScope, persistDraft]);

  // Re-evaluate ProseMirror's contenteditable and combobox/textbox ARIA attributes
  // whenever disabled, placeholder, or @mention / slash popup state changes.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const popupActive = mentionActive || slashActive;
    const attrs: Record<string, string> = {
      class: 'spike-editor',
      style: 'min-height: 1.5lh; outline: none; resize: none;',
      role: popupActive ? 'combobox' : 'textbox',
      'aria-multiline': 'true',
      'aria-label': placeholder || fallbackMessageLabel,
      enterkeyhint: 'enter',
    };
    if (disabled) {
      attrs['aria-disabled'] = 'true';
    }
    if (popupActive && activeListId) {
      attrs['aria-autocomplete'] = 'list';
      attrs['aria-expanded'] = 'true';
      attrs['aria-controls'] = activeListId;
      if (activeOptionId) {
        attrs['aria-activedescendant'] = activeOptionId;
      }
    }
    view.setProps({
      editable: () => !disabled,
      attributes: attrs,
    });
  }, [disabled, placeholder, fallbackMessageLabel, mentionActive, slashActive, activeListId, activeOptionId]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (autoFocus && !disabled) {
      view.focus();
    }
  }, [disabled, autoFocus]);

  const canSend = !disabled && !uploading && !sending && (!isEmpty || attachments.length > 0);

  return (
    <div className={styles.composerContext}>
      <div
        className={styles.composerDock}
        data-composer-dock=""
        ref={dockRef}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && !e.altKey && !e.metaKey && !e.ctrlKey && !e.defaultPrevented) {
            if (slashState) {
              const currentView = viewRef.current;
              if (currentView) {
                slashDismissedTextRef.current = serializeDoc(currentView.state.doc);
              }
              e.preventDefault();
              setSlashState(null);
              setSlashIndex(0);
              setSlashShowAll(false);
              currentView?.focus();
            } else if (mentionState) {
              e.preventDefault();
              setMentionState(null);
              setMentionIndex(0);
              viewRef.current?.focus();
            }
          }
        }}
      >
        {mentionState && (
          <MentionCompletions
            candidates={candidates}
            query={mentionState.query}
            activeIndex={mentionIndex}
            listId={mentionListId}
            getOptionId={mentionOptionId}
            onActiveIndexChange={setMentionIndex}
            onSelect={insertMention}
          />
        )}
        {!mentionState && slashQueryResult && effectiveSlashContext && (
          <SlashCommandMenu
            result={slashQueryResult}
            activeIndex={slashIndex}
            listId={slashListId}
            getOptionId={slashOptionId}
            onActiveIndexChange={setSlashIndex}
            onSelect={(cmd) => {
              const normalizedQuery =
                slashState?.mode === 'command' ? slashState.query.trim().toLowerCase() : '';
              const matchedAlias = cmd.aliases?.find(
                (alias) => alias.toLowerCase() === normalizedQuery,
              );
              void executeSlashCommand(cmd, '', matchedAlias ?? cmd.name);
            }}
            onShowAll={() => {
              if (slashState?.mode === 'command' && slashState.query !== '') {
                openAllSlashMenuInComposer();
              } else {
                setSlashShowAll(true);
                setSlashIndex(0);
                viewRef.current?.focus();
              }
            }}
            onShowSuggested={() => {
              setSlashShowAll(false);
              setSlashIndex(0);
              viewRef.current?.focus();
            }}
            t={effectiveSlashContext.t}
          />
        )}
        {!mentionState && !slashQueryResult && slashArgsCommand && effectiveSlashContext && (
          <SlashCommandArgHint
            command={slashArgsCommand}
            t={effectiveSlashContext.t}
          />
        )}

        <form
          className={styles.composer}
          data-message-composer=""
          data-composer-surface=""
          data-attachments={attachments.length > 0 || undefined}
          data-disabled={disabled || undefined}
          data-error={sendError ? '' : undefined}
          onSubmit={(e) => {
            e.preventDefault();
            void triggerSend();
          }}
        >
          <div
            className={styles.composerReplySlot}
            data-open={replyContext ? '' : undefined}
          >
            <div className={styles.composerReplyClip}>
              <div className={styles.composerReplyContent}>
                {replyContext && (
                  <div className={styles.replyContext} data-reply-context="">
                    <div>
                      <strong>Replying to {replyContext.author}</strong>
                      {replyContext.excerpt && <p>{replyContext.excerpt}</p>}
                    </div>
                    <IconButton
                      hint="familiar"
                      size="xs"
                      type="button"
                      aria-label="Cancel reply target"
                      onClick={replyContext.onCancel}
                      icon={<XIcon size={14} aria-hidden="true" />}
                    />
                  </div>
                )}
              </div>
            </div>
          </div>

          {attachments.length > 0 && (
            <div
              className={styles.composerAttachments}
              data-composer-attachments=""
            >
              {attachments.map((att) => (
                <div
                  key={att.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    padding: '4px 8px',
                    borderRadius: 'var(--radius-control)',
                    border: '1px solid var(--border-standard)',
                    background: 'var(--surface-inset)',
                    fontSize: 'var(--text-caption)',
                  }}
                >
                  {att.mimeType.startsWith('image/') && (
                    <UploadImage
                      src={resolveAttachmentSource(att.url, serverHttp)}
                      alt={att.name}
                      style={{ width: 24, height: 24, objectFit: 'cover', borderRadius: 4 }}
                    />
                  )}
                  <span
                    style={{
                      maxWidth: 160,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {att.name}
                  </span>
                  <IconButton
                    hint="familiar"
                    size="xs"
                    aria-label="Remove attachment"
                    icon={<XIcon size={12} />}
                    onClick={() =>
                      setAttachments((prev) => prev.filter((a) => a.id !== att.id))
                    }
                  />
                </div>
              ))}
            </div>
          )}

          {linkDraft.open && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                padding: '4px var(--space-2)',
              }}
            >
              <Input
                value={linkDraft.url}
                onChange={(e) => setLinkDraft({ open: true, url: e.target.value })}
                placeholder="https://example.com"
                aria-label="Link URL"
                autoFocus
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    e.stopPropagation();
                    applyLink(linkDraft.url);
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    setLinkDraft({ open: false, url: '' });
                    viewRef.current?.focus();
                  }
                }}
              />
              <Button
                type="button"
                variant="primary"
                size="xs"
                onClick={() => applyLink(linkDraft.url)}
              >
                <CheckIcon size={12} aria-hidden="true" />
                Apply
              </Button>
              <IconButton
                hint="familiar"
                size="xs"
                type="button"
                aria-label="Cancel link"
                onClick={() => {
                  setLinkDraft({ open: false, url: '' });
                  viewRef.current?.focus();
                }}
                icon={<XIcon size={12} aria-hidden="true" />}
              />
            </div>
          )}

          <div className={styles.composerContent}>
            <div
              ref={inputRef}
              className={styles.composerInput}
              data-composer-input=""
            >
              {isEmpty && (
                <div
                  aria-hidden="true"
                  style={{
                    position: 'absolute',
                    insetBlockStart: 0,
                    insetInlineStart: 'var(--space-1)',
                    insetInlineEnd: 'var(--space-2)',
                    overflow: 'hidden',
                    whiteSpace: 'nowrap',
                    textOverflow: 'ellipsis',
                    color: 'var(--text-metadata)',
                    pointerEvents: 'none',
                  }}
                >
                  {placeholder}
                </div>
              )}
              <div ref={hostRef} />
            </div>
          </div>

          <div className={styles.composerActions}>
            <div className={styles.composerToolRow}>
              <div className={styles.composerLeadingTools} style={{ marginInlineEnd: 'auto' }}>
                <ComposerFormattingTools
                  disabled={disabled}
                  activeFormats={activeFormats}
                  toggleFormat={applyFormat}
                  editLink={openLinkEditor}
                  canIndent={canIndent}
                  canOutdent={canOutdent}
                  onIndent={applyIndent}
                  onOutdent={applyOutdent}
                >
                  {onUploadFile && (
                    <>
                      <input
                        ref={fileInputRef}
                        type="file"
                        multiple
                        style={{ display: 'none' }}
                        onChange={(e) => {
                          if (e.target.files?.length) {
                            void handleFiles(e.target.files);
                            e.target.value = '';
                          }
                        }}
                      />
                      <IconButton
                        hint="familiar"
                        size="sm"
                        aria-label="Attach file"
                        title="Attach file (paste image supported)"
                        loading={uploading}
                        disabled={disabled}
                        icon={<PaperclipIcon size={16} aria-hidden="true" />}
                        onClick={() => fileInputRef.current?.click()}
                      />
                    </>
                  )}
                  <BuzzEmojiPicker
                    disabled={disabled}
                    onSelect={insertEmoji}
                  />
                  {effectiveSlashContext && (
                    <IconButton
                      hint="familiar"
                      size="sm"
                      type="button"
                      variant={slashState ? 'subtle' : 'ghost'}
                      aria-label={effectiveSlashContext.t(
                        'chat:slashCommands.triggerLabel',
                        'Slash commands',
                      )}
                      aria-expanded={Boolean(slashQueryResult)}
                      aria-haspopup="listbox"
                      aria-controls={slashActive ? slashListId : undefined}
                      title={effectiveSlashContext.t(
                        'chat:slashCommands.triggerTitle',
                        'Slash commands (/)',
                      )}
                      disabled={disabled}
                      data-testid="composer-slash-trigger"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={handleSlashTriggerClick}
                      icon={<SlashIcon size={16} aria-hidden="true" />}
                    />
                  )}
                </ComposerFormattingTools>
              </div>
              <IconButton
                data-composer-send={canSend ? 'ready' : 'idle'}
                variant={canSend ? 'primary' : 'subtle'}
                style={canSend ? accentButtonStyle : undefined}
                hint="familiar"
                type="submit"
                size="toolbar"
                aria-label={sending ? 'Sending message' : 'Send message'}
                title="Send message"
                loading={sending}
                disabled={!canSend}
                icon={<ArrowUpIcon size={16} aria-hidden="true" />}
              />
            </div>
          </div>
        </form>
        {sendError && (
          <div className={styles.composerError} role="alert" data-composer-error="">
            <span className={styles.composerErrorText}>{sendError}</span>
            <div className={styles.composerErrorActions}>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={!canSend}
                onClick={() => void triggerSend()}
              >
                Retry
              </Button>
              <IconButton
                hint="familiar"
                size="xs"
                type="button"
                aria-label="Dismiss error"
                onClick={() => setSendError(null)}
                icon={<XIcon size={12} aria-hidden="true" />}
              />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
