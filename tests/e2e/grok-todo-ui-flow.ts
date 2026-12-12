import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { BubaiClient, ChatMessage } from '../../packages/chat-client/src';
import { CdpSession } from './browser-cdp';

type TodoUiOptions = {
  browser: CdpSession;
  sdk: BubaiClient;
  channelId: string;
  agentId: string;
  ownerId: string;
  workspace: string;
  attachmentPath: string;
  prompts: readonly [string, string, string];
  replyMarkers: readonly [string, string, string];
};

const threadPanel = 'aside[aria-label="Thread"]';
const row = (id: string) => `[data-message-id=${JSON.stringify(id)}]`;
const q = JSON.stringify;

async function attach(browser: CdpSession, file: string) {
  const selector = '[data-message-composer] input[type="file"]';
  await browser.waitFor(() => browser.eval(`!!document.querySelector(${q(selector)})`), 30000);
  const { root } = await browser.send('DOM.getDocument');
  const { nodeId } = await browser.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  assert.ok(nodeId, 'Attachment file input is present');
  await browser.send('DOM.setFileInputFiles', { nodeId, files: [file] });
  await browser.waitFor(() => browser.eval(`document.querySelector('[data-message-composer][data-attachments]')?.innerText.includes(${q(path.basename(file))})`), 30000);
}

async function compose(o: TodoUiOptions, prompt: string, threaded: boolean) {
  const selector = (threaded ? threadPanel + ' ' : '') + '[data-message-composer]';
  await o.browser.clickElement(selector + ' .spike-editor');
  await o.browser.send('Input.insertText', { text: '@' });
  await o.browser.clickElement(`[data-mention] [data-completion-id=${q(o.agentId)}]`);
  await o.browser.send('Input.insertText', { text: ' ' + prompt });
  await o.browser.waitFor(() => o.browser.eval(`document.querySelector(${q(selector + ' .spike-editor')})?.textContent.includes(${q(prompt)})`));
  await o.browser.clickElement(selector + ' button[aria-label="Send message"]');
}

async function openReply(browser: CdpSession, id: string, quote = false) {
  const selector = (quote ? threadPanel + ' ' : '') + row(id);
  const btnSel = selector + (quote ? ' button[aria-label="Reply to message"]' : ' button[aria-label="Reply in thread"]');
  await browser.waitFor(async () => {
    const point = await browser.eval<{ x: number; y: number } | null>(`(() => {
      const el = document.querySelector(${q(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) return null;
      return { x: r.x + Math.min(80, r.width / 2), y: r.y + Math.min(20, r.height / 2) };
    })()`);
    if (!point) return false;
    await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    return browser.eval<boolean>(`(() => {
      const btn = document.querySelector(${q(btnSel)});
      return Boolean(btn && getComputedStyle(btn).pointerEvents !== 'none');
    })()`);
  }, 10000);
  await browser.clickElement(btnSel);
  const target = threadPanel + (quote ? ' [data-reply-context]' : ' .spike-editor');
  await browser.waitFor(() => browser.eval(`!!document.querySelector(${q(target)})`));
}

// Inspect the exact arguments presented by the permission card before clicking.
// In particular the recording cannot grant an arbitrary shell command.
async function checkTool(question: string, o: TodoUiOptions) {
  const start = question.indexOf('\n{');
  assert.ok(start !== -1, 'Permission card must show Grok tool arguments');
  const input = JSON.parse(question.slice(start + 1));
  const filename = input.file_path ?? input.target_file;
  const variant = String(input.variant ?? '');
  if (['Write', 'Edit', 'Read'].includes(variant) && typeof filename === 'string') {
    const absolute = path.resolve(o.workspace, filename);
    if (absolute === path.join(o.workspace, 'todo/index.html')) return;
    // The bridge persists incoming attachments under <stateDir>/attachments/<channel>/<msg>/<idx>/<name>
    // (or legacy per-turn tmp/bub-turn-*/0-<name>).
    const expectedBase = path.basename(o.attachmentPath);
    if (variant === 'Read' && (path.basename(absolute) === expectedBase || path.basename(absolute) === '0-' + expectedBase)) {
      const staged = await realpath(absolute);
      const testRoot = await realpath(path.dirname(o.workspace));
      const inPersistedStore = staged.startsWith(path.join(testRoot, 'config', 'attachments') + path.sep);
      const inLegacyTmp = path.dirname(path.dirname(staged)) === path.join(testRoot, 'tmp') &&
        path.basename(path.dirname(staged)).startsWith('bub-turn-');
      if ((inPersistedStore || inLegacyTmp) && (await readFile(staged)).equals(await readFile(o.attachmentPath))) return;
    }
  }
  if (variant === 'Bash' && ['mkdir todo', 'mkdir -p todo', 'mkdir -p ./todo'].includes(input.command)) return;
  throw new Error(`Unexpected Grok permission: ${variant} ${String(filename ?? input.command ?? '').slice(0, 320)}`);
}

