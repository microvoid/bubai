import assert from 'node:assert/strict';
import { afterAll, beforeAll, beforeEach, describe, it } from 'bun:test';
import type { CdpSession } from './browser-cdp';
import { channelApi, message, openBrowser, until } from './channel-history-fixture';

const row = (id: string) => '[data-message-id="' + id + '"]';
const has = (page: CdpSession, selector: string) => page.eval<boolean>(
  'Boolean(document.querySelector(' + JSON.stringify(selector) + '))');
const textAt = (page: CdpSession, selector: string) => page.eval<string>(
  'document.querySelector(' + JSON.stringify(selector) + ')?.textContent || ""');
const anchor = (page: CdpSession) => page.eval<{ id: string; y: number } | undefined>(`(() => {
  const view = document.querySelector('[data-message-scroller]');
  if (!view) return;
  const top = view.getBoundingClientRect().top;
  const first = Array.from(view.querySelectorAll('[data-message-id]')).find(el => el.getBoundingClientRect().bottom > top);
  if (first) return { id: first.dataset.messageId, y: first.getBoundingClientRect().top - top };
})()`);
const navigate = (page: CdpSession, url: string) => page.send('Page.navigate', { url });

async function reload(page: CdpSession) {
  await page.eval('window.beforeHistoryReload = true');
  await page.send('Page.reload');
  await until('new document after reload', () => page.eval('window.beforeHistoryReload !== true'));
}

