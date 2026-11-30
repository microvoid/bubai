import assert from 'node:assert/strict';
import { afterAll, beforeAll, describe, it } from 'bun:test';
import { channelApi, message, openBrowser, until } from './channel-history-fixture';

const iPhone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.0.0 Mobile/15E148 Safari/604.1';

describe('Web composer', () => {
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

  function composer(scope = '[data-composer-dock]') {
    const page = browser.page;
    const editor = scope + ' [contenteditable="true"]';
    return {
      async send(text: string) {
        await page.clickElement(editor);
        await page.send('Input.insertText', { text });
        await page.clickElement(scope + ' button[aria-label="Send message"]');
      },
      async replace(text: string) {
        await page.clickElement(editor);
        const selectAll = { key: 'a', code: 'KeyA', modifiers: process.platform === 'darwin' ? 4 : 2 };
        await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...selectAll });
        await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...selectAll });
        await page.send('Input.insertText', { text });
      },
      draft: () => page.eval<string>(`document.querySelector(${JSON.stringify(editor)}).textContent`),
      error: () => page.eval<string | null>(
        `document.querySelector(${JSON.stringify(scope + ' [data-composer-error]')})?.textContent ?? null`,
      ),
      sending: () => page.eval<boolean>(
        `Boolean(document.querySelector(${JSON.stringify(scope + ' button[aria-label="Sending message"]')}))`,
      ),
      retry: () => page.clickElement(scope + ' [data-composer-error] button'),
    };
  }

  const ownMessages = (channel: string) => api.data.get(channel)!.filter(row => row.senderId === api.viewerId);
  const attemptedIds = (channel: string) => api.sendAttempts
    .filter(attempt => attempt.channelId === channel).map(attempt => attempt.messageId);
  const displayedCount = (messageId: string) => browser.page.eval<number>(
    `document.querySelectorAll(${JSON.stringify(`[data-message-id="${messageId}"]`)}).length`,
  );

  it('confirms a saved message without its WebSocket receipt or a retry', async () => {
    const channel = 'send-lost-receipt';
    api.seed(channel, 1);
    api.setSendMode(channel, 'drop-receipt');
    await openChannel(channel, false);

    const sender = composer();
    await sender.send('Saved with no WebSocket receipt');
    const saved = await until('fixture saves the outgoing message', () => ownMessages(channel)[0]);
    const newer = { ...message(channel, 2), createdAt: saved.createdAt + 1 };
    api.data.get(channel)!.push(newer);
    api.push('message.created', newer);
    await until('a newer message reaches the timeline before recovery', () => displayedCount(newer.id));

    await until('the composer either clears or reports a send error', async () =>
      !(await sender.draft()) || Boolean(await sender.error()), 20000);
    assert.equal(await sender.error(), null);
    assert.equal(await sender.draft(), '');
    assert.equal(await displayedCount(saved.id), 1);
    const timelineIds = await browser.page.eval<string[]>(
      "Array.from(document.querySelectorAll('[data-message-id]'), row => row.dataset.messageId)",
    );
    assert.deepEqual(timelineIds.slice(-2), [saved.id, newer.id]);
    assert.deepEqual(attemptedIds(channel), [saved.id]);
    assert.equal(ownMessages(channel).length, 1);

    api.push('message.created', saved);
    const next = { ...message(channel, 3, 'After the late receipt'), createdAt: newer.createdAt + 1 };
    api.push('message.created', next);
    await until('the next WebSocket event is displayed', () => displayedCount(next.id));
    assert.equal(await displayedCount(saved.id), 1);
  }, 45000);

  it('retains an unconfirmed unsaved draft and retries with the same message ID', async () => {
    const channel = 'send-lost-request';
    const content = 'Save this on Retry';
    api.seed(channel, 1);
    api.setSendMode(channel, 'drop-send');
    await openChannel(channel, false);

    const sender = composer();
    await sender.send(content);
    const error = await until('error for the unsaved message', sender.error, 20000);
    assert.match(error, /delivery was not confirmed/i);
    assert.equal(await sender.draft(), content);
    assert.equal(ownMessages(channel).length, 0);
    const [messageId] = attemptedIds(channel);
    assert.ok(messageId);

    api.setSendMode(channel, 'normal');
    await sender.retry();
    await until('the draft clears after Retry', async () => !(await sender.draft()));
    assert.equal(await sender.error(), null);
    assert.deepEqual(attemptedIds(channel), [messageId, messageId]);
    assert.deepEqual(ownMessages(channel).map(row => row.id), [messageId]);
    assert.equal(await displayedCount(messageId), 1);
  }, 45000);

  it('confirms a saved thread reply when the receipt connection closes', async () => {
    const channel = 'send-thread-disconnect';
    const root = { ...message(channel, 1), replyCount: 1 };
    api.data.set(channel, [root, { ...message(channel, 2), threadId: root.id }]);
    api.setSendMode(channel, 'disconnect-after-save');
    await openChannel(channel, false);
    await browser.page.clickElement('[data-thread-summary]');

    const sender = composer('[data-details-sheet-surface] [data-composer-dock]');
    await sender.send('Thread reply saved before disconnect');
    const saved = await until('fixture saves the reply', () => ownMessages(channel)[0]);
    await until('the thread composer either clears or reports a send error', async () =>
      !(await sender.draft()) || Boolean(await sender.error()));
    assert.equal(await sender.error(), null);
    assert.equal(await sender.draft(), '');
    assert.equal(saved.threadId, root.id);
    assert.equal(await displayedCount(saved.id), 1);
    assert.deepEqual(attemptedIds(channel), [saved.id]);
  }, 45000);

  it('settles delivery from refreshed history while the receipt lookup is still pending', async () => {
    const channel = 'send-history-before-timeout';
    api.seed(channel, 1);
    api.setSendMode(channel, 'drop-receipt');
    await openChannel(channel, false);

    const sender = composer();
    await sender.send('This message should be confirmed by history');
    const saved = await until('fixture saves the outgoing message', () => ownMessages(channel)[0]);
    const releaseLookup = api.delay('/api/messages/' + saved.id);
    try {
      api.disconnect();
      await until('the reconnected timeline displays the saved message', () => displayedCount(saved.id));
      await until('history confirmation clears the draft and ends sending without a lookup response', async () =>
        !(await sender.draft()) && !(await sender.sending()), 3000);
      assert.equal(await sender.error(), null);
      assert.equal(await displayedCount(saved.id), 1);
      assert.deepEqual(attemptedIds(channel), [saved.id]);
    } finally {
      releaseLookup(503);
    }
  }, 45000);

  it('clears the old draft and error only for its exact late receipt', async () => {
    const channel = 'send-late-receipt';
    const content = 'This text can match an unrelated sent message';
    api.seed(channel, 1);
    api.setSendMode(channel, 'drop-receipt');
    await openChannel(channel, false);

    const sender = composer();
    await sender.send(content);
    const saved = await until('fixture saves the outgoing message', () => ownMessages(channel)[0]);
    api.delay('/api/messages/' + saved.id)(503);
    const error = await until('composer reports missing confirmation', sender.error, 20000);
    assert.match(error, /delivery was not confirmed/i);
    assert.equal(await displayedCount(saved.id), 0);

    const unrelated = { ...saved, id: crypto.randomUUID(), createdAt: saved.createdAt + 1 };
    api.data.get(channel)!.push(unrelated);
    api.push('message.created', unrelated);
    await until('the same text with a different ID is displayed', () => displayedCount(unrelated.id));
    assert.equal(await sender.error(), error);
    assert.equal(await sender.draft(), content);

    api.push('message.created', saved);
    await until('the exact sent message is displayed', () => displayedCount(saved.id));
    await until('the exact delivery clears the unchanged draft and the error', async () =>
      !(await sender.draft()) && !(await sender.error()), 3000);
    assert.deepEqual(attemptedIds(channel), [saved.id]);
    assert.equal(await displayedCount(saved.id), 1);
  }, 45000);

  it('dismisses the error when history confirms delivery while preserving a newer draft', async () => {
    const channel = 'send-history-after-timeout';
    const nextDraft = 'Keep this new draft';
    api.seed(channel, 1);
    api.setSendMode(channel, 'drop-receipt');
    await openChannel(channel, false);

    const sender = composer();
    await sender.send('This old draft ultimately reached the server');
    const saved = await until('fixture saves the outgoing message', () => ownMessages(channel)[0]);
    api.delay('/api/messages/' + saved.id)(503);
    await sender.replace(nextDraft);
    assert.equal(await sender.draft(), nextDraft);
    await until('composer reports missing confirmation', sender.error, 20000);
    assert.equal(await displayedCount(saved.id), 0);

    api.disconnect();
    await until('the reconnected timeline displays the saved message', () => displayedCount(saved.id));
    await until('history confirmation dismisses the old send error', async () => !(await sender.error()), 3000);
    assert.equal(await sender.draft(), nextDraft);
    assert.deepEqual(attemptedIds(channel), [saved.id]);
    assert.equal(await displayedCount(saved.id), 1);
  }, 45000);

  it('clears the restored sent draft from history after a reload without resending it', async () => {
    const channel = 'send-history-after-reload';
    const content = 'This draft was saved just before reloading';
    api.seed(channel, 1);
    api.setSendMode(channel, 'drop-receipt');
    await openChannel(channel, false);

    const sender = composer();
    await sender.send(content);
    const saved = await until('fixture saves the outgoing message', () => ownMessages(channel)[0]);
    assert.equal(await sender.draft(), content);
    assert.equal(await displayedCount(saved.id), 0);
    const previousConnections = api.connections;
    await browser.page.send('Page.reload', { ignoreCache: true });
    await until('the reloaded tab connects', () => api.connections > previousConnections);
    await until('the reloaded timeline displays the saved message', () => displayedCount(saved.id));
    await until('the reloaded draft clears from history alone', async () => !(await sender.draft()), 3000);
    assert.equal(await sender.error(), null);
    assert.equal(await displayedCount(saved.id), 1);
    assert.deepEqual(attemptedIds(channel), [saved.id]);
  }, 45000);
});
