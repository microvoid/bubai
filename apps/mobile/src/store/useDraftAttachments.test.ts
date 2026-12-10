import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ChatMessage } from '@bubai/chat-client';
import type { LocalMessage, StagedAttachment } from './reconcileTimeline';
import type { DraftScope } from './useDraft';

// Shared mutable backing store so mocks work reliably even when multiple test files
// run inside the same Bun process.
const kvBacking = new Map<string, string>();
let kvSetItemCalls: Array<{ key: string; value: string }> = [];
let kvRemoveItemCalls: string[] = [];
let kvSetItemSyncCalls = 0;
let kvWriteDelayMs = 0;
let activeKvWrites = 0;
let maxConcurrentKvWrites = 0;
let deletedFileUris: string[] = [];

function createStorageMock() {
  return {
    getItemSync: (key: string) => kvBacking.get(key) ?? null,
    setItemSync: (_key: string, _value: string) => {
      kvSetItemSyncCalls += 1;
      throw new Error('Storage.setItemSync must not be called');
    },
    getItem: async (key: string) => kvBacking.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      activeKvWrites += 1;
      maxConcurrentKvWrites = Math.max(maxConcurrentKvWrites, activeKvWrites);
      try {
        if (kvWriteDelayMs > 0) {
          await new Promise((r) => setTimeout(r, kvWriteDelayMs));
        }
        kvSetItemCalls.push({ key, value });
        kvBacking.set(key, value);
      } finally {
        activeKvWrites -= 1;
      }
    },
    removeItem: async (key: string) => {
      activeKvWrites += 1;
      maxConcurrentKvWrites = Math.max(maxConcurrentKvWrites, activeKvWrites);
      try {
        if (kvWriteDelayMs > 0) {
          await new Promise((r) => setTimeout(r, kvWriteDelayMs));
        }
        kvRemoveItemCalls.push(key);
        kvBacking.delete(key);
      } finally {
        activeKvWrites -= 1;
      }
    },
  };
}

function installModuleMocks() {
  mock.module('expo-localization', () => ({
    getLocales: () => [{ languageTag: 'zh-CN', languageCode: 'zh', regionCode: 'CN' }],
  }));

  mock.module('expo-sqlite/kv-store', () => ({
    default: createStorageMock(),
  }));

  mock.module('react-native', () => ({
    Alert: { alert: () => {} },
    AppState: {
      currentState: 'active',
      addEventListener: () => ({ remove: () => {} }),
    },
    InteractionManager: {
      runAfterInteractions: (fn: () => void) => {
        fn();
        return { cancel: () => {} };
      },
    },
  }));

  mock.module('expo-file-system', () => ({
    documentDirectory: 'file:///sandbox/Documents/',
    deleteAsync: async (uri: string) => {
      deletedFileUris.push(uri);
    },
    getInfoAsync: async () => ({ exists: true }),
    makeDirectoryAsync: async () => {},
    copyAsync: async () => {},
  }));

  mock.module('expo-document-picker', () => ({
    getDocumentAsync: async () => ({ canceled: true, assets: [] }),
  }));

  mock.module('expo-image-picker', () => ({
    VideoExportPreset: { Passthrough: 0 },
    launchImageLibraryAsync: async () => ({ canceled: true, assets: [] }),
  }));
}

installModuleMocks();

const { mobileI18n } = await import('@/i18n');
const {
  EMPTY_STAGED_ATTACHMENTS,
  __resetDraftAttachmentsForTest,
  appendDraftAttachments,
  clearDraftAttachments,
  consumeDraftAttachments,
  flushDraftAttachments,
  getDraftAttachments,
  prependDraftAttachments,
  removeDraftAttachment,
} = await import('./useDraftAttachments');
const { discardDraft, flushDrafts } = await import('./useDraft');
const {
  attachToDraft,
  computeComposerCanSend,
  deliverMessage,
  isSendCancelledError,
  removePendingDraftAttachment,
  sendComposerText,
} = await import('./messageActionsCore');

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';

function makeFile(id: string, name = `${id}.png`, mimeType = 'image/png'): StagedAttachment {
  return { id, name, mimeType };
}

