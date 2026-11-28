import assert from 'node:assert/strict';
import { afterAll, beforeAll, describe, it } from 'bun:test';
import { channelApi, message, openBrowser, until } from './channel-history-fixture';

const iPhone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.0.0 Mobile/15E148 Safari/604.1';

describe('Web composer Return', () => {
  const api = channelApi();
  let browser: Awaited<ReturnType<typeof openBrowser>>;

  beforeAll(async () => {
    browser = await openBrowser(api.origin);
  }, 30000);
  afterAll(async () => {
    try { await browser?.close(); } finally { api.close(); }
  });

  async function openChannel(channel: string, mobile: boolean) {
    const page = browser.page;
    await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: mobile ? 3 : 1, mobile });
    await page.send('Emulation.setTouchEmulationEnabled', { enabled: mobile });
    await page.send('Emulation.setUserAgentOverride', { userAgent: mobile ? iPhone : '', platform: mobile ? 'iPhone' : 'MacIntel' });
    await page.send('Page.navigate', { url: 'about:blank' });
    await page.waitFor(() => page.eval("location.href === 'about:blank'"));
    await page.send('Page.navigate', { url: browser.url + '#channel=' + channel });
    await until('channel ready', () => api.connected && page.eval("Boolean(document.querySelector('[data-message-id]'))"), 60000);
  }

  async function enter(shift = false) {
    const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: shift ? 8 : 0 };
    await browser.page.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key, text: '\r' });
    await browser.page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
  }

  for (const target of ['channel', 'thread', 'desktop'] as const) {
    it(target === 'desktop' ? 'keeps Shift+Enter for newline and Enter for send on a narrow desktop' :
      'keeps a phone ' + target + ' draft until the send arrow is tapped', async () => {
      const mobile = target !== 'desktop';
      const page = browser.page;
      const channel = 'return-' + target;
      const root = { ...message(channel, 1), replyCount: 1 };
      api.data.set(channel, [root, { ...message(channel, 2), threadId: root.id }]);
      await openChannel(channel, mobile);
      let scope = '[data-composer-dock]';
      if (target === 'thread') {
        await page.clickElement('[data-thread-summary]');
        scope = '[data-details-sheet-surface] [data-composer-dock]';
      }
      const editor = scope + ' [contenteditable="true"]';
      await page.clickElement(editor);
      const sent = () => api.data.get(channel)!.filter(row => row.senderId === api.viewerId);
      const start = sent().length;
      const first = target + ' 第一行';
      const second = '第二行';
      await page.send('Input.insertText', { text: first });
      await enter(!mobile);
      await page.send('Input.insertText', { text: second });
      await until('both lines entered or a premature send', () => sent().length !== start ||
        page.eval(`document.querySelector('${editor}').innerText.includes('${second}')`));
      assert.equal(sent().length, start, 'Return must not send a partial draft');
      const draft = await page.eval<string>(`document.querySelector('${editor}').innerText`);
      assert.deepEqual(draft.split(/\n+/), [first, second]);
      if (mobile) await page.clickElement(scope + ' button[aria-label="Send message"]');
      else await enter();
      await until('composer cleared on delivery', () =>
        page.eval(`!document.querySelector('${editor}').textContent`));
      assert.deepEqual(sent().slice(start).map(row => [row.content, row.threadId]),
        [[first + '\n' + second, target === 'thread' ? root.id : undefined]]);
    }, 90000);
  }

  it('keeps IME confirmation and mention selection inside the phone draft', async () => {
    const channel = 'return-candidates';
    api.seed(channel, 1);
    await openChannel(channel, true);
    const page = browser.page;
    await page.clickElement('.spike-editor');
    await page.send('Input.imeSetComposition', { text: 'nihao', selectionStart: 5, selectionEnd: 5 });
    const confirm = { key: 'Process', code: 'Enter', windowsVirtualKeyCode: 229 };
    await page.send('Input.dispatchKeyEvent', { ...confirm, type: 'rawKeyDown' });
    await page.send('Input.insertText', { text: '你好' });
    await page.send('Input.dispatchKeyEvent', { ...confirm, type: 'keyUp' });
    assert.equal(await page.eval("document.querySelector('.spike-editor').innerText"), '你好');

    await page.send('Input.insertText', { text: ' @Ag' });
    await until('agent suggestion', () => page.eval("Boolean(document.querySelector('[data-completion-id=agent]'))"));
    await enter();
    await until('mention inserted', () => page.eval("Boolean(document.querySelector('.spike-editor [data-mention-id=agent]'))"));
    assert.doesNotMatch(await page.eval<string>("document.querySelector('.spike-editor').innerText"), /\n/);
    assert.equal(api.data.get(channel)!.filter(row => row.senderId === api.viewerId).length, 0);
  }, 90000);
});
