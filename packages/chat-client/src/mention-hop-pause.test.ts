import { describe, expect, it } from 'bun:test';
import {
  getMentionHopPauseVersionMs,
  parseActiveMentionHopPause,
  parseMentionHopPause,
} from './mention-hop-pause.js';

describe('mention-hop-pause helpers', () => {
  it('parses paused and resumed metadata with hop_limit fallback reason', () => {
    const pausedMeta = {
      agentMentionHop: 50,
      mentionHopPause: {
        status: 'paused',
        limit: 50,
        hop: 50,
        blockedTargets: [
          { id: 'bot-a', name: 'Win QA' },
          { id: 'bot-a', name: 'Win QA' },
        ],
        pausedAt: 1_700_000_000_100,
      },
    };
    const parsed = parseMentionHopPause(pausedMeta);
    expect(parsed).toEqual({
      status: 'paused',
      reason: 'hop_limit',
      limit: 50,
      hop: 50,
      blockedTargets: [{ id: 'bot-a', name: 'Win QA' }],
      pausedAt: 1_700_000_000_100,
    });
    expect(parseActiveMentionHopPause(pausedMeta)).toEqual(parsed);
    expect(getMentionHopPauseVersionMs(pausedMeta)).toBe(1_700_000_000_100);

    const resumedMeta = {
      mentionHopPause: {
        ...pausedMeta.mentionHopPause,
        status: 'resumed',
        reason: 'loop_detected',
        resumedAt: 1_700_000_005_500,
        resumedByUserId: 'user-1',
      },
    };
    expect(parseActiveMentionHopPause(resumedMeta)).toBeNull();
    expect(parseMentionHopPause(resumedMeta)?.reason).toBe('loop_detected');
    expect(getMentionHopPauseVersionMs(resumedMeta)).toBe(1_700_000_005_500);
  });

  it('rejects malformed or empty-target payloads', () => {
    expect(parseMentionHopPause(null)).toBeNull();
    expect(parseMentionHopPause({ mentionHopPause: { status: 'paused', limit: 5, hop: 5, pausedAt: 100, blockedTargets: [] } })).toBeNull();
    expect(getMentionHopPauseVersionMs(undefined)).toBe(0);
  });
});
