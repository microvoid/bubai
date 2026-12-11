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

function createHarness(
  channelRow: ChannelRow,
  configOverride?: Partial<AppConfigService>,
  repoOverrides?: {
    findMessageById?: ReturnType<typeof vi.fn>;
  },
) {
  const saved = createSavedMessage(channelRow.id);
  const unhideChannelReads = vi.fn<(channelId: string) => Promise<void>>(async () => {});
  const emitAsync = vi.fn<(eventName: string, payload: unknown) => Promise<unknown[]>>(async () => []);

  const messageRepo = {
    findChannelById: vi.fn(async () => channelRow),
    insertWsMessage: vi.fn(async () => ({ saved, reference: undefined })),
    unhideChannelReads,
    ...(repoOverrides ?? {}),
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
    undefined,
    configOverride as AppConfigService | undefined,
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

  return { service, ws, unhideChannelReads, emitAsync, messageRepo };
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

  it('rejects unsafe and untrusted third-party https attachment URLs via failSend while accepting /api/uploads/ and trusted CDN origins', async () => {
    const channelRow = createChannelRow({ kind: 'channel', visibility: 'public', archived: false, dmKey: null });
    const { service, ws, emitAsync } = createHarness(channelRow, {
      isProduction: true,
      trustedAttachmentOrigins: ['https://cdn.marktion.cn'],
    });

    for (const badUrl of [
      'https://untrusted.example.com/tracker.png',
      'http://evil.example.com/x.png',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      '//evil.example.com/x.png',
    ]) {
      (ws.send as ReturnType<typeof vi.fn>).mockClear();
      await service.handleWsMessageSend({
        ws,
        payload: {
          messageId: '33333333-3333-4333-8333-333333333333',
          channelId: channelRow.id,
          senderId: 'user-1',
          content: '',
          attachments: [
            { id: 'att-1', name: 'x.png', mimeType: 'image/png', size: 10, url: badUrl },
          ],
        },
      });
      expect(ws.send).toHaveBeenCalledWith(
        JSON.stringify({
          type: 'message.send_failed',
          payload: {
            messageId: '33333333-3333-4333-8333-333333333333',
            message: 'Invalid attachment URL',
          },
        }),
      );
      expect(emitAsync).not.toHaveBeenCalled();
    }

    // Valid /api/uploads/ and trusted CDN attachments succeed
    await service.handleWsMessageSend({
      ws,
      payload: {
        messageId: '44444444-4444-4444-8444-444444444444',
        channelId: channelRow.id,
        senderId: 'user-1',
        content: '',
        attachments: [
          { id: 'att-ok', name: 'ok.png', mimeType: 'image/png', size: 10, url: '/api/uploads/ok.png' },
          { id: 'att-cdn', name: 'cdn.png', mimeType: 'image/png', size: 10, url: 'https://cdn.marktion.cn/organization/org-1/cdn.png' },
        ],
      },
    });
    expect(emitAsync).toHaveBeenCalled();
  });

  it('persists valid same-channel replyToId on top-level channel messages', async () => {
    const channelRow = createChannelRow({ kind: 'channel', visibility: 'public', archived: false, dmKey: null });
    const targetId = '55555555-5555-4555-8555-555555555555';
    const findMessageById = vi.fn(async (id: string) => ({
      ...createSavedMessage(channelRow.id),
      id,
      channelId: channelRow.id,
      deletedAt: null,
    }));
    const { service, ws, emitAsync, messageRepo } = createHarness(channelRow, undefined, {
      findMessageById,
    });

    await service.handleWsMessageSend({
      ws,
      payload: {
        messageId: '66666666-6666-4666-8666-666666666666',
        channelId: channelRow.id,
        senderId: 'user-1',
        content: '@bot check this quoted message',
        replyToId: targetId.toUpperCase(),
      },
    });

    expect(findMessageById).toHaveBeenCalledWith(targetId);
    expect(messageRepo.insertWsMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId: channelRow.id,
        threadId: null,
        replyToId: targetId,
      }),
    );
    expect(ws.send).not.toHaveBeenCalled();
    expect(emitAsync.mock.calls.some(([eventName]) => eventName === EventNames.MessageCreated)).toBe(true);
  });

  it('rejects cross-channel, deleted, missing, and malformed replyToId on top-level messages', async () => {
    const channelRow = createChannelRow({ kind: 'channel', visibility: 'public', archived: false, dmKey: null });
    const otherChannelId = '99999999-9999-4999-8999-999999999999';
    const crossChannelMsgId = '77777777-7777-4777-8777-777777777777';
    const deletedMsgId = '88888888-8888-4888-8888-888888888888';
    const missingMsgId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

    const findMessageById = vi.fn(async (id: string) => {
      if (id === crossChannelMsgId) {
        return { ...createSavedMessage(otherChannelId), id, channelId: otherChannelId, deletedAt: null };
      }
      if (id === deletedMsgId) {
        return { ...createSavedMessage(channelRow.id), id, channelId: channelRow.id, deletedAt: new Date() };
      }
      return null;
    });
    const { service, ws, emitAsync, messageRepo } = createHarness(channelRow, undefined, {
      findMessageById,
    });

    for (const [replyToId, expectedMessage, expectLookup] of [
      [crossChannelMsgId, 'The replied message is unavailable in this channel.', true],
      [deletedMsgId, 'The replied message is unavailable in this channel.', true],
      [missingMsgId, 'The replied message is unavailable in this channel.', true],
      ['not-a-uuid', 'The reply target message ID is invalid.', false],
    ] as const) {
      (ws.send as ReturnType<typeof vi.fn>).mockClear();
      findMessageById.mockClear();
      await service.handleWsMessageSend({
        ws,
        payload: {
          messageId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          channelId: channelRow.id,
          senderId: 'user-1',
          content: 'trying invalid quote',
          replyToId,
        },
      });
      expect(ws.send).toHaveBeenCalledWith(
        JSON.stringify({
          type: 'message.send_failed',
          payload: {
            messageId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            message: expectedMessage,
          },
        }),
      );
      if (expectLookup) {
        expect(findMessageById).toHaveBeenCalledWith(replyToId);
      } else {
        expect(findMessageById).not.toHaveBeenCalled();
      }
      expect(messageRepo.insertWsMessage).not.toHaveBeenCalled();
      expect(emitAsync).not.toHaveBeenCalled();
    }
  });
});

