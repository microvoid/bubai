import { describe, expect, mock, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import type {
  BotmuxPendingAsk,
  BotmuxSession,
  Channel,
  ChatMessage,
  Participant,
} from '@bubai/chat-client';
import {
  applyMessageCreatedToChannels,
  BubaiStore,
  type BubaiStateFields,
  EMPTY_ASKS,
  EMPTY_CHANNELS,
  EMPTY_ORGANIZATIONS,
  EMPTY_PARTICIPANTS,
  EMPTY_SESSIONS,
  EMPTY_SIDEBAR_GROUPS,
  reconcileAsks,
  reconcileParticipants,
  reconcileSessions,
} from './bubaiStore';
import { createMessageUpdateBatcher } from './messageUpdateBatcher';

mock.module('expo-localization', () => ({
  getLocales: () => [{ languageTag: 'zh-CN', languageCode: 'zh', regionCode: 'CN' }],
}));

mock.module('expo-sqlite/kv-store', () => ({
  default: {
    getItemSync: () => null,
    setItemSync: () => {},
    getItem: async () => null,
    setItem: async () => {},
    removeItem: async () => {},
  },
}));

const { isPlainTextMessage, preprocessInlineTokens, splitMessageSegments } = await import(
  '../services/messageContent'
);

function createInitialState(overrides: Partial<BubaiStateFields> = {}): BubaiStateFields {
  return {
    hydrated: true,
    serverUrl: 'https://example.bubai.dev',
    authToken: 'token-1',
    authUser: null,
    authRequired: true,
    organizations: EMPTY_ORGANIZATIONS,
    activeOrgId: 'org-1',
    currentUserId: 'user-1',
    wsState: 'open',
    instance: null,
    sidebarGroups: EMPTY_SIDEBAR_GROUPS,
    channels: EMPTY_CHANNELS,
    participants: EMPTY_PARTICIPANTS,
    sessions: EMPTY_SESSIONS,
    asks: EMPTY_ASKS,
    botmuxConnected: true,
    isLoading: false,
    error: null,
    ...overrides,
  };
}

function makeChannel(id: string, overrides: Partial<Channel> = {}): Channel {
  return {
    id,
    name: `channel-${id}`,
    kind: 'channel',
    createdAt: 1000,
    lastMessageAt: 1000,
    unreadCount: 0,
    ...overrides,
  } as Channel;
}

function makeParticipant(id: string, overrides: Partial<Participant> = {}): Participant {
  return {
    id,
    name: `User ${id}`,
    role: 'human',
    status: 'online',
    createdAt: 1000,
    ...overrides,
  } as Participant;
}

function makeSession(sessionId: string, overrides: Partial<BotmuxSession> = {}): BotmuxSession {
  return {
    sessionId,
    state: 'running',
    status: 'active',
    lastActivityAt: 1000,
    channelId: 'ch-1',
    botName: 'Agent',
    ...overrides,
  } as BotmuxSession;
}

function makeAsk(askId: string, overrides: Partial<BotmuxPendingAsk> = {}): BotmuxPendingAsk {
  return {
    askId,
    channelId: 'ch-1',
    sessionId: 'sess-1',
    botName: 'Agent',
    title: 'Confirm action',
    prompt: 'Proceed?',
    createdAt: 1000,
    ...overrides,
  } as BotmuxPendingAsk;
}

function makeMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'msg-1',
    channelId: 'ch-1',
    senderId: 'user-2',
    senderName: 'Alice',
    senderRole: 'human',
    content: 'hello',
    createdAt: 2000,
    ...overrides,
  } as ChatMessage;
}

