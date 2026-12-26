import assert from 'node:assert/strict';
import { afterAll, beforeAll, beforeEach, describe, it } from 'bun:test';
import { channelApi, message, openBrowser, until } from './channel-history-fixture';

describe('Web channel history', () => {
  const api = channelApi();
  let browser: Awaited<ReturnType<typeof openBrowser>>;
  beforeAll(async () => { browser = await openBrowser(api.origin); }, 30000);
  afterAll(async () => { api.close(); await browser?.close(); });
  beforeEach(async () => {
    await browser.page.send('Page.navigate', { url: 'about:blank' });
    await until('fresh document', () => browser.page.eval('location.href === "about:blank"'));
    api.reset();
    api.seed('general', 65);
    api.seed('design', 1);
  });

  const present = (selector: string) => browser.page.eval<boolean>(
    'Boolean(document.querySelector(' + JSON.stringify(selector) + '))',
  );
  const row = (id: string) => '[data-message-id="' + id + '"]';
  const switchTo = (channel: string) => browser.page.clickElement('[data-channel-id="' + channel + '"] button');
  const start = async () => {
    await browser.page.send('Page.navigate', { url: browser.url + 'channel/general' });
    await until('history request and live connection', () => api.requests.length && api.connected, 30000);
  };
  const settle = () => browser.page.eval('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))');
  // Tall non-last messages fold to 320px by default; expand before scrolling into their body.
  const expandLongReply = async (id: string) => {
    await until(`long reply ${id} available`, () => present(row(id)));
    await until(`long reply ${id} expanded`, async () => {
      const state = await browser.page.eval<'collapsed' | 'expanded' | 'pending'>(`(() => {
        const item = document.querySelector(${JSON.stringify(row(id))});
        if (!item) return 'pending';
        const toggle = item.querySelector('[data-testid="message-body-collapse-toggle"]');
        if (toggle?.getAttribute('aria-expanded') === 'false') {
          toggle.click();
          return 'collapsed';
        }
        const text = item.querySelector('[data-message-body-collapsible]') || item;
        return text.getBoundingClientRect().height > 500 ? 'expanded' : 'pending';
      })()`);
      return state === 'expanded';
    });
    await settle();
  };
  const anchor = () => browser.page.eval<{ id: string; y: number } | null>(`(() => {
    const view = document.querySelector('[data-message-scroller]');
    if (!view) return null;
    const top = view.getBoundingClientRect().top;
    const item = Array.from(view.querySelectorAll('[data-message-id]')).find(row => row.getBoundingClientRect().bottom > top);
    return item && { id: item.dataset.messageId, y: item.getBoundingClientRect().top - top };
  })()`);

  it('returns to a cached channel without fetching, restores reading position and counts live arrivals', async () => {
    api.data.get('general')![59].content = Array.from({length: 80}, (_, i) => 'Long reply line ' + i).join('\n\n');
    await start();
    await until('latest row', () => present(row('general-65')));
    await expandLongReply('general-60');
    await browser.page.eval(`(() => {
      const el = document.querySelector('[data-message-scroller]');
      el.dispatchEvent(new WheelEvent('wheel', {deltaY: -500, bubbles: true}));
      const tall = document.querySelector('[data-message-id=general-60]');
      el.scrollTop += tall.getBoundingClientRect().top - el.getBoundingClientRect().top + 213;
    })()`);
    await until('detached from the bottom', () => present('[data-message-scroller][data-jump-visible]'));
    await settle();
    const position = await anchor();
    assert.ok(position);
    assert.equal(position.id, 'general-60');
    assert.ok(position.y < -200, 'reading in the middle of the long reply');
    const requestsBeforeSwitch = api.requests.filter(r => r.channel === 'general').length;
    await switchTo('design');
    await until('other channel', () => present(row('design-1')));
    for (const seq of [66, 67, 68]) {
      const item = message('general', seq);
      api.data.get('general')!.push(item);
      api.push('message.created', item);
    }
    await switchTo('general');
    await until('selected general', () => browser.page.eval('location.pathname === "/channel/general"'));
    await settle();
    assert.equal(api.requests.filter(r => r.channel === 'general').length, requestsBeforeSwitch, 'fresh A→B→A should make zero extra history requests');
    const atSavedPosition = async () => {
      const current = await anchor();
      return current?.id === position.id && Math.abs(current.y - position.y) <= 2;
    };
    await until('same message and offset', atSavedPosition);
    await until('three new messages without scrolling', () => browser.page.eval(
      'document.querySelector("[data-jump-to-latest]")?.textContent.includes("3 new messages")',
    ));
    const earlier = message('general', 59, Array.from({length: 200}, (_, i) => 'Earlier row line ' + i).join('\n\n'));
    api.push('message.updated', { ...earlier, updatedAt: Date.now() });
    await until('earlier reply expanded', () => browser.page.eval(
      'document.querySelector("[data-message-id=general-59]")?.textContent.includes("Earlier row line 199")',
    ));
    await settle();
    await until('reading position after a preceding edit', atSavedPosition);
    api.push('message.deleted', { channelId: 'general', id: earlier.id });
    await until('earlier reply removed', async () => !(await present(row(earlier.id))));
    await settle();
    await until('reading position after a preceding deletion', atSavedPosition);
    await browser.page.clickElement('[data-jump-to-latest]');
    await until('new messages reachable', () => present(row('general-68')));
  }, 45000);

  it('lets momentum continue through a live arrival while reading a long reply on touch', async () => {
    api.data.get('general')![59].content = Array.from({ length: 140 }, (_, i) => 'Paragraph ' + i).join('\n\n');
    await start();
    await expandLongReply('general-60');
    await browser.page.eval(`(() => {
      const el = document.querySelector('[data-message-scroller]');
      const tall = document.querySelector('[data-message-id=general-60]');
      const touch = y => new Touch({ identifier: 1, target: el, clientY: y });
      el.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [touch(200)] }));
      el.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, touches: [touch(320)] }));
      el.scrollTop += tall.getBoundingClientRect().top - el.getBoundingClientRect().top + 1200;
      el.dispatchEvent(new TouchEvent('touchend', { bubbles: true }));
    })()`);
    await until('reading earlier paragraphs', () => present('[data-message-scroller][data-jump-visible]'));
    await settle();
    const before = await anchor();
    assert.equal(before?.id, 'general-60');
    api.push('message.created', message('general', 66));
    await until('arrival during the gesture', () => browser.page.eval(
      'document.querySelector("[data-jump-to-latest]")?.textContent.includes("1 new message")',
    ));
    await settle();
    // During momentum the browser changes scrollTop with no additional touchmove events.
    const top = () => browser.page.eval<number>('document.querySelector("[data-message-scroller]").scrollTop');
    const coastFrom = await top();
    await browser.page.eval('document.querySelector("[data-message-scroller]").scrollBy(0, -180)');
    await settle();
    assert.ok(await top() < coastFrom - 175, 'live reply pinned the viewport against the remaining touch scroll');
  }, 45000);

  it('keeps a wide table scrolled horizontally across live message updates', async () => {
    api.seed('general', 1);
    const original = api.data.get('general')![0];
    original.content = ['| Result | Details |', '| --- | --- |', '| Passed | ' + 'long result '.repeat(45) + '|'].join('\n');
    original.card = { title: 'Work', status: 'completed' };
    const table = `document.querySelector(${JSON.stringify(row(original.id) + ' table')})`;
    await start();
    await until('table wide enough to scroll', () => browser.page.eval(
      `${table} && ${table}.scrollWidth - ${table}.clientWidth >= 180`,
    ));
    await browser.page.eval(`${table}.scrollLeft = 180`);
    const offset = () => browser.page.eval<number>(`${table}.scrollLeft`);
    assert.equal(await offset(), 180);

    const arrival = message('general', 2);
    api.push('message.created', arrival);
    await until('new message rendered', () => present(row(arrival.id)));
    assert.equal(await offset(), 180, 'a different message arrived');

    const addition = 'More detail after the table.';
    api.push('message.updated', { ...original, content: original.content + '\n\n' + addition, updatedAt: Date.now() });
    await until('new text below the same table', () => browser.page.eval(
      `document.querySelector(${JSON.stringify(row(original.id))})?.textContent.includes(${JSON.stringify(addition)})`,
    ));
    assert.equal(await offset(), 180, 'the same message gained a paragraph');
  }, 45000);

  it('retains older pages and the exhausted pagination cursor when returning to a channel', async () => {
    await start();
    const olderButton = '[data-history-space] button';
    await until('first page loaded', () => present(olderButton));
    await browser.page.eval(`document.querySelector('${olderButton}').click()`);
    await until('oldest page reached', async () =>
      api.requests.some(r => r.before !== null) && !(await present(olderButton)));
    const count = api.requests.filter(r => r.channel === 'general').length;
    await switchTo('design');
    await until('design message', () => present(row('design-1')));
    await switchTo('general');
    await until('cached tail', () => present(row('general-65')));
    await browser.page.eval(`(() => {
      const view = document.querySelector('[data-message-scroller]');
      view.dispatchEvent(new WheelEvent('wheel', { deltaY: -500, bubbles: true }));
      view.scrollTop = 0;
    })()`);
    await until('oldest retained message', () => present(row('general-1')));
    assert.equal(await present(olderButton), false);
    assert.equal(api.requests.filter(r => r.channel === 'general').length, count);
  }, 45000);

  it('distinguishes loading, retryable failure, and a confirmed empty channel', async () => {
    api.seed('general', 0);
    const respond = api.delay('general');
    await start();
    try {
      assert.ok(await present('[data-history-loading]'), 'first request must display loading');
      assert.equal(await browser.page.eval('document.querySelector("[data-message-scroller]").innerText.includes("Botmux Agent")'), false);
    } finally { respond(503); }
    await until('error state', () => present('[data-history-error] button'));
    api.resume('general');
    await browser.page.clickElement('[data-history-error] button');
    await until('confirmed empty state', () => browser.page.eval(
      'document.querySelector("[data-message-scroller]")?.innerText.includes("#general")',
    ));
    const requestsAfterRetry = api.requests.filter(r => r.channel === 'general').length;
    await switchTo('design');
    await until('design messages', () => present(row('design-1')));
    await switchTo('general');
    await settle();
    assert.equal(api.requests.filter(r => r.channel === 'general').length, requestsAfterRetry, 'a confirmed empty page is cacheable');
  }, 45000);

  it('spins the sidebar indicator only in the working channel and respects reduced motion', async () => {
    await start();
    await until('sidebar channels', () => present('[data-channel-id="design"] button'));
    const indicator = '[data-channel-id="design"] [data-working-indicator]';
    const task = message('design', 2);
    const motion = (value: string) => browser.page.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value }],
    });
    const animation = () => browser.page.eval<string>(
      `getComputedStyle(document.querySelector('${indicator} svg')).animationName`,
    );
    await motion('no-preference');
    try {
      api.push('message.created', { ...task, card: { title: 'Work', status: 'running' } });
      await until('working channel indicator', () => present(indicator + ' svg'));
      assert.match(await animation(), /spin/i);
      assert.equal(await present('[data-channel-id="general"] [data-working-indicator]'), false);

      await motion('reduce');
      await until('static working icon with reduced motion', async () => (await animation()) === 'none');

      api.push('message.updated', { ...task, card: { title: 'Work', status: 'completed' } });
      await until('completed channel clears its indicator', async () => !(await present(indicator)));
    } finally {
      await browser.page.send('Emulation.setEmulatedMedia', { features: [] });
    }
  }, 45000);

  it('keeps a live completion and deletion ahead of an older history response', async () => {
    const stored = api.data.get('general')!;
    stored[64].card = { title: 'Work', status: 'running' };
    const respond = api.delay('general');
    try {
      await start();
      api.push('message.updated', {
        ...stored[64], content: 'Finished during history fetch', updatedAt: Date.now(),
        card: { title: 'Work', status: 'completed', finishedAt: Date.now() },
      });
      api.push('message.deleted', { channelId: 'general', id: stored[63].id });
      // The last event is visible immediately, so the earlier socket events have
      // reached the application before HTTP is released.
      api.push('message.created', message('general', 66, 'After completion'));
      await until('live row before history response', () => present(row('general-66')));
    } finally { respond(); }
    await until('historical rows', () => present(row('general-63')));
    assert.equal(await browser.page.eval('document.querySelector("[data-message-id=general-65]")?.innerText.includes("Finished during history fetch")'), true);
    assert.equal(await present(row('general-64')), false, 'slow history must not resurrect a deleted row');
  }, 45000);

  it('reconnects across more than a page and reconciles older edits and deletions, even after retry', async () => {
    await start();
    await until('first page', () => present(row('general-65')));
    const initialConnections = api.connections;
    const failRefresh = api.delay('general');
    api.disconnect();
    const records = api.data.get('general')!;
    records.find(r => r.id === 'general-18')!.content = 'Edited while disconnected';
    records.splice(records.findIndex(r => r.id === 'general-19'), 1);
    for (let sequence = 66; sequence <= 145; sequence++) records.push(message('general', sequence));
    try {
      await until('reconnected history request', () => api.connections > initialConnections && api.requests.length > 1);
      assert.ok(await present(row('general-65')), 'cached history remains during revalidation');
    } finally { failRefresh(503); }
    await until('cached refresh failed', () => present('[data-history-error] button'));
    assert.ok(await present(row('general-65')), 'cached history remains after a failed refresh');
    api.resume('general');
    await browser.page.clickElement('[data-history-error] button');
    await until('repaired tail', () => present(row('general-145')));
    // Walk through the actual virtualized list. This also detects a stale page
    // appended after a newer one which can otherwise hide behind virtualization.
    const seen = await browser.page.eval<Record<string, string>>(`(async () => {
      const viewport = document.querySelector('[data-message-scroller]');
      const found = {};
      viewport.dispatchEvent(new WheelEvent('wheel', {deltaY:-1,bubbles:true}));
      let offset = 0;
      do {
        viewport.scrollTop = offset;
        await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
        let previous = 0;
        for (const node of viewport.querySelectorAll('[data-message-id]')) {
          const seq = Number(node.dataset.messageId.split('-')[1]);
          if (seq <= previous) throw new Error('Duplicate or out-of-order row ' + node.dataset.messageId);
          previous = seq;
          found[node.dataset.messageId] = node.innerText;
        }
        offset += Math.max(1, Math.floor(viewport.clientHeight / 2));
      } while (offset <= viewport.scrollHeight + viewport.clientHeight);
      return found;
    })()`);
    assert.match(seen['general-18'] || '', /Edited while disconnected/);
    assert.equal(seen['general-19'], undefined, 'remove the deleted row from the older cached range');
    for (let i = 20; i <= 145; i++) assert.ok(seen['general-' + i], 'missing repaired row ' + i);
  }, 45000);

  it('acknowledges only visible unread messages, including after a channel switch', async () => {
    api.unread.set('general', 65);
    await start();
    await until('visible message acknowledgement', () => api.reads.some(r => r.resource === 'read-visible' && r.ids.includes('general-65')));
    const ids = new Set(api.reads.flatMap(r => r.ids));
    assert.equal(ids.has('general-1'), false, 'an unloaded message cannot be read');
    assert.equal(ids.has('general-17'), false, 'a row above the viewport cannot be read');
    assert.ok(ids.has('general-65'), 'settling at the bottom acknowledges the last visible row');
    await switchTo('design');
    await until('other channel visible', () => present(row('design-1')));
    const remote = message('general', 66);
    api.data.get('general')!.push(remote);
    api.push('message.created', remote);
    api.push('message.created', message('design', 2));
    await until('events processed', () => present(row('design-2')));
    assert.equal(api.reads.some(r => r.ids.includes(remote.id)), false, 'an incoming background event cannot clear unread');
    assert.equal(api.reads.some(r => r.resource === 'read'), false, 'no implicit mark-all request');
    await switchTo('general');
    await until('new row acknowledged once seen', () => api.reads.some(r => r.ids.includes(remote.id)));
  }, 45000);
});
