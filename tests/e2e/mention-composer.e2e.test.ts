import { freePort } from './local-services';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { applyBrowserLocale, CHROME_HEADLESS_ISOLATION_ARGS, CHROME_NO_KEYCHAIN_ARGS, chromeLangArg, CdpSession, findChromeBinary } from './browser-cdp.ts';
import { after, before, describe, it } from 'node:test';

const WEB_URL = process.env.E2E_WEB_URL || 'http://localhost:5173';
const CDP_PORT = Number(process.env.E2E_CDP_PORT || freePort());

describe('Web composer @ mention E2E (real headless Chrome)', () => {
  let chrome: ChildProcess | null = null;
  let cdp: CdpSession | null = null;

  before(async () => {
    const chromeBin = findChromeBinary();
    assert.ok(chromeBin, 'Chrome binary not found; set CHROME_PATH to run browser E2E');

    const health = await fetch(WEB_URL).catch(() => null);
    assert.ok(health?.ok, `Web dev server not reachable at ${WEB_URL}`);

    chrome = spawn(
      chromeBin,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-sandbox',
        chromeLangArg('en'),
        ...CHROME_NO_KEYCHAIN_ARGS,
        ...CHROME_HEADLESS_ISOLATION_ARGS,
        `--remote-debugging-port=${CDP_PORT}`,
        `--user-data-dir=/tmp/bubai-e2e-mention-${Date.now()}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--window-size=1440,900',
        'about:blank',
      ],
      { stdio: 'ignore' },
    );

    cdp = await CdpSession.connect(CDP_PORT);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Console.enable');
    await applyBrowserLocale(cdp, 'en');
    await cdp.send('Page.navigate', { url: `${WEB_URL.replace(/\/$/, '')}/app` });

    await cdp.waitFor(
      () => cdp!.eval<boolean>(`document.querySelector('.spike-editor')?.getAttribute('contenteditable') === 'true'`),
      12000,
    );
  });

  after(() => {
    cdp?.close();
    chrome?.kill('SIGKILL');
  });

  it('opens @ popover, scrolls to last agent option, and inserts mention on real mouse click', async () => {
    assert.ok(cdp);
    await cdp.clearComposer();
    await cdp.send('Input.insertText', { text: '@' });

    const optionCount = await cdp.waitFor(
      () => cdp!.eval<number>(`document.querySelectorAll('[data-mention] [role="option"]').length`),
    );
    assert.ok(optionCount > 0, 'Expected at least 1 mention candidate');

    const target = await cdp.eval<{ x: number; y: number; id: string }>(`(() => {
      const list = document.querySelector('[data-mention] [role="listbox"]');
      list.scrollTop = list.scrollHeight;
      const opts = Array.from(document.querySelectorAll('[data-mention] [role="option"]'));
      const last = opts[opts.length - 1];
      const r = last.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, id: last.getAttribute('data-completion-id') || '' };
    })()`);

    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: target.x, y: target.y });
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: target.x,
      y: target.y,
      button: 'left',
      clickCount: 1,
    });
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: target.x,
      y: target.y,
      button: 'left',
      clickCount: 1,
    });

    const inserted = await cdp.waitFor(() =>
      cdp!.eval<{ mentionId: string | null; popupOpen: boolean }>(`(() => {
        const chip = document.querySelector('.spike-editor [data-mention-id]');
        if (!chip) return null;
        return {
          mentionId: chip.getAttribute('data-mention-id'),
          popupOpen: Boolean(document.querySelector('[data-mention]')),
        };
      })()`),
    );

    assert.equal(inserted.mentionId, target.id);
    assert.equal(inserted.popupOpen, false);
  });

  it('filters candidates by query and inserts mention on Enter', async () => {
    assert.ok(cdp);
    await cdp.clearComposer();
    await cdp.send('Input.insertText', { text: '@Local' });

    const filtered = await cdp.waitFor(
      () => cdp!.eval<number>(`document.querySelectorAll('[data-mention] [role="option"]').length`),
    );
    assert.ok(filtered > 0, 'Expected @Local to match at least one local agent');

    const expectedId = await cdp.eval<string>(
      `document.querySelector('[data-mention] [aria-selected="true"]')?.getAttribute('data-completion-id') || ''`,
    );

    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
    });
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
    });

    const inserted = await cdp.waitFor(() =>
      cdp!.eval<{ mentionId: string | null; popupOpen: boolean }>(`(() => {
        const chip = document.querySelector('.spike-editor [data-mention-id]');
        if (!chip) return null;
        return {
          mentionId: chip.getAttribute('data-mention-id'),
          popupOpen: Boolean(document.querySelector('[data-mention]')),
        };
      })()`),
    );

    assert.equal(inserted.mentionId, expectedId);
    assert.equal(inserted.popupOpen, false);
  });

  it('navigates options with ArrowDown and inserts selected candidate with Enter without console errors', async () => {
    assert.ok(cdp);
    await cdp.clearComposer();
    await cdp.send('Input.insertText', { text: '@' });

    await cdp.waitFor(
      () => cdp!.eval<number>(`document.querySelectorAll('[data-mention] [role="option"]').length`),
    );

    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'ArrowDown',
      code: 'ArrowDown',
      windowsVirtualKeyCode: 40,
    });
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'ArrowDown',
      code: 'ArrowDown',
      windowsVirtualKeyCode: 40,
    });
    await new Promise((r) => setTimeout(r, 80));

    const expectedId = await cdp.eval<string>(
      `document.querySelector('[data-mention] [aria-selected="true"]')?.getAttribute('data-completion-id') || ''`,
    );

    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
    });
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
    });

    const inserted = await cdp.waitFor(() =>
      cdp!.eval<{ mentionId: string | null; popupOpen: boolean }>(`(() => {
        const chip = document.querySelector('.spike-editor [data-mention-id]');
        if (!chip) return null;
        return {
          mentionId: chip.getAttribute('data-mention-id'),
          popupOpen: Boolean(document.querySelector('[data-mention]')),
        };
      })()`),
    );

    assert.equal(inserted.mentionId, expectedId);
    assert.equal(inserted.popupOpen, false);
    assert.deepEqual(cdp.consoleErrors, []);
  });

  it('persists unsent composer draft (including mention chip and text) across page reload and clears storage when emptied', async () => {
    assert.ok(cdp);
    // Append unsent text after the mention chip inserted in the previous test
    await cdp.send('Input.insertText', { text: 'unsent draft survives reload' });

    await cdp.waitFor(() =>
      cdp!.eval<boolean>(`(() => {
        const text = document.querySelector('.spike-editor')?.textContent || '';
        const keys = Object.keys(localStorage).filter((k) => k.startsWith('buzz-draft.v1:'));
        return text.includes('unsent draft survives reload') && keys.length > 0;
      })()`),
    );

    // Page.reload acknowledges navigation before Chrome replaces the old document.
    const oldDocument = await cdp.eval<number>('performance.timeOrigin');
    await cdp.send('Page.reload', {});
    await cdp.waitFor(() => cdp!.eval<boolean>(`performance.timeOrigin !== ${oldDocument}`));
    const restored = await cdp.waitFor(
      () =>
        cdp!.eval<{ text: string; hasMention: boolean } | null>(`(() => {
          const editor = document.querySelector('.spike-editor');
          if (editor?.getAttribute('contenteditable') !== 'true') return null;
          const text = editor.textContent || '';
          const hasMention = Boolean(editor.querySelector('[data-mention-id]'));
          if (!text.includes('unsent draft survives reload') || !hasMention) return null;
          return { text, hasMention };
        })()`),
      10000,
    );
    assert.equal(restored.hasMention, true);
    assert.match(restored.text, /unsent draft survives reload/);

    // Verify Shift+Enter inserts a newline at the end of the restored draft (not at the start)
    await cdp.eval(`document.querySelector('.spike-editor')?.focus()`);
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      modifiers: 8,
    });
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      modifiers: 8,
    });
    await cdp.send('Input.insertText', { text: 'second line after Shift+Enter' });

    const afterNewline = await cdp.waitFor(() =>
      cdp!.eval<{ html: string; hasLineBreak: boolean } | null>(`(() => {
        const editor = document.querySelector('.spike-editor');
        if (!editor) return null;
        const html = editor.innerHTML;
        if (!html.includes('second line after Shift+Enter')) return null;
        return {
          html,
          hasLineBreak: Boolean(editor.querySelector('br')) || editor.querySelectorAll('p').length >= 2,
        };
      })()`),
    );
    assert.equal(afterNewline.hasLineBreak, true, `Expected line/paragraph break after Shift+Enter, got: ${afterNewline.html}`);
    assert.ok(
      afterNewline.html.indexOf('unsent draft survives reload') <
        afterNewline.html.indexOf('second line after Shift+Enter'),
      `Expected restored draft cursor at end so Shift+Enter appends after existing text, got: ${afterNewline.html}`,
    );

    // Clear composer -> localStorage draft entry should be removed
    await cdp.clearComposer();
    const cleared = await cdp.waitFor(() =>
      cdp!.eval<boolean>(
        `Object.keys(localStorage).filter((k) => k.startsWith('buzz-draft.v1:')).length === 0`,
      ),
    );
    assert.equal(cleared, true);
    assert.deepEqual(cdp.consoleErrors, []);
  });

  it('keeps single-line layout and caret inline across @mention -> Backspace -> Space -> 2x Backspace', async () => {
    assert.ok(cdp);
    await cdp.clearComposer();
    await cdp.send('Input.insertText', { text: '@' });

    await cdp.waitFor(
      () => cdp!.eval<number>(`document.querySelectorAll('[data-mention] [role="option"]').length`),
    );

    const pressKey = async (key: string, code: string, windowsVirtualKeyCode: number, text?: string) => {
      await cdp!.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key,
        code,
        windowsVirtualKeyCode,
        ...(text !== undefined ? { text, unmodifiedText: text } : {}),
      });
      await cdp!.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key,
        code,
        windowsVirtualKeyCode,
      });
    };

    await pressKey('Enter', 'Enter', 13);

    const baseline = await cdp.waitFor(() =>
      cdp!.eval<{
        pHeight: number;
        chipTop: number;
        chipBottom: number;
        whiteSpace: string;
        overflowWrap: string;
      } | null>(`(() => {
        const editor = document.querySelector('.spike-editor');
        const p = editor?.querySelector('p');
        const chip = p?.querySelector('.spike-chip[data-mention-id]');
        if (!editor || !p || !chip || document.querySelector('[data-mention]')) return null;
        const editorStyle = getComputedStyle(editor);
        const pRect = p.getBoundingClientRect();
        const chipRect = chip.getBoundingClientRect();
        return {
          pHeight: pRect.height,
          chipTop: chipRect.top,
          chipBottom: chipRect.bottom,
          whiteSpace: editorStyle.whiteSpace,
          overflowWrap: editorStyle.overflowWrap,
        };
      })()`),
    );

    assert.ok(
      baseline.whiteSpace === 'break-spaces' || baseline.whiteSpace === 'pre-wrap',
      `Expected ProseMirror white-space to be break-spaces or pre-wrap, got ${baseline.whiteSpace}`,
    );
    assert.ok(
      baseline.overflowWrap === 'break-word' || baseline.overflowWrap === 'anywhere',
      `Expected ProseMirror overflow-wrap to break words, got ${baseline.overflowWrap}`,
    );
    assert.ok(baseline.pHeight > 0 && baseline.pHeight < 36, `Expected single-line baseline height, got ${baseline.pHeight}`);

    // 1x Backspace deletes the trailing nbsp after the mention chip; ProseMirror inserts img.ProseMirror-separator.
    await pressKey('Backspace', 'Backspace', 8);

    const afterFirstBackspace = await cdp.waitFor(() =>
      cdp!.eval<{
        pHeight: number;
        hasChip: boolean;
        chipBottom: number;
        sepDisplay: string;
        sepBorderStyle: string;
        sepMargin: string;
        sepTop: number;
        caretTop: number | null;
        caretHeight: number;
      } | null>(`(() => {
        const p = document.querySelector('.spike-editor p');
        const chip = p?.querySelector('.spike-chip[data-mention-id]');
        const sep = p?.querySelector('img.ProseMirror-separator');
        if (!p || !chip || !sep) return null;
        const sepStyle = getComputedStyle(sep);
        const sepRect = sep.getBoundingClientRect();
        const chipRect = chip.getBoundingClientRect();
        const sel = window.getSelection();
        const rangeRect = sel && sel.rangeCount > 0 ? sel.getRangeAt(0).getBoundingClientRect() : null;
        return {
          pHeight: p.getBoundingClientRect().height,
          hasChip: true,
          chipBottom: chipRect.bottom,
          sepDisplay: sepStyle.display,
          sepBorderStyle: sepStyle.borderTopStyle,
          sepMargin: [sepStyle.marginTop, sepStyle.marginRight, sepStyle.marginBottom, sepStyle.marginLeft].join(' '),
          sepTop: sepRect.top,
          caretTop: rangeRect && rangeRect.height > 0 ? rangeRect.top : null,
          caretHeight: rangeRect ? rangeRect.height : 0,
        };
      })()`),
    );

    assert.equal(afterFirstBackspace.hasChip, true);
    assert.equal(afterFirstBackspace.sepDisplay, 'inline');
    assert.equal(afterFirstBackspace.sepBorderStyle, 'none');
    assert.equal(afterFirstBackspace.sepMargin, '0px 0px 0px 0px');
    assert.ok(
      Math.abs(afterFirstBackspace.pHeight - baseline.pHeight) <= 2,
      `Expected paragraph to stay single-line after 1x Backspace (baseline=${baseline.pHeight}, got=${afterFirstBackspace.pHeight})`,
    );
    assert.ok(
      afterFirstBackspace.sepTop < afterFirstBackspace.chipBottom,
      `Expected ProseMirror-separator to stay on line 1 (sepTop=${afterFirstBackspace.sepTop}, chipBottom=${afterFirstBackspace.chipBottom})`,
    );
    if (afterFirstBackspace.caretTop !== null) {
      assert.ok(
        afterFirstBackspace.caretTop < afterFirstBackspace.chipBottom,
        `Expected caret to stay on line 1 (caretTop=${afterFirstBackspace.caretTop}, chipBottom=${afterFirstBackspace.chipBottom})`,
      );
    }

    // Typing Space replaces the separator without changing line height.
    await pressKey(' ', 'Space', 32, ' ');

    const afterSpace = await cdp.waitFor(() =>
      cdp!.eval<{ pHeight: number; hasChip: boolean; hasSeparator: boolean } | null>(`(() => {
        const p = document.querySelector('.spike-editor p');
        const chip = p?.querySelector('.spike-chip[data-mention-id]');
        const sep = p?.querySelector('img.ProseMirror-separator');
        if (!p || !chip || sep) return null;
        return {
          pHeight: p.getBoundingClientRect().height,
          hasChip: true,
          hasSeparator: false,
        };
      })()`),
    );

    assert.equal(afterSpace.hasChip, true);
    assert.equal(afterSpace.hasSeparator, false);
    assert.ok(
      Math.abs(afterSpace.pHeight - baseline.pHeight) <= 2,
      `Expected paragraph to stay single-line after Space (baseline=${baseline.pHeight}, got=${afterSpace.pHeight})`,
    );

    // 2x Backspace deletes the Space and then removes the mention chip cleanly.
    await pressKey('Backspace', 'Backspace', 8);
    await pressKey('Backspace', 'Backspace', 8);

    const chipRemoved = await cdp.waitFor(() =>
      cdp!.eval<boolean>(`!document.querySelector('.spike-editor [data-mention-id]')`),
    );
    assert.equal(chipRemoved, true);
    assert.deepEqual(cdp.consoleErrors, []);
  });
});