async function clickPermission(o: TodoUiOptions, threaded: boolean) {
  const prefix = threaded ? threadPanel + ' ' : '';
  const found = await o.browser.eval<{ id: string; question: string; index: number } | null>(`(() => {
    for (const card of document.querySelectorAll(${q(prefix + '[data-ask-id]')})) {
      const buttons = Array.from(card.querySelectorAll('button'));
      const index = buttons.findIndex(b => b.textContent.trim() === '仅允许这一次' && !b.disabled);
      if (index >= 0) return {id:card.dataset.askId,question:card.querySelector('.text-caption')?.textContent || '',index};
    }
    return null;
  })()`);
  if (!found) return;
  await checkTool(found.question, o);
  const selector = `${prefix}[data-ask-id=${q(found.id)}] button:nth-of-type(${found.index + 1})`;
  await o.browser.clickElement(selector);
  await o.browser.waitFor(() => o.browser.eval(`!document.querySelector(${q(prefix + '[data-ask-id=' + q(found.id) + ']')})`), 12000);
}

async function channelRows(o: TodoUiOptions) {
  return (await o.sdk.getChannelMessages(o.channelId)).messages;
}

async function runTurn(o: TodoUiOptions, index: number, threadId?: string, quotedId?: string) {
  const label = ['upload requirements', 'create Todo project', 'refine project in the same thread'][index];
  const getRows = threadId ? async () => (await o.sdk.getThread(o.channelId, threadId)).replies : () => channelRows(o);
  const old = new Set((await getRows()).map(m => m.id));
  const t0 = Date.now();
  console.log('Grok Todo UI:', label);
  await compose(o, o.prompts[index], Boolean(threadId));
  let state = 'no server message';
  const job = await o.browser.waitFor(async () => {
    await clickPermission(o, Boolean(threadId));
    const added = (await getRows()).filter(m => !old.has(m.id));
    const user = added.filter(m => m.senderRole === 'human');
    const agent = added.filter(m => m.senderRole === 'agent');
    assert.ok(user.length <= 1 && agent.length <= 1, 'Sending once created duplicate messages');
    state = `${user.length} human, ${agent.length} agent, ${agent[0]?.card?.status || 'no card'}`;
    if (!agent.length || !user.length) return null;
    const status = agent[0].card?.status;
    if (!status || ['running','waiting_approval'].includes(status)) return null;
    assert.equal(status, 'completed', `${label}: ${agent[0].content}`);
    assert.equal(agent[0].senderId, o.agentId);
    assert.equal(user[0].senderId, o.ownerId);
    assert.ok(user[0].content.includes(o.prompts[index]), 'Sent user text was saved');
    assert.equal(agent[0].threadId || undefined, threadId);
    assert.equal(user[0].threadId || undefined, threadId);
    if (quotedId) assert.equal(user[0].replyToId, quotedId, 'Targeted reply must keep its quote');
    return { human: user[0], agent: agent[0] };
  }, 300000).catch(error => { throw new Error(`${label} (${state})`, { cause: error }); });
  const prefix = threadId ? threadPanel + ' ' : '';
  const agentRow = prefix + row(job.agent.id);
  const marker = o.replyMarkers[index];
  assert.ok(job.agent.content.includes(marker), `Grok response missing ${marker}: ${job.agent.content.slice(0,300)}`);
  await o.browser.waitFor(() => o.browser.eval(`document.querySelector(${q(agentRow)})?.innerText.includes(${q(marker)})`), 15000);
  if (index === 0) {
    assert.deepEqual(job.human.attachments?.map(a => a.name), [path.basename(o.attachmentPath)]);
    const download = row(job.human.id) + ' [data-message-attachments] a[download]';
    await o.browser.waitFor(() => o.browser.eval(`document.querySelector(${q(download)})?.getAttribute('download') === ${q(path.basename(o.attachmentPath))}`));
  }
  if (quotedId) {
    const quote = prefix + row(job.human.id) + ` [data-reply-target-id=${q(quotedId)}]`;
    await o.browser.waitFor(() => o.browser.eval(`!!document.querySelector(${q(quote)})`));
  }
  console.log('Grok Todo UI completed:', label, Math.round((Date.now() - t0) / 1000) + 's');
  return job.agent;
}

