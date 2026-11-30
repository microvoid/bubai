import assert from 'node:assert/strict';
import { afterAll, beforeAll, beforeEach, describe, it } from 'bun:test';
import type { ActivityItem } from '../../apps/web/src/features/activity/ActivityPanel';
import type { ChatMessage } from '../../apps/web/src/features/messages/types';
import { channelApi, message, openBrowser, until } from './channel-history-fixture';

function activityItem(row: ChatMessage, kind: ActivityItem['kind']): ActivityItem {
  return {
    id: kind + ':' + (row.threadId ?? row.id), kind, channelKind: 'channel',
    channelId: row.channelId, channelName: row.channelId, messageId: row.id, threadId: row.threadId,
    excerpt: row.content, senderName: 'Agent', createdAt: row.createdAt, unreadCount: 1, message: row,
  };
}

describe('Activity unread badge', () => {
  const api = channelApi();
  let browser: Awaited<ReturnType<typeof openBrowser>>;
  const nav = '[data-activity-nav]';
  const panel = '[data-activity-panel]';
  const ordinary = '[data-channel-id="ordinary"] .buzz-count-badge';
  const textOf = (selector: string) => browser.page.eval<string | null>(
    'document.querySelector(' + JSON.stringify(selector) + ')?.textContent.trim() ?? null',
  );
  const badge = () => textOf(nav + ' .buzz-count-badge');

  beforeAll(async () => { browser = await openBrowser(api.origin); }, 30000);
  afterAll(async () => { api.close(); await browser?.close(); });
  beforeEach(async () => {
    await browser.page.send('Page.navigate', { url: 'about:blank' });
    await until('fresh document', () => browser.page.eval('location.href === "about:blank"'));
    api.reset();
    api.seed('general', 1);
    api.seed('ordinary', 1);
    api.unread.set('ordinary', 1);
  });
  const start = async () => {
    await browser.page.send('Page.navigate', { url: browser.url + '#channel=general' });
    await until('initial channel list', () => browser.page.eval(`Boolean(document.querySelector('[data-channel-id="ordinary"]'))`), 45000);
    assert.equal(await textOf(ordinary), '1', 'the ordinary channel starts unread');
  };

  it('keeps a regular channel unread without adding a badge to an empty Activity inbox', async () => {
    await start();
    assert.equal(await badge(), null, 'A regular unread channel message is not an Activity item');
    await browser.page.clickElement(nav);
    await until('empty Activity inbox', () => textOf(panel + ' .buzz-empty-state-title'));
    assert.equal(await badge(), null);
    assert.equal(await textOf(ordinary), '1', 'Opening Activity preserves the unread channel message');
  });

  it('updates for an edited mention while Activity stays closed and the channel unread count stays at one', async () => {
    await start();
    await until('live connection', () => api.connected);
    const original = api.data.get('ordinary')![0];
    const edited = { ...original, content: '@Reader please check', updatedAt: Date.now() };
    api.data.set('ordinary', [edited]);
    api.activity.push(activityItem(edited, 'mention'));
    api.push('message.updated', edited);
    await until('edited message appears in the Activity count', async () => (await badge()) === '1');
    const restored = { ...original, updatedAt: edited.updatedAt + 1 };
    api.activity.length = 0;
    api.data.set('ordinary', [restored]);
    api.push('message.updated', restored);
    await until('removing the mention clears the Activity badge', async () => (await badge()) === null);
    assert.equal(await textOf(panel), null);
    assert.equal(await textOf(ordinary), '1');
  });

  it('uses the server total before opening Activity, across filters, and after reading an item', async () => {
    const mention = message('mentions', 1, '@Reader please check');
    api.data.set('mentions', [mention]);
    api.unread.set('mentions', 1);
    api.activity.push(activityItem(mention, 'mention'));
    // The real endpoint returns at most 50 items, even when its totalUnread is larger.
    api.seed('threads', 50);
    const roots = [...api.data.get('threads')!];
    for (const [i, root] of roots.entries()) {
      const reply = { ...message('threads', 51 + i), threadId: root.id };
      api.data.get('threads')!.push(reply);
      api.activity.push(activityItem(reply, 'thread'));
    }
    await start();
    await until('51 unread activities before the panel has ever been opened', async () => (await badge()) === '51');
    assert.equal(await textOf(panel), null);
    await browser.page.clickElement(nav);
    const countRows = () => browser.page.eval<number>(`document.querySelectorAll('${panel} [data-activity-item]').length`);
    await until('one page of 50 activities', async () => (await countRows()) === 50);
    await browser.page.eval(`Array.from(document.querySelectorAll('${panel} button'))
      .find(button => /^@?Mentions\\b/.test(button.textContent.trim())).click()`);
    await until('one matching mention', async () => (await countRows()) === 1);
    assert.equal(await badge(), '51', 'Activity filter selection leaves the global count intact');
    await browser.page.clickElement('[data-activity-message-id="' + mention.id + '"]');
    await until('mention read receipt', () => api.reads.some(read => read.ids.includes(mention.id)));
    await until('server total after reading the mention', async () => (await badge()) === '50');
    assert.equal(await textOf(ordinary), '1');
  });
});