describe('MessagesService edit/delete authorization for bot & bridged messages', () => {
  function createAuthHarness(options: {
    msgOverrides?: Partial<MessageRow>;
    channelOverrides?: Partial<ChannelRow>;
    botOwnerId?: string | null;
    userRole?: string | null;
    isOrgAdmin?: boolean;
  }) {
    const ch = createChannelRow({
      kind: 'channel',
      visibility: 'public',
      createdByUserId: 'u-creator',
      organizationId: 'org-1',
      ...options.channelOverrides,
    });
    const msg: MessageRow = {
      ...createSavedMessage(ch.id),
      senderUserId: null,
      senderAgentId: 'bot-1',
      ...options.msgOverrides,
    };
    const softDeleteMessage = vi.fn(async () => msg);
    const updateActiveMessageContent = vi.fn(async () => msg);
    const messageRepo = {
      findActiveMessageWithChannel: vi.fn(async () => ({ msg, ch })),
      softDeleteMessage,
      updateActiveMessageContent,
    };
    const prisma = {
      agentProfile: {
        findUnique: vi.fn(async () =>
          options.botOwnerId !== undefined ? { ownerUserId: options.botOwnerId } : null,
        ),
      },
      user: {
        findUnique: vi.fn(async () =>
          options.userRole ? { role: options.userRole } : { role: 'user' },
        ),
      },
      member: {
        findFirst: vi.fn(async () => (options.isOrgAdmin ? { id: 'mem-1' } : null)),
      },
    };
    const service = new MessagesService(
      messageRepo as never,
      {
        channelBelongsToOrg: vi.fn(() => true),
        canReadChannel: vi.fn(async () => true),
      } as never,
      new ChannelMapper({ defaultReplyMode: 'auto' } as unknown as AppConfigService),
      {
        sanitizeStructuredMentions: vi.fn((m) => m),
        resolveEditedAdapterMeta: vi.fn(() => null),
        getReactionsForMessages: vi.fn(async () => new Map()),
        formatMessageRow: vi.fn((r: MessageRow) => ({ id: r.id })),
      } as never,
      { registerIngress: vi.fn() } as never,
      { emitAsync: vi.fn(async () => []) } as unknown as EventEmitter2,
      prisma as never,
      { isProduction: false } as unknown as AppConfigService,
    );
    return { service, msg, softDeleteMessage, updateActiveMessageContent };
  }

  it('rejects editing any message with senderUserId=null (bot or Feishu bridged)', async () => {
    const { service, msg, updateActiveMessageContent } = createAuthHarness({
      msgOverrides: { senderUserId: null, senderAgentId: 'bot-1' },
      botOwnerId: 'u-bot-owner',
    });
    await expect(service.editMessage(msg.id, 'u-bot-owner', 'org-1', 'tampered')).rejects.toThrow(
      'Only the message author can edit this message',
    );
    expect(updateActiveMessageContent).not.toHaveBeenCalled();
  });

  it('denies regular members from deleting bot/bridged messages, but allows bot owner, channel creator, org admin, and platform admin', async () => {
    const memberH = createAuthHarness({
      msgOverrides: { senderUserId: null, senderAgentId: 'bot-1' },
      botOwnerId: 'u-bot-owner',
      userRole: 'user',
      isOrgAdmin: false,
    });
    await expect(memberH.service.deleteMessage(memberH.msg.id, 'u-regular', 'org-1')).rejects.toThrow(
      'Only the bot owner, channel creator, or workspace admin can delete this message',
    );
    expect(memberH.softDeleteMessage).not.toHaveBeenCalled();

    const botOwnerH = createAuthHarness({
      msgOverrides: { senderUserId: null, senderAgentId: 'bot-1' },
      botOwnerId: 'u-bot-owner',
    });
    expect(await botOwnerH.service.deleteMessage(botOwnerH.msg.id, 'u-bot-owner', 'org-1')).toEqual({
      ok: true,
      id: botOwnerH.msg.id,
    });

    const creatorH = createAuthHarness({
      msgOverrides: { senderUserId: null, senderAgentId: null },
      channelOverrides: { createdByUserId: 'u-creator' },
    });
    expect(await creatorH.service.deleteMessage(creatorH.msg.id, 'u-creator', 'org-1')).toEqual({
      ok: true,
      id: creatorH.msg.id,
    });

    const orgAdminH = createAuthHarness({
      msgOverrides: { senderUserId: null, senderAgentId: null },
      isOrgAdmin: true,
    });
    expect(await orgAdminH.service.deleteMessage(orgAdminH.msg.id, 'u-org-admin', 'org-1')).toEqual({
      ok: true,
      id: orgAdminH.msg.id,
    });

    const platformAdminH = createAuthHarness({
      msgOverrides: { senderUserId: null, senderAgentId: null },
      userRole: 'admin',
    });
    expect(
      await platformAdminH.service.deleteMessage(platformAdminH.msg.id, 'u-superadmin', 'org-1'),
    ).toEqual({
      ok: true,
      id: platformAdminH.msg.id,
    });
  });
});
