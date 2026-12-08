import type { ChatPrismaClient } from '@bubai/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChannelRow, MessageRow } from '../../common/events/domain-events.js';
import type { AppConfigService } from '../../config/app-config.service.js';
import { PushNotificationService } from './push-notification.service.js';

describe('PushNotificationService', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders localized push notifications per recipient locale', async () => {
    const queryRaw = vi.fn().mockResolvedValue([
      { token: 'ExponentPushToken[en-1]', locale: 'en' },
      { token: 'ExponentPushToken[zh-1]', locale: 'zh-CN' },
      { token: 'ExponentPushToken[ja-1]', locale: 'ja' },
      { token: 'ExponentPushToken[ru-1]', locale: 'ru' },
    ]);
    const deleteMany = vi.fn().mockResolvedValue({ count: 1 });
    const prisma = {
      channelMember: {
        findMany: vi.fn().mockResolvedValue([
          { userId: 'sender-1' },
          { userId: 'peer-en' },
          { userId: 'peer-zh' },
          { userId: 'peer-ja' },
          { userId: 'peer-ru' },
        ]),
      },
      $queryRaw: queryRaw,
      pushDevice: { deleteMany },
    } as unknown as ChatPrismaClient;

    const config = {
      expoPushEndpoint: 'https://exp.host/--/api/v2/push/send',
      expoAccessToken: 'expo-secret',
    } as AppConfigService;

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [
            { status: 'ok' },
            { status: 'error', details: { error: 'DeviceNotRegistered' } },
            { status: 'ok' },
            { status: 'ok' },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const service = new PushNotificationService(prisma, config);
    await service.notifyMobileMembers(
      {
        id: '00000000-0000-0000-0000-000000000001',
        organizationId: 'org-1',
        kind: 'channel',
        dmKey: null,
      } as unknown as ChannelRow,
      {
        id: 'msg-1',
        threadId: null,
        senderUserId: 'sender-1',
        senderAgentId: null,
      } as unknown as MessageRow,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://exp.host/--/api/v2/push/send');
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer expo-secret');

    const batch = JSON.parse(String(init?.body)) as Array<{
      to: string;
      title: string;
      body: string;
      data: Record<string, unknown>;
    }>;
    expect(batch.map(({ to, title, body }) => ({ to, title, body }))).toEqual([
      { to: 'ExponentPushToken[en-1]', title: 'BubAI', body: 'You have a new message' },
      { to: 'ExponentPushToken[zh-1]', title: 'BubAI', body: '你有一条新消息' },
      { to: 'ExponentPushToken[ja-1]', title: 'BubAI', body: '新しいメッセージがあります' },
      { to: 'ExponentPushToken[ru-1]', title: 'BubAI', body: 'У вас новое сообщение' },
    ]);
    expect(batch[0]?.data).toEqual({
      organizationId: 'org-1',
      channelId: '00000000-0000-0000-0000-000000000001',
      threadId: null,
      messageId: 'msg-1',
    });
    expect(deleteMany).toHaveBeenCalledWith({ where: { token: 'ExponentPushToken[zh-1]' } });
  });
});