describe('bubaiStore reference stability & selective notifications', () => {
  test('applyMessageCreatedToChannels replaces only the target channel reference', () => {
    const ch1 = makeChannel('ch-1', { lastMessageAt: 1000, unreadCount: 0 });
    const ch2 = makeChannel('ch-2', { lastMessageAt: 1500, unreadCount: 2 });
    const ch3 = makeChannel('ch-3', { lastMessageAt: 1800, unreadCount: 0 });
    const channels = [ch1, ch2, ch3];

    const incoming = makeMessage({
      id: 'msg-100',
      channelId: 'ch-2',
      senderId: 'user-2',
      senderRole: 'human',
      createdAt: 3000,
    });

    const result = applyMessageCreatedToChannels(channels, incoming, 'user-1');
    expect(result.found).toBe(true);
    expect(result.channels).not.toBe(channels);
    expect(result.channels[0]).toBe(ch1);
    expect(result.channels[2]).toBe(ch3);
    expect(result.channels[1]).not.toBe(ch2);
    expect(result.channels[1].unreadCount).toBe(3);
    expect(result.channels[1].lastMessageAt).toBe(3000);
  });

  test('applyMessageCreatedToChannels returns same array when channel is missing or unchanged', () => {
    const ch1 = makeChannel('ch-1', { lastMessageAt: 5000, unreadCount: 0 });
    const channels = [ch1];

    const missing = applyMessageCreatedToChannels(
      channels,
      makeMessage({ channelId: 'ch-unknown', createdAt: 6000 }),
      'user-1',
    );
    expect(missing.found).toBe(false);
    expect(missing.channels).toBe(channels);

    const ownOlder = applyMessageCreatedToChannels(
      channels,
      makeMessage({
        channelId: 'ch-1',
        senderId: 'user-1',
        senderRole: 'human',
        createdAt: 4000,
      }),
      'user-1',
    );
    expect(ownOlder.found).toBe(true);
    expect(ownOlder.channels).toBe(channels);
  });

  test('reconcileParticipants preserves array reference on deep-equal data and item references on partial updates', () => {
    const p1 = makeParticipant('p-1', {
      name: 'Alice',
      capabilities: ['code', 'review'],
      customStatus: { emoji: '🚀', text: 'Shipping', expiresAt: 999999 },
    });
    const p2 = makeParticipant('p-2', { name: 'Bot', role: 'agent' });
    const prev = [p1, p2];

    const clonedEqual = [
      makeParticipant('p-1', {
        name: 'Alice',
        capabilities: ['code', 'review'],
        customStatus: { emoji: '🚀', text: 'Shipping', expiresAt: 999999 },
      }),
      makeParticipant('p-2', { name: 'Bot', role: 'agent' }),
    ];
    expect(reconcileParticipants(prev, clonedEqual)).toBe(prev);

    const partialUpdate = [
      makeParticipant('p-1', {
        name: 'Alice',
        capabilities: ['code', 'review'],
        customStatus: { emoji: '🚀', text: 'Shipping', expiresAt: 999999 },
      }),
      makeParticipant('p-2', { name: 'Bot Renamed', role: 'agent' }),
    ];
    const next = reconcileParticipants(prev, partialUpdate);
    expect(next).not.toBe(prev);
    expect(next[0]).toBe(p1);
    expect(next[1]).not.toBe(p2);
    expect(next[1].name).toBe('Bot Renamed');
  });

  test('reconcileSessions preserves array reference when data is equivalent', () => {
    const s1 = makeSession('s-1', { title: 'Task 1', lastActivityAt: 2000 });
    const s2 = makeSession('s-2', { title: 'Task 2', lastActivityAt: 3000 });
    const prev = [s1, s2];

    const cloned = [
      makeSession('s-1', { title: 'Task 1', lastActivityAt: 2000 }),
      makeSession('s-2', { title: 'Task 2', lastActivityAt: 3000 }),
    ];
    expect(reconcileSessions(prev, cloned)).toBe(prev);

    const changed = [
      makeSession('s-1', { title: 'Task 1', lastActivityAt: 2000 }),
      makeSession('s-2', { title: 'Task 2 updated', lastActivityAt: 4000 }),
    ];
    const next = reconcileSessions(prev, changed);
    expect(next).not.toBe(prev);
    expect(next[0]).toBe(s1);
    expect(next[1]).not.toBe(s2);
  });

  test('reconcileAsks preserves array reference when data is equivalent', () => {
    const a1 = makeAsk('ask-1', { prompt: 'Run tests?' });
    const a2 = makeAsk('ask-2', { prompt: 'Deploy?' });
    const prev = [a1, a2];

    const cloned = [
      makeAsk('ask-1', { prompt: 'Run tests?' }),
      makeAsk('ask-2', { prompt: 'Deploy?' }),
    ];
    expect(reconcileAsks(prev, cloned)).toBe(prev);

    const changed = [
      makeAsk('ask-1', { prompt: 'Run tests?' }),
      makeAsk('ask-2', { prompt: 'Deploy now?' }),
    ];
    const next = reconcileAsks(prev, changed);
    expect(next).not.toBe(prev);
    expect(next[0]).toBe(a1);
    expect(next[1]).not.toBe(a2);
  });

  test('BubaiStore.setState returns false and skips listeners when all field references are unchanged', () => {
    const initial = createInitialState({
      channels: [makeChannel('ch-1')],
      participants: [makeParticipant('p-1')],
    });
    const store = new BubaiStore(initial);
    let calls = 0;
    const unsubscribe = store.subscribe(() => {
      calls += 1;
    });

    const beforeSnapshot = store.getSnapshot();
    const changed = store.setState({ ...initial });
    expect(changed).toBe(false);
    expect(calls).toBe(0);
    expect(store.getSnapshot()).toBe(beforeSnapshot);

    const changed2 = store.setState({ ...initial, isLoading: true });
    expect(changed2).toBe(true);
    expect(calls).toBe(1);
    unsubscribe();
  });

  test('channelMap and participantMap only rebuild when their source array reference changes', () => {
    const channels = [makeChannel('ch-1')];
    const participants = [makeParticipant('p-1')];
    const base = createInitialState({ channels, participants });
    const store = new BubaiStore(base);

    const snap0 = store.getSnapshot();
    expect(snap0.channelMap.get('ch-1')).toBe(channels[0]);
    expect(snap0.participantMap.get('p-1')).toBe(participants[0]);

    // Unrelated field change: neither map should rebuild
    store.setState({ ...base, wsState: 'reconnecting', isLoading: true });
    const snap1 = store.getSnapshot();
    expect(snap1.channelMap).toBe(snap0.channelMap);
    expect(snap1.participantMap).toBe(snap0.participantMap);

    // Only channels changes: only channelMap rebuilds
    const nextChannels = [...channels, makeChannel('ch-2')];
    store.setState({ ...base, wsState: 'reconnecting', isLoading: true, channels: nextChannels });
    const snap2 = store.getSnapshot();
    expect(snap2.channelMap).not.toBe(snap1.channelMap);
    expect(snap2.channelMap.get('ch-2')).toBe(nextChannels[1]);
    expect(snap2.participantMap).toBe(snap1.participantMap);

    // Only participants changes: only participantMap rebuilds
    const nextParticipants = [...participants, makeParticipant('p-2')];
    store.setState({
      ...base,
      wsState: 'reconnecting',
      isLoading: true,
      channels: nextChannels,
      participants: nextParticipants,
    });
    const snap3 = store.getSnapshot();
    expect(snap3.channelMap).toBe(snap2.channelMap);
    expect(snap3.participantMap).not.toBe(snap2.participantMap);
    expect(snap3.participantMap.get('p-2')).toBe(nextParticipants[1]);
  });
});

