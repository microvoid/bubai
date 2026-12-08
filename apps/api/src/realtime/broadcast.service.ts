import { Inject, Injectable, Optional } from '@nestjs/common';
import type { ChatPrismaClient } from '@bubai/db';
import { WebSocket } from 'ws';
import { WorkspaceAccessPolicy } from '../auth/workspace-access.policy.js';
import { PRISMA_CLIENT } from '../common/constants/injection-tokens.js';
import type { ChannelRow } from '../common/events/domain-events.js';
import type {
  ChannelEventEnvelope,
  ChatWsData,
  GatewaySocket,
} from './interfaces/gateway-socket.interface.js';

export interface ViewerPayloadProvider {
  listParticipants(organizationId?: string | null): Promise<unknown[]>;
  listSessionsForOrg(organizationId?: string | null, viewerId?: string | null, preloaded?: unknown[]): Promise<unknown[]>;
  listAsksForOrg(organizationId?: string | null, viewerId?: string | null, preloaded?: unknown[]): Promise<unknown[]>;
}

@Injectable()
export class BroadcastService {
  private readonly clients = new Set<GatewaySocket<ChatWsData>>();
  private viewerProvider: ViewerPayloadProvider | null = null;

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    @Optional() private readonly workspaceAccess?: WorkspaceAccessPolicy,
  ) {}

  registerViewerProvider(provider: ViewerPayloadProvider): void {
    this.viewerProvider = provider;
  }

  addClient(client: GatewaySocket<ChatWsData>): void {
    this.clients.add(client);
  }

  removeClient(client: GatewaySocket<ChatWsData>): void {
    this.clients.delete(client);
  }

  hasClients(): boolean {
    return this.clients.size > 0;
  }

  getConnectedUserIds(organizationId?: string | null): Set<string> {
    const ids = new Set<string>();
    for (const ws of this.clients) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      if ((ws.data.organizationId ?? null) !== (organizationId ?? null)) continue;
      if (ws.data.userId) ids.add(ws.data.userId);
    }
    return ids;
  }

  getConnectedOrgScopes(): Set<string | null> {
    const scopes = new Set<string | null>();
    for (const ws of this.clients) {
      if (ws.readyState === WebSocket.OPEN) {
        scopes.add(ws.data.organizationId ?? null);
      }
    }
    return scopes;
  }

  disconnectUserFromOrg(
    userId: string,
    organizationId: string,
    code = 4003,
    reason = 'Organization membership revoked',
  ): number {
    let disconnected = 0;
    for (const ws of [...this.clients]) {
      if (ws.data.userId !== userId) continue;
      if ((ws.data.organizationId ?? null) !== organizationId) continue;
      this.clients.delete(ws);
      disconnected += 1;
      try {
        ws.close(code, reason);
      } catch {
        // ignore already closing sockets
      }
    }
    return disconnected;
  }

  closeAll(code = 1012, reason = 'Service Restart'): void {
    for (const ws of this.clients) {
      try {
        ws.close(code, reason);
      } catch {
        // ignore already closing sockets
      }
    }
  }

  async channelRecipients(channel: ChannelRow): Promise<GatewaySocket<ChatWsData>[]> {
    const targetOrg = channel.organizationId ?? null;
    const open = [...this.clients].filter(
      (ws) => ws.readyState === WebSocket.OPEN && (ws.data.organizationId ?? null) === targetOrg,
    );
    if (!open.length) return [];

    let activeClients = open;
    if (targetOrg) {
      const orgMemberIds = this.workspaceAccess
        ? await this.workspaceAccess.listOrgMemberIds(targetOrg)
        : new Set(
            (
              await this.prisma.member.findMany({
                where: { organizationId: targetOrg },
                select: { userId: true },
              })
            ).map((m) => m.userId),
          );
      const valid: GatewaySocket<ChatWsData>[] = [];
      for (const ws of open) {
        if (ws.data.userId && orgMemberIds.has(ws.data.userId)) {
          valid.push(ws);
        } else {
          this.clients.delete(ws);
          try {
            ws.close(4003, 'Organization membership revoked');
          } catch {
            // ignore already closing sockets
          }
        }
      }
      activeClients = valid;
      if (!activeClients.length) return [];
    }

    if (channel.kind !== 'dm' && channel.visibility !== 'private') return activeClients;
    const memberRows = await this.prisma.channelMember.findMany({
      where: { channelId: channel.id },
      select: { userId: true },
    });
    const allowed = new Set(memberRows.map((m) => m.userId).filter(Boolean));
    return activeClients.filter((ws) => ws.data.userId && allowed.has(ws.data.userId));
  }

  sendChannelEvent(event: ChannelEventEnvelope, recipients: GatewaySocket<ChatWsData>[]): void {
    const serialized = JSON.stringify(event);
    for (const ws of recipients) {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(serialized);
        } catch {
          // client disconnected
        }
      }
    }
  }

  async broadcastChannel(event: ChannelEventEnvelope, channelOrId: ChannelRow | string): Promise<void> {
    if (this.clients.size === 0) return;
    let channel: ChannelRow | undefined;
    if (typeof channelOrId === 'string') {
      const row = (await this.prisma.channel.findUnique({
        where: { id: channelOrId },
      })) as ChannelRow | null;
      channel = row ?? undefined;
    } else {
      channel = channelOrId;
    }
    if (!channel) return;
    const recipients = await this.channelRecipients(channel);
    this.sendChannelEvent(event, recipients);
  }

  async broadcastPresenceUpdated(targetOrganizationId?: string | null): Promise<void> {
    if (!this.viewerProvider || this.clients.size === 0) return;
    const scopes =
      targetOrganizationId !== undefined ? [targetOrganizationId] : [...this.getConnectedOrgScopes()];
    for (const orgId of scopes) {
      const targetClients = [...this.clients].filter(
        (ws) => ws.readyState === WebSocket.OPEN && (ws.data.organizationId ?? null) === (orgId ?? null),
      );
      if (targetClients.length === 0) continue;
      const participants = await this.viewerProvider.listParticipants(orgId);
      const memberIds = orgId
        ? new Set(participants.map((person) => (person as { id?: string }).id).filter(Boolean))
        : null;
      const payload = JSON.stringify({
        type: 'presence.updated',
        payload: { participants },
      });
      for (const ws of targetClients) {
        if (memberIds && (!ws.data.userId || !memberIds.has(ws.data.userId))) continue;
        try {
          ws.send(payload);
        } catch {
          // ignore
        }
      }
    }
  }

  async broadcastSessionsUpdated(preloaded?: unknown[]): Promise<void> {
    if (!this.viewerProvider) return;
    const provider = this.viewerProvider;
    await this.broadcastViewerUpdates('sessions.updated', (orgId, viewerId) =>
      provider.listSessionsForOrg(orgId, viewerId, preloaded),
    );
  }

  async broadcastAsksUpdated(preloaded?: unknown[]): Promise<void> {
    if (!this.viewerProvider) return;
    const provider = this.viewerProvider;
    await this.broadcastViewerUpdates('asks.updated', (orgId, viewerId) =>
      provider.listAsksForOrg(orgId, viewerId, preloaded),
    );
  }

  private async broadcastViewerUpdates(
    type: 'sessions.updated' | 'asks.updated',
    load: (organizationId: string | null, viewerId?: string | null) => Promise<unknown[]>,
  ): Promise<void> {
    const open = [...this.clients].filter((ws) => ws.readyState === WebSocket.OPEN);
    if (!open.length) return;
    const payloads = new Map<string, Promise<string>>();
    await Promise.all(
      open.map(async (ws) => {
        const orgId = ws.data.organizationId ?? null;
        const viewerId = ws.data.userId ?? null;
        const key = `${orgId ?? ''}\0${viewerId ?? ''}`;
        let payload = payloads.get(key);
        if (!payload) {
          payload = load(orgId, viewerId).then((items) =>
            JSON.stringify({
              type,
              payload: type === 'sessions.updated' ? { sessions: items } : { asks: items },
            }),
          );
          payloads.set(key, payload);
        }
        try {
          ws.send(await payload);
        } catch {
          // ignore
        }
      }),
    );
  }
}
