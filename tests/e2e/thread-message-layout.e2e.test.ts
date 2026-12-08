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
      avatar: DOMRectJSON; time: DOMRectJSON; body: DOMRectJSON;
    }>(`(() => {
      const row = document.querySelector(${JSON.stringify(row(id))});
      const bounds = selector => row.querySelector(selector)?.getBoundingClientRect().toJSON();
      return {
        avatar: bounds('[data-avatar-shape]'),
        time: bounds('time'),
        body: bounds('[data-message-payload]'),
      };
    })()`);
    const { avatar, time, body } = geometry;
    assert.ok(avatar?.width && time?.width && body?.width, `Expected avatar, timestamp and message body on ${id}`);
    const center = avatar.top + avatar.height / 2;
    assert.ok(center >= time.top && center <= time.bottom, `${id}: avatar belongs on the sender line`);
    assert.ok(body.top >= avatar.bottom - 1, `${id}: message body belongs below the avatar`);
    assert.ok(outgoing ? avatar.left >= time.right : avatar.right <= time.left,
      `${id}: avatar belongs on the sender's side of the timestamp`);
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
});

type DOMRectJSON = Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom' | 'width' | 'height'>;
