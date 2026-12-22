import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BadRequestException } from '@nestjs/common';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import { AUTH_DDL } from '@bubai/auth';
import { openChatDatabase, type ChatPrismaClient } from '@bubai/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ChannelUpdatedEvent,
  MessageCreatedEvent,
  type ChannelRow,
  type MessageRow,
} from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import type { AppConfigService, ChannelAutoTitleConfig } from '../../../config/app-config.service.js';
import { ChannelAutoTitleListener } from '../listeners/channel-auto-title.listener.js';
import { ChannelMapper } from '../mappers/channel.mapper.js';
import { ChannelAutoTitleService } from './channel-auto-title.service.js';
import { ChannelsService } from './channels.service.js';

function createMessageRow(
  channelId: string,
  overrides: Partial<MessageRow> = {},
): MessageRow {
  return {
    id: randomUUID(),
    channelId,
    threadId: null,
    replyToId: null,
    agentRequestId: null,
    senderUserId: 'u-owner',
    senderAgentId: null,
    content: '帮我排查生产环境数据库连接超时',
    card: null,
    attachments: null,
    botmuxSessionId: null,
    adapterMeta: null,
    createdAt: new Date(),
    updatedAt: null,
    deletedAt: null,
    ...overrides,
  } as MessageRow;
}