describe('messageContent plain-text fast path & LRU cache', () => {
  test('isPlainTextMessage returns true for plain Chinese/English and multi-line text', () => {
    expect(isPlainTextMessage('')).toBe(true);
    expect(isPlainTextMessage('你好，世界！')).toBe(true);
    expect(isPlainTextMessage('Hello world, this is a normal message.')).toBe(true);
    expect(isPlainTextMessage('第一行文本\n第二行文本\n第三行 123')).toBe(true);
    expect(isPlainTextMessage('版本 2.0 预计明天下午 3:30 发布')).toBe(true);
  });

  test('isPlainTextMessage returns false for Markdown, URLs, file://, @mention, and #channel', () => {
    const richSamples = [
      '**bold text**',
      '*italic text*',
      '_italic_',
      '`inline code`',
      '```ts\nconst x = 1;\n```',
      '# Heading 1',
      '- bullet item',
      '1. ordered item',
      '> blockquote',
      '| col1 | col2 |\n| --- | --- |',
      '[link](https://example.com)',
      '![alt](https://example.com/a.png)',
      'Visit https://bubai.dev for details',
      'See file:///Users/dev/app.tsx#L10',
      'Hey @Alice please take a look',
      'Check #general for updates',
      '~~strikethrough~~',
    ];
    for (const sample of richSamples) {
      expect(isPlainTextMessage(sample)).toBe(false);
    }
  });

  test('preprocessInlineTokens O(1) bypasses text without @/# and caches transformed tokens', () => {
    const participants = [
      { id: 'u1', name: 'Alice', role: 'human' as const },
      { id: 'a1', name: 'BubaiBot', role: 'agent' as const },
    ];
    const channels = [
      { id: 'c1', name: 'general', kind: 'channel' as const },
      { id: 'd1', name: 'dm-room', kind: 'dm' as const },
    ];
    const ctx = { participants, channels };

    const plain = 'No tokens here, just plain text.';
    expect(preprocessInlineTokens(plain, ctx)).toBe(plain);

    const input = 'Hi @Alice and @BubaiBot, check #general and `@Alice` in code';
    const first = preprocessInlineTokens(input, ctx);
    expect(first).toContain('[@Alice](bubai-mention://u1?role=human)');
    expect(first).toContain('[@BubaiBot](bubai-mention://a1?role=agent)');
    expect(first).toContain('[#general](bubai-channel://c1)');
    expect(first).toContain('`@Alice`');

    // Second call with same context arrays hits LRU cache
    const second = preprocessInlineTokens(input, ctx);
    expect(second).toBe(first);
  });

  test('splitMessageSegments returns the exact cached array reference on repeated calls', () => {
    const content = 'Intro paragraph\n![diagram](https://example.com/chart.png)\nOutro paragraph';
    const first = splitMessageSegments(content);
    const second = splitMessageSegments(content);

    expect(second).toBe(first);
    expect(first).toHaveLength(3);
    expect(first[0]).toEqual({ kind: 'markdown', text: 'Intro paragraph' });
    expect(first[1]).toEqual({
      kind: 'image',
      text: '![diagram](https://example.com/chart.png)',
      alt: 'diagram',
      url: 'https://example.com/chart.png',
    });
    expect(first[2]).toEqual({ kind: 'markdown', text: 'Outro paragraph' });
  });

  test('splitMessageSegments supports /api/uploads/ and resolves historical local image paths against attachments', () => {
    const attachments = [
      {
        id: 'att-1',
        name: 'shot.png',
        mimeType: 'image/png',
        size: 512,
        url: '/api/uploads/att-1',
      },
      {
        id: 'att-2',
        name: 'chart view.png',
        mimeType: 'image/png',
        size: 1024,
        url: '/api/uploads/att-2',
      },
    ];

    const content = [
      'Summary above',
      '![uploaded](/api/uploads/att-1)',
      '![legacy](file:///var/folders/xx/shot.png)',
      '![spaced](</tmp/out/chart view.png> "Chart")',
      '![unmatched](/tmp/not-attached.png)',
      'Footer below',
    ].join('\n');

    const segs = splitMessageSegments(content, attachments);
    const cachedAgain = splitMessageSegments(content, attachments);
    expect(cachedAgain).toBe(segs);

    expect(segs).toEqual([
      { kind: 'markdown', text: 'Summary above' },
      {
        kind: 'image',
        text: '![uploaded](/api/uploads/att-1)',
        alt: 'uploaded',
        url: '/api/uploads/att-1',
        attachmentId: 'att-1',
      },
      {
        kind: 'image',
        text: '![legacy](file:///var/folders/xx/shot.png)',
        alt: 'legacy',
        url: '/api/uploads/att-1',
        attachmentId: 'att-1',
      },
      {
        kind: 'image',
        text: '![spaced](</tmp/out/chart view.png> "Chart")',
        alt: 'spaced',
        url: '/api/uploads/att-2',
        attachmentId: 'att-2',
      },
      {
        kind: 'markdown',
        text: '![unmatched](/tmp/not-attached.png)\nFooter below',
      },
    ]);
  });
});

