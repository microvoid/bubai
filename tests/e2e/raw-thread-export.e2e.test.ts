import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it } from 'bun:test';
import {
  assertNoSeriousAxeViolations,
  runAxeAudit,
  setColorMode,
  setViewport,
} from './a11y-audit';
import { channelApi, message, openBrowser, until } from './channel-history-fixture';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];
const SCREENSHOT_DIR = process.env.E2E_SCREENSHOT_DIR?.trim() || '';

const SAMPLE_CODEX_SESSION_ID = '01a2541e-b1c9-75f0-8230-39bfbd22b2c7';
const SAMPLE_CODEX_FILENAME = `codex-thread-${SAMPLE_CODEX_SESSION_ID}.json`;
const SAMPLE_CODEX_THREAD = {
  id: SAMPLE_CODEX_SESSION_ID,
  model: 'gpt-6.2-astra',
  modelProvider: 'openai',
  cwd: '/Users/bytedance/Projects/github/bubai',
  turns: [
    {
      id: 'turn-1',
      status: 'completed',
      items: [
        { type: 'userMessage', id: 'item-1', text: 'Inspect raw thread export end-to-end' },
        { type: 'reasoning', id: 'item-2', summary: ['Check gateway RPC chunking and RBAC'] },
        { type: 'commandExecution', id: 'item-3', command: 'pnpm --filter @bubai/api test', exitCode: 0 },
        { type: 'agentMessage', id: 'item-4', text: 'All tests passed.' },
      ],
    },
  ],
};
const SAMPLE_CODEX_JSON = JSON.stringify(SAMPLE_CODEX_THREAD, null, 2);

