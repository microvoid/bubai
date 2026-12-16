import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';

export const CHROME_NO_KEYCHAIN_ARGS = ['--use-mock-keychain', '--password-store=basic'] as const;

// Prevent disposable headless Chrome profiles from auto-installing managed/background
// extensions or running background networking mid-load, which can abort in-flight
// local ESM module fetches (`net::ERR_ABORTED`) ~1.5-2.5s after browser startup.
export const CHROME_HEADLESS_ISOLATION_ARGS = [
  '--disable-extensions',
  '--disable-background-networking',
] as const;

export function chromeLangArg(locale = 'en'): string {
  return `--lang=${locale === 'zh-CN' ? 'zh-CN' : 'en-US'}`;
}

export async function applyBrowserLocale(
  session: Pick<CdpSession, 'send'>,
  locale = 'en',
): Promise<void> {
  const isZh = locale === 'zh-CN';
  const navLang = isZh ? 'zh-CN' : 'en-US';
  const navLangs = isZh ? ['zh-CN', 'zh'] : ['en-US', 'en'];
  const acceptLanguage = isZh ? 'zh-CN,zh;q=0.9' : 'en-US,en;q=0.9';
  const storageLocale = isZh ? 'zh-CN' : 'en';
  await session.send('Network.enable');
  await session.send('Network.setExtraHTTPHeaders', {
    headers: { 'Accept-Language': acceptLanguage },
  });
  await session.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      try {
        Object.defineProperty(navigator, 'language', { get: () => ${JSON.stringify(navLang)}, configurable: true });
        Object.defineProperty(navigator, 'languages', { get: () => ${JSON.stringify(navLangs)}, configurable: true });
      } catch {}
      try {
        if (!localStorage.getItem('bubai-locale.v1')) {
          localStorage.setItem('bubai-locale.v1', ${JSON.stringify(storageLocale)});
        }
      } catch {}
    })();`,
  });
}

export function findChromeBinary(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ].filter((p): p is string => Boolean(p));

  for (const path of candidates) {
    if (existsSync(path)) return path;
  }
  return null;
}

export class CdpSession {
  private ws: WebSocket;
  private reqId = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  readonly consoleErrors: string[] = [];
  onHttpResponse?: (url: string, status: number) => void;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.onmessage = (evt) => {
      const msg = JSON.parse(String(evt.data));
      if (msg.id && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message));
        else entry.resolve(msg.result);
      } else if (msg.method === 'Network.responseReceived') {
        const { url, status } = msg.params.response;
        this.onHttpResponse?.(url, status);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        this.consoleErrors.push(JSON.stringify(msg.params.exceptionDetails));
      } else if (msg.method === 'Console.messageAdded' && msg.params.message.level === 'error') {
        this.consoleErrors.push(String(msg.params.message.text));
      }
    };
  }

  static async connect(port: number, targetId?: string): Promise<CdpSession> {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/list`);
        const targets = (await res.json()) as Array<{ id: string; type: string; webSocketDebuggerUrl?: string }>;
        const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl && (!targetId || t.id === targetId));
        if (page?.webSocketDebuggerUrl) {
          const ws = new WebSocket(page.webSocketDebuggerUrl);
          await new Promise<void>((resolve, reject) => {
            ws.onopen = () => resolve();
            ws.onerror = () => reject(new Error('CDP WebSocket failed to connect'));
          });
          return new CdpSession(ws);
        }
      } catch {
        // Chrome still starting up
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error(`Chrome CDP did not become ready on port ${port}`);
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    return new Promise((resolve, reject) => {
      const id = ++this.reqId;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval<T = any>(expression: string): Promise<T> {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Page eval error: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result?.value as T;
  }

  async waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 8000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const result = await fn();
      if (result) return result;
      await new Promise((r) => setTimeout(r, 80));
    }
    throw new Error('Timed out waiting for condition in E2E');
  }

  clickElement(selector: string): Promise<void> {
    return clickVisibleElement(this, selector);
  }

  async clearComposer(): Promise<void> {
    const rect = await this.eval<{ x: number; y: number } | null>(`(() => {
      const ed = document.querySelector('.spike-editor');
      if (!ed) return null;
      ed.focus();
      const r = ed.getBoundingClientRect();
      return { x: r.x + 12, y: r.y + 10 };
    })()`);
    assert.ok(rect, 'Composer .spike-editor should exist');

    await this.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: rect.x,
      y: rect.y,
      button: 'left',
      clickCount: 1,
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: rect.x,
      y: rect.y,
      button: 'left',
      clickCount: 1,
    });
    // Select all (Cmd+A on macOS, Ctrl+A elsewhere) + Backspace
    const mod = process.platform === 'darwin' ? 4 : 2;
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', modifiers: mod });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: mod });
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Backspace',
      code: 'Backspace',
      windowsVirtualKeyCode: 8,
    });
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Backspace',
      code: 'Backspace',
      windowsVirtualKeyCode: 8,
    });
    await new Promise((r) => setTimeout(r, 120));
  }

  close() {
    this.ws.close();
  }
}

export async function clickVisibleElement(
  page: Pick<CdpSession, 'eval' | 'send'> & { waitFor<T>(fn: () => Promise<T | null | undefined | false>): Promise<T> },
  selector: string,
): Promise<void> {
  const point = await page.waitFor(() => page.eval<{ x: number; y: number } | null>(`(async () => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el || el.disabled) return null;
    el.scrollIntoView({ block: 'nearest' });
    const before = el.getBoundingClientRect();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const rect = el.getBoundingClientRect();
    if (Math.abs(rect.top - before.top) > 1 || Math.abs(rect.left - before.left) > 1) return null;
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    return el.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
  })()`));
  for (const type of ['mousePressed', 'mouseReleased']) {
    await page.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
  }
}
