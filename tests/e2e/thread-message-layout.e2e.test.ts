import assert from 'node:assert/strict';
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
    await page.send('Page.navigate', { url: browser.url + '#channel=general' });
    const summary = `[data-message-id="${root.id}"] [data-thread-summary]`;
    await until('thread summary', () => page.eval(`Boolean(document.querySelector('${summary}'))`), 30000);
    await page.clickElement(summary);
    await until('agent status', () => page.eval(
      `document.querySelector('${row(agent.id)}')?.textContent.includes('思考中')`,
    ));

    await checkByline(agent.id, false);
    await checkByline(first.id, true);
    assert.equal(await page.eval(`document.querySelector('${row(second.id)} [data-avatar-shape]') === null`), true);
    assert.ok(await page.eval(`document.querySelector('${row(second.id)} [data-message-payload]')?.textContent.includes('${second.content}')`));

    await page.clickElement(`${row(agent.id)} [data-reply-target-id="${first.id}"]`);
    await until('highlighted quoted message', () => page.eval(
      `document.querySelector('${row(first.id)}')?.hasAttribute('data-message-highlighted')`,
    ));
    await page.clickElement('[data-topic-context]');
    await checkByline(root.id, false);
  }, 60000);
});

type DOMRectJSON = Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom' | 'width' | 'height'>;
