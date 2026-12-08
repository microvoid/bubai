import { EventEmitter2 } from '@nestjs/event-emitter';
import { describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { ChannelUpdatedEvent, type ChannelRow, type MessageRow } from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import type { AppConfigService } from '../../../config/app-config.service.js';
import type { ChatWsData, GatewaySocket } from '../../../realtime/interfaces/gateway-socket.interface.js';
import { ChannelMapper } from '../../channels/mappers/channel.mapper.js';
import { MessagesService } from './messages.service.js';

function createChannelRow(overrides: Partial<ChannelRow> = {}): ChannelRow {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'dm-alice-bob',
    topic: '',
    kind: 'dm',
    visibility: 'private',
    ttlSeconds: null,
    expiresAt: null,
    replyMode: 'auto',
    archived: false,
    createdByUserId: 'user-1',
    dmKey: 'u:user-1|u:user-2',
    organizationId: 'org-1',
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
    ...overrides,
  } as ChannelRow;
}

function createSavedMessage(channelId: string): MessageRow {
  return {
    id: '22222222-2222-4222-8222-222222222222',
    channelId,
    threadId: null,
    replyToId: null,
    agentRequestId: null,
    senderUserId: 'user-1',
    senderAgentId: null,
    content: 'Hello DM',
    card: null,
    attachments: null,
    botmuxSessionId: null,
    adapterMeta: null,
    createdAt: new Date('2026-12-01T00:01:00.000Z'),
    updatedAt: null,
    deletedAt: null,
  } as MessageRow;
}

function createHarness(channelRow: ChannelRow) {
  const saved = createSavedMessage(channelRow.id);
  const unhideChannelReads = vi.fn<(channelId: string) => Promise<void>>(async () => {});
  const emitAsync = vi.fn<(eventName: string, payload: unknown) => Promise<unknown[]>>(async () => []);

  const messageRepo = {
    findChannelById: vi.fn(async () => channelRow),
    insertWsMessage: vi.fn(async () => ({ saved, reference: undefined })),
    unhideChannelReads,
  };
  const channelAccess = {
    channelBelongsToOrg: vi.fn(() => true),
    canReadChannel: vi.fn(async () => true),
  };
  const channelMapper = new ChannelMapper({ defaultReplyMode: 'auto' } as unknown as AppConfigService);
  const messageMapper = {
    sanitizeStructuredMentions: vi.fn((mentions) => mentions),
    formatMessageRow: vi.fn((row: MessageRow) => ({ id: row.id, channelId: row.channelId, content: row.content })),
  };
  const chatGateway = { registerIngress: vi.fn() };
  const events = { emitAsync } as unknown as EventEmitter2;

  const service = new MessagesService(
    messageRepo as never,
    channelAccess as never,
    channelMapper,
    messageMapper as never,
    chatGateway as never,
    events,
  );

  const ws = {
    readyState: WebSocket.OPEN,
    data: {
      authenticated: true,
      userId: 'user-1',
      organizationId: 'org-1',
    } as ChatWsData,
    send: vi.fn(),
  } as unknown as GatewaySocket<ChatWsData>;

  return { service, ws, unhideChannelReads, emitAsync };
}

describe('MessagesService.handleWsMessageSend', () => {
  it('emits ChannelUpdatedEvent without unreadCount or per-user unread fields for DM channels', async () => {
    const channelRow = createChannelRow({ kind: 'dm', archived: false });
    const { service, ws, unhideChannelReads, emitAsync } = createHarness(channelRow);

    await service.handleWsMessageSend({
      ws,
      payload: {
        channelId: channelRow.id,
        senderId: 'user-1',
        content: 'Hello DM',
      },
    });

    expect(unhideChannelReads).toHaveBeenCalledWith(channelRow.id);

    const channelUpdatedCall = emitAsync.mock.calls.find(
      ([eventName]) => eventName === EventNames.ChannelUpdated,
    );
    expect(channelUpdatedCall).toBeDefined();

    const event = channelUpdatedCall![1] as ChannelUpdatedEvent;
    expect(event).toBeInstanceOf(ChannelUpdatedEvent);
    expect(event.payload).toMatchObject({
      id: channelRow.id,
      kind: 'dm',
      archived: false,
      dmKey: 'u:user-1|u:user-2',
    });
    expect('unreadCount' in event.payload).toBe(false);
    expect('threadUnreadCount' in event.payload).toBe(false);
    expect('mentionCount' in event.payload).toBe(false);
    expect('markedUnread' in event.payload).toBe(false);
    expect('lastReadAt' in event.payload).toBe(false);
    expect('firstUnreadMessageId' in event.payload).toBe(false);
  });

  it('does not unhide channel reads or emit ChannelUpdatedEvent for regular channels', async () => {
    const channelRow = createChannelRow({ kind: 'channel', visibility: 'public', archived: false, dmKey: null });
    const { service, ws, unhideChannelReads, emitAsync } = createHarness(channelRow);

    await service.handleWsMessageSend({
      ws,
      payload: {
        channelId: channelRow.id,
        senderId: 'user-1',
        content: 'Hello channel',
      },
    });

    expect(unhideChannelReads).not.toHaveBeenCalled();
    expect(emitAsync.mock.calls.some(([eventName]) => eventName === EventNames.ChannelUpdated)).toBe(false);
    expect(emitAsync.mock.calls.some(([eventName]) => eventName === EventNames.MessageCreated)).toBe(true);
  });
});