const SCOPE_CH1: DraftScope = ['https://bubai.app', 'org-1', 'user-1', 'ch-1'];
const SCOPE_CH2: DraftScope = ['https://bubai.app', 'org-1', 'user-1', 'ch-2'];
const SCOPE_THREAD1: DraftScope = ['https://bubai.app', 'org-1', 'user-1', 'ch-1', 'root-1'];
const SCOPE_THREAD2: DraftScope = ['https://bubai.app', 'org-1', 'user-1', 'ch-1', 'root-2'];
const SCOPE_OTHER_ORG: DraftScope = ['https://bubai.app', 'org-2', 'user-1', 'ch-1'];

beforeEach(() => {
  installModuleMocks();
  kvBacking.clear();
  kvSetItemCalls = [];
  kvRemoveItemCalls = [];
  kvSetItemSyncCalls = 0;
  kvWriteDelayMs = 0;
  activeKvWrites = 0;
  maxConcurrentKvWrites = 0;
  deletedFileUris = [];
  __resetDraftAttachmentsForTest();
});

afterEach(async () => {
  await flushDraftAttachments();
  await flushDrafts();
  __resetDraftAttachmentsForTest();
});

describe('useDraftAttachments store', () => {
  test('returns stable EMPTY_STAGED_ATTACHMENTS when empty', () => {
    const first = getDraftAttachments(SCOPE_CH1);
    const second = getDraftAttachments(SCOPE_CH1);
    expect(first).toBe(EMPTY_STAGED_ATTACHMENTS);
    expect(second).toBe(EMPTY_STAGED_ATTACHMENTS);
    expect(first).toHaveLength(0);
  });

  test('isolates attachments across channels, threads, and organizations', () => {
    const f1 = makeFile(UUID_1, 'ch1.png');
    const f2 = makeFile(UUID_2, 'thread1.png');
    const f3 = makeFile(UUID_3, 'org2.png');

    appendDraftAttachments(SCOPE_CH1, [f1]);
    appendDraftAttachments(SCOPE_THREAD1, [f2]);
    appendDraftAttachments(SCOPE_OTHER_ORG, [f3]);

    expect(getDraftAttachments(SCOPE_CH1)).toEqual([f1]);
    expect(getDraftAttachments(SCOPE_CH2)).toBe(EMPTY_STAGED_ATTACHMENTS);
    expect(getDraftAttachments(SCOPE_THREAD1)).toEqual([f2]);
    expect(getDraftAttachments(SCOPE_THREAD2)).toBe(EMPTY_STAGED_ATTACHMENTS);
    expect(getDraftAttachments(SCOPE_OTHER_ORG)).toEqual([f3]);
  });

  test('appends multiple selections in order and deduplicates by id', () => {
    const f1 = makeFile(UUID_1, 'a.png');
    const f2 = makeFile(UUID_2, 'b.mov', 'video/quicktime');
    const f3 = makeFile(UUID_3, 'c.pdf', 'application/pdf');

    appendDraftAttachments(SCOPE_CH1, [f1, f1, f2]);
    const afterFirst = getDraftAttachments(SCOPE_CH1);
    expect(afterFirst).toEqual([f1, f2]);

    // Duplicate-only append is a no-op and keeps exact reference
    appendDraftAttachments(SCOPE_CH1, [makeFile(UUID_1, 'renamed-dup.png')]);
    expect(getDraftAttachments(SCOPE_CH1)).toBe(afterFirst);

    appendDraftAttachments(SCOPE_CH1, [f2, f3]);
    expect(getDraftAttachments(SCOPE_CH1)).toEqual([f1, f2, f3]);
  });

  test('removes a single attachment and resets to EMPTY_STAGED_ATTACHMENTS when last is removed', async () => {
    const f1 = makeFile(UUID_1, 'a.png');
    const f2 = makeFile(UUID_2, 'b.png');
    appendDraftAttachments(SCOPE_CH1, [f1, f2]);

    expect(removeDraftAttachment(SCOPE_CH1, 'missing-id')).toBeUndefined();

    const removedFirst = removeDraftAttachment(SCOPE_CH1, UUID_1);
    expect(removedFirst).toEqual(f1);
    expect(getDraftAttachments(SCOPE_CH1)).toEqual([f2]);

    const removedLast = removeDraftAttachment(SCOPE_CH1, UUID_2);
    expect(removedLast).toEqual(f2);
    expect(getDraftAttachments(SCOPE_CH1)).toBe(EMPTY_STAGED_ATTACHMENTS);

    await flushDraftAttachments();
    const expectedKey = JSON.stringify(['draft-attachments', ...SCOPE_CH1]);
    expect(kvBacking.has(expectedKey)).toBe(false);
    expect(kvRemoveItemCalls).toContain(expectedKey);
    // Pure store remove does NOT delete staged disk files
    expect(deletedFileUris).toEqual([]);
  });

  test('consumeDraftAttachments removes specified ids without deleting staged disk files', async () => {
    const f1 = makeFile(UUID_1, 'a.png');
    const f2 = makeFile(UUID_2, 'b.png');
    const f3 = makeFile(UUID_3, 'c.png');
    appendDraftAttachments(SCOPE_CH1, [f1, f2, f3]);

    consumeDraftAttachments(SCOPE_CH1, new Set([UUID_1, UUID_3]));
    expect(getDraftAttachments(SCOPE_CH1)).toEqual([f2]);
    expect(deletedFileUris).toEqual([]);

    consumeDraftAttachments(SCOPE_CH1, new Set([UUID_2]));
    expect(getDraftAttachments(SCOPE_CH1)).toBe(EMPTY_STAGED_ATTACHMENTS);
    expect(deletedFileUris).toEqual([]);

    await flushDraftAttachments();
    expect(kvBacking.has(JSON.stringify(['draft-attachments', ...SCOPE_CH1]))).toBe(false);
  });

  test('prependDraftAttachments restores items in original order ahead of newer additions', () => {
    const f1 = makeFile(UUID_1, 'first.png');
    const f2 = makeFile(UUID_2, 'second.png');
    const f3 = makeFile(UUID_3, 'added-later.png');

    appendDraftAttachments(SCOPE_CH1, [f3]);
    prependDraftAttachments(SCOPE_CH1, [f1, f2, f3]);
    expect(getDraftAttachments(SCOPE_CH1)).toEqual([f1, f2, f3]);
  });

  test('clearDraftAttachments returns all removed items and clears persisted key', async () => {
    const f1 = makeFile(UUID_1, 'a.png');
    const f2 = makeFile(UUID_2, 'b.png');
    appendDraftAttachments(SCOPE_CH1, [f1, f2]);
    await flushDraftAttachments();

    const cleared = clearDraftAttachments(SCOPE_CH1);
    expect(cleared).toEqual([f1, f2]);
    expect(getDraftAttachments(SCOPE_CH1)).toBe(EMPTY_STAGED_ATTACHMENTS);
    expect(clearDraftAttachments(SCOPE_CH1)).toEqual([]);

    await flushDraftAttachments();
    expect(kvBacking.has(JSON.stringify(['draft-attachments', ...SCOPE_CH1]))).toBe(false);
  });

  test('persists asynchronously with serialized writes, hydrates cleanly, and tolerates corrupt JSON', async () => {
    kvWriteDelayMs = 10;
    const f1 = makeFile(UUID_1, 'one.png');
    const f2 = makeFile(UUID_2, 'two.png');

    appendDraftAttachments(SCOPE_CH1, [f1]);
    appendDraftAttachments(SCOPE_CH1, [f2]);
    await flushDraftAttachments();

    expect(kvSetItemSyncCalls).toBe(0);
    expect(maxConcurrentKvWrites).toBe(1);

    const key = JSON.stringify(['draft-attachments', ...SCOPE_CH1]);
    expect(JSON.parse(kvBacking.get(key) ?? '[]')).toEqual([f1, f2]);

    // Cold reload from KV store
    __resetDraftAttachmentsForTest();
    expect(getDraftAttachments(SCOPE_CH1)).toEqual([f1, f2]);

    // Corrupt JSON tolerance
    __resetDraftAttachmentsForTest();
    kvBacking.set(key, '{not-valid-json');
    expect(getDraftAttachments(SCOPE_CH1)).toBe(EMPTY_STAGED_ATTACHMENTS);

    // Partial invalid entries filtered and deduplicated
    __resetDraftAttachmentsForTest();
    kvBacking.set(
      key,
      JSON.stringify([
        null,
        { id: '', name: 'empty', mimeType: 'image/png' },
        f1,
        f1,
        { id: UUID_2, name: 123, mimeType: 'image/png' },
      ]),
    );
    expect(getDraftAttachments(SCOPE_CH1)).toEqual([f1]);
  });

  test('source code never calls Storage.setItemSync', () => {
    const source = readFileSync(join(import.meta.dir, 'useDraftAttachments.ts'), 'utf8');
    expect(source).not.toContain('setItemSync');
  });

  test('discardDraft clears scope attachments and deletes staged files asynchronously', async () => {
    const f1 = makeFile(UUID_1, 'draft-photo.png');
    const f2 = makeFile(UUID_2, 'other-channel.png');
    appendDraftAttachments(SCOPE_CH1, [f1]);
    appendDraftAttachments(SCOPE_CH2, [f2]);

    discardDraft(['https://bubai.app', 'org-1', 'user-1'], { channel: 'ch-1' });
    await flushDrafts();
    await Promise.resolve();

    expect(getDraftAttachments(SCOPE_CH1)).toBe(EMPTY_STAGED_ATTACHMENTS);
    expect(getDraftAttachments(SCOPE_CH2)).toEqual([f2]);
    expect(deletedFileUris).toEqual([
      `file:///sandbox/Documents/bubai-outbox/${UUID_1}.png`,
      `file:///sandbox/Documents/bubai-outbox/${UUID_1}`,
    ]);
  });
});