describe('messageUpdateBatcher high-frequency streaming coalescing', () => {
  test('coalesces 20 rapid updates within 60ms into a single callback and merges card fields', async () => {
    const batches: Array<ReadonlyMap<string, Partial<ChatMessage>>> = [];
    const batcher = createMessageUpdateBatcher((updates) => {
      batches.push(updates);
    }, 60);

    for (let i = 1; i <= 20; i += 1) {
      batcher.enqueue('msg-stream', {
        content: `chunk-${i}`,
        updatedAt: 1000 + i,
        card:
          i === 1
            ? ({
                status: 'running',
                title: 'Working',
                summary: 'step-1',
              } as ChatMessage['card'])
            : ({
                status: 'running',
                summary: `step-${i}`,
              } as ChatMessage['card']),
      });
    }

    // Should not have flushed synchronously while still running
    expect(batches).toHaveLength(0);

    await new Promise((r) => setTimeout(r, 95));

    expect(batches).toHaveLength(1);
    const merged = batches[0].get('msg-stream');
    expect(merged?.content).toBe('chunk-20');
    expect(merged?.updatedAt).toBe(1020);
    expect(merged?.card?.status).toBe('running');
    expect(merged?.card?.title).toBe('Working');
    expect(merged?.card?.summary).toBe('step-20');

    batcher.close();
  });

  test('flushes synchronously when card.status transitions to terminal completed/failed', () => {
    const batches: Array<ReadonlyMap<string, Partial<ChatMessage>>> = [];
    const batcher = createMessageUpdateBatcher((updates) => {
      batches.push(updates);
    }, 60);

    batcher.enqueue('msg-1', {
      content: 'running...',
      card: { status: 'running', title: 'Build' } as ChatMessage['card'],
    });
    expect(batches).toHaveLength(0);

    batcher.enqueue('msg-1', {
      content: 'done!',
      card: { status: 'completed', summary: 'All green' } as ChatMessage['card'],
    });
    expect(batches).toHaveLength(1);
    expect(batches[0].get('msg-1')?.card?.status).toBe('completed');
    expect(batches[0].get('msg-1')?.card?.title).toBe('Build');

    batcher.enqueue('msg-2', {
      content: 'oops',
      card: { status: 'failed' } as ChatMessage['card'],
    });
    expect(batches).toHaveLength(2);
    expect(batches[1].get('msg-2')?.card?.status).toBe('failed');

    batcher.close();
  });

  test('flush() drains pending updates immediately and close() prevents future callbacks', async () => {
    const batches: Array<ReadonlyMap<string, Partial<ChatMessage>>> = [];
    const batcher = createMessageUpdateBatcher((updates) => {
      batches.push(updates);
    }, 60);

    batcher.enqueue('msg-a', { content: 'first' });
    batcher.flush();
    expect(batches).toHaveLength(1);
    expect(batches[0].get('msg-a')?.content).toBe('first');

    // Calling flush when empty is a no-op
    batcher.flush();
    expect(batches).toHaveLength(1);

    batcher.enqueue('msg-b', { content: 'discarded' });
    batcher.close();
    batcher.enqueue('msg-c', { content: 'ignored-after-close' });
    batcher.flush();

    await new Promise((r) => setTimeout(r, 80));
    expect(batches).toHaveLength(1);
  });
});