describe('Channel auto-title & untitled channel lifecycle (PGlite integration)', () => {
  let tmpDir: string;
  let prisma: ChatPrismaClient;
  let closeDb: () => Promise<void>;
  const orgId = 'org-auto-title';
  const userId = 'u-owner';

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-auto-title-spec-'));
    const opened = await openChatDatabase({
      dataDir: path.join(tmpDir, 'db'),
      databaseUrl: '',
      beforeDdl: AUTH_DDL,
    });
    prisma = opened.prisma;
    closeDb = opened.close;

    await prisma.user.create({
      data: {
        id: userId,
        name: 'Owner',
        email: 'owner@auto-title.local',
        emailVerified: true,
      },
    });
  });

  afterAll(async () => {
    await closeDb?.();
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  beforeEach(async () => {
    await prisma.channel.deleteMany({ where: { organizationId: orgId } });
  });

  function createHarness(autoTitleConfig: ChannelAutoTitleConfig = {
    endpoint: undefined,
    apiKey: undefined,
    model: 'gpt-4o-mini',
    timeoutMs: 5000,
  }) {
    const config = {
      defaultReplyMode: 'follow_source',
      channelAutoTitleConfig: autoTitleConfig,
    } as unknown as AppConfigService;
    const channelMapper = new ChannelMapper(config);
    const emitAsync = vi.fn<(eventName: string, payload: unknown) => Promise<unknown[]>>(
      async () => [],
    );
    const events = { emitAsync } as unknown as EventEmitter2;
    const broadcastChannel = vi.fn(async () => {});

    const channelsService = new ChannelsService(
      prisma,
      {} as never,
      {} as never,
      { hasWorkspaceAccess: vi.fn(async () => true) } as never,
      {} as never,
      channelMapper,
      {} as never,
      { broadcastChannel, channelRecipients: vi.fn(async () => []), sendChannelEvent: vi.fn() } as never,
      events,
    );

    const autoTitleService = new ChannelAutoTitleService(prisma, config, channelMapper, events);
    const listener = new ChannelAutoTitleListener(autoTitleService);

    return {
      channelsService,
      autoTitleService,
      listener,
      emitAsync,
      broadcastChannel,
    };
  }

  it('creates multiple untitled channels without conflict when name is omitted or blank, and rejects non-empty invalid names', async () => {
    const { channelsService, broadcastChannel } = createHarness();

    const first = await channelsService.createChannel(userId, orgId, {});
    const second = await channelsService.createChannel(userId, orgId, { name: '' });
    const third = await channelsService.createChannel(userId, orgId, { name: '   ' });

    expect(first.channel.name).toMatch(/^untitled-[0-9a-f]{8}$/);
    expect(second.channel.name).toMatch(/^untitled-[0-9a-f]{8}$/);
    expect(third.channel.name).toMatch(/^untitled-[0-9a-f]{8}$/);
    expect(new Set([first.channel.name, second.channel.name, third.channel.name]).size).toBe(3);

    expect(first.channel.autoTitleStatus).toBe('untitled');
    expect(second.channel.autoTitleStatus).toBe('untitled');
    expect(third.channel.autoTitleStatus).toBe('untitled');
    expect(broadcastChannel).toHaveBeenCalledTimes(3);

    const named = await channelsService.createChannel(userId, orgId, { name: '日本語 频道 2026' });
    expect(named.channel.name).toBe('日本語-频道-2026');
    expect(named.channel.autoTitleStatus).toBe('manual');

    await expect(
      channelsService.createChannel(userId, orgId, { name: '!!!---' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('auto-titles an untitled channel using mock LLM and emits ChannelUpdatedEvent', async () => {
    const { channelsService, autoTitleService, emitAsync } = createHarness({
      endpoint: 'https://llm.example.com/v1/chat/completions',
      apiKey: 'sk-mock-key',
      model: 'gpt-4o-mini',
      timeoutMs: 5000,
    });
    const { channel } = await channelsService.createChannel(userId, orgId, {});
    const row = (await prisma.channel.findUniqueOrThrow({ where: { id: channel.id } })) as ChannelRow;
    const msg = createMessageRow(channel.id, {
      content: '@[BubAI] dev 帮我排查线上 Redis 连接池超时',
    });

    const mockFetch = vi.fn(async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: 'Redis 连接池超时排查' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const updated = await autoTitleService.handleMessageCreated(
      new MessageCreatedEvent(row, msg, { id: msg.id }),
      { fetchImpl: mockFetch as unknown as typeof fetch },
    );

    expect(updated).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const persisted = await prisma.channel.findUniqueOrThrow({ where: { id: channel.id } });
    expect(persisted.name).toBe('redis-连接池超时排查');
    expect(persisted.autoTitleStatus).toBe('auto');

    expect(emitAsync).toHaveBeenCalledTimes(1);
    const [eventName, eventPayload] = emitAsync.mock.calls[0];
    expect(eventName).toBe(EventNames.ChannelUpdated);
    expect(eventPayload).toBeInstanceOf(ChannelUpdatedEvent);
    const chEvent = eventPayload as ChannelUpdatedEvent;
    expect(chEvent.payload).toMatchObject({
      id: channel.id,
      name: 'redis-连接池超时排查',
      autoTitleStatus: 'auto',
    });
  });

  it('falls back to heuristic summarizer when LLM fails or key is not configured', async () => {
    const { channelsService, autoTitleService } = createHarness({
      endpoint: 'https://llm.example.com/v1/chat/completions',
      apiKey: 'sk-mock-key',
      model: 'gpt-4o-mini',
      timeoutMs: 5000,
    });
    const { channel } = await channelsService.createChannel(userId, orgId, {});
    const row = (await prisma.channel.findUniqueOrThrow({ where: { id: channel.id } })) as ChannelRow;
    const msg = createMessageRow(channel.id, {
      content: 'Please help me debug websocket reconnect loop',
    });

    const failingFetch = vi.fn(async () => new Response('upstream error', { status: 503 }));
    const updated = await autoTitleService.handleMessageCreated(
      new MessageCreatedEvent(row, msg, { id: msg.id }),
      { fetchImpl: failingFetch as unknown as typeof fetch },
    );

    expect(updated).toBe(true);
    const persisted = await prisma.channel.findUniqueOrThrow({ where: { id: channel.id } });
    expect(persisted.name).toBe('debug-websocket-reconnect-loop');
    expect(persisted.autoTitleStatus).toBe('auto');
  });

  it('skips pure @bot / agent / DM / archived / expired messages and triggers on the next substantive human message', async () => {
    const { channelsService, autoTitleService, emitAsync } = createHarness({
      endpoint: 'https://llm.example.com/v1/chat/completions',
      apiKey: 'sk-mock-key',
      model: 'gpt-4o-mini',
      timeoutMs: 5000,
    });
    const { channel } = await channelsService.createChannel(userId, orgId, {});
    const row = (await prisma.channel.findUniqueOrThrow({ where: { id: channel.id } })) as ChannelRow;

    const mockFetch = vi.fn(async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: '部署流水线排障' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    // 1. Pure @bot call -> skipped, LLM not called
    const pureMention = createMessageRow(channel.id, { content: '@[BubAI] dev   ' });
    expect(
      await autoTitleService.handleMessageCreated(
        new MessageCreatedEvent(row, pureMention, { id: pureMention.id }),
        { fetchImpl: mockFetch as unknown as typeof fetch },
      ),
    ).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();

    // 2. Agent message -> skipped
    const agentMsg = createMessageRow(channel.id, {
      senderUserId: null,
      senderAgentId: 'bot-dev',
      content: 'Hello from bot',
    });
    expect(
      await autoTitleService.handleMessageCreated(
        new MessageCreatedEvent(row, agentMsg, { id: agentMsg.id }),
        { fetchImpl: mockFetch as unknown as typeof fetch },
      ),
    ).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();

    // 3. DM, archived, and expired channels -> skipped
    const dmRow = { ...row, kind: 'dm' };
    const archivedRow = { ...row, archived: true };
    const expiredRow = { ...row, expiresAt: new Date(Date.now() - 10_000) };
    const realMsg = createMessageRow(channel.id, { content: '帮我排查部署流水线失败' });
    for (const ineligible of [dmRow, archivedRow, expiredRow]) {
      expect(
        await autoTitleService.handleMessageCreated(
          new MessageCreatedEvent(ineligible, realMsg, { id: realMsg.id }),
          { fetchImpl: mockFetch as unknown as typeof fetch },
        ),
      ).toBe(false);
    }
    expect(mockFetch).not.toHaveBeenCalled();

    // 4. Subsequent substantive human message -> triggers auto-title
    expect(
      await autoTitleService.handleMessageCreated(
        new MessageCreatedEvent(row, realMsg, { id: realMsg.id }),
        { fetchImpl: mockFetch as unknown as typeof fetch },
      ),
    ).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(emitAsync).toHaveBeenCalledTimes(1);

    const persisted = await prisma.channel.findUniqueOrThrow({ where: { id: channel.id } });
    expect(persisted.name).toBe('部署流水线排障');
    expect(persisted.autoTitleStatus).toBe('auto');
  });

  it('prevents overwriting a manual rename during in-flight LLM summarization (CAS guard) and locks manual status on updateSettings', async () => {
    const { channelsService, autoTitleService, emitAsync } = createHarness({
      endpoint: 'https://llm.example.com/v1/chat/completions',
      apiKey: 'sk-mock-key',
      model: 'gpt-4o-mini',
      timeoutMs: 5000,
    });
    const { channel } = await channelsService.createChannel(userId, orgId, {});

    // Updating topic only keeps autoTitleStatus = untitled
    const afterTopic = await channelsService.updateSettings(channel.id, null, {
      topic: 'Initial topic',
    });
    expect(afterTopic.channel.autoTitleStatus).toBe('untitled');
    emitAsync.mockClear();

    const row = (await prisma.channel.findUniqueOrThrow({ where: { id: channel.id } })) as ChannelRow;
    const msg = createMessageRow(channel.id, { content: 'Please design billing retries' });

    let releaseLlm!: () => void;
    const llmStarted = new Promise<void>((resolve) => {
      releaseLlm = resolve;
    });
    let resolveFetch!: (res: Response) => void;
    const slowFetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
          releaseLlm();
        }),
    );

    const autoTitlePromise = autoTitleService.handleMessageCreated(
      new MessageCreatedEvent(row, msg, { id: msg.id }),
      { fetchImpl: slowFetch as unknown as typeof fetch },
    );

    await llmStarted;

    // Concurrent second message while in-flight is deduplicated
    const msg2 = createMessageRow(channel.id, { content: 'Another message right away' });
    expect(
      await autoTitleService.handleMessageCreated(
        new MessageCreatedEvent(row, msg2, { id: msg2.id }),
        { fetchImpl: slowFetch as unknown as typeof fetch },
      ),
    ).toBe(false);
    expect(slowFetch).toHaveBeenCalledTimes(1);

    // User manually renames channel before LLM responds
    const manualRes = await channelsService.updateSettings(channel.id, null, {
      name: 'My Custom Billing Room',
    });
    expect(manualRes.channel.name).toBe('my-custom-billing-room');
    expect(manualRes.channel.autoTitleStatus).toBe('manual');
    emitAsync.mockClear();

    // Now LLM finishes -> CAS updateMany matches 0 rows and silently aborts
    resolveFetch(
      new Response(JSON.stringify({ choices: [{ message: { content: 'billing-retries' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    expect(await autoTitlePromise).toBe(false);
    expect(emitAsync).not.toHaveBeenCalled();

    const persisted = await prisma.channel.findUniqueOrThrow({ where: { id: channel.id } });
    expect(persisted.name).toBe('my-custom-billing-room');
    expect(persisted.autoTitleStatus).toBe('manual');
  });

  it('deduplicates colliding auto-generated names with -2..-9 and -<hex4>', async () => {
    const { channelsService, autoTitleService } = createHarness({
      endpoint: undefined,
      apiKey: undefined,
      model: 'gpt-4o-mini',
      timeoutMs: 5000,
    });

    // Occupy base name 'redis-timeout'
    await channelsService.createChannel(userId, orgId, { name: 'redis-timeout' });

    const { channel: ch2 } = await channelsService.createChannel(userId, orgId, {});
    const row2 = (await prisma.channel.findUniqueOrThrow({ where: { id: ch2.id } })) as ChannelRow;
    const exactMsg2 = createMessageRow(ch2.id, { content: 'redis timeout' });

    expect(
      await autoTitleService.handleMessageCreated(
        new MessageCreatedEvent(row2, exactMsg2, { id: exactMsg2.id }),
      ),
    ).toBe(true);

    const renamed2 = await prisma.channel.findUniqueOrThrow({ where: { id: ch2.id } });
    expect(renamed2.name).toBe('redis-timeout-2');
    expect(renamed2.autoTitleStatus).toBe('auto');

    // Occupy -3 through -9 to test -<hex4> fallback
    for (let i = 3; i <= 9; i += 1) {
      await channelsService.createChannel(userId, orgId, { name: `redis-timeout-${i}` });
    }

    const { channel: chHex } = await channelsService.createChannel(userId, orgId, {});
    const rowHex = (await prisma.channel.findUniqueOrThrow({ where: { id: chHex.id } })) as ChannelRow;
    const exactMsgHex = createMessageRow(chHex.id, { content: 'redis timeout' });

    expect(
      await autoTitleService.handleMessageCreated(
        new MessageCreatedEvent(rowHex, exactMsgHex, { id: exactMsgHex.id }),
      ),
    ).toBe(true);

    const renamedHex = await prisma.channel.findUniqueOrThrow({ where: { id: chHex.id } });
    expect(renamedHex.name).toMatch(/^redis-timeout-[0-9a-f]{4}$/);
    expect(renamedHex.autoTitleStatus).toBe('auto');

    // Forwarded XML message extracts <user_request> cleanly instead of 'forwarded-context'
    const { channel: chFwd } = await channelsService.createChannel(userId, orgId, {});
    const rowFwd = (await prisma.channel.findUniqueOrThrow({ where: { id: chFwd.id } })) as ChannelRow;
    const fwdMsg = createMessageRow(chFwd.id, {
      content:
        '<forwarded_context><forwarded_messages><msg from="A">日志</msg></forwarded_messages></forwarded_context>\n<user_request>排查空画布技能推荐</user_request>',
    });
    expect(
      await autoTitleService.handleMessageCreated(
        new MessageCreatedEvent(rowFwd, fwdMsg, { id: fwdMsg.id }),
      ),
    ).toBe(true);
    const renamedFwd = await prisma.channel.findUniqueOrThrow({ where: { id: chFwd.id } });
    expect(renamedFwd.name).toContain('排查空画布技能推荐');
    expect(renamedFwd.name).not.toContain('forwarded');
  });

  it('retries untitled slug allocation on unique index collision', async () => {
    const { channelsService } = createHarness();
    const { ChannelNamePolicy } = await import('../policies/channel-name.policy.js');
    await channelsService.createChannel(userId, orgId, { name: 'untitled-deadbeef' });

    const spy = vi
      .spyOn(ChannelNamePolicy, 'generateUntitledChannelSlug')
      .mockReturnValueOnce('untitled-deadbeef')
      .mockReturnValueOnce('untitled-deadbeef')
      .mockReturnValueOnce('untitled-cafebabe');

    try {
      const created = await channelsService.createChannel(userId, orgId, {});
      expect(created.channel.name).toBe('untitled-cafebabe');
      expect(created.channel.autoTitleStatus).toBe('untitled');
      expect(spy).toHaveBeenCalledTimes(3);
    } finally {
      spy.mockRestore();
    }
  });

  it('listener delegates to service and never throws on unexpected errors', async () => {
    const failingService = {
      handleMessageCreated: vi.fn(async () => {
        throw new Error('transient db outage');
      }),
    } as unknown as ChannelAutoTitleService;
    const listener = new ChannelAutoTitleListener(failingService);
    const dummyEvent = new MessageCreatedEvent(
      { id: 'ch-1' } as ChannelRow,
      createMessageRow('ch-1'),
      { id: 'm-1' },
    );
    await expect(listener.handleMessageCreated(dummyEvent)).resolves.toBeUndefined();
    expect(failingService.handleMessageCreated).toHaveBeenCalledWith(dummyEvent);
  });
});