describe('useMessageActions send & attach lifecycle core', () => {
  function createHarness(options?: {
    initialRows?: LocalMessage[];
    initialDraft?: string;
    sendWsMessage?: (payload: {
      messageId: string;
      channelId: string;
      content: string;
      threadId?: string;
      stagedAttachments?: StagedAttachment[];
    }) => Promise<'sent' | 'queued' | 'confirming'>;
    editMessage?: (id: string, content: string) => Promise<{ message: ChatMessage }>;
  }) {
    let rows: LocalMessage[] = options?.initialRows ? [...options.initialRows] : [];
    const drafts = new Map<string, string>();
    if (options?.initialDraft) {
      drafts.set(JSON.stringify(SCOPE_CH1), options.initialDraft);
    }
    const toasts: string[] = [];
    const removedStagedCalls: StagedAttachment[][] = [];
    const sentPayloads: Array<{
      messageId: string;
      channelId: string;
      content: string;
      threadId?: string;
      stagedAttachments?: StagedAttachment[];
    }> = [];
    const patchedRows: Array<{ id: string; changes: Partial<ChatMessage> }> = [];
    let enqueuedCount = 0;
    let sending = false;
    let picking = false;
    const uploadingHistory: boolean[] = [];
    const inFlight = new Set<string>();
    let idCounter = 0;
    let activeEdit: { message: ChatMessage; scopeKey: string } | null = null;

    const getDraftText = (scope: DraftScope) => drafts.get(JSON.stringify(scope)) ?? '';
    const setDraftText = (scope: DraftScope, value: string) => {
      drafts.set(JSON.stringify(scope), value);
    };

    const deliver = (
      content: string,
      attachments?: ChatMessage['attachments'],
      retryId?: string,
      stagedAttachments?: LocalMessage['stagedAttachments'],
    ) =>
      deliverMessage(
        {
          channelId: 'ch-1',
          threadId: null,
          senderId: 'user-1',
          sendWsMessage: async (payload) => {
            sentPayloads.push(payload);
            if (options?.sendWsMessage) {
              return options.sendWsMessage(payload);
            }
            return 'sent';
          },
          updateRows: (fn) => {
            rows = fn(rows);
          },
          onEnqueued: () => {
            enqueuedCount += 1;
          },
          inFlight,
          createId: () => `msg-${++idCounter}`,
        },
        content,
        attachments,
        retryId,
        stagedAttachments,
      );

    const sendText = (rawText: string) =>
      sendComposerText(rawText, {
        hasClient: true,
        scope: SCOPE_CH1,
        currentEdit: activeEdit,
        isSending: () => sending,
        setSending: (next) => {
          sending = next;
        },
        editMessage: async (id, content) => {
          if (options?.editMessage) return options.editMessage(id, content);
          return {
            message: {
              id,
              channelId: 'ch-1',
              senderId: 'user-1',
              senderRole: 'human',
              content,
              createdAt: 1000,
            } as ChatMessage,
          };
        },
        patchRow: (id, changes) => {
          patchedRows.push({ id, changes });
        },
        clearEditIfMatching: (target) => {
          if (activeEdit === target) activeEdit = null;
        },
        readSnapshot: () => rows,
        getDraftText,
        setDraftText,
        deliver,
        showToast: (msg) => {
          toasts.push(msg);
        },
      });

    const attach = (pickImpl: () => Promise<StagedAttachment[]>) =>
      attachToDraft({
        hasClient: true,
        scope: SCOPE_CH1,
        isPicking: () => picking,
        setPicking: (next) => {
          picking = next;
        },
        setUploading: (next) => {
          uploadingHistory.push(next);
        },
        pickAttachments: pickImpl,
        showToast: (msg) => {
          toasts.push(msg);
        },
      });

    const removePending = (id: string) =>
      removePendingDraftAttachment(SCOPE_CH1, id, async (files) => {
        removedStagedCalls.push([...files]);
      });

    return {
      getRows: () => rows,
      getDraft: () => getDraftText(SCOPE_CH1),
      setDraft: (value: string) => setDraftText(SCOPE_CH1, value),
      setActiveEdit: (message: ChatMessage | null) => {
        activeEdit = message ? { message, scopeKey: JSON.stringify(SCOPE_CH1) } : null;
      },
      getActiveEdit: () => activeEdit,
      toasts,
      removedStagedCalls,
      sentPayloads,
      patchedRows,
      getEnqueuedCount: () => enqueuedCount,
      uploadingHistory,
      sendText,
      attach,
      removePending,
    };
  }

  test('computeComposerCanSend accounts for pendingAttachments, uploading, and edit mode', () => {
    expect(
      computeComposerCanSend({
        disabled: false,
        isEditing: false,
        uploading: false,
        text: '   ',
        pendingAttachmentCount: 0,
      }),
    ).toBe(false);

    expect(
      computeComposerCanSend({
        disabled: false,
        isEditing: false,
        uploading: false,
        text: '',
        pendingAttachmentCount: 1,
      }),
    ).toBe(true);

    expect(
      computeComposerCanSend({
        disabled: false,
        isEditing: false,
        uploading: true,
        text: 'hello',
        pendingAttachmentCount: 1,
      }),
    ).toBe(false);

    expect(
      computeComposerCanSend({
        disabled: false,
        isEditing: true,
        uploading: false,
        text: '   ',
        pendingAttachmentCount: 2,
      }),
    ).toBe(false);

    expect(
      computeComposerCanSend({
        disabled: false,
        isEditing: true,
        uploading: false,
        text: 'updated',
        pendingAttachmentCount: 2,
      }),
    ).toBe(true);
  });

  test('attach appends to draft without sending, toggles uploading, and keeps existing items on error', async () => {
    const f1 = makeFile(UUID_1, 'first.jpg', 'image/jpeg');
    const f2 = makeFile(UUID_2, 'second.jpg', 'image/jpeg');
    const h = createHarness();

    const ok1 = await h.attach(async () => [f1]);
    expect(ok1).toBe(true);
    expect(h.sentPayloads).toHaveLength(0);
    expect(h.getRows()).toHaveLength(0);
    expect(h.uploadingHistory).toEqual([true, false]);
    expect(getDraftAttachments(SCOPE_CH1)).toEqual([f1]);

    // Cancelling picker returns false and leaves f1 intact
    const okCancel = await h.attach(async () => []);
    expect(okCancel).toBe(false);
    expect(getDraftAttachments(SCOPE_CH1)).toEqual([f1]);

    // Second pick appends f2
    const ok2 = await h.attach(async () => [f2]);
    expect(ok2).toBe(true);
    expect(getDraftAttachments(SCOPE_CH1)).toEqual([f1, f2]);

    // Error shows attachAddFailed toast and preserves [f1, f2]
    const okErr = await h.attach(async () => {
      throw new Error('File too large');
    });
    expect(okErr).toBe(false);
    expect(getDraftAttachments(SCOPE_CH1)).toEqual([f1, f2]);
    expect(h.toasts).toHaveLength(1);
    expect(h.toasts[0]).toContain('File too large');

    // Removing pending attachment deletes staged file
    expect(h.removePending(UUID_1)).toBe(true);
    expect(getDraftAttachments(SCOPE_CH1)).toEqual([f2]);
    expect(h.removedStagedCalls).toEqual([[f1]]);
  });

  test('allows pure attachment send and optimistically clears composer & notifies onEnqueued before upload finishes', async () => {
    const f1 = makeFile(UUID_1, 'photo.jpg', 'image/jpeg');
    appendDraftAttachments(SCOPE_CH1, [f1]);

    let resolveUpload!: (state: 'sent') => void;
    const h = createHarness({
      sendWsMessage: () =>
        new Promise<'sent'>((resolve) => {
          resolveUpload = resolve;
        }),
    });

    const sendPromise = h.sendText('');

    // Mid-flight assertions (before upload resolves):
    expect(getDraftAttachments(SCOPE_CH1)).toBe(EMPTY_STAGED_ATTACHMENTS);
    expect(h.getEnqueuedCount()).toBe(1);
    expect(h.getRows()).toHaveLength(1);
    expect(h.getRows()[0]?.delivery).toBe('sending');
    expect(h.getRows()[0]?.content).toBe('');
    expect(h.getRows()[0]?.stagedAttachments).toEqual([f1]);

    resolveUpload('sent');
    const ok = await sendPromise;
    expect(ok).toBe(true);
    expect(h.getRows()[0]?.delivery).toBeUndefined();
    expect(h.toasts).toEqual([]);
  });

  test('supports text + attachment send without matching prior failed plain-text message', async () => {
    const f1 = makeFile(UUID_1, 'spec.pdf', 'application/pdf');
    appendDraftAttachments(SCOPE_CH1, [f1]);

    const failedPlain: LocalMessage = {
      id: 'failed-plain-1',
      channelId: 'ch-1',
      senderId: 'user-1',
      senderRole: 'human',
      content: 'see attached',
      createdAt: 1000,
      delivery: 'failed',
    };

    const h = createHarness({
      initialRows: [failedPlain],
      initialDraft: 'see attached',
    });

    const ok = await h.sendText('see attached');
    expect(ok).toBe(true);
    expect(h.getDraft()).toBe('');
    expect(getDraftAttachments(SCOPE_CH1)).toBe(EMPTY_STAGED_ATTACHMENTS);
    expect(h.sentPayloads).toHaveLength(1);
    expect(h.sentPayloads[0]?.messageId).not.toBe('failed-plain-1');
    expect(h.sentPayloads[0]?.content).toBe('see attached');
    expect(h.sentPayloads[0]?.stagedAttachments).toEqual([f1]);
    expect(h.getRows()).toHaveLength(2);
  });

  test('edit mode validates non-empty text and leaves pendingAttachments and draft untouched', async () => {
    const f1 = makeFile(UUID_1, 'unsent.png');
    appendDraftAttachments(SCOPE_CH1, [f1]);

    const h = createHarness({ initialDraft: 'unsent draft' });
    h.setActiveEdit({
      id: 'existing-msg',
      channelId: 'ch-1',
      senderId: 'user-1',
      senderRole: 'human',
      content: 'old text',
      createdAt: 1000,
    } as ChatMessage);

    // Empty edit text is rejected even though pendingAttachments is non-empty
    expect(await h.sendText('   ')).toBe(false);
    expect(getDraftAttachments(SCOPE_CH1)).toEqual([f1]);
    expect(h.getDraft()).toBe('unsent draft');
    expect(h.patchedRows).toHaveLength(0);

    // Valid edit succeeds without touching pendingAttachments or draft
    expect(await h.sendText('new text')).toBe(true);
    expect(h.patchedRows).toEqual([
      {
        id: 'existing-msg',
        changes: expect.objectContaining({ id: 'existing-msg', content: 'new text' }),
      },
    ]);
    expect(h.getActiveEdit()).toBeNull();
    expect(getDraftAttachments(SCOPE_CH1)).toEqual([f1]);
    expect(h.getDraft()).toBe('unsent draft');
    expect(h.sentPayloads).toHaveLength(0);
  });

  test('sendCancelled removes optimistic row, preserves staged disk files, restores attachments & draft without error toast', async () => {
    const f1 = makeFile(UUID_1, 'one.png');
    const f2 = makeFile(UUID_2, 'two.png');
    const f3 = makeFile(UUID_3, 'added-meanwhile.png');
    appendDraftAttachments(SCOPE_CH1, [f1, f2]);

    const cancelledMessage = mobileI18n.t('chat:composer.sendCancelled', 'Send cancelled');
    expect(isSendCancelledError(new Error(cancelledMessage))).toBe(true);

    const h = createHarness({
      initialDraft: '@outside-agent please check',
      sendWsMessage: async () => {
        // Confirm composer was optimistically cleared while modal is open
        expect(getDraftAttachments(SCOPE_CH1)).toBe(EMPTY_STAGED_ATTACHMENTS);
        expect(h.getDraft()).toBe('');
        // Simulate another attachment appended before cancellation resolves
        appendDraftAttachments(SCOPE_CH1, [f3]);
        throw new Error(cancelledMessage);
      },
    });

    const ok = await h.sendText('@outside-agent please check');
    expect(ok).toBe(false);
    // Optimistic row removed
    expect(h.getRows()).toHaveLength(0);
    // Staged files NOT deleted from disk
    expect(deletedFileUris).toEqual([]);
    expect(h.removedStagedCalls).toEqual([]);
    // Pending attachments restored in original order ahead of f3
    expect(getDraftAttachments(SCOPE_CH1)).toEqual([f1, f2, f3]);
    // Original rawText restored because draft was empty
    expect(h.getDraft()).toBe('@outside-agent please check');
    // No error toast on cancel
    expect(h.toasts).toEqual([]);
  });

  test('pure text send still deduplicates matching failed plain-text message when no attachments are pending', async () => {
    const failedPlain: LocalMessage = {
      id: 'failed-plain-retry',
      channelId: 'ch-1',
      senderId: 'user-1',
      senderRole: 'human',
      content: 'retry me',
      createdAt: 1000,
      delivery: 'failed',
    };

    const h = createHarness({
      initialRows: [failedPlain],
      initialDraft: 'retry me',
    });

    const ok = await h.sendText('retry me');
    expect(ok).toBe(true);
    expect(h.getDraft()).toBe('');
    expect(h.sentPayloads).toHaveLength(1);
    expect(h.sentPayloads[0]?.messageId).toBe('failed-plain-retry');
    expect(h.sentPayloads[0]?.stagedAttachments).toBeUndefined();
    expect(h.getRows()).toHaveLength(1);
    expect(h.getRows()[0]?.delivery).toBeUndefined();
  });

  test('sendCancelled does not overwrite non-empty draft text', async () => {
    const f1 = makeFile(UUID_1, 'one.png');
    appendDraftAttachments(SCOPE_CH1, [f1]);

    const cancelledMessage = mobileI18n.t('chat:composer.sendCancelled', 'Send cancelled');
    const h = createHarness({
      initialDraft: '@outside-agent old text',
      sendWsMessage: async () => {
        h.setDraft('newer typed draft');
        throw new Error(cancelledMessage);
      },
    });

    const ok = await h.sendText('@outside-agent old text');
    expect(ok).toBe(false);
    expect(getDraftAttachments(SCOPE_CH1)).toEqual([f1]);
    expect(h.getDraft()).toBe('newer typed draft');
    expect(h.toasts).toEqual([]);
  });

  test('upload failure keeps failed timeline bubble as sole owner without restoring pendingAttachments', async () => {
    const f1 = makeFile(UUID_1, 'large.mov', 'video/quicktime');
    appendDraftAttachments(SCOPE_CH1, [f1]);

    const h = createHarness({
      initialDraft: 'check video',
      sendWsMessage: async () => {
        throw new Error('Upload failed (500)');
      },
    });

    const ok = await h.sendText('check video');
    expect(ok).toBe(false);
    // Failed row remains in timeline holding stagedAttachments for retry
    expect(h.getRows()).toHaveLength(1);
    expect(h.getRows()[0]?.delivery).toBe('failed');
    expect(h.getRows()[0]?.stagedAttachments).toEqual([f1]);
    // Draft attachments remain EMPTY (no dual ownership!)
    expect(getDraftAttachments(SCOPE_CH1)).toBe(EMPTY_STAGED_ATTACHMENTS);
    // Staged disk files are NOT deleted (needed for retry)
    expect(deletedFileUris).toEqual([]);
    // sendFailed toast shown
    expect(h.toasts).toHaveLength(1);
    expect(h.toasts[0]).toContain('Upload failed (500)');
  });
});
