import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AUTH_DDL } from '@bubai/auth';
import { openChatDatabase } from '@bubai/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MessageMapper } from '../mappers/message.mapper.js';
import { PrismaMessageRepository } from '../repositories/prisma-message.repository.js';
import { ThreadsService } from './threads.service.js';

describe('ThreadsService cross-scope replyTo quotedMessages (real PGlite)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function createHarness() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-thread-quotes-db-'));
    const db = await openChatDatabase({
      dataDir: path.join(tmpDir, 'pgdata'),
      databaseUrl: '',
      beforeDdl: AUTH_DDL,
    });
    cleanups.push(async () => {
      await db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const messageRepo = new PrismaMessageRepository(db.prisma);
    const messageMapper = new MessageMapper(messageRepo);
    const threadsService = new ThreadsService(messageRepo, messageMapper);

    await db.prisma.user.createMany({
      data: [
        { id: 'u-1', name: 'Alice', email: 'alice@example.test', emailVerified: true },
        { id: 'u-2', name: 'Bob', email: 'bob@example.test', emailVerified: true },
      ],
    });

    const chA = await db.prisma.channel.create({
      data: { name: 'hunt-game', kind: 'channel', visibility: 'public', createdByUserId: 'u-1' },
    });
    const chB = await db.prisma.channel.create({
      data: { name: 'other-channel', kind: 'channel', visibility: 'private', createdByUserId: 'u-2' },
    });

    return { db, messageMapper, threadsService, chA, chB };
  }

  it('resolves same-channel cross-scope replyTo targets (main channel & sibling thread) while omitting same-thread, deleted, and cross-channel targets', async () => {
    const { db, messageMapper, threadsService, chA, chB } = await createHarness();

    const mainChannelSource = await db.prisma.message.create({
      data: {
        channelId: chA.id,
        senderAgentId: 'bot-win',
        content: '我先负责《猎人：荒野的召唤》的核心玩法拆解，做了一个 Godot 可玩原型《岭上·雪踪》。',
        card: {
          title: 'Astra Win',
          status: 'completed',
          usage: { inputTokens: 120, outputTokens: 45, totalTokens: 165, model: 'secret-model' },
        },
      },
    });

    const otherThreadRoot = await db.prisma.message.create({
      data: { channelId: chA.id, senderUserId: 'u-1', content: '另一个话题根消息' },
    });
    const otherThreadReply = await db.prisma.message.create({
      data: {
        channelId: chA.id,
        threadId: otherThreadRoot.id,
        senderAgentId: 'bot-dev',
        content: '另一个话题内的设计说明',
      },
    });

    const deletedMainMsg = await db.prisma.message.create({
      data: {
        channelId: chA.id,
        senderAgentId: 'bot-old',
        content: '已删除的消息不应返回',
        deletedAt: new Date(),
      },
    });

    const foreignChannelMsg = await db.prisma.message.create({
      data: {
        channelId: chB.id,
        senderUserId: 'u-2',
        content: '机密：其他私有频道的消息绝不能泄漏',
      },
    });

    const threadRoot = await db.prisma.message.create({
      data: {
        channelId: chA.id,
        senderUserId: 'u-1',
        content: '@shuihu-qa-bot 让 winbot 给你完整故事线',
      },
    });

    const inThreadFirst = await db.prisma.message.create({
      data: {
        channelId: chA.id,
        threadId: threadRoot.id,
        replyToId: mainChannelSource.id,
        senderAgentId: 'bot-qa',
        content: 'Winbot，接你这版原型，请把完整原创任务链发到频道',
        adapterMeta: { messageKind: 'auxiliary' },
      },
    });

    // Reply quoting a sibling thread message
    await db.prisma.message.create({
      data: {
        channelId: chA.id,
        threadId: threadRoot.id,
        replyToId: otherThreadReply.id,
        senderUserId: 'u-1',
        content: '同步参考另一个话题的结论',
      },
    });

    // Reply quoting an in-thread message (must NOT be duplicated in quotedMessages)
    await db.prisma.message.create({
      data: {
        channelId: chA.id,
        threadId: threadRoot.id,
        replyToId: inThreadFirst.id,
        senderUserId: 'u-1',
        content: '看看这个什么问题',
      },
    });

    // Counterexample 1: reply quoting a soft-deleted same-channel message
    await db.prisma.message.create({
      data: {
        channelId: chA.id,
        threadId: threadRoot.id,
        replyToId: deletedMainMsg.id,
        senderUserId: 'u-1',
        content: '引用已删除消息',
      },
    });

    // Counterexample 2: forged cross-channel replyToId directly persisted in DB
    await db.prisma.message.create({
      data: {
        channelId: chA.id,
        threadId: threadRoot.id,
        replyToId: foreignChannelMsg.id,
        senderUserId: 'u-1',
        content: '跨频道引用反例',
      },
    });

    // Counterexample 4: viewer filter strips private usage from quotedMessages too
    const viewerFilter = vi.fn(async (_orgId, _userId, msgs: any[]) =>
      msgs.map((m) => (m.card?.usage ? { ...m, card: { ...m.card, usage: undefined } } : m)),
    );
    messageMapper.registerTurnUsageFilter(viewerFilter);

    const detail = await threadsService.getThreadDetail(chA.id, threadRoot.id, 'u-1', 'org-1');

    expect(detail.root.id).toBe(threadRoot.id);
    expect(detail.replies).toHaveLength(5);

    const quotedById = new Map((detail.quotedMessages ?? []).map((m) => [m.id, m]));
    expect([...quotedById.keys()].sort()).toEqual([mainChannelSource.id, otherThreadReply.id].sort());

    const mainQuoted = quotedById.get(mainChannelSource.id)!;
    expect(mainQuoted.senderId).toBe('bot-win');
    expect(mainQuoted.threadId).toBeUndefined();
    expect(mainQuoted.content).toContain('岭上·雪踪');
    expect(mainQuoted.card?.usage).toBeUndefined();

    const siblingQuoted = quotedById.get(otherThreadReply.id)!;
    expect(siblingQuoted.threadId).toBe(otherThreadRoot.id);
    expect(siblingQuoted.content).toBe('另一个话题内的设计说明');

    // Deleted, cross-channel, and in-thread messages must NOT appear in quotedMessages
    expect(quotedById.has(deletedMainMsg.id)).toBe(false);
    expect(quotedById.has(foreignChannelMsg.id)).toBe(false);
    expect(quotedById.has(inThreadFirst.id)).toBe(false);
    expect(quotedById.has(threadRoot.id)).toBe(false);
  });

  it('omits quotedMessages when all replies only quote messages inside the same thread', async () => {
    const { db, threadsService, chA } = await createHarness();
    const root = await db.prisma.message.create({
      data: { channelId: chA.id, senderUserId: 'u-1', content: 'Root' },
    });
    const first = await db.prisma.message.create({
      data: { channelId: chA.id, threadId: root.id, senderUserId: 'u-1', content: 'Reply 1' },
    });
    await db.prisma.message.create({
      data: {
        channelId: chA.id,
        threadId: root.id,
        replyToId: first.id,
        senderUserId: 'u-1',
        content: 'Reply 2 quoting Reply 1',
      },
    });

    const detail = await threadsService.getThreadDetail(chA.id, root.id, 'u-1', null);
    expect(detail.replies).toHaveLength(2);
    expect(detail.quotedMessages).toBeUndefined();
  });

  it('returns empty quotedMessages array when external replyTo only points to deleted messages', async () => {
    const { db, threadsService, chA } = await createHarness();
    const deleted = await db.prisma.message.create({
      data: { channelId: chA.id, senderUserId: 'u-1', content: 'gone', deletedAt: new Date() },
    });
    const root = await db.prisma.message.create({
      data: { channelId: chA.id, senderUserId: 'u-1', content: 'Root' },
    });
    await db.prisma.message.create({
      data: {
        channelId: chA.id,
        threadId: root.id,
        replyToId: deleted.id,
        senderUserId: 'u-1',
        content: 'Quoting deleted message',
      },
    });

    const detail = await threadsService.getThreadDetail(chA.id, root.id, 'u-1', null);
    expect(detail.quotedMessages).toEqual([]);
  });
});
