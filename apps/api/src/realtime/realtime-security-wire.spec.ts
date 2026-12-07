import { describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { BroadcastService } from './broadcast.service.js';
import { ChatWsGateway } from './gateways/chat-ws.gateway.js';
import type { ChatWsData, GatewaySocket } from './interfaces/gateway-socket.interface.js';

function createChatSocket(data: Partial<ChatWsData> = {}): GatewaySocket<ChatWsData> & {
  sent: Array<{ type: string; payload: unknown }>;
} {
  const sent: Array<{ type: string; payload: unknown }> = [];
  return {
    readyState: WebSocket.OPEN,
    sent,
    data: {
      kind: 'chat',
      authenticated: false,
      ...data,
    },
    send(raw: string) {
      sent.push(JSON.parse(raw) as { type: string; payload: unknown });
    },
    close: vi.fn(),
  } as unknown as GatewaySocket<ChatWsData> & {
    sent: Array<{ type: string; payload: unknown }>;
  };
}

describe('BroadcastService viewer update wire format', () => {
  it('wraps sessions.updated in { sessions } and asks.updated in { asks }', async () => {
    const broadcast = new BroadcastService({} as never);
    broadcast.registerViewerProvider({
      listParticipants: async () => [],
      listSessionsForOrg: async () => [{ sessionId: 'sess-1', larkAppId: 'bot-1' }],
      listAsksForOrg: async () => [{ askId: 'ask-1', larkAppId: 'bot-1' }],
    });

    const client = createChatSocket({ userId: 'u-1', organizationId: 'org-1', authenticated: true });
    broadcast.addClient(client);

    await broadcast.broadcastSessionsUpdated();
    await broadcast.broadcastAsksUpdated();

    expect(client.sent).toEqual([
      {
        type: 'sessions.updated',
        payload: { sessions: [{ sessionId: 'sess-1', larkAppId: 'bot-1' }] },
      },
      {
        type: 'asks.updated',
        payload: { asks: [{ askId: 'ask-1', larkAppId: 'bot-1' }] },
      },
    ]);
  });
});

describe('ChatWsGateway presence.identify spoofing hardening', () => {
  it('never overwrites ws.data.userId when ws.data.authenticated is true', async () => {
    const broadcast = { broadcastPresenceUpdated: vi.fn(async () => {}) };
    const gateway = new ChatWsGateway(
      {} as never,
      { authRequired: true } as never,
      broadcast as never,
    );
    const ws = createChatSocket({
      authenticated: true,
      userId: 'u-real',
      organizationId: 'org-1',
    });

    await gateway.handleMessage(
      ws,
      JSON.stringify({ type: 'presence.identify', payload: { userId: 'u-admin-victim' } }),
    );

    expect(ws.data.userId).toBe('u-real');
    expect(broadcast.broadcastPresenceUpdated).toHaveBeenCalledWith('org-1');
  });

  it('rejects unauthenticated presence.identify from claiming userIds when authRequired is true', async () => {
    const broadcast = {
      broadcastPresenceUpdated: vi.fn(async () => {}),
      broadcastChannel: vi.fn(async () => {}),
    };
    const prisma = {
      channel: { findUnique: vi.fn(async () => ({ id: 'ch-1', organizationId: null })) },
    };
    const gateway = new ChatWsGateway(
      prisma as never,
      { authRequired: true } as never,
      broadcast as never,
      { authRequired: true } as never,
    );
    gateway.registerIngress({
      canReadChannel: async () => true,
      channelBelongsToOrg: () => true,
      handleWsMessageSend: async () => {},
    });

    const ws = createChatSocket({ authenticated: false, userId: undefined });

    await gateway.handleMessage(
      ws,
      JSON.stringify({ type: 'presence.identify', payload: { userId: 'u-spoofed' } }),
    );
    expect(ws.data.userId).toBeUndefined();
    expect(broadcast.broadcastPresenceUpdated).not.toHaveBeenCalled();

    await gateway.handleMessage(
      ws,
      JSON.stringify({ type: 'typing.start', payload: { channelId: 'ch-1', userId: 'u-spoofed' } }),
    );
    expect(broadcast.broadcastChannel).not.toHaveBeenCalled();
  });

  it('preserves open/no-auth presence.identify when authRequired is false', async () => {
    const broadcast = { broadcastPresenceUpdated: vi.fn(async () => {}) };
    const gateway = new ChatWsGateway(
      {} as never,
      { authRequired: false } as never,
      broadcast as never,
      { authRequired: false } as never,
    );
    const ws = createChatSocket({ authenticated: false });

    await gateway.handleMessage(
      ws,
      JSON.stringify({ type: 'presence.identify', payload: { userId: 'u-local-dev' } }),
    );

    expect(ws.data.userId).toBe('u-local-dev');
    expect(broadcast.broadcastPresenceUpdated).toHaveBeenCalledWith(null);
  });
});
