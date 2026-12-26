import assert from 'node:assert/strict';
import { afterAll, beforeAll, beforeEach, describe, it } from 'bun:test';
import type { CdpSession } from './browser-cdp';
import { channelApi, message, openBrowser, until } from './channel-history-fixture';

// Closing the browser is a hard boundary. Wait for the scroll-idle write to
// actually commit rather than assuming a fixed timer is enough on a busy runner.
interface CachedRows {
  ids: string[];
  anchor?: { id: string; y: number };
}
const cachedRows = (page: CdpSession, key: string[]) => page.eval<CachedRows | null>(`(async () => {
  if (!(await indexedDB.databases()).some(db => db.name === 'bubai-channel-history')) return null;
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('bubai-channel-history');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    const saved = await new Promise((resolve, reject) => {
      const request = db.transaction('channels').objectStore('channels').get(${JSON.stringify(key)});
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return saved ? { ids: saved.messages.map(row => row.id), anchor: saved.position?.anchor } : null;
  } finally { db.close(); }
})()`);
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

async function waitForDocument(page: CdpSession, predicate: string) {
  await until('new document ready', async () => {
    try {
      return await page.eval<boolean>(`document.readyState !== 'loading' && (${predicate})`);
    } catch (error) {
      // Chrome can tear down the previous realm while this read-only check is in flight.
      if (error instanceof Error && /^(Inspected target navigated or closed|Execution context was destroyed\.?|Cannot find context with specified id)$/.test(error.message)) return false;
      throw error;
    }
  }, 30000);
}

async function navigate(page: CdpSession, url: string) {
  const { errorText } = await page.send('Page.navigate', { url });
  if (errorText) throw new Error(errorText);
  // Channel selection can update the hash as soon as the target document opens.
  await waitForDocument(page, 'location.href.split("#")[0] === ' + JSON.stringify(url.split('#')[0]));
}

async function reload(page: CdpSession) {
  await page.eval('window.beforeHistoryReload = true');
  await page.send('Page.reload');
  await waitForDocument(page, 'window.beforeHistoryReload !== true');
}

// Visit each virtualized row and the seam between separately retained pages.
const scanHistory = (page: CdpSession) => page.eval<{ contents: Record<string, string>; gap: boolean }>(`(async () => {
  const view = document.querySelector('[data-message-scroller]');
  const contents = {};
  let gap = false;
  const sample = async offset => {
    view.dispatchEvent(new WheelEvent('wheel', {deltaY: offset < view.scrollTop ? -1 : 1, bubbles: true}));
    view.scrollTop = offset;
    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
    for (const el of view.querySelectorAll('[data-message-id]')) contents[el.dataset.messageId] = el.textContent;
    gap ||= Boolean(view.querySelector('[data-history-gap]'));
  };
  const step = Math.max(1, Math.floor(view.clientHeight / 3));
  for (let offset = 0; offset <= view.scrollHeight + step; offset += step) await sample(offset);
  // The virtualizer refines row heights on the first pass, especially for a
  // multi-screen reply. Visit the measured rows in reverse as well.
  for (let offset = view.scrollHeight; offset > -step; offset -= step) await sample(Math.max(0, offset));
  return { contents, gap };
})()`);

