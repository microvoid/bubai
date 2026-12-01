import assert from 'node:assert/strict';
import type { CdpSession } from './browser-cdp';

export type UiCheckpoint = (step: string, observation?: Record<string, unknown>) => Promise<void>;
const q = JSON.stringify;
const composer = '[data-message-composer]';
const editor = composer + ' .spike-editor';

// Only poll observations. The runner never retries a click, a submission or a turn.
async function uiStep<T>(
  id: string, onStep: UiCheckpoint | undefined, action: () => Promise<T>,
  observation?: (value: T) => Record<string, unknown>,
): Promise<T> {
  try {
    const result = await action();
    await onStep?.(id, observation?.(result));
    return result;
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    try { await onStep?.(id + '-failed', { error: detail }); } catch (evidenceError) {
      console.error('Could not capture UI failure evidence:', evidenceError);
    }
    throw new Error(id + ': ' + detail, { cause });
  }
}

async function clickTextButton(browser: CdpSession, selector: string, label: string) {
  const point = await browser.waitFor(() => browser.eval<{ x: number; y: number } | null>(`(() => {
    const matches = Array.from(document.querySelectorAll(${q(selector)})).filter(el =>
      (el.querySelector('.navigation-item-label')?.innerText ?? el.innerText).trim() === ${q(label)} && el.getClientRects().length);
    if (matches.length > 1) throw new Error('Ambiguous visible button: ' + ${q(label)});
    const el = matches[0];
    if (!el || el.disabled) return null;
    el.scrollIntoView({block: 'nearest'});
    const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
    return el.contains(document.elementFromPoint(x,y)) ? {x,y} : null;
  })()`), 15000);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await browser.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
  }
}

export async function createChannel(browser: CdpSession, name: string, onStep?: UiCheckpoint): Promise<string> {
  await uiStep('open-new-options', onStep, () => browser.clickElement('button[aria-label="New options"]'));
  await uiStep('open-create-channel', onStep, () => clickTextButton(browser, '[role="menuitem"]', 'New channel'));
  const input = 'input[placeholder="channel-name"]';
  await uiStep('fill-channel-name', onStep, async () => {
    await browser.clickElement(input);
    await browser.send('Input.insertText', { text: name });
    assert.equal(await browser.eval(`document.querySelector(${q(input)})?.value`), name);
  }, () => ({ name }));
  return uiStep('create-channel', onStep, async () => {
    for (const type of ['keyDown', 'keyUp']) {
      await browser.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13,
        ...(type === 'keyDown' && { text: '\r', unmodifiedText: '\r' }),
      });
    }
    return browser.waitFor(() => browser.eval<string | null>(`(() => {
      const error = document.querySelector('form:has(input[placeholder="channel-name"]) [role="alert"]');
      if (error) throw new Error(error.innerText);
      const selected = document.querySelector('[data-channel-id] button[aria-current="page"]');
      if (selected?.querySelector('.navigation-item-label')?.textContent !== ${q(name)}) return null;
      const id = selected.closest('[data-channel-id]').dataset.channelId;
      return document.querySelector(${q(editor)}) && new URLSearchParams(location.hash.slice(1)).get('channel') === id ? id : null;
    })()`), 30000);
  }, channelId => ({ name, channelId }));
}

export async function inspectAgentProfile(browser: CdpSession, agentName: string, onStep?: UiCheckpoint) {
  await uiStep('open-agent-directory', onStep, () => browser.clickElement('button[data-app="agents"]'));
  await uiStep('open-agent-profile', onStep, () =>
    browser.clickElement('main[aria-label="Agents"] button[aria-label=' + q(agentName) + ']'));
  let readError: unknown;
  try {
    return await uiStep('read-agent-profile', onStep, () => browser.waitFor(async () => {
      const rendered = await browser.eval<{ error?: string; displayName?: string; description?: string } | null>(`(() => {
        const panel = document.querySelector('aside[aria-label="Agent details"]');
        const failed = panel?.querySelector('[class*="emptyBlock"] > span');
        if (failed) return {error:failed.innerText};
        const name = panel?.querySelector('h2[class*="heroName"]');
        if (!name || name.innerText !== ${q(agentName)}) return null;
        const description = name.parentElement.parentElement.querySelector('p[class*="heroDescription"]');
        return {displayName:name.innerText,description:description?.innerText ?? ''};
      })()`);
      if (rendered?.error) throw new Error(rendered.error);
      if (!rendered?.displayName) return null;
      return { displayName: rendered.displayName, description: rendered.description ?? '' };
    }, 20000), result => result);
  } catch (error) {
    readError = error;
    throw error;
  } finally {
    try {
      await uiStep('close-agent-profile', onStep, async () => {
        await browser.clickElement('button[aria-label="Close agent profile"]');
        await browser.waitFor(() => browser.eval('!document.querySelector(\'aside[aria-label="Agent details"]\')'));
        await browser.clickElement('button[data-app="messages"]');
      });
    } catch (closeError) {
      if (readError) throw new AggregateError([readError, closeError], String(readError) + ' / ' + String(closeError));
      throw closeError;
    }
  }
}

