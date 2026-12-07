import { describe, expect, it } from 'vitest';
import type { MessageRepository } from '../repositories/message.repository.interface.js';
import { MessageMapper, type MessageDisplayRow } from './message.mapper.js';

function makeRow(overrides: Partial<MessageDisplayRow> = {}): MessageDisplayRow {
  return {
    id: '00000000-0000-0000-0000-000000000001',
    channelId: 'ch-1',
    threadId: null,
    replyToId: null,
    senderUserId: 'u-owner',
    senderAgentId: null,
    content: 'Hello @Echo',
    card: null,
    attachments: null,
    botmuxSessionId: null,
    adapterMeta: null,
    createdAt: new Date('2026-12-03T00:00:00.000Z'),
    updatedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

describe('MessageMapper structured mentions', () => {
  const mapper = new MessageMapper({} as MessageRepository);

  it('sanitizes and extracts stored mentions from adapterMeta', () => {
    const cleaned = mapper.sanitizeStructuredMentions([
      { id: ' a-1 ', role: 'agent', name: ' Echo ' },
      { id: 'u-2', role: 'human', name: 'Alice' },
      { id: '   ', role: 'agent', name: 'Ignored' },
      { id: 'u-3', role: 'invalid', name: '' },
      null,
    ]);
    expect(cleaned).toEqual([
      { id: 'a-1', role: 'agent', name: 'Echo' },
      { id: 'u-2', role: 'human', name: 'Alice' },
      { id: 'u-3' },
    ]);

    expect(mapper.extractStoredMentions({ mentions: cleaned })).toEqual(cleaned);
    expect(mapper.extractStoredMentions({ agentMentionHop: 1 })).toBeUndefined();
    expect(mapper.extractStoredMentions(null)).toBeUndefined();
  });

  it('includes mentions on formatMessageRow when present in adapterMeta', () => {
    const withMentions = mapper.formatMessageRow(
      makeRow({
        adapterMeta: {
          mentions: [{ id: 'a-echo', role: 'agent', name: 'Echo' }],
        },
      }),
    );
    expect(withMentions.mentions).toEqual([{ id: 'a-echo', role: 'agent', name: 'Echo' }]);

    const withoutMentions = mapper.formatMessageRow(makeRow({ adapterMeta: null }));
    expect('mentions' in withoutMentions).toBe(false);
  });

  it('prunes stale mentions on text-only edits with boundary and duplicate-count safety', () => {
    const stored = [
      { id: 'a-1', role: 'agent' as const, name: 'Echo' },
      { id: 'u-1', role: 'human' as const, name: 'Echo' },
      { id: 'a-2', role: 'agent' as const, name: 'AGY Gemini 4 Neon Medium' },
    ];

    expect(mapper.pruneMentionsForContent(stored, 'No mentions anymore')).toEqual([]);
    expect(mapper.pruneMentionsForContent(stored, 'Hi @EchoBot and test@echo.com')).toEqual([]);
    expect(mapper.pruneMentionsForContent(stored, '@Echo，帮我看下')).toEqual([
      { id: 'a-1', role: 'agent', name: 'Echo' },
    ]);
    expect(
      mapper.pruneMentionsForContent(stored, '@Echo and **@Echo** and @AGY Gemini 4 Neon Medium!'),
    ).toEqual(stored);
  });

  it('resolves edited adapterMeta for both text-only pruning and explicit mentions', () => {
    expect(mapper.resolveEditedAdapterMeta(null, 'plain text')).toBeUndefined();
    expect(mapper.resolveEditedAdapterMeta({ agentMentionHop: 2 }, 'plain text')).toBeUndefined();

    expect(
      mapper.resolveEditedAdapterMeta(
        { agentMentionHop: 2, mentions: [{ id: 'a-1', role: 'agent', name: 'Echo' }] },
        'Edited without mention',
      ),
    ).toEqual({ agentMentionHop: 2 });

    expect(
      mapper.resolveEditedAdapterMeta(
        { mentions: [{ id: 'a-1', role: 'agent', name: 'Echo' }] },
        'Edited without mention',
      ),
    ).toBeNull();

    expect(
      mapper.resolveEditedAdapterMeta(
        { agentMentionHop: 1, mentions: [{ id: 'a-1', role: 'agent', name: 'Echo' }] },
        'Ping @Bob',
        [{ id: 'u-2', role: 'human', name: 'Bob' }],
      ),
    ).toEqual({
      agentMentionHop: 1,
      mentions: [{ id: 'u-2', role: 'human', name: 'Bob' }],
    });
  });

  it('auto-forks follow_source channel turns into a thread only when a main-channel turn is already running', () => {
    expect(mapper.resolveReplyThreadId('follow_source', 'msg-1', null, 'channel', false)).toBeNull();
    expect(mapper.resolveReplyThreadId('follow_source', 'msg-2', null, 'channel', true)).toBe('msg-2');
    expect(mapper.resolveReplyThreadId('follow_source', 'msg-3', 'thread-1', 'channel', true)).toBe('thread-1');
    expect(mapper.resolveReplyThreadId('always_channel', 'msg-4', null, 'channel', true)).toBeNull();
    expect(mapper.resolveReplyThreadId('follow_source', 'msg-5', null, 'dm', true)).toBeNull();
  });
});
