import { afterEach, describe, expect, test } from 'bun:test';
import {
  ClipboardWriteError,
  isClipboardWriteError,
  writeAsyncClipboardText,
} from './clipboard';

interface GlobalsSnapshot {
  hadWindow: boolean;
  windowVal: unknown;
  hadNavigator: boolean;
  navigatorVal: unknown;
  hadDocument: boolean;
  documentVal: unknown;
  hadClipboardItem: boolean;
  clipboardItemVal: unknown;
}

const globals = globalThis as Record<string, unknown>;

function captureGlobals(): GlobalsSnapshot {
  return {
    hadWindow: 'window' in globals,
    windowVal: globals.window,
    hadNavigator: 'navigator' in globals,
    navigatorVal: globals.navigator,
    hadDocument: 'document' in globals,
    documentVal: globals.document,
    hadClipboardItem: 'ClipboardItem' in globals,
    clipboardItemVal: globals.ClipboardItem,
  };
}

function restoreGlobals(snap: GlobalsSnapshot): void {
  const restoreOne = (key: string, had: boolean, val: unknown) => {
    if (had) {
      Object.defineProperty(globals, key, {
        value: val,
        writable: true,
        configurable: true,
      });
    } else {
      delete globals[key];
    }
  };
  restoreOne('window', snap.hadWindow, snap.windowVal);
  restoreOne('navigator', snap.hadNavigator, snap.navigatorVal);
  restoreOne('document', snap.hadDocument, snap.documentVal);
  restoreOne('ClipboardItem', snap.hadClipboardItem, snap.clipboardItemVal);
}

function setGlobal(key: string, value: unknown): void {
  Object.defineProperty(globals, key, {
    value,
    writable: true,
    configurable: true,
  });
}

class FakeClipboardItem {
  readonly items: Record<string, Blob | Promise<Blob>>;
  constructor(items: Record<string, Blob | Promise<Blob>>) {
    this.items = items;
  }
}

let snapshot: GlobalsSnapshot | null = null;

afterEach(() => {
  if (snapshot) {
    restoreGlobals(snapshot);
    snapshot = null;
  }
});

