import { Inject, Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  and,
  eq,
  isNull,
  messageReactions,
  messages,
  type ChatDb,
  type MessageCardStatus,
} from '@buzz-botmux/db';
import { DRIZZLE_DB } from '../../../common/constants/injection-tokens.js';
import {
  ReactionUpdatedEvent,
  type ChannelRow,
} from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import { MessageMapper } from '../../messages/mappers/message.mapper.js';

export type TurnReactionMode = 'all' | 'async_push' | 'off';

export interface TurnReactionConfig {
  mode: TurnReactionMode;
  workingEmoji: string;
  doneEmoji: string;
  failedEmoji: string;
}

export type TurnReactionTerminalStatus =
  | Exclude<MessageCardStatus, 'running' | 'waiting_approval'>
  | 'disconnected';

export interface TurnReactionTransition {
  removeEmoji?: string;
  addEmoji?: string;
}

const DEFAULT_WORKING = '👀';
const DEFAULT_DONE = '✅';
const DEFAULT_FAILED = '';

@Injectable()
export class TurnReactionsService {
  readonly config: TurnReactionConfig;

  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
    appConfig: AppConfigService,
    private readonly messageMapper: MessageMapper,
    private readonly events: EventEmitter2,
  ) {
    this.config = this.parseConfig(appConfig.turnReactionEnv);
  }

  parseConfig(env: Record<string, string | undefined>): TurnReactionConfig {
    return {
      mode: this.parseMode(env.BUBAI_TURN_REACTIONS),
      workingEmoji: this.parseEmoji(env.BUBAI_TURN_REACTION_WORKING_EMOJI, DEFAULT_WORKING),
      doneEmoji: this.parseEmoji(env.BUBAI_TURN_REACTION_DONE_EMOJI, DEFAULT_DONE),
      failedEmoji: this.parseEmoji(env.BUBAI_TURN_REACTION_FAILED_EMOJI, DEFAULT_FAILED),
    };
  }

  shouldApply(context: { useAsyncPush: boolean }): boolean {
    if (this.config.mode === 'off') return false;
    if (this.config.mode === 'async_push') return context.useAsyncPush;
    return true;
  }

  resolveWorkingTransition(context: { useAsyncPush: boolean }): TurnReactionTransition | null {
    if (!this.shouldApply(context) || !this.config.workingEmoji) return null;
    return { addEmoji: this.config.workingEmoji };
  }

  resolveSettledTransition(
    status: TurnReactionTerminalStatus,
    context: { useAsyncPush: boolean },
  ): TurnReactionTransition | null {
    if (!this.shouldApply(context)) return null;
    const removeEmoji = this.config.workingEmoji || undefined;
    const addEmoji =
      status === 'completed'
        ? this.config.doneEmoji || undefined
        : this.config.failedEmoji || undefined;
    if (!removeEmoji && !addEmoji) return null;
    if (removeEmoji && addEmoji && removeEmoji === addEmoji) {
      return { addEmoji };
    }
    return {
      ...(removeEmoji ? { removeEmoji } : {}),
      ...(addEmoji ? { addEmoji } : {}),
    };
  }

  async markTurnWorking(params: {
    channel: ChannelRow | string;
    messageId?: string | null;
    botId: string;
    useAsyncPush: boolean;
  }): Promise<void> {
    if (!params.messageId) return;
    const transition = this.resolveWorkingTransition({ useAsyncPush: params.useAsyncPush });
    if (!transition) return;
    await this.applyTransition({
      channel: params.channel,
      messageId: params.messageId,
      botId: params.botId,
      transition,
    });
  }

  async settleTurnReaction(params: {
    channel: ChannelRow | string;
    messageId?: string | null;
    botId: string;
    status: TurnReactionTerminalStatus;
    useAsyncPush: boolean;
  }): Promise<void> {
    if (!params.messageId) return;
    const transition = this.resolveSettledTransition(params.status, {
      useAsyncPush: params.useAsyncPush,
    });
    if (!transition) return;
    await this.applyTransition({
      channel: params.channel,
      messageId: params.messageId,
      botId: params.botId,
      transition,
    });
  }

  async applyTransition(params: {
    channel: ChannelRow | string;
    messageId: string;
    botId: string;
    transition: TurnReactionTransition;
  }): Promise<void> {
    const { channel, messageId, botId, transition } = params;
    if (!transition.removeEmoji && !transition.addEmoji) return;

    const [exists] = await this.db
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.id, messageId), isNull(messages.deletedAt)))
      .limit(1);
    if (!exists) return;

    let changed = false;
    if (transition.removeEmoji && transition.removeEmoji !== transition.addEmoji) {
      const deleted = await this.db
        .delete(messageReactions)
        .where(
          and(
            eq(messageReactions.messageId, messageId),
            eq(messageReactions.userId, botId),
            eq(messageReactions.emoji, transition.removeEmoji),
          ),
        )
        .returning({ emoji: messageReactions.emoji });
      if (deleted.length > 0) changed = true;
    }

    if (transition.addEmoji) {
      const inserted = await this.db
        .insert(messageReactions)
        .values({ messageId, userId: botId, emoji: transition.addEmoji })
        .onConflictDoNothing()
        .returning({ emoji: messageReactions.emoji });
      if (inserted.length > 0) changed = true;
    }

    if (!changed) return;
    const reactions =
      (await this.messageMapper.getReactionsForMessages([messageId])).get(messageId) || [];
    void this.events
      .emitAsync(EventNames.ReactionUpdated, new ReactionUpdatedEvent(channel, { messageId, reactions }))
      .catch((err) => console.error('[Api] Broadcast turn reaction update failed:', err));
  }

  private parseMode(raw: string | undefined): TurnReactionMode {
    const normalized = raw?.trim().toLowerCase();
    if (!normalized) return 'all';
    if (['0', 'false', 'off', 'none'].includes(normalized)) return 'off';
    if (['async_push', 'async-push', 'async'].includes(normalized)) return 'async_push';
    return 'all';
  }

  private parseEmoji(raw: string | undefined, fallback: string): string {
    return raw === undefined ? fallback : raw.trim();
  }
}