describe('Persistent web channel history', () => {
  const api = channelApi(true);
  let browser: Awaited<ReturnType<typeof openBrowser>>;
  beforeAll(async () => { browser = await openBrowser(api.origin); }, 30000);
  afterAll(async () => { api.close(); await browser?.close(); });
  beforeEach(async () => {
    await navigate(browser.page, 'about:blank');
    await until('blank document', () => browser.page.eval('location.href === "about:blank"'));
    api.reset();
    api.seed('general', 4);
    api.seed('design', 65);
  });

  const open = async (channel: string) => {
    await navigate(browser.page, browser.url + '#channel=' + channel);
    await until('online history in ' + channel, () => has(browser.page, row(api.data.get(channel)!.at(-1)!.id)), 30000);
    await until('connected socket', () => api.connected);
  };

  it('reopens the same Chrome profile at the saved line before bootstrap and history, then repairs the offline interval', async () => {
    const records = api.data.get('design')!;
    records[59].content = Array.from({ length: 80 }, (_, i) => 'Long reply line ' + i).join('\n\n');
    await open('design');
    await browser.page.eval(`(() => {
      const view = document.querySelector('[data-message-scroller]');
      view.dispatchEvent(new WheelEvent('wheel', {deltaY: -500, bubbles: true}));
      view.scrollTop += document.querySelector('[data-message-id=design-60]').getBoundingClientRect().top - view.getBoundingClientRect().top + 213;
    })()`);
    await until('reading inside the long reply', async () => {
      const p = await anchor(browser.page);
      return p?.id === 'design-60' && p.y < -190;
    });
    await Bun.sleep(1000); // Let normal scroll-idle writes finish while the page is still open.
    const saved = (await anchor(browser.page))!;
    await browser.reopen();
    records[62].content = 'Edited while the browser was closed';
    records.splice(63, 1);
    for (let i = 66; i <= 145; i++) records.push(message('design', i));
    api.unread.set('design', 80);
    api.reads.length = api.requests.length = 0;
    const bootstrap = api.delay('/api/bootstrap');
    const history = api.delay('design');
    try {
      await navigate(browser.page, browser.url); // No hash. The last visited channel was not the default.
      await until('saved text with both network responses blocked', () => has(browser.page, row('design-60')), 10000)
        .catch(async error => {
          const state = await browser.page.eval(`(async () => ({url:location.href, text:document.body.innerText.slice(-600),
            databases:await indexedDB.databases(), hints:Object.keys(localStorage).filter(k=>k.includes('lastChannel')).map(k=>[k,localStorage.getItem(k)])}))()`);
          throw new Error(error.message + ' ' + JSON.stringify({state, startup:api.startupRequests, requests:api.requests}), {cause:error});
        });
      const sameLine = async () => {
        const p = await anchor(browser.page);
        return p?.id === saved.id && Math.abs(p.y - saved.y) <= 8;
      };
      await until('saved line within eight pixels', sameLine);
      assert.ok(api.startupRequests.includes('design'), 'the server authorized the cached channel');
      await until('background history revalidation', () => api.requests.some(r => r.channel === 'design'));
      assert.equal(api.reads.length, 0, 'disk restoration alone cannot acknowledge messages');
      history(); bootstrap();
      await until('next 80 messages counted below the saved line', async () =>
        (await textAt(browser.page, '[data-jump-to-latest]')).includes('80 new messages'));
      assert.ok(await sameLine(), 'the background refresh preserved the reading line');
      assert.ok(!api.reads.some(read => read.ids.includes('design-145')), 'off-screen arrivals remain unread');
      const contents = await browser.page.eval<Record<string, string>>(`(async () => {
        const view = document.querySelector('[data-message-scroller]');
        const seen = {};
        view.dispatchEvent(new WheelEvent('wheel', {deltaY:-1, bubbles:true}));
        for (let offset = 0; offset <= view.scrollHeight + view.clientHeight; offset += view.clientHeight / 2) {
          view.scrollTop = offset;
          await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
          for (const el of view.querySelectorAll('[data-message-id]')) seen[el.dataset.messageId] = el.textContent;
        }
        return seen;
      })()`);
      assert.match(contents['design-63'] || '', /Edited while the browser was closed/);
      assert.equal(contents['design-64'], undefined);
      for (let n = 66; n <= 145; n++) assert.ok(contents['design-' + n], 'repaired row ' + n);
    } finally { history(); bootstrap(); }
  }, 60000);

  it('restores on reload, keeps cached text on a failed refresh, and gives a channel/message link precedence', async () => {
    await open('general');
    await Bun.sleep(600);
    const hold = api.delay('general');
    try {
      await reload(browser.page);
      await until('cached history during reload', () => has(browser.page, row('general-4')));
      hold(503);
      await until('refresh retry', () => has(browser.page, '[data-history-error] button'));
      assert.ok(await has(browser.page, row('general-4')), 'a failed refresh keeps the restored page');
      api.resume('general');
      await browser.page.clickElement('[data-history-error] button');
      await until('successful retry', async () => !(await has(browser.page, '[data-history-error]')));
    } finally { hold(503); api.resume('general'); }
    await navigate(browser.page, 'about:blank');
    await navigate(browser.page, browser.url + '#channel=design&message=design-3');
    await until('explicit message target in the other channel', () => has(browser.page, row('design-3') + '[data-message-highlighted]'));
  }, 45000);

  for (const change of ['account', 'workspace', 'revoked channel'] as const) {
    it('withholds previous text across a change of ' + change, async () => {
      const secret = 'Private text in the original scope';
      api.data.get('design')![64].content = secret;
      await open('design');
      await Bun.sleep(600);
      await navigate(browser.page, 'about:blank');
      if (change === 'account') api.identity('second-reader', api.orgId);
      if (change === 'workspace') api.identity(api.viewerId, 'second-workspace');
      if (change === 'revoked channel') api.denied.add('design');
      api.data.get('design')![64].content = 'Text from the newly authorized session';
      // Record transient disclosures, including frames that disappear before a polling assertion.
      const { identifier } = await browser.page.send('Page.addScriptToEvaluateOnNewDocument', { source: `
        window.seenPreviousBody = false;
        new MutationObserver(() => {
          if (document.querySelector('[data-message-scroller]')?.textContent.includes(${JSON.stringify(secret)})) window.seenPreviousBody = true;
        }).observe(document, { childList: true, subtree: true, characterData: true });
      ` });
      const startup = api.delay('/api/startup');
      const bootstrap = api.delay('/api/bootstrap');
      const history = api.delay('design');
      try {
        api.startupRequests.length = 0;
        await navigate(browser.page, browser.url + '#channel=design');
        await until('pending authorization', () => api.startupRequests.includes('design'));
        assert.equal(await browser.page.eval('window.seenPreviousBody'), false);
        startup(); bootstrap();
        if (change === 'revoked channel') {
          await until('authorized fallback', () => has(browser.page, row('general-4')));
          // Regaining access must fetch fresh history after revocation purged this entry.
          api.denied.delete('design');
          await navigate(browser.page, 'about:blank');
          await navigate(browser.page, browser.url + '#channel=design');
        }
        await until('new history request', () => has(browser.page, '[data-history-loading]'));
        assert.equal(await browser.page.eval('window.seenPreviousBody'), false);
        history();
        await until('new session body', async () => (await textAt(browser.page, row('design-65'))).includes('newly authorized session'));
        assert.equal(await browser.page.eval('window.seenPreviousBody'), false);
      } finally {
        startup(); bootstrap(); history();
        await browser.page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
      }
    }, 45000);
  }

  it('keeps network history usable when the browser refuses cache writes', async () => {
    const { identifier } = await browser.page.send('Page.addScriptToEvaluateOnNewDocument', { source: `
      window.failedCacheWrites = 0;
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args) {
        if (this.transaction.db.name === 'bubai-channel-history') {
          window.failedCacheWrites++;
          throw new DOMException('Quota exceeded', 'QuotaExceededError');
        }
        return put.apply(this, args);
      };
    ` });
    try {
      await open('design');
      await until('a simulated quota failure', () => browser.page.eval('window.failedCacheWrites > 0'));
      api.push('message.created', message('design', 66));
      await until('live update after quota failure', () => has(browser.page, row('design-66')));
      await reload(browser.page);
      await until('online history after reloading with a full disk', () => has(browser.page, row('design-65')));
    } finally { await browser.page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }); }
  }, 45000);

  it('merges writes from two real tabs without undoing a completion or resurrecting a deletion', async () => {
    const records = api.data.get('general')!;
    records[3].card = { title: 'Work', status: 'running' };
    await open('general');
    const first = [...api.sockets][0]!;
    const second = await browser.newTab();
    try {
      await navigate(second.tab, browser.url + '#channel=general');
      await until('both tabs have the old history', () => has(second.tab, row('general-4')));
      await until('second socket', () => api.sockets.size === 2);
      const secondSocket = [...api.sockets].find(socket => socket !== first)!;
      const updated = { ...records[3], updatedAt: Date.now(), content: 'Finished in the first tab',
        card: { title: 'Work', status: 'completed', finishedAt: Date.now() } };
      api.push('message.updated', updated, first);
      api.push('message.deleted', { id: 'general-2', channelId: 'general' }, first);
      await until('first tab applied both events', async () =>
        (await textAt(browser.page, row('general-4'))).includes('Finished in the first tab') && !(await has(browser.page, row('general-2'))));
      await Bun.sleep(600);
      api.push('message.created', message('general', 5), secondSocket);
      await until('second tab processed its distinct event', () => has(second.tab, row('general-5')));
      await Bun.sleep(600);
    } finally { await second.close(); }
    const hold = api.delay('general');
    try {
      await reload(browser.page);
      await until('both committed updates in the restored tab', async () =>
        (await textAt(browser.page, row('general-4'))).includes('Finished in the first tab') && await has(browser.page, row('general-5')));
      assert.equal(await has(browser.page, row('general-2')), false);
    } finally { hold(); }
  }, 45000);
});
