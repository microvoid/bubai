import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it } from 'bun:test';
import { channelApi, message, openBrowser, until } from './channel-history-fixture';

describe('Web composer nested Markdown lists & Tab/Shift+Tab (real headless Chrome)', () => {
  const api = channelApi(false, (req, headers) => {
    const { pathname } = new URL(req.url);
    const membersMatch = pathname.match(/^\/api\/channels\/([^/]+)\/members$/);
    if (membersMatch) {
      const channelId = decodeURIComponent(membersMatch[1]!);
      return Response.json(
        {
          members: [
            { id: 'm-owner', channelId, userId: 'u-owner', agentId: null, role: 'owner', autoReply: false },
            { id: 'm-agent', channelId, userId: null, agentId: 'agent', role: 'member', autoReply: false },
          ],
        },
        { headers },
      );
    }
    return undefined;
  });
  let browser: Awaited<ReturnType<typeof openBrowser>>;

  beforeAll(async () => {
    browser = await openBrowser(api.origin);
  }, 30000);

  afterAll(async () => {
    try {
      await browser?.close();
    } finally {
      api.close();
    }
  });

  async function openChannel(channel: string, width = 1360, height = 880) {
    const page = browser.page;
    await page.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await page.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    await page.send('Page.navigate', { url: 'about:blank' });
    await page.waitFor(() => page.eval("location.href === 'about:blank'"));
    await page.send('Page.navigate', { url: browser.url + 'channel/' + channel });
    await until(
      'channel ready',
      () =>
        api.connected &&
        page.eval("Boolean(document.querySelector('[data-message-id]'))") &&
        page.eval(
          "document.querySelector('.spike-editor')?.getAttribute('contenteditable') === 'true'",
        ),
      60000,
    );
  }

  async function pressKey(
    key: string,
    code: string,
    vk: number,
    options?: { shift?: boolean; text?: string },
  ) {
    const modifiers = options?.shift ? 8 : 0;
    await browser.page.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key,
      code,
      windowsVirtualKeyCode: vk,
      modifiers,
      ...(options?.text !== undefined
        ? { text: options.text, unmodifiedText: options.text }
        : {}),
    });
    await browser.page.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code,
      windowsVirtualKeyCode: vk,
      modifiers,
    });
  }

  const pressTab = (shift = false) => pressKey('Tab', 'Tab', 9, { shift });
  const pressEnter = (shift = false) =>
    pressKey('Enter', 'Enter', 13, { shift, text: '\r' });
  const pressBackspace = () => pressKey('Backspace', 'Backspace', 8);

  async function captureShot(fileName: string) {
    const dir = process.env.CAPTURE_NESTED_LIST_SHOTS_DIR;
    if (!dir) return;
    mkdirSync(dir, { recursive: true });
    const { data } = await browser.page.send<{ data: string }>('Page.captureScreenshot', {
      format: 'png',
    });
    writeFileSync(join(dir, fileName), Buffer.from(data, 'base64'));
  }

  async function setColorMode(mode: 'light' | 'dark') {
    await browser.page.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: mode }],
    });
    await browser.page.eval(`(() => {
      document.documentElement.setAttribute('data-theme', ${JSON.stringify(mode)});
      document.documentElement.classList.toggle('dark', ${JSON.stringify(mode === 'dark')});
    })()`);
    await Bun.sleep(120);
  }

  it('indents/outdents multi-level ordered & bullet lists with Tab/Shift+Tab in channel composer without losing focus, and renders nested hierarchy', async () => {
    const channel = 'nested-lists-main';
    api.data.set(channel, [
      message(channel, 1, 'Ready for structured feedback.'),
    ]);
    await openChannel(channel);
    await setColorMode('light');
    const page = browser.page;

    const editorSel = '[data-composer-dock] .spike-editor';
    await page.clickElement(editorSel);

    // Anti-case 1 (WCAG 2.1.2): In a plain paragraph, Tab MUST move focus out to the Attach file button.
    await pressTab(false);
    const focusAfterParagraphTab = await page.eval<{
      inEditor: boolean;
      activeLabel: string | null;
    }>(`(() => {
      const el = document.activeElement;
      return {
        inEditor: Boolean(el?.closest('.spike-editor')),
        activeLabel: el?.getAttribute?.('aria-label') ?? null,
      };
    })()`);
    assert.equal(focusAfterParagraphTab.inEditor, false, 'Tab in a plain paragraph must leave the editor');
    assert.equal(focusAfterParagraphTab.activeLabel, 'Attach file');

    // Focus back to composer and author a 3-level ordered + mixed bullet list
    await page.clickElement(editorSel);
    await page.send('Input.insertText', { text: '1. ' });
    await until('ordered list item created', () =>
      page.eval(`Boolean(document.querySelector('${editorSel} [data-list="ordered"]'))`),
    );
    await page.send('Input.insertText', { text: '如果' });

    // Anti-case 2: Pressing Tab on the very first item (depth 0 with no parent) must keep focus inside editor (no-op)
    await pressTab(false);
    const afterRootTab = await page.eval<{
      inEditor: boolean;
      order: string | null;
      depth: string | null;
    }>(`(() => {
      const item = document.querySelector('${editorSel} [data-list="ordered"]');
      return {
        inEditor: Boolean(document.activeElement?.closest('.spike-editor')),
        order: item?.getAttribute('data-order') ?? null,
        depth: item?.getAttribute('data-list-depth') ?? null,
      };
    })()`);
    assert.equal(afterRootTab.inEditor, true, 'Tab on root list item must not eject focus to Attach file');
    assert.equal(afterRootTab.order, '1');
    assert.equal(afterRootTab.depth, '0');

    // Shift+Enter -> `2. `, then Tab -> `a. ` (depth 1!)
    await pressEnter(true);
    await pressTab(false);
    await page.send('Input.insertText', { text: '子条件 A' });

    // Shift+Enter -> `b. `, then Tab -> `i. ` (depth 2!)
    await pressEnter(true);
    await pressTab(false);
    await page.send('Input.insertText', { text: '三级细节 1' });

    // Shift+Enter -> `ii. `, type text
    await pressEnter(true);
    await page.send('Input.insertText', { text: '三级细节 2' });

    // Shift+Enter -> empty `iii. `, then Shift+Enter steps out to `b. `, type text
    await pressEnter(true);
    await pressEnter(true);
    await page.send('Input.insertText', { text: '子条件 B' });

    // Shift+Enter -> `c. `, Tab -> depth 2, type `- ` to convert in-place to nested bullet!
    await pressEnter(true);
    await pressTab(false);
    await page.send('Input.insertText', { text: '- ' });
    await page.send('Input.insertText', { text: '混合无序补充' });

    // Shift+Enter -> empty nested bullet, Shift+Enter steps out to `c. ` (adopting parent ordered type!),
    // Shift+Enter again steps out to `2. `, type `否则`
    await pressEnter(true);
    await pressEnter(true);
    await pressEnter(true);
    await page.send('Input.insertText', { text: '否则' });

    // Verify composer DOM state: focus never escaped, markers & visual indentation scale monotonically
    const composerSnapshot = await page.eval<{
      inEditor: boolean;
      items: Array<{
        list: string | null;
        order: string | null;
        depth: string | null;
        text: string;
        marginLeft: number;
      }>;
    }>(`(() => {
      const items = Array.from(document.querySelectorAll('${editorSel} [data-list]')).map((el) => ({
        list: el.getAttribute('data-list'),
        order: el.getAttribute('data-order'),
        depth: el.getAttribute('data-list-depth'),
        text: (el.textContent || '').trim(),
        marginLeft: parseFloat(getComputedStyle(el).marginLeft),
      }));
      return {
        inEditor: Boolean(document.activeElement?.closest('.spike-editor')),
        items,
      };
    })()`);

    assert.equal(composerSnapshot.inEditor, true);
    assert.deepEqual(
      composerSnapshot.items.map((it) => [it.list, it.order, it.depth, it.text]),
      [
        ['ordered', '1', '0', '如果'],
        ['ordered', 'a', '1', '子条件 A'],
        ['ordered', 'i', '2', '三级细节 1'],
        ['ordered', 'ii', '2', '三级细节 2'],
        ['ordered', 'b', '1', '子条件 B'],
        ['bullet', null, '2', '混合无序补充'],
        ['ordered', '2', '0', '否则'],
      ],
    );
    assert.ok(
      composerSnapshot.items[1]!.marginLeft > composerSnapshot.items[0]!.marginLeft + 12,
      'Depth 1 must visually indent beyond depth 0',
    );
    assert.ok(
      composerSnapshot.items[2]!.marginLeft > composerSnapshot.items[1]!.marginLeft + 12,
      'Depth 2 must visually indent beyond depth 1',
    );

    // Open Aa formatting bar to verify Increase/Decrease indent controls & capture Light composer screenshot
    await page.clickElement('[data-composer-dock] button[aria-label="Toggle formatting"]');
    await until('formatting indent buttons visible', () =>
      page.eval(`Boolean(document.querySelector('[data-composer-dock] button[aria-label="Increase indent"]'))`),
    );
    const toolbarState = await page.eval<{
      canIndent: boolean;
      canOutdent: boolean;
      indentTitle: string | null;
      outdentTitle: string | null;
    }>(`(() => {
      const inc = document.querySelector('[data-composer-dock] button[aria-label="Increase indent"]');
      const dec = document.querySelector('[data-composer-dock] button[aria-label="Decrease indent"]');
      return {
        canIndent: Boolean(inc && !inc.disabled),
        canOutdent: Boolean(dec && !dec.disabled),
        indentTitle: inc?.getAttribute('title') ?? null,
        outdentTitle: dec?.getAttribute('title') ?? null,
      };
    })()`);
    // Cursor is on item `2. 否则` (depth 0 after item 1) -> both Indent and Outdent are enabled!
    assert.equal(toolbarState.canIndent, true);
    assert.equal(toolbarState.canOutdent, true);

    // Move pointer to neutral area so hover tooltips don't obscure the composer, then capture Light screenshot
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 8, y: 8 });
    await Bun.sleep(200);
    await captureShot('01-composer-nested-light.png');

    // Test clicking Indent then Outdent toolbar buttons directly (mobile/touch path)
    await page.clickElement('[data-composer-dock] button[aria-label="Increase indent"]');
    await until('last item indented to c.', () =>
      page.eval(`(() => {
        const items = document.querySelectorAll('${editorSel} [data-list]');
        const last = items[items.length - 1];
        return last?.getAttribute('data-order') === 'c' && last?.getAttribute('data-list-depth') === '1';
      })()`),
    );
    await page.clickElement('[data-composer-dock] button[aria-label="Decrease indent"]');
    await until('last item outdented back to 2.', () =>
      page.eval(`(() => {
        const items = document.querySelectorAll('${editorSel} [data-list]');
        const last = items[items.length - 1];
        return last?.getAttribute('data-order') === '2' && last?.getAttribute('data-list-depth') === '0';
      })()`),
    );

    // Send the message via Enter and verify exact serialized Markdown & rendered DOM hierarchy
    await pressEnter(false);
    const sent = await until(
      'message saved on fixture',
      () => api.data.get(channel)!.find((row) => row.senderId === api.viewerId),
      10000,
    );
    assert.equal(
      sent.content,
      [
        '1. 如果',
        '   1. 子条件 A',
        '      1. 三级细节 1',
        '      2. 三级细节 2',
        '   2. 子条件 B',
        '      - 混合无序补充',
        '2. 否则',
      ].join('\n'),
    );

    // Verify rendered Markdown message in timeline displays decimal -> lower-alpha -> lower-roman + nested ul
    const rendered = await until(
      'rendered multi-level list in message bubble',
      () =>
        page.eval<{
          ol1Style: string;
          ol2Style: string;
          ol3Style: string;
          ulNestedStyle: string;
          liTexts: string[];
        } | null>(`(() => {
          const row = document.querySelector('[data-message-id="${sent.id}"]');
          if (!row) return null;
          const ol1 = row.querySelector('ol');
          const ol2 = ol1?.querySelector('ol');
          const ol3 = ol2?.querySelector('ol');
          const ulNested = ol2?.querySelector('ul');
          if (!ol1 || !ol2 || !ol3 || !ulNested) return null;
          return {
            ol1Style: getComputedStyle(ol1).listStyleType,
            ol2Style: getComputedStyle(ol2).listStyleType,
            ol3Style: getComputedStyle(ol3).listStyleType,
            ulNestedStyle: getComputedStyle(ulNested).listStyleType,
            liTexts: Array.from(row.querySelectorAll('li')).map((li) => li.childNodes[0]?.textContent?.trim() ?? ''),
          };
        })()`),
      10000,
    );
    assert.equal(rendered.ol1Style, 'decimal');
    assert.equal(rendered.ol2Style, 'lower-alpha');
    assert.equal(rendered.ol3Style, 'lower-roman');
    assert.equal(rendered.ulNestedStyle, 'square');

    // Verify Dark mode rendering + pasted nested Markdown with @mention at depth 2
    await setColorMode('dark');
    const nestedWithMentionMd = [
      '1. 需求梳理',
      '   1. 核心路径',
      '      1. @Agent 确认三级嵌套 @mention 渲染',
      '   - 补充检查',
      '     - 二级无序',
      '       - 三级无序',
      '2. 回归验证',
    ].join('\n');
    await page.clickElement(editorSel);
    await page.eval(`(() => {
      const editor = document.querySelector('${editorSel}');
      const dt = new DataTransfer();
      dt.setData('text/plain', ${JSON.stringify(nestedWithMentionMd)});
      editor.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    })()`);
    await until('pasted multi-level list parsed into composer', () =>
      page.eval(`document.querySelectorAll('${editorSel} [data-list]').length === 7`),
    );

    // Close Aa bar so we also inspect clean default composer in dark mode
    await page.clickElement('[data-composer-dock] button[aria-label="Close formatting"]');
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 8, y: 8 });
    await Bun.sleep(220);
    await captureShot('02-channel-rendered-and-composer-dark.png');

    await page.clickElement('[data-composer-dock] button[aria-label="Send message"]');
    const secondSent = await until(
      'second message saved',
      () => api.data.get(channel)!.filter((row) => row.senderId === api.viewerId)[1],
      10000,
    );

    const mentionAndBullets = await until(
      'depth-2 mention pill and nested bullet styles rendered',
      () =>
        page.eval<{
          mentionPillText: string | null;
          ulDepth1Style: string | null;
          ulDepth2Style: string | null;
          ulDepth3Style: string | null;
        } | null>(`(() => {
          const row = document.querySelector('[data-message-id="${secondSent.id}"]');
          if (!row) return null;
          const pill = row.querySelector('ol ol ol li [data-mention-id="agent"]');
          const ul1 = row.querySelector('ol > li > ul');
          const ul2 = ul1?.querySelector('ul');
          const ul3 = ul2?.querySelector('ul');
          if (!pill || !ul1 || !ul2 || !ul3) return null;
          return {
            mentionPillText: pill.textContent,
            ulDepth1Style: getComputedStyle(ul1).listStyleType,
            ulDepth2Style: getComputedStyle(ul2).listStyleType,
            ulDepth3Style: getComputedStyle(ul3).listStyleType,
          };
        })()`),
      10000,
    );
    assert.equal(mentionAndBullets.mentionPillText, '@Agent');
    assert.equal(mentionAndBullets.ulDepth1Style, 'circle');
    assert.equal(mentionAndBullets.ulDepth2Style, 'square');
    assert.equal(mentionAndBullets.ulDepth3Style, 'disc');
    await captureShot('04-channel-rendered-mention-dark.png');

    assert.deepEqual(page.consoleErrors, []);
  }, 90000);

  it('supports Tab/Shift+Tab and Backspace outdent inside the Thread drawer composer', async () => {
    const channel = 'nested-lists-thread';
    const root = { ...message(channel, 1, 'Thread root for nested list verification'), replyCount: 1 };
    api.data.set(channel, [
      root,
      { ...message(channel, 2, 'Existing reply'), threadId: root.id },
    ]);
    await openChannel(channel);
    await setColorMode('light');
    const page = browser.page;

    await page.clickElement('[data-thread-summary]');
    const threadEditor = '[data-details-sheet-surface] [data-composer-dock] .spike-editor';
    await until('thread composer ready', () =>
      page.eval(`document.querySelector('${threadEditor}')?.getAttribute('contenteditable') === 'true'`),
    );

    await page.clickElement(threadEditor);
    await page.send('Input.insertText', { text: '1. ' });
    await page.send('Input.insertText', { text: '话题一级' });
    await pressEnter(true);
    await pressTab(false);
    await page.send('Input.insertText', { text: '话题二级' });
    await pressEnter(true);
    await pressTab(false);
    await page.send('Input.insertText', { text: '话题三级' });

    // Shift+Tab outdents `话题三级` from depth 2 -> depth 1 (`b.`) while keeping focus in thread composer
    await pressTab(true);
    const afterShiftTab = await page.eval<{
      inThreadEditor: boolean;
      orders: Array<[string | null, string | null]>;
    }>(`(() => {
      const items = Array.from(document.querySelectorAll('${threadEditor} [data-list]'));
      return {
        inThreadEditor: Boolean(document.activeElement?.closest('${threadEditor}')),
        orders: items.map((el) => [el.getAttribute('data-order'), el.getAttribute('data-list-depth')]),
      };
    })()`);
    assert.equal(afterShiftTab.inThreadEditor, true);
    assert.deepEqual(afterShiftTab.orders, [
      ['1', '0'],
      ['a', '1'],
      ['b', '1'],
    ]);

    // Shift+Enter creates empty `c.`, Backspace outdents to `2.`, Backspace again exits to paragraph
    await pressEnter(true);
    await pressBackspace();
    const afterFirstBs = await page.eval<[string | null, string | null]>(`(() => {
      const items = document.querySelectorAll('${threadEditor} [data-list]');
      const last = items[items.length - 1];
      return [last?.getAttribute('data-order') ?? null, last?.getAttribute('data-list-depth') ?? null];
    })()`);
    assert.deepEqual(afterFirstBs, ['2', '0']);

    await pressBackspace();
    await page.send('Input.insertText', { text: '正文收尾' });
    await pressEnter(false);

    const savedReply = await until(
      'thread reply saved',
      () =>
        api.data
          .get(channel)!
          .find((row) => row.senderId === api.viewerId && row.threadId === root.id),
      10000,
    );
    assert.equal(savedReply.content, '1. 话题一级\n   1. 话题二级\n   2. 话题三级\n\n正文收尾');

    const threadRendered = await until(
      'thread reply rendered with nested ol and separate trailing paragraph',
      () =>
        page.eval<{ hasNestedOl: boolean; trailingParaText: string | null } | null>(`(() => {
          const row = document.querySelector('[data-details-sheet-surface] [data-message-id="${savedReply.id}"]');
          if (!row) return null;
          const nestedOl = row.querySelector('ol ol');
          const lastP = row.querySelector('ol + p');
          if (!nestedOl || !lastP) return null;
          return {
            hasNestedOl: true,
            trailingParaText: (lastP.textContent || '').trim(),
          };
        })()`),
      10000,
    );
    assert.equal(threadRendered.hasNestedOl, true);
    assert.equal(threadRendered.trailingParaText, '正文收尾');
    await captureShot('03-thread-nested-light.png');

    assert.deepEqual(page.consoleErrors, []);
  }, 90000);
});
