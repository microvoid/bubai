import type { IncomingMessage } from 'node:http';
import { Inject, Injectable, Optional } from '@nestjs/common';
import type { ChatPrismaClient, MessageAttachment } from '@bubai/db';
import { WebSocket } from 'ws';
import { AuthService } from '../../auth/auth.service.js';
import { WorkspaceAccessPolicy } from '../../auth/workspace-access.policy.js';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import type { ChannelRow, StructuredMentionPayload } from '../../common/events/domain-events.js';
import { AppConfigService } from '../../config/app-config.service.js';
import { ServerLoggerService } from '../../logging/server-logger.service.js';
import { BroadcastService } from '../broadcast.service.js';
import type { ChatWsData, GatewaySocket } from '../interfaces/gateway-socket.interface.js';

export interface ChatWsMessageIngress {
  canReadChannel(channel: ChannelRow, userId?: string | null): Promise<boolean>;
  channelBelongsToOrg(channel: ChannelRow, organizationId?: string | null): boolean;
  handleWsMessageSend(params: {
    ws: GatewaySocket<ChatWsData>;
    payload: {
      messageId?: string;
      channelId: string;
      senderId: string;
      content: string;
      threadId?: string;
      replyToId?: string;
      shareToChannel?: boolean;
      attachments?: MessageAttachment[];
      mentions?: StructuredMentionPayload[];
    };
  }): Promise<void>;
}

@Injectable()
export class ChatWsGateway {
  private ingress: ChatWsMessageIngress | null = null;

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly authService: AuthService,
    private readonly broadcast: BroadcastService,
    @Optional() private readonly config?: AppConfigService,
    @Optional() private readonly serverLogger?: ServerLoggerService,
    @Optional() private readonly workspaceAccess?: WorkspaceAccessPolicy,
  ) {}

  registerIngress(ingress: ChatWsMessageIngress): void {
    this.ingress = ingress;
  }

  async authenticateUpgrade(req: IncomingMessage, url: URL): Promise<ChatWsData | null> {
    const wsHeaders = this.authService.buildSessionHeaders(req.headers, url.searchParams.get('token'));
    const identity = await this.authService.resolveRequestIdentity(wsHeaders);
    if (!identity) return null;

    const authRequired = this.config?.authRequired ?? Boolean(this.authService.authRequired);
    if (authRequired && identity.organizationId && this.workspaceAccess) {
      const isMember = await this.workspaceAccess.isOrgMember(
        identity.userId,
        identity.organizationId,
      );
      if (!isMember) {
        return null;
      }
    }

    return {
      kind: 'chat',
      userId: identity.authenticated ? identity.userId : undefined,
      organizationId: identity.organizationId ?? undefined,
      authenticated: identity.authenticated,
    };
  }

  handleOpen(ws: GatewaySocket<ChatWsData>): void {
    this.broadcast.addClient(ws);
    this.serverLogger?.info('Chat WebSocket connected', {
      event: 'ws_connected',
      ws_kind: 'chat',
      authenticated: ws.data.authenticated,
      ...(ws.data.userId ? { user_id: ws.data.userId } : {}),
      ...(ws.data.organizationId ? { org_id: ws.data.organizationId } : {}),
    });
  }

  async handleMessage(ws: GatewaySocket<ChatWsData>, raw: string | Buffer | Uint8Array): Promise<void> {
    let failSend: ((message: string) => void) | undefined;
    try {
      const event = JSON.parse(String(raw)) as
        | { type: 'ping' }
        | { type: 'presence.identify'; payload: { userId: string } }
        | { type: 'typing.start'; payload: { channelId: string; userId: string } }
        | {
            type: 'message.send';
            payload: {
              messageId?: string;
              channelId: string;
              senderId: string;
              content: string;
              threadId?: string;
              replyToId?: string;
              shareToChannel?: boolean;
              attachments?: MessageAttachment[];
              mentions?: StructuredMentionPayload[];
            };
          };

      if (event.type === 'ping') {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'pong', payload: { ts: Date.now() } }));
        }
        return;
      }

      const authRequired = this.config?.authRequired ?? Boolean(this.authService.authRequired);

      if (event.type === 'presence.identify') {
        if (!ws.data.authenticated) {
          if (authRequired) {
            return;
          }
          const claimedUserId =
            typeof event.payload?.userId === 'string' ? event.payload.userId.trim() : '';
          if (!claimedUserId) return;
          ws.data.userId = claimedUserId;
        }
        await this.broadcast.broadcastPresenceUpdated(ws.data.organizationId ?? null);
        return;
      }

      if (event.type === 'typing.start') {
        const { channelId, userId: payloadUserId } = event.payload || {};
        const userId = ws.data.authenticated
          ? ws.data.userId
          : authRequired
            ? undefined
            : payloadUserId;
        if (channelId && userId && this.ingress) {
          const channel = (await this.prisma.channel.findUnique({
            where: { id: channelId },
          })) as ChannelRow | null;
          if (
            channel &&
            this.ingress.channelBelongsToOrg(channel, ws.data.organizationId) &&
            (await this.ingress.canReadChannel(channel, userId))
          ) {
            await this.broadcast.broadcastChannel(
              {
                type: 'typing.updated',
                payload: { channelId, userId, typing: true },
              },
              channel,
            );
          }
        }
        return;
      }

      if (event.type === 'message.send') {
        const msgId = event.payload?.messageId;
        if (msgId !== undefined) {
          failSend = (message: string) => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: 'message.send_failed',
                  payload: { messageId: msgId, message },
                }),
              );
            }
          };
        }
        if (!this.ingress) {
          failSend?.('Server is still initializing.');
          return;
        }
        await this.ingress.handleWsMessageSend({ ws, payload: event.payload });
      }
    } catch (err) {
      console.error('[Api] WS message error:', err);
      failSend?.('Could not send the message. Try again.');
    }
  }

  async handleClose(ws: GatewaySocket<ChatWsData>): Promise<void> {
    this.broadcast.removeClient(ws);
    this.serverLogger?.info('Chat WebSocket disconnected', {
      event: 'ws_disconnected',
      ws_kind: 'chat',
      authenticated: ws.data.authenticated,
      ...(ws.data.userId ? { user_id: ws.data.userId } : {}),
      ...(ws.data.organizationId ? { org_id: ws.data.organizationId } : {}),
    });
    await this.broadcast.broadcastPresenceUpdated(ws.data.organizationId ?? null);
  }
}
