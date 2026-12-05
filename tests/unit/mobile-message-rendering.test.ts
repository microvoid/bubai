import { describe, expect, it } from 'bun:test';
import {
  isMessageEdited,
  parseFileLink,
  preprocessInlineTokens,
  splitMessageSegments,
} from '../../apps/mobile/src/services/messageContent';
import {
  findFirstUnreadIndex,
  shouldShowJumpToLatest,
} from '../../apps/mobile/src/services/timelineHelpers';

describe('Buzz mobile message content rendering', () => {
  it('splits standalone top-level Markdown images without breaking code fences or quotes', () => {
    const content = [
      'Here is a preview:',
      '![Shot](https://example.com/a.png)',
      '```md',
      '![InsideCode](https://example.com/code.png)',
      '```',
      '> ![InsideQuote](https://example.com/quote.png)',
      'After text',
    ].join('\n');

    const segments = splitMessageSegments(content);
    expect(segments).toEqual([
      { kind: 'markdown', text: 'Here is a preview:' },
      {
        kind: 'image',
        text: '![Shot](https://example.com/a.png)',
        alt: 'Shot',
        url: 'https://example.com/a.png',
      },
      {
        kind: 'markdown',
        text: [
          '```md',
          '![InsideCode](https://example.com/code.png)',
          '```',
          '> ![InsideQuote](https://example.com/quote.png)',
          'After text',
        ].join('\n'),
      },
    ]);
  });

  it('converts @mentions and #channels into interactive token links while preserving code and links', () => {
    const ctx = {
      participants: [
        { id: 'agent-1', name: 'Codex Bot', role: 'agent' as const },
        { id: 'user-1', name: 'Alice', role: 'human' as const },
      ],
      channels: [
        { id: 'ch-1', name: 'native-discussion', kind: 'channel' as const },
        { id: 'dm-1', name: 'dm-secret', kind: 'dm' as const },
      ],
    };

    const input =
      'Hi @Codex Bot and @Alice, check #native-discussion, skip `@Alice` and [#native-discussion](https://example.com) and #dm-secret';
    const output = preprocessInlineTokens(input, ctx);

    expect(output).toContain('[@Codex Bot](bubai-mention://agent-1?role=agent)');
    expect(output).toContain('[@Alice](bubai-mention://user-1?role=human)');
    expect(output).toContain('[#native-discussion](bubai-channel://ch-1)');
    expect(output).toContain('`@Alice`');
    expect(output).toContain('[#native-discussion](https://example.com)');
    expect(output).toContain('#dm-secret');
  });

  it('detects edited messages only when updatedAt exceeds createdAt by more than 1s', () => {
    expect(isMessageEdited({ createdAt: 1000 })).toBe(false);
    expect(isMessageEdited({ createdAt: 1000, updatedAt: 1500 })).toBe(false);
    expect(isMessageEdited({ createdAt: 1000, updatedAt: 2500 })).toBe(true);
  });

  it('parses file:// links into clean copyable paths and short basenames with line anchors', () => {
    expect(
      parseFileLink('file:///Users/bytedance/Projects/github/bubai/apps/mobile/src/App.tsx#L10-L24'),
    ).toEqual({
      copyPath: '/Users/bytedance/Projects/github/bubai/apps/mobile/src/App.tsx#L10-L24',
      basename: 'App.tsx#L10-L24',
    });
    expect(parseFileLink('file:///tmp/my%20notes/spec.md')).toEqual({
      copyPath: '/tmp/my notes/spec.md',
      basename: 'spec.md',
    });
  });

  it('preserves file:// Markdown links without turning #L anchors into channel pills', () => {
    const ctx = {
      participants: [{ id: 'u1', name: 'Alice', role: 'human' as const }],
      channels: [{ id: 'ch-l', name: 'L21', kind: 'channel' as const }],
    };
    const input = 'See [message_content.dart](file:///Users/me/message_content.dart#L21) and #L21';
    const output = preprocessInlineTokens(input, ctx);
    expect(output).toContain('[message_content.dart](file:///Users/me/message_content.dart#L21)');
    expect(output).toContain('[#L21](bubai-channel://ch-l)');
  });
});

describe('Buzz mobile timeline helpers', () => {
  it('computes the oldest unread index in an inverted list', () => {
    expect(findFirstUnreadIndex(0, 3)).toBe(-1);
    expect(findFirstUnreadIndex(10, 0)).toBe(-1);
    expect(findFirstUnreadIndex(10, 1)).toBe(0);
    expect(findFirstUnreadIndex(10, 4)).toBe(3);
    expect(findFirstUnreadIndex(3, 8)).toBe(2);
  });

  it('shows jump-to-latest button once scrolled past threshold', () => {
    expect(shouldShowJumpToLatest(0)).toBe(false);
    expect(shouldShowJumpToLatest(239)).toBe(false);
    expect(shouldShowJumpToLatest(240)).toBe(true);
    expect(shouldShowJumpToLatest(640)).toBe(true);
  });
});