describe('static performance regression guards', () => {
  const mobileRoot = resolve(import.meta.dir, '../..');

  function collectSourceFiles(dir: string): string[] {
    const results: string[] = [];
    for (const entry of readdirSync(dir)) {
      const fullPath = join(dir, entry);
      const stat = statSync(fullPath);
      if (stat.isDirectory()) {
        results.push(...collectSourceFiles(fullPath));
      } else if (/\.(ts|tsx)$/.test(entry) && !/\.test\.(ts|tsx)$/.test(entry)) {
        results.push(fullPath);
      }
    }
    return results;
  }

  test('zero legacy monolith hook calls remain outside BubaiProvider.tsx', () => {
    const legacyHookCall = 'useBubai' + '(';
    const files = [
      ...collectSourceFiles(join(mobileRoot, 'app')),
      ...collectSourceFiles(join(mobileRoot, 'src')),
    ];
    const offenders: string[] = [];
    for (const file of files) {
      const rel = relative(mobileRoot, file).replace(/\\/g, '/');
      if (rel === 'src/store/BubaiProvider.tsx') continue;
      const content = readFileSync(file, 'utf8');
      if (content.includes(legacyHookCall)) {
        offenders.push(rel);
      }
    }
    expect(offenders).toEqual([]);
  });

  test('BuzzAvatar no longer imports react-native-svg', () => {
    const src = readFileSync(join(mobileRoot, 'src/components/BuzzAvatar.tsx'), 'utf8');
    expect(src).not.toContain('react-native-svg');
  });

  test('synchronous storage write hot paths are eliminated', () => {
    const useDraft = readFileSync(join(mobileRoot, 'src/store/useDraft.ts'), 'utf8');
    expect(useDraft).not.toContain('Storage.setItemSync(');

    const useDraftAttachments = readFileSync(
      join(mobileRoot, 'src/store/useDraftAttachments.ts'),
      'utf8',
    );
    expect(useDraftAttachments).not.toContain('Storage.setItemSync(');
    expect(useDraftAttachments).not.toContain('setItemSync(');

    const localTimeline = readFileSync(join(mobileRoot, 'src/store/localTimeline.ts'), 'utf8');
    expect(localTimeline).not.toContain('Storage.setItemSync(');

    const searchScreen = readFileSync(join(mobileRoot, 'app/search.tsx'), 'utf8');
    expect(searchScreen).not.toContain('setItemSync(');
  });

  test('hot message & avatar components remain wrapped in memo(', () => {
    const hotComponents = [
      'src/components/BuzzMessageBubble.tsx',
      'src/components/BuzzAvatar.tsx',
      'src/components/BuzzComposer.tsx',
      'src/components/AgentProgressCard.tsx',
    ];
    for (const rel of hotComponents) {
      const src = readFileSync(join(mobileRoot, rel), 'utf8');
      expect(src).toContain('memo(');
    }
  });

  test('zero .runOnJS(true) or useNativeDriver: false remain in mobile app/src', () => {
    const files = [
      ...collectSourceFiles(join(mobileRoot, 'app')),
      ...collectSourceFiles(join(mobileRoot, 'src')),
    ];
    const runOnJsOffenders: string[] = [];
    const jsDriverOffenders: string[] = [];
    for (const file of files) {
      const rel = relative(mobileRoot, file).replace(/\\/g, '/');
      const content = readFileSync(file, 'utf8');
      if (content.includes('.runOnJS(true)')) {
        runOnJsOffenders.push(rel);
      }
      if (/useNativeDriver:\s*false/.test(content)) {
        jsDriverOffenders.push(rel);
      }
    }
    expect(runOnJsOffenders).toEqual([]);
    expect(jsDriverOffenders).toEqual([]);
  });

  test('BuzzPageModal early-returns null when closed and BuzzImageLightbox uses expo-image with native pinch zoom', () => {
    const pageModal = readFileSync(join(mobileRoot, 'src/components/BuzzPageModal.tsx'), 'utf8');
    expect(pageModal).toContain('if (!visible) return null');

    const lightbox = readFileSync(join(mobileRoot, 'src/components/BuzzImageLightbox.tsx'), 'utf8');
    expect(lightbox).toContain('expo-image');
    expect(lightbox).toContain('Gesture.Pinch');
    expect(lightbox).toContain('lightboxZoom');
  });

  test('gesture & modal foundation components remain wrapped in memo(', () => {
    const modalAndGestureComponents = [
      'src/components/SwipeReply.tsx',
      'src/components/BuzzBottomSheet.tsx',
      'src/components/BuzzPageModal.tsx',
      'src/components/BuzzImageLightbox.tsx',
      'src/components/WorkspaceMenu.tsx',
      'src/components/MessageActionSheet.tsx',
    ];
    for (const rel of modalAndGestureComponents) {
      const src = readFileSync(join(mobileRoot, rel), 'utf8');
      expect(src).toContain('memo(');
    }
  });

  test('secondary screens contain zero TouchableOpacity or NavigationGlass', () => {
    const secondaryFiles = [
      'app/settings.tsx',
      'app/(tabs)/members.tsx',
      'src/components/CommunityMembers.tsx',
      'app/(tabs)/agents.tsx',
      'app/agent/[id].tsx',
      'app/agent/manage/[id].tsx',
      'app/agent/activity/[id].tsx',
      'app/channel/details/[id].tsx',
      'src/components/ChannelSettings.tsx',
      'src/components/ChannelSchedulesSheet.tsx',
      'src/components/ChannelCanvasEditor.tsx',
      'app/(tabs)/activity.tsx',
      'src/components/ActivityDrafts.tsx',
      'src/components/ActivityReminders.tsx',
      'app/search.tsx',
      'app/terminal/[sessionId].tsx',
      'app/invite/[id].tsx',
      'app/device.tsx',
      'src/components/ProfileStatus.tsx',
    ];
    const touchableOffenders: string[] = [];
    const navigationGlassOffenders: string[] = [];
    for (const rel of secondaryFiles) {
      const src = readFileSync(join(mobileRoot, rel), 'utf8');
      if (src.includes('TouchableOpacity')) {
        touchableOffenders.push(rel);
      }
      if (src.includes('NavigationGlass')) {
        navigationGlassOffenders.push(rel);
      }
    }
    expect(touchableOffenders).toEqual([]);
    expect(navigationGlassOffenders).toEqual([]);
  });

  test('SecondarySurface uses memo/useSecondaryTokens and ChannelSettings uses BuzzBottomSheet', () => {
    const secondarySurface = readFileSync(
      join(mobileRoot, 'src/components/SecondarySurface.tsx'),
      'utf8',
    );
    expect(secondarySurface).toContain('memo(');
    expect(secondarySurface).toContain('useSecondaryTokens');

    const channelSettings = readFileSync(
      join(mobileRoot, 'src/components/ChannelSettings.tsx'),
      'utf8',
    );
    expect(channelSettings).toContain('BuzzBottomSheet');
  });

  test('BuzzGlass native module and NavigationGlass wrappers expose adaptive Liquid Glass props safely', () => {
    const swiftSrc = readFileSync(
      join(mobileRoot, 'modules/buzz-glass/ios/BuzzGlassModule.swift'),
      'utf8',
    );
    expect(swiftSrc).toContain('#if compiler(>=6.2)');
    expect(swiftSrc).toContain('if #available(iOS 26, *)');
    expect(swiftSrc).toContain('Prop("cornerRadius")');
    expect(swiftSrc).toContain('Prop("spacing"');
    expect(swiftSrc).toContain('Prop("interactive"');
    expect(swiftSrc).toContain('Prop("tintColor")');
    expect(swiftSrc).toContain('.uniformCorners(radius: .fixed(0))');
    expect(swiftSrc).toContain('.uniformCorners(radius: .fixed(radius))');
    expect(swiftSrc).toContain('.capsule()');
    expect(swiftSrc).toContain('container.spacing = CGFloat(spacing)');
    expect(swiftSrc).toContain('glass.isInteractive = interactive');
    expect(swiftSrc).toContain('glass.tintColor = glassTintColor');
    expect(swiftSrc).toContain('material.layer.cornerCurve = .continuous');
    expect(swiftSrc).toContain('guard shortcuts.count == 3 else { return }');

    for (const rel of ['src/components/NavigationGlass.ios.tsx', 'src/components/NavigationGlass.tsx']) {
      const tsSrc = readFileSync(join(mobileRoot, rel), 'utf8');
      expect(tsSrc).toContain('cornerRadius?: number');
      expect(tsSrc).toContain('spacing?: number');
      expect(tsSrc).toContain('interactive?: boolean');
      expect(tsSrc).toContain('tintColor?: string');
    }

    const fallbackSrc = readFileSync(join(mobileRoot, 'src/components/NavigationGlass.tsx'), 'utf8');
    expect(fallbackSrc).toContain("borderCurve: 'continuous'");
  });
});
