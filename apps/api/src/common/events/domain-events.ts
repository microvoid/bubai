import type { ChannelRecord, MessageRecord } from '@buzz-botmux/db';
import type { BotmuxPendingAsk, BotmuxSession } from '@bubx/bot-adapters/runtimes/botmux/client';

export type ChannelRow = ChannelRecord;
export type MessageRow = MessageRecord;

export interface StructuredMentionPayload {
  id: string;
  role?: 'agent' | 'human';
  name?: string;
}

export class MessageCreatedEvent {
  constructor(
    public readonly channel: ChannelRow,
    public readonly message: MessageRow,
    public readonly formattedPayload: Record<string, unknown>,
    public readonly options?: {
      dispatchAgents?: boolean;
      notifyMobile?: boolean;
      broadcast?: boolean;
      mentions?: StructuredMentionPayload[];
    },
  ) {}
}

export class MessageUpdatedEvent {
  constructor(
    public readonly channel: ChannelRow | string,
    public readonly formattedPayload: Record<string, unknown>,
  ) {}
}

export class MessageDeletedEvent {
  constructor(
    public readonly channel: ChannelRow | string,
    public readonly messageId: string,
    public readonly channelId: string,
    public readonly threadId?: string | null,
  ) {}
}

export class ReactionUpdatedEvent {
  constructor(
    public readonly channel: ChannelRow | string,
    public readonly payload: {
      messageId: string;
      reactions: Array<{ emoji: string; userIds: string[] }>;
    },
  ) {}
}

export class ChannelUpdatedEvent {
  constructor(
    public readonly channel: ChannelRow,
    public readonly payload: Record<string, unknown>,
  ) {}
}

export class PresenceChangedEvent {
  constructor(public readonly organizationId?: string | null) {}
}

export class SessionsChangedEvent {
  constructor(public readonly sessions?: BotmuxSession[]) {}
}

export class AsksChangedEvent {
  constructor(public readonly asks?: BotmuxPendingAsk[]) {}
}

export class AgentsDisconnectedEvent {
  constructor(public readonly agentIds: string[]) {}
}