export async function runGrokTodoUi(o: TodoUiOptions): Promise<[ChatMessage, ChatMessage, ChatMessage]> {
  await attach(o.browser, o.attachmentPath);
  const plan = await runTurn(o, 0);
  await openReply(o.browser, plan.id);
  const implementation = await runTurn(o, 1, plan.id);
  const todoFile = path.join(o.workspace, 'todo/index.html');
  const firstVersion = await readFile(todoFile, 'utf8');
  assert.ok(firstVersion.trim(), 'Implementation turn created a non-empty project');
  await openReply(o.browser, implementation.id, true);
  const revision = await runTurn(o, 2, plan.id, implementation.id);
  assert.notEqual(await readFile(todoFile, 'utf8'), firstVersion, 'The follow-up changed the actual project');
  const thread = await o.sdk.getThread(o.channelId, plan.id);
  assert.deepEqual(thread.replies.filter(m => m.senderRole === 'agent').map(m => m.id), [implementation.id, revision.id]);
  const timeline = await channelRows(o);
  assert.deepEqual(timeline.filter(m => m.senderId === o.agentId).map(m => m.id), [plan.id], 'Thread replies leaked into channel');
  return [plan, implementation, revision];
}

export async function verifyTodoPage(browser: CdpSession, url: string, initialTask: string) {
  const task = 'Check the completed Todo project';
  await browser.send('Page.navigate', { url });
  await browser.waitFor(() => browser.eval(`Array.from(document.querySelectorAll('li')).some(li => li.textContent.includes(${q(initialTask)}))`));
  await browser.clickElement('#new-todo');
  await browser.send('Input.insertText', { text: task });
  await browser.clickElement('#add-todo');
  const findTask = `Array.from(document.querySelectorAll('li')).find(li => li.textContent.includes(${q(task)}))`;
  // Derive each selector from the freshly rendered list, including after reload.
  async function taskSelector() {
    const nth = await browser.waitFor(() => browser.eval<number>(`(() => {const li = ${findTask};return li && 1+Array.from(li.parentElement.children).indexOf(li)})()`));
    return `li:nth-child(${nth})`;
  }
  async function reload() {
    const oldDocument = await browser.eval<number>('performance.timeOrigin');
    await browser.send('Page.reload');
    await browser.waitFor(() => browser.eval(`performance.timeOrigin !== ${oldDocument} && document.readyState === 'complete'`));
  }
  await browser.clickElement(await taskSelector() + ' input[type="checkbox"]');
  await browser.waitFor(() => browser.eval(`(${findTask})?.querySelector('input[type=checkbox]')?.checked`));
  await reload();
  await browser.waitFor(() => browser.eval(`document.readyState === 'complete' && (${findTask})?.querySelector('input[type=checkbox]')?.checked`));
  await browser.clickElement(await taskSelector() + ' button');
  await browser.waitFor(() => browser.eval(`!(${findTask})`));
  await reload();
  await browser.waitFor(() => browser.eval(`document.readyState === 'complete' && document.querySelector('#new-todo') && !(${findTask}) && document.body.innerText.includes(${q(initialTask)})`));
}