describe('Persistent web channel history', () => {
  const api = channelApi(true);
  let browser: Awaited<ReturnType<typeof openBrowser>>;
  beforeAll(async () => { browser = await openBrowser(api.origin); }, 30000);
  afterAll(async () => { api.close(); await browser?.close(); });
  beforeEach(async () => {
    await navigate(browser.page, 'about:blank');
    assert.equal(await browser.page.eval('location.href'), 'about:blank');
    api.reset();
    api.seed('general', 4);
    api.seed('design', 65);
  });

  const open = async (channel: string) => {
    await navigate(browser.page, browser.url + 'channel/' + channel);
    await until('online history in ' + channel, () => has(browser.page, row(api.data.get(channel)!.at(-1)!.id)), 30000);
    await until('connected socket', () => api.connected);
  };

  const waitForDisk = (channel: string, expected: (saved: CachedRows) => boolean = () => true) =>
    until('committed history for ' + channel, async () => {
      const saved = await cachedRows(browser.page, [api.viewerId, api.orgId, channel]);
      return saved && expected(saved);
    });

  it('reopens the same Chrome profile at the saved line before bootstrap and history, then repairs the offline interval', async () => {
    const records = api.data.get('design')!;
    records[59].content = Array.from({ length: 80 }, (_, i) => 'Long reply line ' + i).join('\n\n');
    await open('design');
    // Tall non-last messages fold to 320px by default; expand before scrolling into design-60.
    // The expanded state must persist across browser.reopen() so the saved reading line restores accurately.
    await until('design-60 expanded before scrolling', async () => {
      const state = await browser.page.eval<'collapsed' | 'expanded' | 'pending'>(`(() => {
        const item = document.querySelector('[data-message-id="design-60"]');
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
    await browser.page.eval(`(() => {
      const view = document.querySelector('[data-message-scroller]');
      view.dispatchEvent(new WheelEvent('wheel', {deltaY: -500, bubbles: true}));
      view.scrollTop += document.querySelector('[data-message-id=design-60]').getBoundingClientRect().top - view.getBoundingClientRect().top + 213;
    })()`);
    // Closing the browser should restore the final measured line, including after
    // the virtualizer finishes measuring the long message.
    let observed: unknown;
    const saved = await until('visible reading line committed before closing', async () => {
      const visible = await anchor(browser.page);
      const disk = await cachedRows(browser.page, [api.viewerId, api.orgId, 'design']);
      observed = { visible, disk: disk?.anchor, rows: disk?.ids.length };
      if (visible?.id !== 'design-60' || visible.y >= -190) return;
      if (disk?.anchor?.id === visible.id && Math.abs(disk.anchor.y - visible.y) <= 8) return visible;
    }).catch(error => { throw new Error(error.message + ' ' + JSON.stringify(observed)); });
    await browser.reopen();
    records[62].content = 'Edited while the browser was closed';
    records.splice(63, 1);
    for (let i = 66; i <= 145; i++) records.push(message('design', i));
    api.unread.set('design', 80);
    api.reads.length = api.requests.length = 0;
    api.startupRequests.length = 0;
    const { identifier } = await browser.page.send('Page.addScriptToEvaluateOnNewDocument', { source: `
      window.sawEmptyHistory = false;
      new MutationObserver(() => {
        if (document.querySelector('[data-history-empty]')) window.sawEmptyHistory = true;
      }).observe(document, { childList: true, subtree: true });
    ` });
    const permission = api.delay('/api/startup');
    const bootstrap = api.delay('/api/bootstrap');
    const history = api.delay('design');
    try {
      await navigate(browser.page, browser.url + 'app'); // Workspace entry without channel id; last visited channel was not the default.
      await until('permission request for last visited channel', () => api.startupRequests.includes('design'), 15000);
      assert.equal(await has(browser.page, row('design-60')), false, 'cached text waits for an access check');
      permission();
      await until('saved text with bootstrap and history still blocked', () => has(browser.page, row('design-60')));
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
      assert.equal(await browser.page.eval('window.sawEmptyHistory'), false, 'reopening a populated channel never shows the empty state');
      assert.ok(!api.reads.some(read => read.ids.includes('design-145')), 'off-screen arrivals remain unread');
      const { contents } = await scanHistory(browser.page);
      assert.match(contents['design-63'] || '', /Edited while the browser was closed/);
      assert.equal(contents['design-64'], undefined);
      for (let n = 66; n <= 145; n++) assert.ok(contents['design-' + n], 'repaired row ' + n);
    } finally {
      permission(); history(); bootstrap();
      await browser.page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
    }
  }, 60000);

  it('restores on reload, keeps cached text on a failed refresh, and gives a channel/message link precedence', async () => {
    await open('general');
    await waitForDisk('general');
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
    await navigate(browser.page, browser.url + 'channel/design?message=design-3');
    await until('explicit message target in the other channel', () => has(browser.page, row('design-3') + '[data-message-highlighted]'));
  }, 45000);

  for (const change of ['account', 'workspace', 'revoked channel'] as const) {
    it('withholds previous text across a change of ' + change, async () => {
      const secret = 'Private text in the original scope';
      api.data.get('design')![64].content = secret;
      await open('design');
      await waitForDisk('design');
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
        await navigate(browser.page, browser.url + 'channel/design');
        await until('pending authorization', () => api.startupRequests.includes('design'));
        assert.equal(await browser.page.eval('window.seenPreviousBody'), false);
        startup(); bootstrap();
        if (change === 'revoked channel') {
          await until('authorized fallback', () => has(browser.page, row('general-4')));
          assert.equal(await browser.page.eval('window.seenPreviousBody'), false, 'no transient body after access was denied');
          // Regaining access must fetch fresh history after revocation purged this entry.
          api.denied.delete('design');
          await navigate(browser.page, 'about:blank');
          await navigate(browser.page, browser.url + 'channel/design');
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

  it('hides a revoked channel in an already-open tab when another tab learns of the revocation', async () => {
    await open('design');
    await waitForDisk('design');
    const peer = await browser.newTab();
    try {
      api.denied.add('design');
      await navigate(peer.tab, browser.url + 'channel/design');
      await until('peer discovered the revocation', () => has(peer.tab, row('general-4')));
      await browser.page.send('Page.bringToFront');
      await until('original tab switched away from the revoked channel', () => has(browser.page, row('general-4')));
      assert.equal(await has(browser.page, row('design-65')), false);
    } finally { await peer.close(); }
  }, 45000);

  it('shows a gap between a distant reading anchor and the latest page, then fills every missing row', async () => {
    api.seed('design', 210);
    await open('design');
    const older = '[data-history-space] button';
    for (let page = 0; page < 4; page++) {
      await browser.page.eval(`document.querySelector('${older}').click()`);
      await until('earlier page ' + page, () => api.requests.filter(r => r.before !== null).length === page + 1);
      await until('older page finished', () => browser.page.eval(`!document.querySelector('${older}')?.disabled`));
    }
    await browser.page.eval(`(() => {
      const view = document.querySelector('[data-message-scroller]');
      view.dispatchEvent(new WheelEvent('wheel', {deltaY: -500,bubbles: true}));
      view.scrollTop = 0;
    })()`);
    await until('reading at the start of the 210-row range', () => has(browser.page, row('design-1')));
    await waitForDisk('design', saved => saved.anchor?.id === 'design-1');
    const hold = api.delay('design');
    try {
      await reload(browser.page);
      await until('disk page at the old reading anchor', () => has(browser.page, row('design-1')));
      const cached = await scanHistory(browser.page);
      assert.equal(cached.gap, true);
      assert.ok(cached.contents['design-210']);
      assert.equal(cached.contents['design-110'], undefined, 'only the anchor and tail windows were retained');
      hold();
      await until('gap filled by authoritative history', () => has(browser.page, '[data-message-scroller]:not([data-history-gap-before])'));
      const synced = await scanHistory(browser.page);
      assert.equal(synced.gap, false);
      for (let n = 1; n <= 210; n++) assert.ok(synced.contents['design-' + n], 'missing row ' + n);
    } finally { hold(); }
  }, 60000);

  it('keeps network history usable when the browser refuses cache writes', async () => {
    const releaseHistory = api.delay('design');
    const { identifier } = await browser.page.send('Page.addScriptToEvaluateOnNewDocument', { source: `
      window.failedCacheWrites = 0;
      const get = IDBObjectStore.prototype.get;
      IDBObjectStore.prototype.get = function (...args) {
        if (this.transaction.db.name === 'bubai-channel-history' && this.name === 'channels') {
          this.transaction.addEventListener('complete', () => { window.historyStoreReady = true; }, { once: true });
        }
        return get.apply(this, args);
      };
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
      // Exercise a write failure after a successful read, even on a cold Chrome profile.
      await navigate(browser.page, browser.url + 'channel/design');
      await until('initial design history request', () => api.requests.some(r => r.channel === 'design'), 30000);
      await until('history cache read completed', () => browser.page.eval('window.historyStoreReady === true'));
      releaseHistory();
      await until('online history in design', () => has(browser.page, row('design-65')));
      await until('connected socket', () => api.connected);
      await until('a simulated quota failure', () => browser.page.eval('window.failedCacheWrites > 0'));
      api.push('message.created', message('design', 66));
      await until('live update after quota failure', () => has(browser.page, row('design-66')));
      await reload(browser.page);
      await until('online history after reloading with a full disk', () => has(browser.page, row('design-65')));
    } finally {
      releaseHistory();
      await browser.page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
    }
  }, 45000);

  it('loads and switches channels when the browser disables IndexedDB', async () => {
    const { identifier } = await browser.page.send('Page.addScriptToEvaluateOnNewDocument', { source: `
      window.deniedHistoryOpens = 0;
      const open = IDBFactory.prototype.open;
      IDBFactory.prototype.open = function (name, ...args) {
        if (name === 'bubai-channel-history') {
          window.deniedHistoryOpens++;
          throw new DOMException('Storage disabled', 'SecurityError');
        }
        return open.call(this, name, ...args);
      };
    ` });
    try {
      await open('design');
      await until('storage access was refused', () => browser.page.eval('window.deniedHistoryOpens > 0'));
      await browser.page.eval("history.pushState(null, '', '/channel/general'); window.dispatchEvent(new PopStateEvent('popstate'))");
      await until('other channel opens from network', () => has(browser.page, row('general-4')));
      await reload(browser.page);
      await until('channel still opens after refresh', () => has(browser.page, row('general-4')));
    } finally {
      await browser.page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
    }
  }, 45000);

  it('merges writes from two real tabs without undoing a completion or resurrecting a deletion', async () => {
    const records = api.data.get('general')!;
    records[3].card = { title: 'Work', status: 'running' };
    await open('general');
    const first = [...api.sockets][0]!;
    const second = await browser.newTab();
    try {
      await navigate(second.tab, browser.url + 'channel/general');
      await until('both tabs have the old history', () => has(second.tab, row('general-4')));
      await until('second socket', () => api.sockets.size === 2);
      const secondSocket = [...api.sockets].find(socket => socket !== first)!;
      const updated = { ...records[3], updatedAt: Date.now(), content: 'Finished in the first tab',
        card: { title: 'Work', status: 'completed', finishedAt: Date.now() } };
      api.push('message.updated', updated, first);
      api.push('message.deleted', { id: 'general-2', channelId: 'general' }, first);
      await until('first tab applied both events', async () =>
        (await textAt(browser.page, row('general-4'))).includes('Finished in the first tab') && !(await has(browser.page, row('general-2'))));
      await waitForDisk('general', saved => !saved.ids.includes('general-2'));
      api.push('message.created', message('general', 5), secondSocket);
      await until('second tab processed its distinct event', () => has(second.tab, row('general-5')));
      await waitForDisk('general', saved => saved.ids.includes('general-5'));
    } finally { await second.close(); }
    const hold = api.delay('general');
    try {
      await reload(browser.page);
      await until('both committed updates in the restored tab', async () =>
        (await textAt(browser.page, row('general-4'))).includes('Finished in the first tab') && await has(browser.page, row('general-5')));
      assert.equal(await has(browser.page, row('general-2')), false);
    } finally { hold(); }
  }, 45000);

  it('settles and self-heals a running card whose client-clock progress.updatedAt is ahead of the server completion timestamp', async () => {
    const records = api.data.get('general')!;
    const baseMs = Date.now();
    const skewedRunningCard = {
      title: 'Leader',
      status: 'running' as const,
      startedAt: baseMs - 5_000,
      progress: {
        activeLabel: '正在推进任务',
        toolCount: 2,
        steps: [{ id: 's1', kind: 'shell', label: 'bub chat post --kind final', status: 'running' }],
        updatedAt: baseMs + 10_000,
      },
    };
    records[3] = {
      ...records[3],
      senderId: 'bot-leader',
      senderRole: 'agent',
      content: '',
      createdAt: baseMs - 5_000,
      updatedAt: baseMs,
      card: skewedRunningCard,
    };
    await open('general');
    await waitForDisk('general', saved => saved.ids.includes('general-4'));

    // 1. Live WS completion with server timestamp earlier than skewed running progress.updatedAt
    const settledAt = baseMs + 400;
    const completedRecord = {
      ...records[3],
      content: 'Completed under clock skew',
      updatedAt: settledAt,
      justCompleted: true,
      card: {
        title: 'Leader',
        status: 'completed' as const,
        startedAt: baseMs - 5_000,
        finishedAt: settledAt,
        progress: {
          toolCount: 2,
          steps: [{ id: 's1', kind: 'shell', label: 'bub chat post --kind final', status: 'done' }],
          updatedAt: settledAt,
        },
      },
    };
    records[3] = completedRecord;
    api.push('message.updated', completedRecord);
    await until('live completion wins over skewed running progress', async () =>
      (await textAt(browser.page, row('general-4'))).includes('Completed under clock skew'));

    // 2. Stale out-of-order running WS frame with even larger clock skew cannot revert completed
    api.push('message.updated', {
      ...records[3],
      content: '',
      updatedAt: baseMs + 100,
      card: {
        ...skewedRunningCard,
        progress: { ...skewedRunningCard.progress, updatedAt: baseMs + 30_000 },
      },
    });
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.ok((await textAt(browser.page, row('general-4'))).includes('Completed under clock skew'));

    // 3. Pre-poisoned IndexedDB running row self-heals on reload from authoritative server completed row
    await browser.page.eval(`(async () => {
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('bubai-channel-history');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      try {
        const key = ${JSON.stringify([api.viewerId, api.orgId, 'general'])};
        const tx = db.transaction('channels', 'readwrite');
        const store = tx.objectStore('channels');
        const rec = await new Promise((resolve, reject) => {
          const r = store.get(key);
          r.onsuccess = () => resolve(r.result);
          r.onerror = () => reject(r.error);
        });
        rec.messages = rec.messages.map(m => m.id === 'general-4' ? ${JSON.stringify({
          ...records[3],
          content: '',
          updatedAt: baseMs,
          card: {
            ...skewedRunningCard,
            progress: { ...skewedRunningCard.progress, updatedAt: baseMs + 60_000 },
          },
        })} : m);
        store.put(rec, key);
        await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); });
      } finally { db.close(); }
    })()`);
    await reload(browser.page);
    await until('poisoned IndexedDB running card self-healed to completed', async () =>
      (await textAt(browser.page, row('general-4'))).includes('Completed under clock skew'), 30000);
  }, 45000);
});