describe('writeAsyncClipboardText', () => {
  test('registers ClipboardItem synchronously inside the caller tick before loadText resolves', async () => {
    snapshot = captureGlobals();
    setGlobal('window', { isSecureContext: true });
    setGlobal('ClipboardItem', FakeClipboardItem);

    let writeCalledSync = false;
    let writtenText = '';

    setGlobal('navigator', {
      clipboard: {
        write: async (items: FakeClipboardItem[]) => {
          writeCalledSync = true;
          const blob = await items[0]!.items['text/plain'];
          writtenText = await blob.text();
        },
        writeText: async () => {
          throw new Error('should not fall back to writeText when ClipboardItem succeeds');
        },
      },
    });

    let resolveLoad!: (value: string) => void;
    const promise = writeAsyncClipboardText(
      () =>
        new Promise<string>((resolve) => {
          resolveLoad = resolve;
        }),
    );

    // Critical for Safari/Chrome user activation: clipboard.write must be invoked synchronously
    expect(writeCalledSync).toBe(true);

    resolveLoad('{"threadId":"t-1","turns":[]}');
    await promise;
    expect(writtenText).toBe('{"threadId":"t-1","turns":[]}');
  });

  test('rethrows original API/loader error untouched when loadText fails under ClipboardItem path', async () => {
    snapshot = captureGlobals();
    setGlobal('window', { isSecureContext: true });
    setGlobal('ClipboardItem', FakeClipboardItem);

    const apiError = Object.assign(new Error('Agent offline'), { code: 'BOT_OFFLINE', status: 409 });

    setGlobal('navigator', {
      clipboard: {
        write: async (items: FakeClipboardItem[]) => {
          try {
            await items[0]!.items['text/plain'];
          } catch {
            // Browsers often wrap failed ClipboardItem promises in a generic DOMException
            throw new Error('DOMException: ClipboardItem blob rejected');
          }
        },
        writeText: async () => undefined,
      },
    });

    let caught: unknown;
    try {
      await writeAsyncClipboardText(async () => {
        await Promise.resolve();
        throw apiError;
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBe(apiError);
    expect(isClipboardWriteError(caught)).toBe(false);
  });

  test('rethrows original error untouched when loadText throws synchronously', async () => {
    snapshot = captureGlobals();
    setGlobal('window', { isSecureContext: true });
    setGlobal('ClipboardItem', FakeClipboardItem);
    setGlobal('navigator', {
      clipboard: {
        write: async () => undefined,
      },
    });

    const syncErr = new Error('sync loader failure');
    await expect(
      writeAsyncClipboardText(() => {
        throw syncErr;
      }),
    ).rejects.toBe(syncErr);
  });

  test('falls back to writeClipboardText when navigator.clipboard.write rejects after loadText succeeds', async () => {
    snapshot = captureGlobals();
    setGlobal('window', { isSecureContext: true });
    setGlobal('ClipboardItem', FakeClipboardItem);

    let fallbackText = '';
    setGlobal('navigator', {
      clipboard: {
        write: async () => {
          throw new Error('NotAllowedError');
        },
        writeText: async (text: string) => {
          fallbackText = text;
        },
      },
    });

    await writeAsyncClipboardText(async () => '{"ok":true}');
    expect(fallbackText).toBe('{"ok":true}');
  });

  test('throws ClipboardWriteError when loadText succeeds but all clipboard write paths fail', async () => {
    snapshot = captureGlobals();
    setGlobal('window', { isSecureContext: true });
    setGlobal('ClipboardItem', FakeClipboardItem);
    setGlobal('document', {
      activeElement: null,
      body: { appendChild: () => undefined },
      createElement: () => ({
        style: {},
        focus: () => undefined,
        select: () => undefined,
        remove: () => undefined,
      }),
      execCommand: () => false,
    });
    setGlobal('navigator', {
      clipboard: {
        write: async () => {
          throw new Error('Clipboard quota exceeded');
        },
        writeText: async () => {
          throw new Error('NotAllowedError');
        },
      },
    });

    let caught: unknown;
    try {
      await writeAsyncClipboardText(async () => '{"large":"payload"}');
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ClipboardWriteError);
    expect(isClipboardWriteError(caught)).toBe(true);
    expect((caught as ClipboardWriteError).code).toBe('CLIPBOARD_WRITE_FAILED');
  });

  test('uses execCommand fallback in non-secure LAN HTTP context and still preserves API errors', async () => {
    snapshot = captureGlobals();
    setGlobal('window', { isSecureContext: false });
    setGlobal('ClipboardItem', FakeClipboardItem);

    let writeItemsCalled = false;
    let copiedViaExecCommand = '';

    setGlobal('navigator', {
      clipboard: {
        write: async () => {
          writeItemsCalled = true;
        },
      },
    });

    setGlobal('document', {
      activeElement: null,
      body: {
        appendChild: (el: { value?: string }) => {
          copiedViaExecCommand = el.value ?? '';
        },
      },
      createElement: () => ({
        value: '',
        style: {},
        focus: () => undefined,
        select: () => undefined,
        setSelectionRange: () => undefined,
        remove: () => undefined,
      }),
      execCommand: (cmd: string) => cmd === 'copy',
    });

    await writeAsyncClipboardText(async () => '{"lan":true}');
    expect(writeItemsCalled).toBe(false);
    expect(copiedViaExecCommand).toBe('{"lan":true}');

    const forbiddenErr = Object.assign(new Error('Forbidden'), { code: 'THREAD_EXPORT_FORBIDDEN' });
    await expect(
      writeAsyncClipboardText(async () => {
        throw forbiddenErr;
      }),
    ).rejects.toBe(forbiddenErr);
  });

  test('falls back cleanly when ClipboardItem constructor rejects Promise values synchronously', async () => {
    snapshot = captureGlobals();
    setGlobal('window', { isSecureContext: true });
    setGlobal(
      'ClipboardItem',
      class RejectingClipboardItem {
        constructor() {
          throw new TypeError('Promise values not supported');
        }
      },
    );

    let fallbackText = '';
    setGlobal('navigator', {
      clipboard: {
        write: async () => undefined,
        writeText: async (text: string) => {
          fallbackText = text;
        },
      },
    });

    await writeAsyncClipboardText(async () => '{"compat":true}');
    expect(fallbackText).toBe('{"compat":true}');
  });
});
