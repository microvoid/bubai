import { BadRequestException, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { authSchema } from '@bubai/auth';
import {
  and,
  channelMembers,
  channelReads,
  eq,
  inArray,
  pushDevices,
  sql,
  type ChatDb,
} from '@buzz-botmux/db';
import { DRIZZLE_DB } from '../../common/constants/injection-tokens.js';
import type { ChannelRow, MessageRow } from '../../common/events/domain-events.js';
import { AppConfigService } from '../../config/app-config.service.js';

@Injectable()
export class PushNotificationService {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
    private readonly config: AppConfigService,
  ) {}

  async registerDevice(userId: string | null, token?: string, platform?: string) {
    if (!userId) throw new UnauthorizedException('Sign in to register notifications');
    if (
      typeof token !== 'string' ||
      !/^(?:Expo|Exponent)PushToken\[[\w-]+\]$/.test(token) ||
      token.length > 4096 ||
      (platform !== 'ios' && platform !== 'android')
    ) {
      throw new BadRequestException('Invalid device registration');
    }
    await this.db
      .insert(pushDevices)
      .values({ token, userId, platform })
      .onConflictDoUpdate({
        target: pushDevices.token,
        set: { userId, platform },
      });
    return { ok: true };
  }

  async unregisterDevice(userId: string | null, token?: string) {
    if (!userId) throw new UnauthorizedException('Sign in to manage notifications');
    if (typeof token !== 'string') throw new BadRequestException('Missing token');
    await this.db
      .delete(pushDevices)
      .where(and(eq(pushDevices.token, token), eq(pushDevices.userId, userId)));
    return { ok: true };
  }

  async notifyMobileMembers(channel: ChannelRow, message: MessageRow): Promise<void> {
    if (!channel.organizationId) return;
    const recipients =
      channel.kind === 'dm'
        ? (channel.dmKey || '')
            .split('|')
            .filter((key) => key.startsWith('u:'))
            .map((key) => key.slice(2))
        : (
            await this.db
              .select({ userId: channelMembers.userId })
              .from(channelMembers)
              .where(eq(channelMembers.channelId, channel.id))
          ).flatMap((row) => (row.userId ? [row.userId] : []));

    const peers = recipients.filter(
      (id) => id !== message.senderUserId && id !== message.senderAgentId,
    );
    if (!peers.length) return;

    const devices = await this.db
      .select({ token: pushDevices.token })
      .from(pushDevices)
      .innerJoin(
        authSchema.member,
        and(
          eq(authSchema.member.userId, pushDevices.userId),
          eq(authSchema.member.organizationId, channel.organizationId),
        ),
      )
      .leftJoin(
        channelReads,
        and(eq(channelReads.userId, pushDevices.userId), eq(channelReads.channelId, channel.id)),
      )
      .where(and(inArray(pushDevices.userId, peers), sql`coalesce(${channelReads.muted}, false) = false`));

    const endpoint = this.config.expoPushEndpoint;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.config.expoAccessToken) {
      headers.Authorization = `Bearer ${this.config.expoAccessToken}`;
    }

    for (let offset = 0; offset < devices.length; offset += 100) {
      const batch = devices.slice(offset, offset + 100).map(({ token }) => ({
        to: token,
        title: 'Bubai',
        body: '你有一条新消息',
        channelId: 'messages',
        sound: 'default',
        data: {
          organizationId: channel.organizationId,
          channelId: channel.id,
          threadId: message.threadId,
          messageId: message.id,
        },
      }));
      const response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(batch),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error(`Push relay returned HTTP ${response.status}`);
      const result = (await response.json()) as {
        data?: { status: string; details?: { error?: string } }[];
      };
      for (const [index, ticket] of (result.data || []).entries()) {
        if (ticket.details?.error === 'DeviceNotRegistered' && batch[index]) {
          await this.db.delete(pushDevices).where(eq(pushDevices.token, batch[index]!.to));
        }
      }
    }
  }
}