export type PresetUiReply = { messageId: string; status: 'completed'; reply: string };

export async function chatWithAgent(browser: CdpSession, {
  agentName, prompt, timeoutMs = 180000, onStep,
}: { agentName: string; prompt: string; timeoutMs?: number; onStep?: UiCheckpoint }): Promise<PresetUiReply> {
  const before = await browser.eval<string[]>("Array.from(document.querySelectorAll('[data-message-id]'), el => el.dataset.messageId)");
  await uiStep('open-mentions', onStep, async () => {
    await browser.clickElement(editor);
    await browser.send('Input.insertText', { text: '@' + agentName.split(/\s+/)[0] });
    await browser.waitFor(() => browser.eval('!!document.querySelector("[data-mention]")'));
  });
  const selected = await uiStep('select-agent', onStep, async () => {
    const option = await browser.waitFor(() => browser.eval<{ agentId: string; outside: boolean } | null>(`(() => {
      const options = Array.from(document.querySelectorAll('[data-mention] [data-completion-id]')).filter(el =>
        el.querySelector('[data-completion-label] > span > span')?.textContent === ${q(agentName)});
      if (options.length > 1) throw new Error('Several mention results match ' + ${q(agentName)});
      const el = options[0];
      return el ? {agentId: el.dataset.completionId, outside: el.hasAttribute('data-outside-channel')} : null;
    })()`), 15000);
    await browser.clickElement(`[data-mention] [data-completion-id=${q(option.agentId)}]`);
    return option;
  }, option => ({ agentName, ...option }));
  await uiStep('compose-message', onStep, async () => {
    await browser.send('Input.insertText', { text: ' ' + prompt });
    await browser.waitFor(() => browser.eval(`document.querySelector(${q(editor)})?.textContent.includes(${q(prompt)})`));
  }, () => ({ prompt, agentName }));
  await uiStep('send-message', onStep, () => browser.clickElement(composer + ' button[aria-label="Send message"]'));
  if (selected.outside) {
    await uiStep('review-channel-invitation', onStep, () => browser.waitFor(() => browser.eval(
      `document.querySelector('[role="alertdialog"]')?.innerText.includes(${q(agentName)})`,
    )));
    await uiStep('invite-and-send', onStep, async () => {
      await clickTextButton(browser, '[role="alertdialog"] button', '邀请并发送');
      await browser.waitFor(() => browser.eval(`(() => {
        const dialog = document.querySelector('[role="alertdialog"]');
        const error = dialog?.querySelector('.buzz-dialog-body p');
        if (error) throw new Error(error.innerText);
        return !dialog;
      })()`), 20000);
    });
  }
  // A pure-text completed reply has no status card. The app renders its Markdown
  // after completion; an in-flight response renders just a connecting/running card.
  return uiStep('observe-agent-reply', onStep, () => browser.waitFor(() =>
    browser.eval<PresetUiReply | null>(`(() => {
      const sendError = document.querySelector('[data-composer-error]');
      if (sendError) throw new Error(sendError.innerText);
      const pending = document.querySelector('[data-ask-id]');
      if (pending) throw new Error('User approval required: ' + pending.innerText);
      const before = new Set(${q(before)});
      const rows = Array.from(document.querySelectorAll('[data-message-id]')).filter(el => !before.has(el.dataset.messageId));
      const agentSelector = ${q('button[title=' + q('查看 ' + agentName + ' 详情') + ']')};
      const replyRow = rows.find(el => el.querySelector(agentSelector));
      if (!replyRow) return null;
      const progress = replyRow.querySelector('[data-tone][class*="root"]');
      const content = replyRow.querySelector('[class*="messageBubble"] [class*="_text_"]')?.innerText?.trim();
      if (progress?.hasAttribute('data-abnormal')) throw new Error(replyRow.innerText);
      if (progress && progress.dataset.tone !== 'completed') return null;
      if (!content) return null;
      return {messageId:replyRow.dataset.messageId,status:'completed',reply:content};
    })()`), timeoutMs), result => result);
}
