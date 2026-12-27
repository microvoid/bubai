import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, it } from 'bun:test';
import { channelApi, message, openBrowser, until } from './channel-history-fixture';

describe('Web thread message layout', () => {
  const api = channelApi();
  let browser: Awaited<ReturnType<typeof openBrowser>>;
  const root = {
    ...message('general', 1, 'Original message'), createdAt: new Date(2026, 1, 1, 12).getTime(), replyCount: 3,
  };
  const first = {
    ...message('general', 2, 'Should I upgrade my CLI?'),
    threadId: root.id, senderRole: 'human' as const, senderId: api.viewerId,
    createdAt: root.createdAt + 1000,
  };
  const second = {
    ...first, id: 'follow-up', content: 'I already restarted it.', createdAt: first.createdAt + 1000,
  };
  const agent = {
    ...message('general', 4, ''), createdAt: second.createdAt + 1000,
    threadId: root.id, replyToId: first.id, card: { status: 'running' as const, title: 'Thinking' },
  };
  const row = (id: string) => `[data-thread-rows] [data-message-id="${id}"]`;

  beforeAll(async () => {
    api.data.set('general', [root, first, second, agent]);
    browser = await openBrowser(api.origin);
  }, 30000);
  afterAll(async () => {
    try { await browser?.close(); } finally { api.close(); }
  });

  async function checkByline(id: string, outgoing: boolean) {
    const geometry = await browser.page.eval<{
      avatar: DOMRectJSON; author: DOMRectJSON; time: DOMRectJSON; body: DOMRectJSON;
    }>(`(() => {
      const row = document.querySelector(${JSON.stringify(row(id))});
      const bounds = selector => row.querySelector(selector)?.getBoundingClientRect().toJSON();
      return {
        avatar: bounds('[data-avatar-shape]'),
        author: bounds('[data-byline-author]'),
        time: bounds('time'),
        body: bounds('[data-message-payload]'),
      };
    })()`);
    const { avatar, author, time, body } = geometry;
    assert.ok(
      avatar?.width && author?.width && time?.width && body?.width,
      `Expected avatar, author, timestamp and message body on ${id}`,
    );
    const center = avatar.top + avatar.height / 2;
    assert.ok(center >= author.top - 1 && center <= author.bottom + 1, `${id}: avatar belongs on the sender line`);
    assert.ok(outgoing ? avatar.left >= author.right - 1 : avatar.right <= author.left + 1,
      `${id}: avatar belongs on the sender's side of the author`);
    assert.ok(time.top >= avatar.top - 2, `${id}: timestamp belongs in the byline header`);
    assert.ok(body.top >= Math.max(avatar.bottom, time.bottom) - 1, `${id}: message body belongs below the byline`);
  }

  it('places avatars in the byline for the original, grouped replies and the agent status on a phone', async () => {
    const page = browser.page;
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 3, mobile: true,
    });
    await page.send('Page.navigate', { url: browser.url + 'channel/general' });
    const summary = `[data-message-id="${root.id}"] [data-thread-summary]`;
    await until('thread summary', () => page.eval(`Boolean(document.querySelector('${summary}'))`), 30000);
    await page.clickElement(summary);
    await until('agent status', () => page.eval(
      `/Thinking|思考中/i.test(document.querySelector('${row(agent.id)}')?.textContent ?? '')`,
    ));

    await checkByline(agent.id, false);
    await checkByline(first.id, true);
    assert.equal(await page.eval(`document.querySelector('${row(second.id)} [data-avatar-shape]') === null`), true);
    assert.ok(await page.eval(`document.querySelector('${row(second.id)} [data-message-payload]')?.textContent.includes('${second.content}')`));

    await page.clickElement(`${row(agent.id)} [data-reply-target-id="${first.id}"]`);
    await until('highlighted quoted message', () => page.eval(
      `document.querySelector('${row(first.id)}')?.hasAttribute('data-message-highlighted')`,
    ));
    await checkByline(root.id, false);
  }, 60000);

  it('keeps long thread previews inside message body bounds with ellipsis for both own and incoming messages', async () => {
    const baseTime = new Date(2026, 1, 1, 14).getTime();
    const longText = '已完成，看清原因了！这里是一段非常长的话题回复预览文本，用来验证网格列被正确约束为 minmax(0, 1fr) 后，无论是左侧他人消息还是右侧本人消息，都不会撑爆消息容器向左或向右溢出，而是优雅地单行省略。';
    const incomingReply1 = {
      ...message('general', 11, longText),
      threadId: 'general-10',
      createdAt: baseTime + 1000,
    };
    const incomingReply2 = {
      ...message('general', 12, 'ok'),
      threadId: 'general-10',
      senderRole: 'human' as const,
      senderId: api.viewerId,
      createdAt: baseTime + 2000,
    };
    const incomingRoot = {
      ...message('general', 10, 'Incoming root message'),
      createdAt: baseTime,
      replyCount: 2,
      replyPreviews: [incomingReply1, incomingReply2],
    };
    const ownReply1 = {
      ...message('general', 14, `07 03:08, fix(novel-sdk): recommend asset-stage skills when entering asset workspace — ${longText}`),
      threadId: 'general-13',
      createdAt: baseTime + 4000,
    };
    const ownReply2 = {
      ...message('general', 15, `- 解决状态: 已修复 - 缺陷分类: 代码逻辑问题 - RD可规避方式: 单元测试 - ${longText}`),
      threadId: 'general-13',
      createdAt: baseTime + 5000,
    };
    const ownReply3 = {
      ...message('general', 16, '收到，验证通过'),
      threadId: 'general-13',
      createdAt: baseTime + 6000,
    };
    const ownRoot = {
      ...message('general', 13, 'https://meego.larkoffice.com/faceu/issue/detail/7404875574?parentUrl=%2Ffaceu%2Fissue%2Fhomepage'),
      senderRole: 'human' as const,
      senderId: api.viewerId,
      createdAt: baseTime + 3000,
      replyCount: 3,
      replyPreviews: [ownReply1, ownReply2, ownReply3],
    };

    api.data.set('general', [
      incomingRoot,
      incomingReply1,
      incomingReply2,
      ownRoot,
      ownReply1,
      ownReply2,
      ownReply3,
    ]);

    const page = browser.page;
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 800, deviceScaleFactor: 2, mobile: false,
    });
    await page.send('Page.navigate', { url: 'about:blank' });
    await page.send('Page.navigate', { url: browser.url + 'channel/general' });
    await until('own thread previews', () => page.eval(
      `Boolean(document.querySelector('[data-message-id="${ownRoot.id}"] ol[aria-label="Recent replies"]'))`,
    ), 30000);

    const metrics = await page.eval<{
      feed: DOMRectJSON;
      checks: Array<{
        id: string;
        own: boolean;
        body: DOMRectJSON;
        list: DOMRectJSON;
        items: Array<{
          senderClientWidth: number;
          senderScrollWidth: number;
          textClientWidth: number;
          textScrollWidth: number;
          text: string;
        }>;
      }>;
    }>(`(() => {
      const feed = document.querySelector('[data-feed]')?.getBoundingClientRect().toJSON()
        ?? document.querySelector('main')?.getBoundingClientRect().toJSON()
        ?? { left: 0, right: window.innerWidth, top: 0, bottom: window.innerHeight, width: window.innerWidth, height: window.innerHeight };
      const ids = ${JSON.stringify([incomingRoot.id, ownRoot.id])};
      const checks = ids.map((id) => {
        const msg = document.querySelector('[data-message-id="' + id + '"]');
        const list = msg.querySelector('ol[aria-label="Recent replies"]');
        const body = list.parentElement;
        const items = Array.from(list.querySelectorAll('li')).map((li) => {
          const sender = li.querySelector('strong');
          const text = li.querySelector('strong + span');
          return {
            senderClientWidth: sender?.clientWidth ?? 0,
            senderScrollWidth: sender?.scrollWidth ?? 0,
            textClientWidth: text?.clientWidth ?? 0,
            textScrollWidth: text?.scrollWidth ?? 0,
            text: text?.textContent ?? '',
          };
        });
        return {
          id,
          own: msg.hasAttribute('data-viewer-message'),
          body: body.getBoundingClientRect().toJSON(),
          list: list.getBoundingClientRect().toJSON(),
          items,
        };
      });
      return { feed, checks };
    })()`);

    for (const check of metrics.checks) {
      assert.ok(check.list.left >= check.body.left - 1, `${check.id}: threadPreviews overflowed body left (${check.list.left} < ${check.body.left})`);
      assert.ok(check.list.right <= check.body.right + 1, `${check.id}: threadPreviews overflowed body right (${check.list.right} > ${check.body.right})`);
      assert.ok(check.list.left >= metrics.feed.left - 1, `${check.id}: threadPreviews overflowed feed left (${check.list.left} < ${metrics.feed.left})`);
      assert.ok(check.list.right <= metrics.feed.right + 1, `${check.id}: threadPreviews overflowed feed right (${check.list.right} > ${metrics.feed.right})`);
      const longItems = check.items.filter((item) => item.text.length > 60);
      assert.ok(longItems.length >= 1, `${check.id}: expected at least one long preview item`);
      for (const item of longItems) {
        assert.ok(item.senderScrollWidth <= item.senderClientWidth + 1, `${check.id}: sender name truncated unexpectedly`);
        assert.ok(item.textScrollWidth > item.textClientWidth, `${check.id}: expected ellipsis truncation on long preview (${item.textScrollWidth} <= ${item.textClientWidth})`);
      }
    }

    if (process.env.CAPTURE_THREAD_PREVIEW_SHOT) {
      const shot = await page.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
      writeFileSync(process.env.CAPTURE_THREAD_PREVIEW_SHOT, Buffer.from(shot.data, 'base64'));
    }
  }, 60000);

  it('resolves cross-scope main-channel quotes in thread panel, jumps on click, resolves live WS external quote, and keeps deleted quotes unavailable', async () => {
    const baseTime = new Date(2026, 2, 1, 10).getTime();
    const olderMainTarget = {
      ...message('general', 100, '我先负责《猎人：荒野的召唤》的核心玩法拆解，做了一个 Godot 可玩原型《岭上·雪踪》。'),
      createdAt: baseTime,
    };
    // Fill 110 main-channel messages so olderMainTarget is NOT in the first page (max limit 100)
    const fillers = Array.from({ length: 110 }, (_, i) => ({
      ...message('general', 101 + i, `Channel filler ${i + 1}`),
      createdAt: baseTime + (i + 1) * 1000,
    }));
    const siblingRoot = {
      ...message('general', 98, 'Sibling thread root'),
      createdAt: baseTime - 2000,
    };
    const siblingTarget = {
      ...message('general', 99, '另一个话题里的参考原型说明，供实时回复引用。'),
      threadId: siblingRoot.id,
      createdAt: baseTime - 1000,
    };
    const threadRoot = {
      ...message('general', 300, '@shuihu-qa-bot 让 winbot 给你完整故事线'),
      senderRole: 'human' as const,
      senderId: api.viewerId,
      createdAt: baseTime + 120_000,
      replyCount: 2,
    };
    const crossScopeReply = {
      ...message('general', 301, 'Winbot，接你这版原型，请把完整原创任务链发到频道。'),
      threadId: threadRoot.id,
      replyToId: olderMainTarget.id,
      createdAt: baseTime + 121_000,
    };
    const deletedQuoteReply = {
      ...message('general', 302, '引用一条已被删除的消息（反例）'),
      threadId: threadRoot.id,
      replyToId: 'deleted-missing-id',
      createdAt: baseTime + 122_000,
    };
    threadRoot.replyPreviews = [crossScopeReply, deletedQuoteReply];

    api.messageLookups.length = 0;
    api.data.set('general', [
      siblingRoot,
      siblingTarget,
      olderMainTarget,
      ...fillers,
      threadRoot,
      crossScopeReply,
      deletedQuoteReply,
    ]);

    const page = browser.page;
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 800, deviceScaleFactor: 2, mobile: false,
    });
    await page.send('Page.navigate', { url: 'about:blank' });
    await page.send('Page.navigate', { url: browser.url + 'channel/general' });

    const summary = `[data-message-id="${threadRoot.id}"] [data-thread-summary]`;
    await until('thread summary visible', () => page.eval(`Boolean(document.querySelector('${summary}'))`), 30000);
    await page.clickElement(summary);

    // 1. Cross-scope quote pointing to an older unpaginated main-channel message MUST resolve (not missing!)
    await until('cross-scope quote resolved', () => page.eval(`(() => {
      const btn = document.querySelector('${row(crossScopeReply.id)} [data-reply-target-id="${olderMainTarget.id}"]');
      return Boolean(btn && btn.textContent?.includes('岭上·雪踪'));
    })()`), 15000);
    assert.equal(
      await page.eval(`Boolean(document.querySelector('${row(crossScopeReply.id)} [data-reply-quote-missing]'))`),
      false,
      'Cross-scope same-channel quote must not render as missing',
    );

    // 2. Counterexample: genuinely deleted/missing target MUST still show missing state, with 0 redundant /api/messages fetches
    await until('deleted quote marked missing', () => page.eval(
      `Boolean(document.querySelector('${row(deletedQuoteReply.id)} [data-reply-quote-missing]'))`,
    ), 10000);
    assert.equal(
      api.messageLookups.filter((id) => id === 'deleted-missing-id').length,
      0,
      'Server-confirmed deleted quote should not trigger redundant /api/messages/:id 404 lookup',
    );

    // 3. Live WebSocket reply arriving while thread is open referencing a sibling-thread message resolves via /api/messages/:id
    const liveWsReply = {
      ...message('general', 303, '实时补发：顺便引用另一个话题里的参考说明。'),
      threadId: threadRoot.id,
      replyToId: siblingTarget.id,
      createdAt: baseTime + 123_000,
    };
    api.data.get('general')!.push(liveWsReply);
    api.push('message.created', liveWsReply);

    await until('live WS external quote resolved', () => page.eval(`(() => {
      const btn = document.querySelector('${row(liveWsReply.id)} [data-reply-target-id="${siblingTarget.id}"]');
      return Boolean(btn && btn.textContent?.includes('另一个话题里的参考原型说明'));
    })()`), 15000);
    assert.equal(
      api.messageLookups.filter((id) => id === siblingTarget.id).length,
      1,
      'Expected exactly one /api/messages/:id fallback lookup for live WS external quote',
    );

    if (process.env.CAPTURE_CROSS_QUOTE_SHOT) {
      const shot = await page.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
      writeFileSync(process.env.CAPTURE_CROSS_QUOTE_SHOT, Buffer.from(shot.data, 'base64'));
    }

    // 4. Counterexample: live deletion of the quoted external message flips its quote to unavailable
    api.push('message.deleted', { id: siblingTarget.id, channelId: 'general', threadId: siblingRoot.id });
    await until('live deleted quote flips to missing', () => page.eval(
      `Boolean(document.querySelector('${row(liveWsReply.id)} [data-reply-quote-missing]'))`,
    ), 10000);

    // 5. Clicking the cross-scope quote jumps out to the main-channel target (auto-loading older page) and highlights it
    await page.clickElement(`${row(crossScopeReply.id)} [data-reply-target-id="${olderMainTarget.id}"]`);
    await until('jumped and highlighted older main-channel message', () => page.eval(`(() => {
      const el = document.querySelector('[data-message-id="${olderMainTarget.id}"]');
      return Boolean(el && el.hasAttribute('data-message-highlighted'));
    })()`), 20000);
  }, 60000);

  it('repositions a settled steered placeholder reply below the injected follow-up message on live message.updated and flips eyes to check without duplicates', async () => {
    const page = browser.page;
    const baseTime = new Date(2026, 11, 27, 14, 49, 56).getTime();
    const steerRoot = {
      ...message('general', 400, '话题排队与热注入验证根消息'),
      createdAt: baseTime - 60_000,
      replyCount: 4,
    };
    const hostHuman = {
      ...message('general', 401, '@Agent 可以上线了'),
      threadId: steerRoot.id,
      senderRole: 'human' as const,
      senderId: api.viewerId,
      createdAt: baseTime,
    };
    const hostPlaceholder = {
      ...message('general', 402, ''),
      threadId: steerRoot.id,
      createdAt: baseTime + 200,
      card: {
        title: 'Agent',
        status: 'running' as const,
        startedAt: baseTime + 200,
        progress: {
          toolCount: 2,
          steps: [
            { id: 's1', kind: 'shell' as const, label: 'Run build & checks', status: 'done' as const },
            { id: 'coordinator:steer', kind: 'phase' as const, label: '已实时注入来自 Reader 的补充消息', status: 'running' as const },
          ],
          narrative: [
            { id: 'coordinator:steer', kind: 'phase' as const, text: '已实时注入来自 Reader 的补充消息', status: 'running' as const },
          ],
          updatedAt: baseTime + 44_000,
        },
      },
    };
    const injectedQuestion = {
      ...message('general', 403, '这里提到的问题修复一下'),
      threadId: steerRoot.id,
      senderRole: 'human' as const,
      senderId: api.viewerId,
      createdAt: baseTime + 38_000,
    };
    const injectedMention = {
      ...message('general', 404, '@Agent'),
      threadId: steerRoot.id,
      senderRole: 'human' as const,
      senderId: api.viewerId,
      createdAt: baseTime + 44_000,
      reactions: [{ emoji: '👀', count: 1, userIds: ['agent'] }],
    };

    api.data.set('general', [steerRoot, hostHuman, hostPlaceholder, injectedQuestion, injectedMention]);

    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 2, mobile: true,
    });
    await page.send('Page.navigate', { url: browser.url + 'channel/general' });
    const summary = `[data-message-id="${steerRoot.id}"] [data-thread-summary]`;
    await until('steer thread summary', () => page.eval(`Boolean(document.querySelector('${summary}'))`), 30000);
    await page.clickElement(summary);

    await until('initial order has running placeholder above injected mention with eyes reaction', () => page.eval(`(() => {
      const ids = Array.from(document.querySelectorAll('[data-thread-rows] [data-message-id]')).map((el) => el.getAttribute('data-message-id'));
      const mentionText = document.querySelector('${row(injectedMention.id)}')?.textContent ?? '';
      return (
        ids.indexOf('${hostPlaceholder.id}') >= 0 &&
        ids.indexOf('${hostPlaceholder.id}') < ids.indexOf('${injectedMention.id}') &&
        mentionText.includes('👀') &&
        !mentionText.includes('✅')
      );
    })()`), 15000);

    // Server settles hostPlaceholder with repositioned createdAt > injectedMention.createdAt + flips reaction 👀 -> ✅
    const finishedAt = baseTime + 90_000;
    const settledHost = {
      ...hostPlaceholder,
      content: '已完成上线发布，并已一并核对并处理你注入的「这里提到的问题修复一下」。',
      createdAt: finishedAt,
      updatedAt: finishedAt,
      justCompleted: true,
      card: {
        title: 'Agent',
        status: 'completed' as const,
        startedAt: baseTime + 200,
        finishedAt,
        summary: 'Agent turn completed (gateway)',
      },
    };
    api.data.set('general', [steerRoot, hostHuman, injectedQuestion, { ...injectedMention, reactions: [{ emoji: '✅', count: 1, userIds: ['agent'] }] }, settledHost]);
    api.push('message.updated', settledHost);
    api.push('reaction.updated', {
      messageId: injectedMention.id,
      reactions: [{ emoji: '✅', count: 1, userIds: ['agent'] }],
    });

    await until('settled host reply re-sorted below injected mention with ✅ and zero duplicates', () => page.eval(`(() => {
      const ids = Array.from(document.querySelectorAll('[data-thread-rows] [data-message-id]')).map((el) => el.getAttribute('data-message-id'));
      const hostCount = ids.filter((id) => id === '${hostPlaceholder.id}').length;
      const mentionText = document.querySelector('${row(injectedMention.id)}')?.textContent ?? '';
      const hostText = document.querySelector('${row(hostPlaceholder.id)}')?.textContent ?? '';
      return (
        hostCount === 1 &&
        ids.indexOf('${injectedMention.id}') >= 0 &&
        ids.indexOf('${hostPlaceholder.id}') > ids.indexOf('${injectedMention.id}') &&
        mentionText.includes('✅') &&
        !mentionText.includes('👀') &&
        hostText.includes('已完成上线发布')
      );
    })()`), 15000);

    // Check zero horizontal overflow on 390px mobile viewport
    const overflow = await page.eval<boolean>(`document.documentElement.scrollWidth > window.innerWidth + 1`);
    assert.equal(overflow, false, 'Expected zero horizontal overflow on 390px mobile thread view');

    if (process.env.CAPTURE_STEER_REORDER_SHOT) {
      const shot = await page.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
      writeFileSync(process.env.CAPTURE_STEER_REORDER_SHOT, Buffer.from(shot.data, 'base64'));
    }
  }, 60000);
});

type DOMRectJSON = Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom' | 'width' | 'height'>;
