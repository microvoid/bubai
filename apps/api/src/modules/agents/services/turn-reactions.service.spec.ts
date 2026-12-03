import { describe, expect, it } from 'vitest';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import type { ChatPrismaClient } from '@buzz-botmux/db';
import type { AppConfigService } from '../../../config/app-config.service.js';
import type { MessageMapper } from '../../messages/mappers/message.mapper.js';
import { TurnReactionsService } from './turn-reactions.service.js';

describe('TurnReactionsService', () => {
  const createService = (turnReactionEnv: Record<string, string | undefined> = {}) =>
    new TurnReactionsService(
      {} as ChatPrismaClient,
      { turnReactionEnv } as AppConfigService,
      {} as MessageMapper,
      {} as EventEmitter2,
    );

  it('resolves working and settled transitions for default mode', () => {
    const service = createService();
    expect(service.resolveWorkingTransition({ useAsyncPush: false })).toEqual({ addEmoji: '👀' });
    expect(service.resolveSettledTransition('completed', { useAsyncPush: false })).toEqual({
      removeEmoji: '👀',
      addEmoji: '✅',
    });
    expect(service.resolveSettledTransition('failed', { useAsyncPush: false })).toEqual({
      removeEmoji: '👀',
    });
  });

  it('respects async_push and off modes', () => {
    const asyncOnly = createService({ BUBAI_TURN_REACTIONS: 'async_push' });
    expect(asyncOnly.resolveWorkingTransition({ useAsyncPush: false })).toBeNull();
    expect(asyncOnly.resolveWorkingTransition({ useAsyncPush: true })).toEqual({ addEmoji: '👀' });

    const disabled = createService({ BUBAI_TURN_REACTIONS: 'off' });
    expect(disabled.resolveWorkingTransition({ useAsyncPush: true })).toBeNull();
    expect(disabled.resolveSettledTransition('completed', { useAsyncPush: true })).toBeNull();
  });
});
