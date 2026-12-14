import { BadRequestException, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { Prisma, type ChatPrismaClient } from '@bubai/db';
import { normalizeLocale, translateServer } from '@bubai/i18n';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import type { ChannelRow, MessageRow } from '../../common/events/domain-events.js';
import { AppConfigService } from '../../config/app-config.service.js';

@Injectable()
export class PushNotificationService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly config: AppConfigService,
  ) {}

  async registerDevice(
    userId: string | null,
    token?: string,
    platform?: string,
    locale?: string | null,
  ) {
    if (!userId) throw new UnauthorizedException({ code: 'AUTH_SIGN_IN_REQUIRED' });
    if (
      typeof token !== 'string' ||
      !/^(?:Expo|Exponent)PushToken\[[\w-]+\]$/.test(token) ||
      token.length > 4096 ||
      (platform !== 'ios' && platform !== 'android')
    ) {
      throw new BadRequestException({ code: 'PUSH_INVALID_DEVICE' });
    }
    const normalizedLocale = locale ? normalizeLocale(locale) : null;
    await this.prisma.pushDevice.upsert({
      where: { token },
      create: { token, userId, platform, locale: normalizedLocale },
      update: {
        userId,
        platform,
        ...(locale !== undefined ? { locale: normalizedLocale } : {}),
      },
    });
    return { ok: true };
  }

  async unregisterDevice(userId: string | null, token?: string) {
    if (!userId) throw new UnauthorizedException({ code: 'AUTH_SIGN_IN_REQUIRED' });
    if (typeof token !== 'string') throw new BadRequestException({ code: 'PUSH_MISSING_TOKEN' });
    await this.prisma.pushDevice.deleteMany({
      where: { token, userId },
    });
    return { ok: true };
  }

  async notifyMobileMembers(channel: ChannelRow, message: MessageRow): Promise<void> {
    if (!channel.organizationId || channel.kind === 'bridge') return;
    const recipients =
      channel.kind === 'dm'
        ? (channel.dmKey || '')
            .split('|')
            .filter((key) => key.startsWith('u:'))
            .map((key) => key.slice(2))
        : (
            await this.prisma.channelMember.findMany({
              where: { channelId: channel.id },
              select: { userId: true },
            })
          ).flatMap((row) => (row.userId ? [row.userId] : []));

    const peers = recipients.filter(
      (id) => id !== message.senderUserId && id !== message.senderAgentId,
    );
    if (!peers.length) return;

    const peerList = Prisma.join(peers);
    const devices = await this.prisma.$queryRaw<{ token: string; locale: string }[]>(Prisma.sql`
      SELECT pd.token, COALESCE(u.locale, pd.locale, 'en') AS locale
      FROM push_devices pd
      INNER JOIN "member" m
        ON m.user_id = pd.user_id AND m.organization_id = ${channel.organizationId}
      LEFT JOIN "user" u
        ON u.id = pd.user_id
      LEFT JOIN channel_reads cr
        ON cr.user_id = pd.user_id AND cr.channel_id = ${channel.id}::uuid
      WHERE pd.user_id IN (${peerList})
        AND COALESCE(cr.muted, false) = false
    `);

    const endpoint = this.config.expoPushEndpoint;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.config.expoAccessToken) {
      headers.Authorization = `Bearer ${this.config.expoAccessToken}`;
    }

    for (let offset = 0; offset < devices.length; offset += 100) {
      const batch = devices.slice(offset, offset + 100).map(({ token, locale }) => ({
        to: token,
        title: translateServer(locale, 'server:push.newMessage.title'),
        body: translateServer(locale, 'server:push.newMessage.body'),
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
          await this.prisma.pushDevice.deleteMany({ where: { token: batch[index]!.to } });
        }
      }
    }
  }
}
