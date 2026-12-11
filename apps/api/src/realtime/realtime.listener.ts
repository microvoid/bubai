import { Injectable } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import {
  AsksChangedEvent,
  ChannelUpdatedEvent,
  MessageCreatedEvent,
  MessageDeletedEvent,
  MessageUpdatedEvent,
  PresenceChangedEvent,
  ReactionUpdatedEvent,
  SessionsChangedEvent,
} from '../common/events/domain-events.js';
import { EventNames } from '../common/events/event-names.js';
import { BroadcastService } from './broadcast.service.js';

@Injectable()
export class RealtimeEventListener {
  constructor(private readonly broadcast: BroadcastService) {}

  @OnEvent(EventNames.MessageCreated)
  async onMessageCreated(event: MessageCreatedEvent): Promise<void> {
    if (event.options?.broadcast === false) return;
    await this.broadcast.broadcastChannel(
      { type: 'message.created', payload: event.formattedPayload },
      event.channel,
    );
  }

  @OnEvent(EventNames.MessageUpdated)
  async onMessageUpdated(event: MessageUpdatedEvent): Promise<void> {
    await this.broadcast.broadcastChannel(
      { type: 'message.updated', payload: event.formattedPayload },
      event.channel,
    );
  }

  @OnEvent(EventNames.MessageDeleted)
  async onMessageDeleted(event: MessageDeletedEvent): Promise<void> {
    await this.broadcast.broadcastChannel(
      {
        type: 'message.deleted',
        payload: {
          id: event.messageId,
          channelId: event.channelId,
          ...(event.threadId ? { threadId: event.threadId } : {}),
        },
      },
      event.channel,
    );
  }

  @OnEvent(EventNames.ReactionUpdated)
  async onReactionUpdated(event: ReactionUpdatedEvent): Promise<void> {
    await this.broadcast.broadcastChannel(
      { type: 'reaction.updated', payload: event.payload },
      event.channel,
    );
  }

  @OnEvent(EventNames.ChannelUpdated)
  async onChannelUpdated(event: ChannelUpdatedEvent): Promise<void> {
    this.broadcast.invalidateChannel(event.channel.id);
    await this.broadcast.broadcastChannel(
      { type: 'channel.updated', payload: event.payload },
      event.channel,
    );
  }

  @OnEvent(EventNames.PresenceChanged)
  async onPresenceChanged(event: PresenceChangedEvent): Promise<void> {
    await this.broadcast.broadcastPresenceUpdated(event.organizationId);
  }

  @OnEvent(EventNames.SessionsChanged)
  async onSessionsChanged(event: SessionsChangedEvent): Promise<void> {
    await this.broadcast.broadcastSessionsUpdated(event.sessions);
  }

  @OnEvent(EventNames.AsksChanged)
  async onAsksChanged(event: AsksChangedEvent): Promise<void> {
    await this.broadcast.broadcastAsksUpdated(event.asks);
  }
}
