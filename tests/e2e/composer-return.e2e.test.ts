import assert from 'node:assert/strict';
import { afterAll, beforeAll, describe, it } from 'bun:test';
import { channelApi, message, openBrowser, rejectedMessage, until } from './channel-history-fixture';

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
    await page.send('Page.navigate', { url: browser.url + 'channel/' + channel });
    try {
      await until('channel ready', () => api.connected && page.eval("Boolean(document.querySelector('[data-message-id]'))"), 60000);
    } catch (error) {
      const diag = await page.eval(`({
        href: location.href,
        readyState: document.readyState,
        messageCount: document.querySelectorAll('[data-message-id]').length,
        body: (document.body?.innerText || '').slice(0, 300),
      })`).catch((evalErr: unknown) => ({ evalError: String(evalErr) }));
      throw new Error(
        `${String(error)} | diag=${JSON.stringify({ apiConnected: api.connected, ...diag, consoleErrors: page.consoleErrors })}`,
      );
    }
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
      await until('composer cleared on enqueue', () =>
        page.eval(`!document.querySelector('${editor}').textContent`));
      await until('the outgoing message is saved', () => sent().length > start);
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
    const type = async (text: string) => {
      await page.clickElement(editor);
      await page.send('Input.insertText', { text });
    };
    return {
      type,
      async send(text: string) {
        await type(text);
        await page.clickElement(scope + ' button[aria-label="Send message"]');
      },
      draft: () => page.eval<string | null>(`document.querySelector(${JSON.stringify(editor)})?.textContent ?? null`),
      error: () => page.eval<string | null>(
        `document.querySelector(${JSON.stringify(scope + ' [data-composer-error]')})?.textContent ?? null`,
      ),
    };
  }

  const ownMessages = (channel: string) => api.data.get(channel)!.filter(row => row.senderId === api.viewerId);
  const attemptedIds = (channel: string) => api.sendAttempts
    .filter(attempt => attempt.channelId === channel).map(attempt => attempt.messageId);
  const rowSelector = (id: string) => `[data-message-id="${id}"]`;
  const displayedCount = (id: string) => browser.page.eval<number>(
    `document.querySelectorAll(${JSON.stringify(rowSelector(id))}).length`);
  const delivery = (id: string, page = browser.page) => page.eval<string | null>(
    `document.querySelector(${JSON.stringify(rowSelector(id))})?.getAttribute('data-message-delivery') ?? null`);
  const retry = (id: string) => browser.page.clickElement(rowSelector(id) + ' button[aria-label="Retry message"]');

  const waitForConfirmation = (id: string, page = browser.page) => until('one confirmed timeline message', () =>
    page.eval<boolean>(`(() => {
      const rows = document.querySelectorAll(${JSON.stringify(rowSelector(id))});
      return rows.length === 1 && !rows[0].hasAttribute('data-message-delivery');
    })()`), 25000);
  const waitForDelivery = (id: string, status: 'failed' | 'unconfirmed') => until(
    'timeline message marked ' + status, async () => (await delivery(id)) === status, 25000);
  const waitForOffline = () => until('the workspace shows its offline badge', () => browser.page.eval<boolean>(
    `Array.from(document.querySelectorAll('[role="status"], .buzz-badge')).some(el => {
      const text = (el.textContent || '').trim();
      return text === 'Offline' || text.startsWith('Reconnecting');
    })`));
  const waitForQueuedMessage = (content: string) => until('queued message appears while offline', () =>
    browser.page.eval<string | null>(`Array.from(document.querySelectorAll('[data-message-id][data-message-delivery="queued"]'))
      .find(row => row.textContent.includes(${JSON.stringify(content)}))?.getAttribute('data-message-id') ?? null`));

  it('shows an outgoing message immediately and lets the next send finish while its receipt is missing', async () => {
    const channel = 'send-lost-receipt';
    api.seed(channel, 1);
    api.setSendMode(channel, 'drop-receipt');
    await openChannel(channel, false);

    const sender = composer();
    const content = 'Saved with no WebSocket receipt';
    await sender.send(content);
    const saved = await until('fixture saves the outgoing message', () => ownMessages(channel)[0]);
    await until('the composer clears while the outgoing row is still pending', async () =>
      (await sender.draft()) === '' && Boolean(await delivery(saved.id)), 5000);
    assert.equal(await sender.error(), null);
    const hasActions = await browser.page.eval<boolean>(
      `Boolean(document.querySelector(${JSON.stringify(rowSelector(saved.id) + ' [data-message-actions]')}))`);
    assert.equal(hasActions, false);

    const releaseLookup = api.delay('/api/messages/' + saved.id);
    let newer: typeof saved;
    try {
      api.setSendMode(channel, 'normal');
      await sender.send('Next message can go out now');
      newer = await until('fixture saves the next outgoing message', () => ownMessages(channel)[1], 5000);
      await waitForConfirmation(newer.id);
      assert.ok(await delivery(saved.id), 'first message must still be pending when the second is confirmed');
      assert.equal(await sender.draft(), '');
    } finally {
      releaseLookup();
    }

    await waitForConfirmation(saved.id);
    assert.deepEqual(attemptedIds(channel), [saved.id, newer.id]);
    assert.equal(ownMessages(channel).length, 2);
    api.push('message.created', saved);
    const next = { ...message(channel, 3, 'After the late receipt'), createdAt: newer.createdAt + 1 };
    api.push('message.created', next);
    await until('the next WebSocket event is displayed', () => displayedCount(next.id));
    assert.equal(await displayedCount(saved.id), 1);
  }, 45000);

  it('keeps an unconfirmed message across reload and retries its row with the same message ID', async () => {
    const channel = 'send-lost-request';
    const content = 'Save this on Retry';
    api.seed(channel, 1);
    api.setSendMode(channel, 'drop-send');
    await openChannel(channel, false);

    const sender = composer();
    await sender.send(content);
    const messageId = await until('fixture receives the first send', () => attemptedIds(channel)[0]);
    await waitForDelivery(messageId, 'unconfirmed');
    assert.equal(await sender.error(), null);
    assert.equal(await sender.draft(), '');
    assert.equal(ownMessages(channel).length, 0);
    const previousConnections = api.connections;
    const attemptsBeforeReload = attemptedIds(channel).length;
    await browser.page.send('Page.reload', { ignoreCache: true });
    await until('the reloaded tab connects', () => api.connections > previousConnections);
    // After reload, an unconfirmed row whose 404 lookup confirms non-persistence
    // auto-retries once before settling back to unconfirmed with the Retry button.
    await until('the reloaded row settles back to unconfirmed', async () =>
      attemptedIds(channel).length > attemptsBeforeReload &&
      (await delivery(messageId)) === 'unconfirmed' &&
      await browser.page.eval<boolean>(
        `Boolean(document.querySelector(${JSON.stringify(rowSelector(messageId) + ' button[aria-label="Retry message"]')}))`,
      ), 25000);
    assert.equal(await sender.draft(), '');
    const attemptsBeforeRetry = attemptedIds(channel);
    assert.ok(
      attemptsBeforeRetry.length >= 1 && attemptsBeforeRetry.length <= 3 && attemptsBeforeRetry.every(id => id === messageId),
      `expected bounded attempts for ${messageId}, got ${JSON.stringify(attemptsBeforeRetry)}`,
    );

    api.setSendMode(channel, 'normal');
    await retry(messageId);
    await waitForConfirmation(messageId);
    assert.equal(await sender.error(), null);
    assert.equal(attemptedIds(channel).length, attemptsBeforeRetry.length + 1);
    assert.ok(attemptedIds(channel).every(id => id === messageId));
    assert.deepEqual(ownMessages(channel).map(row => row.id), [messageId]);
  }, 45000);

  it('puts a server rejection on the message row and retries without changing its ID', async () => {
    const channel = 'send-rejected';
    api.seed(channel, 1);
    api.setSendMode(channel, 'reject');
    await openChannel(channel, false);

    const sender = composer();
    await sender.send('A rejection should stay on the message');
    const messageId = await until('fixture receives the rejected send', () => attemptedIds(channel)[0]);
    await waitForDelivery(messageId, 'failed');
    const feedback = await browser.page.eval<string>(
      `document.querySelector(${JSON.stringify(rowSelector(messageId) + ' [data-message-delivery-notice]')}).textContent`);
    assert.ok(feedback.includes(rejectedMessage), 'the row should show the server reason');
    assert.equal(await sender.error(), null);
    assert.equal(await sender.draft(), '');
    assert.equal(ownMessages(channel).length, 0);

    api.setSendMode(channel, 'normal');
    await retry(messageId);
    await waitForConfirmation(messageId);
    assert.deepEqual(attemptedIds(channel), [messageId, messageId]);
    assert.deepEqual(ownMessages(channel).map(row => row.id), [messageId]);
  }, 45000);

  it('preserves the draft when it cannot be saved to the local outbox', async () => {
    const channel = 'send-local-outbox-unavailable';
    const content = 'Keep this text if the local outbox cannot be written';
    api.seed(channel, 1);
    await openChannel(channel, false);

    const page = browser.page;
    const sender = composer();
    await page.eval(`(() => {
      window.restoreLocalStorage = Storage.prototype.setItem;
      Storage.prototype.setItem = () => { throw new DOMException('Fixture quota exceeded', 'QuotaExceededError'); };
    })()`);
    try {
      await sender.send(content);
      const error = await until('composer reports local save failure', sender.error);
      assert.match(error, /could not save the message/i);
      assert.equal(await sender.draft(), content);
      assert.deepEqual(attemptedIds(channel), []);
    } finally {
      await page.eval('Storage.prototype.setItem = window.restoreLocalStorage; delete window.restoreLocalStorage;');
    }
    await page.clickElement('[data-composer-dock] [data-composer-error] button');
    const saved = await until('the retry persists the draft', () => ownMessages(channel)[0]);
    await waitForConfirmation(saved.id);
    assert.equal(await sender.draft(), '');
    assert.deepEqual(attemptedIds(channel), [saved.id]);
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
    await waitForConfirmation(saved.id);
    assert.equal(await sender.error(), null);
    assert.equal(await sender.draft(), '');
    assert.equal(saved.threadId, root.id);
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
    await until('optimistic row', () => delivery(saved.id));
    const releaseLookup = api.delay('/api/messages/' + saved.id);
    try {
      api.disconnect();
      await waitForConfirmation(saved.id);
      assert.equal(await sender.error(), null);
      assert.equal(await sender.draft(), '');
      assert.deepEqual(attemptedIds(channel), [saved.id]);
    } finally {
      releaseLookup(503);
    }
  }, 45000);

  it('clears the status only for its exact late receipt', async () => {
    const channel = 'send-late-receipt';
    const content = 'This text can match an unrelated sent message';
    api.seed(channel, 1);
    api.setSendMode(channel, 'drop-receipt');
    await openChannel(channel, false);

    const sender = composer();
    await sender.send(content);
    const saved = await until('fixture saves the outgoing message', () => ownMessages(channel)[0]);
    api.delay('/api/messages/' + saved.id)(503);
    await waitForDelivery(saved.id, 'unconfirmed');
    assert.equal(await displayedCount(saved.id), 1);

    const unrelated = { ...saved, id: crypto.randomUUID(), createdAt: saved.createdAt + 1 };
    api.data.get(channel)!.push(unrelated);
    api.push('message.created', unrelated);
    await until('the same text with a different ID is displayed', () => displayedCount(unrelated.id));
    assert.equal(await delivery(saved.id), 'unconfirmed');
    assert.equal(await sender.draft(), '');
    assert.equal(await sender.error(), null);

    api.push('message.created', saved);
    await waitForConfirmation(saved.id);
    assert.deepEqual(attemptedIds(channel), [saved.id]);
    assert.equal(await displayedCount(saved.id), 1);
  }, 45000);

  it('checks a saved message again after the first confirmation lookup fails', async () => {
    const channel = 'send-transient-lookup-failure';
    api.seed(channel, 1);
    api.setSendMode(channel, 'drop-receipt');
    await openChannel(channel, false);

    const sender = composer();
    await sender.send('Recover through read-back after a transient failure');
    const saved = await until('fixture saves the outgoing message', () => ownMessages(channel)[0]);
    const lookupPath = '/api/messages/' + saved.id;
    const releaseLookup = api.delay(lookupPath);
    try {
      await until('the first exact-ID lookup starts', () => api.messageLookups.includes(saved.id), 25000);
      await waitForDelivery(saved.id, 'unconfirmed');
      api.resume(lookupPath);
      releaseLookup(503);
      await waitForConfirmation(saved.id);
      assert.equal(api.messageLookups.filter(id => id === saved.id).length, 2);
      assert.deepEqual(attemptedIds(channel), [saved.id]);
      assert.equal(await sender.draft(), '');
      assert.equal(await sender.error(), null);
    } finally {
      api.resume(lookupPath);
      releaseLookup(503);
    }
  }, 45000);

  it('reconciles a late history message without touching the next draft', async () => {
    const channel = 'send-history-after-timeout';
    const nextDraft = 'Keep this new draft';
    api.seed(channel, 1);
    api.setSendMode(channel, 'drop-receipt');
    await openChannel(channel, false);

    const sender = composer();
    await sender.send('This old draft ultimately reached the server');
    const saved = await until('fixture saves the outgoing message', () => ownMessages(channel)[0]);
    api.delay('/api/messages/' + saved.id)(503);
    await until('composer clears on enqueue', async () => (await sender.draft()) === '');
    await sender.type(nextDraft);
    assert.equal(await sender.draft(), nextDraft);
    await waitForDelivery(saved.id, 'unconfirmed');

    api.disconnect();
    await waitForConfirmation(saved.id);
    assert.equal(await sender.error(), null);
    assert.equal(await sender.draft(), nextDraft);
    assert.deepEqual(attemptedIds(channel), [saved.id]);
    assert.equal(await displayedCount(saved.id), 1);
  }, 45000);

  it('restores the confirmed timeline from history after reload without resending', async () => {
    const channel = 'send-history-after-reload';
    const content = 'This draft was saved just before reloading';
    api.seed(channel, 1);
    api.setSendMode(channel, 'drop-receipt');
    await openChannel(channel, false);

    const sender = composer();
    await sender.send(content);
    const saved = await until('fixture saves the outgoing message', () => ownMessages(channel)[0]);
    await until('composer clears while the message is pending', async () =>
      (await sender.draft()) === '' && Boolean(await delivery(saved.id)));
    const previousConnections = api.connections;
    await browser.page.send('Page.reload', { ignoreCache: true });
    await until('the reloaded tab connects', () => api.connections > previousConnections);
    await waitForConfirmation(saved.id);
    assert.equal(await sender.error(), null);
    assert.equal(await sender.draft(), '');
    assert.deepEqual(attemptedIds(channel), [saved.id]);
  }, 45000);

  it('keeps a message queued across offline reload and sends it once when connected', async () => {
    const channel = 'send-offline-reload';
    const content = 'Queued locally until connected';
    api.seed(channel, 1);
    await openChannel(channel, false);

    const sender = composer();
    api.pauseConnections();
    try {
      await waitForOffline();
      await sender.send(content);
      const queuedId = await waitForQueuedMessage(content);
      assert.deepEqual(attemptedIds(channel), []);
      assert.equal(await sender.draft(), '');

      await browser.page.send('Page.reload', { ignoreCache: true });
      await until('the queued row and empty composer return while offline', async () =>
        (await delivery(queuedId)) === 'queued' && (await sender.draft()) === '');
      assert.deepEqual(attemptedIds(channel), []);

      api.resumeConnections();
      await waitForConfirmation(queuedId);
      assert.deepEqual(attemptedIds(channel), [queuedId]);
      assert.deepEqual(ownMessages(channel).map(row => row.id), [queuedId]);
    } finally {
      api.resumeConnections();
    }
  }, 45000);

  it('sends one shared queued message when two tabs reconnect', async () => {
    const channel = 'send-two-tab-reconnect';
    const content = 'One queued message in both tabs';
    api.seed(channel, 1);
    api.setSendMode(channel, 'drop-receipt');
    await openChannel(channel, false);
    const sender = composer();

    api.pauseConnections();
    try {
      await waitForOffline();
      await sender.send(content);
      const queuedId = await waitForQueuedMessage(content);
      const peer = await browser.newTab();
      let releaseHistory: (() => void) | undefined;
      try {
        await peer.tab.send('Page.navigate', { url: browser.url + 'channel/' + channel });
        await until('the other tab loads its history and restores the outgoing message', async () =>
          (await delivery(queuedId, peer.tab)) === 'queued' && await peer.tab.eval<boolean>(
            `Boolean(document.querySelector(${JSON.stringify(rowSelector(channel + '-1'))}))`));
        assert.deepEqual(attemptedIds(channel), []);

        // Give both tabs a chance to claim the same send before they see its
        // receipt or the server's equivalent evidence in refreshed history.
        releaseHistory = api.delay(channel);
        api.resumeConnections();
        await Promise.all([browser.page, peer.tab].map(page =>
          page.eval("window.dispatchEvent(new Event('online'))")));
        await until('both tabs connect', () => api.sockets.size === 2);
        const saved = await until('server saves the outgoing message', () => ownMessages(channel)[0]);
        await until('both tabs show the same message sending', async () =>
          (await delivery(queuedId)) === 'sending' && (await delivery(queuedId, peer.tab)) === 'sending');
        assert.deepEqual(attemptedIds(channel), [queuedId]);
        assert.equal(saved.id, queuedId);

        api.push('message.created', saved);
        await Promise.all([waitForConfirmation(queuedId), waitForConfirmation(queuedId, peer.tab)]);
        assert.deepEqual(attemptedIds(channel), [queuedId]);
        assert.deepEqual(ownMessages(channel).map(row => row.id), [queuedId]);
      } finally {
        releaseHistory?.();
        await peer.close();
      }
    } finally {
      api.resumeConnections();
    }
  }, 45000);
});
