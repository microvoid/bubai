import { describe, expect, it, vi } from 'vitest';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import type { ChatPrismaClient } from '@bubai/db';
import { TurnReactionChangedEvent } from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import type { AppConfigService } from '../../../config/app-config.service.js';
import type { MessageMapper } from '../../messages/mappers/message.mapper.js';
import { TurnReactionsService } from './turn-reactions.service.js';

describe('TurnReactionsService', () => {
  const createService = (
    turnReactionEnv: Record<string, string | undefined> = {},
    emitAsync = vi.fn().mockResolvedValue([]),
  ) =>
    new TurnReactionsService(
      {
        message: { findFirst: vi.fn().mockResolvedValue(null) },
      } as unknown as ChatPrismaClient,
      { turnReactionEnv } as AppConfigService,
      {} as MessageMapper,
      { emitAsync } as unknown as EventEmitter2,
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

  it('emits TurnReactionChangedEvent on working and settled turns and suppresses when mode disables it', async () => {
    const emitAsync = vi.fn().mockResolvedValue([]);
    const service = createService({}, emitAsync);

    await service.markTurnWorking({
      channel: 'ch-1',
      messageId: 'msg-1',
      botId: 'bot-1',
      useAsyncPush: false,
    });
    await service.settleTurnReaction({
      channel: 'ch-1',
      messageId: 'msg-1',
      botId: 'bot-1',
      status: 'completed',
      useAsyncPush: false,
    });

    expect(emitAsync).toHaveBeenCalledTimes(2);
    expect(emitAsync.mock.calls[0]?.[0]).toBe(EventNames.TurnReactionChanged);
    expect(emitAsync.mock.calls[0]?.[1]).toBeInstanceOf(TurnReactionChangedEvent);
    expect((emitAsync.mock.calls[0]?.[1] as TurnReactionChangedEvent).payload).toEqual({
      messageId: 'msg-1',
      botId: 'bot-1',
      phase: 'working',
      useAsyncPush: false,
    });
    expect((emitAsync.mock.calls[1]?.[1] as TurnReactionChangedEvent).payload).toEqual({
      messageId: 'msg-1',
      botId: 'bot-1',
      phase: 'settled',
      status: 'completed',
      useAsyncPush: false,
    });

    const emitDisabled = vi.fn().mockResolvedValue([]);
    const offService = createService({ BUBAI_TURN_REACTIONS: 'off' }, emitDisabled);
    await offService.markTurnWorking({
      channel: 'ch-1',
      messageId: 'msg-2',
      botId: 'bot-1',
      useAsyncPush: true,
    });
    expect(emitDisabled).not.toHaveBeenCalled();
  });
});