async function installRuntimeErrorCollector(
  page: Awaited<ReturnType<typeof openBrowser>>['page'],
  locale?: string,
) {
  await page.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      ${locale ? `try { localStorage.setItem('bubai-locale.v1', ${JSON.stringify(locale)}); } catch {}` : ''}
      window.__e2eRuntimeErrors = [];
      window.addEventListener('error', (e) => {
        const msg = e.message || String(e.error || 'unknown');
        if (/ResizeObserver loop/i.test(msg)) return;
        window.__e2eRuntimeErrors.push('error: ' + msg);
      });
      window.addEventListener('unhandledrejection', (e) => {
        window.__e2eRuntimeErrors.push('rejection: ' + String(e.reason || 'unknown'));
      });
      const origErr = console.error.bind(console);
      console.error = (...args) => {
        const msg = args.map((a) => (typeof a === 'string' ? a : String(a))).join(' ');
        if (!/chrome-extension:\\/\\//i.test(msg)) {
          window.__e2eRuntimeErrors.push('console.error: ' + msg);
        }
        origErr(...args);
      };
    })()`,
  });
}

async function readRuntimeErrors(page: Awaited<ReturnType<typeof openBrowser>>['page']): Promise<string[]> {
  return await page.eval<string[]>(`Array.isArray(window.__e2eRuntimeErrors) ? window.__e2eRuntimeErrors : []`);
}

async function saveScreenshot(page: Awaited<ReturnType<typeof openBrowser>>['page'], filename: string) {
  if (!SCREENSHOT_DIR) return;
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const shot = await page.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(SCREENSHOT_DIR, filename), Buffer.from(shot.data, 'base64'));
}

describe('Raw Thread JSON export (copy & download) E2E', () => {
  const exportHits: string[] = [];

  const api = channelApi(false, (request, cors) => {
    const url = new URL(request.url);
    const { pathname } = url;
    const exposedCors = {
      ...cors,
      'Access-Control-Expose-Headers':
        'Content-Disposition, X-Bubai-Filename, X-Bubai-Cli-Id, X-Bubai-Session-Id, X-Bubai-Thread-Format',
    };

    if (pathname === '/api/bootstrap') {
      return Response.json(
        {
          channels: [
            {
              id: 'raw-export',
              name: 'bubai-bugfix',
              kind: 'channel',
              topic: 'Raw thread export E2E',
              unreadCount: 0,
              lastReadAt: Date.now(),
              createdAt: 1,
            },
          ],
          participants: [
            { id: 'u-owner', name: 'whistleryz', role: 'human', status: 'online' },
            {
              id: 'agent-codex',
              name: 'CodexApp 6.2Astra',
              role: 'agent',
              status: 'online',
              cliId: 'codex-app',
              workingDir: '/Users/bytedance/Projects/github/bubai',
            },
            {
              id: 'agent-offline',
              name: 'Offline Codex Bot',
              role: 'agent',
              status: 'offline',
              cliId: 'codex',
            },
            {
              id: 'agent-forbidden',
              name: 'Teammate Codex Bot',
              role: 'agent',
              status: 'online',
              cliId: 'codex-app',
            },
          ],
          sessions: [],
          asks: [],
        },
        { headers: exposedCors },
      );
    }

    const exportMatch = pathname.match(/^\/api\/messages\/([^/]+)\/raw-thread$/);
    if (exportMatch) {
      const messageId = exportMatch[1]!;
      exportHits.push(messageId);
      if (messageId === 'raw-export-1') {
        return new Response(SAMPLE_CODEX_JSON, {
          status: 200,
          headers: {
            ...exposedCors,
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Bubai-Filename': SAMPLE_CODEX_FILENAME,
            'X-Bubai-Cli-Id': 'codex-app',
            'X-Bubai-Session-Id': SAMPLE_CODEX_SESSION_ID,
            'X-Bubai-Thread-Format': 'codex-thread-json',
            ...(url.searchParams.get('download') === '1'
              ? { 'Content-Disposition': `attachment; filename="${SAMPLE_CODEX_FILENAME}"` }
              : {}),
          },
        });
      }
      if (messageId === 'raw-export-2') {
        return Response.json(
          { code: 'BOT_OFFLINE', error: 'Agent is offline' },
          { status: 409, headers: exposedCors },
        );
      }
      if (messageId === 'raw-export-3') {
        return Response.json(
          { code: 'THREAD_EXPORT_FORBIDDEN', error: 'Forbidden' },
          { status: 403, headers: exposedCors },
        );
      }
      return Response.json(
        { code: 'SESSION_NOT_FOUND', error: 'Session not found' },
        { status: 404, headers: exposedCors },
      );
    }

    return undefined;
  });

  let browser!: Awaited<ReturnType<typeof openBrowser>>;

  beforeAll(async () => {
    const codexCompletedMsg = {
      ...message('raw-export', 1, '已完成全量单元测试与构建验证（247/247 PASS）。点击右侧 ··· 可直接复制或下载完整 Codex Thread.json。'),
      senderRole: 'agent' as const,
      senderId: 'agent-codex',
      adapterMeta: {
        adapter: 'bubai-cli-direct',
        cliId: 'codex-app',
        sessionId: SAMPLE_CODEX_SESSION_ID,
      },
    };
    const offlineAgentMsg = {
      ...message('raw-export', 2, '离线 Agent 的历史消息，用于验证 BOT_OFFLINE 提示。'),
      senderRole: 'agent' as const,
      senderId: 'agent-offline',
      adapterMeta: {
        adapter: 'bubai-cli-direct',
        cliId: 'codex',
        sessionId: '01a2541e-offline-session-id',
      },
    };
    const forbiddenAgentMsg = {
      ...message('raw-export', 3, '他人拥有的 Agent 消息，用于验证 THREAD_EXPORT_FORBIDDEN 权限拦截提示。'),
      senderRole: 'agent' as const,
      senderId: 'agent-forbidden',
      adapterMeta: {
        adapter: 'bubai-cli-direct',
        cliId: 'codex-app',
        sessionId: '01a2541e-forbidden-session',
      },
    };
    const runningAgentMsg = {
      ...message('raw-export', 4, ''),
      senderRole: 'agent' as const,
      senderId: 'agent-codex',
      card: {
        status: 'running' as const,
        progress: {
          steps: [{ id: 's1', kind: 'shell' as const, label: '运行测试', status: 'running' as const }],
        },
      },
      adapterMeta: {
        adapter: 'bubai-cli-direct',
        cliId: 'codex-app',
      },
    };
    const humanMsg = {
      ...message('raw-export', 5, '普通人类消息不应出现导出 Thread 源消息菜单项。'),
      senderRole: 'human' as const,
      senderId: 'u-owner',
    };

    api.data.set('raw-export', [
      codexCompletedMsg as any,
      offlineAgentMsg as any,
      forbiddenAgentMsg as any,
      runningAgentMsg as any,
      humanMsg as any,
    ]);
    browser = await openBrowser(api.origin, { locale: 'zh-CN' });
  }, 30000);

  afterAll(async () => {
    await browser?.close();
    api.close();
  });

  async function openMoreMenuForMessage(page: Awaited<ReturnType<typeof openBrowser>>['page'], messageId: string) {
    await page.eval<void>(`(() => {
      const row = document.querySelector('[data-message-id="${messageId}"]');
      if (!row) throw new Error('Row not found: ${messageId}');
      row.scrollIntoView({ block: 'center' });
      const trigger = row.querySelector('[data-message-actions] button[aria-haspopup="menu"]');
      if (!trigger) throw new Error('More menu trigger not found: ${messageId}');
      trigger.click();
    })()`);
    await until(`More menu opened and settled for ${messageId}`, () =>
      page.eval<boolean>(`(() => {
        const menu = document.querySelector('[role="menu"]');
        if (!menu) return false;
        const opacity = Number.parseFloat(getComputedStyle(menu).opacity || '1');
        return opacity >= 0.99;
      })()`),
    );
  }

  async function closeMoreMenu(page: Awaited<ReturnType<typeof openBrowser>>['page']) {
    const isOpen = await page.eval<boolean>(`Boolean(document.querySelector('[role="menu"]'))`);
    if (!isOpen) return;
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await until('More menu closed', () => page.eval<boolean>(`!document.querySelector('[role="menu"]')`));
  }

  it('supports copy, download, clipboard fallback, visibility gating, error toasts, and WCAG 2.1 AA on desktop (zh-CN Dark & Light)', async () => {
    const { page } = browser;
    await installRuntimeErrorCollector(page, 'zh-CN');
    await setViewport(page, 1440, 900);
    await setColorMode(page, 'dark');
    await page.send('Page.navigate', { url: `${browser.url}channel/raw-export` });
    await until(
      'Messages mounted in zh-CN',
      () => page.eval<boolean>(`document.querySelectorAll('[data-message-id]').length >= 5 && document.documentElement.lang === 'zh-CN'`),
      15000,
    );

    // Install clipboard & download capture hooks in page
    await page.eval<void>(`(() => {
      window.__e2eClipWrites = [];
      window.__e2eFailClipboard = false;
      window.__e2eDownloads = [];

      const clipStub = {
        async write(items) {
          if (window.__e2eFailClipboard) {
            throw new DOMException('Clipboard blocked by E2E test', 'NotAllowedError');
          }
          for (const item of items) {
            const blob = await item.getType('text/plain');
            window.__e2eClipWrites.push(await blob.text());
          }
        },
        async writeText(text) {
          if (window.__e2eFailClipboard) {
            throw new DOMException('Clipboard blocked by E2E test', 'NotAllowedError');
          }
          window.__e2eClipWrites.push(String(text));
        },
      };
      Object.defineProperty(navigator, 'clipboard', { value: clipStub, configurable: true });

      const origExecCommand = document.execCommand?.bind(document);
      document.execCommand = (cmd, ...rest) => {
        if (cmd === 'copy' && window.__e2eFailClipboard) return false;
        return origExecCommand ? origExecCommand(cmd, ...rest) : false;
      };

      const origCreateObjectURL = URL.createObjectURL.bind(URL);
      window.__e2eBlobMap = new Map();
      URL.createObjectURL = (blob) => {
        const u = origCreateObjectURL(blob);
        window.__e2eBlobMap.set(u, blob);
        return u;
      };

      const origAnchorClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () {
        if (this.hasAttribute('download')) {
          const blob = window.__e2eBlobMap.get(this.href);
          window.__e2eDownloads.push({ filename: this.download, size: blob ? blob.size : -1 });
          return;
        }
        return origAnchorClick.call(this);
      };
    })()`);

    // 1. Human message must NOT show raw thread actions
    await openMoreMenuForMessage(page, 'raw-export-5');
    const humanHasRaw = await page.eval<boolean>(
      `Boolean(document.querySelector('[role="menu"] [data-action="copy-raw-thread"], [role="menu"] [data-action="download-raw-thread"]'))`,
    );
    assert.equal(humanHasRaw, false, 'Human message More menu must not expose raw thread actions');
    await closeMoreMenu(page);

    // 2. Running agent placeholder must NOT show raw thread actions
    await openMoreMenuForMessage(page, 'raw-export-4');
    const runningHasRaw = await page.eval<boolean>(
      `Boolean(document.querySelector('[role="menu"] [data-action="copy-raw-thread"], [role="menu"] [data-action="download-raw-thread"]'))`,
    );
    assert.equal(runningHasRaw, false, 'Running agent message More menu must not expose raw thread actions');
    await closeMoreMenu(page);

    // 3. Completed Codex agent message shows both menu items in exact order + Light/Dark a11y + screenshot
    await openMoreMenuForMessage(page, 'raw-export-1');
    const menuItems = await page.eval<Array<{ action: string | null; text: string }>>(`(() => {
      return Array.from(document.querySelectorAll('[role="menu"] [role="menuitem"]')).map((el) => ({
        action: el.getAttribute('data-action'),
        text: (el.textContent || '').trim(),
      }));
    })()`);
    const actions = menuItems.map((m) => m.action);
    const copyLinkIdx = actions.indexOf('copy-link');
    const copyRawIdx = actions.indexOf('copy-raw-thread');
    const dlRawIdx = actions.indexOf('download-raw-thread');
    assert.ok(copyRawIdx > copyLinkIdx && copyLinkIdx >= 0, `copy-raw-thread should follow copy-link (${JSON.stringify(menuItems)})`);
    assert.equal(dlRawIdx, copyRawIdx + 1, `download-raw-thread should immediately follow copy-raw-thread (${JSON.stringify(menuItems)})`);
    assert.equal(menuItems[copyRawIdx]!.text, '复制 Thread 源消息');
    assert.equal(menuItems[dlRawIdx]!.text, '下载 Thread.json');

    // WCAG 2.1 AA audit in Dark mode with menu open
    const darkAudit = await runAxeAudit(page, WCAG_TAGS);
    assertNoSeriousAxeViolations(darkAudit, 'raw-thread-menu-dark');

    // Capture Dark desktop screenshot with menu open
    await saveScreenshot(page, '01-raw-thread-menu-zh-desktop.png');

    // WCAG 2.1 AA audit in Light mode with menu open
    await setColorMode(page, 'light');
    await Bun.sleep(100);
    const lightAudit = await runAxeAudit(page, WCAG_TAGS);
    assertNoSeriousAxeViolations(lightAudit, 'raw-thread-menu-light');
    await setColorMode(page, 'dark');

    // 4. Click "复制 Thread 源消息" -> clipboard receives full valid Codex Thread.json + success toast
    await page.eval<void>(`document.querySelector('[role="menu"] [data-action="copy-raw-thread"]').click()`);
    await until('Clipboard populated with full Codex Thread JSON', () =>
      page.eval<boolean>(`window.__e2eClipWrites.length === 1`),
    );
    const copiedText = await page.eval<string>(`window.__e2eClipWrites[0]`);
    const parsedCopied = JSON.parse(copiedText);
    assert.equal(parsedCopied.id, SAMPLE_CODEX_SESSION_ID);
    assert.equal(parsedCopied.model, 'gpt-6.2-astra');
    assert.equal(parsedCopied.turns.length, 1);
    assert.equal(parsedCopied.turns[0].items.length, 4);
    assert.ok(exportHits.includes('raw-export-1'));

    await until('Copied toast shown and menu auto-closed', () =>
      page.eval<boolean>(`!document.querySelector('[role="menu"]') && document.body.innerText.includes('已复制 Thread 源消息')`),
    );

    // 5. Click "下载 Thread.json" -> triggers sanitized Blob download
    await openMoreMenuForMessage(page, 'raw-export-1');
    await page.eval<void>(`document.querySelector('[role="menu"] [data-action="download-raw-thread"]').click()`);
    await until('Download triggered', () =>
      page.eval<boolean>(`window.__e2eDownloads.length === 1`),
    );
    const firstDownload = await page.eval<{ filename: string; size: number }>(`window.__e2eDownloads[0]`);
    assert.equal(firstDownload.filename, SAMPLE_CODEX_FILENAME);
    assert.equal(firstDownload.size, Buffer.byteLength(SAMPLE_CODEX_JSON, 'utf8'));

    // 6. Clipboard unavailable -> copy gracefully falls back to automatic file download + fallback toast
    await page.eval<void>(`window.__e2eFailClipboard = true`);
    await openMoreMenuForMessage(page, 'raw-export-1');
    await page.eval<void>(`document.querySelector('[role="menu"] [data-action="copy-raw-thread"]').click()`);
    await until('Fallback download triggered when clipboard fails', () =>
      page.eval<boolean>(`window.__e2eDownloads.length === 2 && document.body.innerText.includes('无法写入剪贴板，已自动下载')`),
    );
    await page.eval<void>(`window.__e2eFailClipboard = false`);

    // 7. Offline bot (409 BOT_OFFLINE) -> shows localized offline toast
    await openMoreMenuForMessage(page, 'raw-export-2');
    await page.eval<void>(`document.querySelector('[role="menu"] [data-action="copy-raw-thread"]').click()`);
    await until('Offline error toast shown', () =>
      page.eval<boolean>(`!document.querySelector('[role="menu"]') && document.body.innerText.includes('离线')`),
    );

    // 8. Forbidden (403 THREAD_EXPORT_FORBIDDEN) -> shows localized permission toast
    await openMoreMenuForMessage(page, 'raw-export-3');
    await page.eval<void>(`document.querySelector('[role="menu"] [data-action="copy-raw-thread"]').click()`);
    await until('Forbidden error toast shown', () =>
      page.eval<boolean>(`!document.querySelector('[role="menu"]') && document.body.innerText.includes('管理员')`),
    );

    // 9. Zero runtime console errors / page errors
    const runtimeErrors = await readRuntimeErrors(page);
    assert.deepEqual(runtimeErrors, [], `Expected 0 console/page errors, got: ${JSON.stringify(runtimeErrors)}`);
  }, 30000);

  it('renders cleanly without overflow or WCAG 2.1 AA violations in German (de) on 390px mobile viewport', async () => {
    const mobileBrowser = await openBrowser(api.origin, { locale: 'de' });
    try {
      const { page } = mobileBrowser;
      await installRuntimeErrorCollector(page, 'de');
      await setViewport(page, 390, 844);
      await setColorMode(page, 'light');
      await page.send('Page.navigate', { url: `${mobileBrowser.url}channel/raw-export` });
      await until(
        'Mobile German locale applied',
        () => page.eval<boolean>(`document.querySelectorAll('[data-message-id]').length >= 1 && document.documentElement.lang === 'de'`),
        15000,
      );

      await openMoreMenuForMessage(page, 'raw-export-1');
      const mobileMetrics = await page.eval<{
        overflowX: number;
        copyText: string;
        downloadText: string;
        menuWithinViewport: boolean;
      }>(`(() => {
        const menu = document.querySelector('[role="menu"]');
        const rect = menu.getBoundingClientRect();
        const copyEl = menu.querySelector('[data-action="copy-raw-thread"]');
        const dlEl = menu.querySelector('[data-action="download-raw-thread"]');
        return {
          overflowX: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
          copyText: (copyEl?.textContent || '').trim(),
          downloadText: (dlEl?.textContent || '').trim(),
          menuWithinViewport: rect.left >= 0 && rect.right <= window.innerWidth + 1,
        };
      })()`);

      assert.equal(mobileMetrics.overflowX, 0, 'Mobile German viewport must have zero horizontal overflow');
      assert.equal(mobileMetrics.menuWithinViewport, true, 'More menu must stay inside 390px viewport');
      assert.notEqual(mobileMetrics.copyText, 'Copy raw thread JSON', 'German copy-raw-thread label should be translated');
      assert.ok(mobileMetrics.downloadText.length > 0, 'German download-raw-thread label should render');

      // Audit menu popup specifically for strict WCAG 2.1 AA contrast & semantics in Light mode
      const mobileMenuAudit = await runAxeAudit(page, WCAG_TAGS, { include: ['[role="menu"]'] });
      assertNoSeriousAxeViolations(mobileMenuAudit, 'raw-thread-menu-de-mobile-popup');
      await saveScreenshot(page, '02-raw-thread-menu-de-mobile.png');

      const mobileErrors = await readRuntimeErrors(page);
      assert.deepEqual(mobileErrors, [], `Expected 0 mobile console/page errors, got: ${JSON.stringify(mobileErrors)}`);
    } finally {
      await mobileBrowser.close();
    }
  }, 30000);
});
