import { afterEach, describe, expect, test } from 'bun:test';
import { writeClipboardText } from '../../apps/web/src/shared/clipboard';
import {
  buildChannelLink,
  buildMessageLink,
  resolveShareableOrigin,
} from '../../apps/web/src/features/channel-navigation/workspace-route';

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

function restoreGlobal(name: 'window' | 'document' | 'navigator', descriptor?: PropertyDescriptor) {
  if (descriptor) {
    Object.defineProperty(globalThis, name, descriptor);
  } else {
    Reflect.deleteProperty(globalThis, name);
  }
}

function setGlobal(name: 'window' | 'document' | 'navigator', value: unknown) {
  Object.defineProperty(globalThis, name, {
    value,
    configurable: true,
    writable: true,
  });
}

interface MockTextarea {
  readOnly: boolean;
  tabIndex: number;
  value: string;
  attributes: Record<string, string>;
  style: Record<string, string>;
  parentNode: MockContainer | null;
  focusCalls: Array<FocusOptions | undefined>;
  selectCalled: boolean;
  selectionRange: [number, number] | null;
  removed: boolean;
  setAttribute(name: string, value: string): void;
  focus(options?: FocusOptions): void;
  select(): void;
  setSelectionRange(start: number, end: number): void;
  remove(): void;
}

interface MockContainer {
  name: string;
  children: MockTextarea[];
  appendChild(node: MockTextarea): MockTextarea;
  removeChild(node: MockTextarea): MockTextarea;
}

function createMockContainer(name: string): MockContainer {
  const container: MockContainer = {
    name,
    children: [],
    appendChild(node) {
      node.parentNode = container;
      container.children.push(node);
      return node;
    },
    removeChild(node) {
      const idx = container.children.indexOf(node);
      if (idx >= 0) container.children.splice(idx, 1);
      node.parentNode = null;
      return node;
    },
  };
  return container;
}

function createMockDom(options?: {
  execCommandResult?: boolean;
  withActiveMenuContainer?: boolean;
}) {
  const body = createMockContainer('body');
  const menuContainer = createMockContainer('menu');
  const activeElementFocusCalls: Array<FocusOptions | undefined> = [];
  const activeElement = options?.withActiveMenuContainer
    ? {
        closest(selector: string) {
          return selector.includes('[role="menu"]') ? menuContainer : null;
        },
        focus(opts?: FocusOptions) {
          activeElementFocusCalls.push(opts);
        },
      }
    : null;

  const savedRange = {
    id: 'saved-range',
    cloneRange() {
      return { id: 'cloned-range' };
    },
  };
  const selectionOps: string[] = [];
  const addedRanges: unknown[] = [];
  const selection = {
    rangeCount: 1,
    getRangeAt() {
      return savedRange;
    },
    removeAllRanges() {
      selectionOps.push('removeAllRanges');
    },
    addRange(range: unknown) {
      selectionOps.push('addRange');
      addedRanges.push(range);
    },
  };

  const createdTextareas: MockTextarea[] = [];
  const execCalls: Array<{ command: string; valueAtCopy: string; mountedIn: string | null }> = [];

  const mockDocument = {
    body,
    activeElement: activeElement ?? body,
    getSelection() {
      return selection;
    },
    createElement(tag: string) {
      expect(tag).toBe('textarea');
      const textarea: MockTextarea = {
        readOnly: false,
        tabIndex: 0,
        value: '',
        attributes: {},
        style: {},
        parentNode: null,
        focusCalls: [],
        selectCalled: false,
        selectionRange: null,
        removed: false,
        setAttribute(name, value) {
          this.attributes[name] = value;
        },
        focus(opts) {
          this.focusCalls.push(opts);
        },
        select() {
          this.selectCalled = true;
        },
        setSelectionRange(start, end) {
          this.selectionRange = [start, end];
        },
        remove() {
          this.removed = true;
          this.parentNode?.removeChild(this);
        },
      };
      createdTextareas.push(textarea);
      return textarea;
    },
    execCommand(command: string) {
      const latest = createdTextareas.at(-1);
      execCalls.push({
        command,
        valueAtCopy: latest?.value ?? '',
        mountedIn: latest?.parentNode?.name ?? null,
      });
      return options?.execCommandResult ?? true;
    },
  };

  return {
    body,
    menuContainer,
    mockDocument,
    createdTextareas,
    execCalls,
    activeElementFocusCalls,
    selectionOps,
    addedRanges,
  };
}

afterEach(() => {
  restoreGlobal('window', originalWindow);
  restoreGlobal('document', originalDocument);
  restoreGlobal('navigator', originalNavigator);
});

describe('writeClipboardText', () => {
  test('uses navigator.clipboard.writeText when available in a secure context', async () => {
    const dom = createMockDom({ execCommandResult: true });
    const written: string[] = [];

    setGlobal('window', { isSecureContext: true });
    setGlobal('document', dom.mockDocument);
    setGlobal('navigator', {
      clipboard: {
        writeText(text: string) {
          written.push(text);
          return Promise.resolve();
        },
      },
    });

    await writeClipboardText('https://bubai.app/channel/general?message=m-1');

    expect(written).toEqual(['https://bubai.app/channel/general?message=m-1']);
    expect(dom.execCalls).toHaveLength(0);
  });

  test('falls back to execCommand("copy") inside active menu container when Clipboard API rejects', async () => {
    const dom = createMockDom({ execCommandResult: true, withActiveMenuContainer: true });
    const text = 'https://bubai.app/channel/ch-1?message=m-2';

    setGlobal('window', { isSecureContext: true });
    setGlobal('document', dom.mockDocument);
    setGlobal('navigator', {
      clipboard: {
        writeText() {
          return Promise.reject(new Error('NotAllowedError'));
        },
      },
    });

    await writeClipboardText(text);

    expect(dom.execCalls).toEqual([
      { command: 'copy', valueAtCopy: text, mountedIn: 'menu' },
    ]);
    expect(dom.createdTextareas).toHaveLength(1);
    const textarea = dom.createdTextareas[0]!;
    expect(textarea.readOnly).toBe(true);
    expect(textarea.attributes.readonly).toBe('');
    expect(textarea.style.position).toBe('fixed');
    expect(textarea.style.fontSize).toBe('16px');
    expect(textarea.focusCalls).toEqual([{ preventScroll: true }]);
    expect(textarea.selectCalled).toBe(true);
    expect(textarea.selectionRange).toEqual([0, text.length]);
    expect(textarea.removed).toBe(true);
    expect(dom.menuContainer.children).toHaveLength(0);
    expect(dom.selectionOps).toEqual(['removeAllRanges', 'addRange']);
    expect(dom.addedRanges).toEqual([{ id: 'cloned-range' }]);
    expect(dom.activeElementFocusCalls).toEqual([{ preventScroll: true }]);
  });

  test('rejects with the original Clipboard API error when fallback also fails', async () => {
    const dom = createMockDom({ execCommandResult: false });
    const originalError = new Error('Clipboard permission denied');

    setGlobal('window', { isSecureContext: true });
    setGlobal('document', dom.mockDocument);
    setGlobal('navigator', {
      clipboard: {
        writeText() {
          return Promise.reject(originalError);
        },
      },
    });

    await expect(writeClipboardText('hello')).rejects.toBe(originalError);
    expect(dom.execCalls).toHaveLength(1);
  });

  test('does not throw synchronously and succeeds via execCommand when navigator.clipboard is undefined', async () => {
    const dom = createMockDom({ execCommandResult: true });

    setGlobal('window', { isSecureContext: false });
    setGlobal('document', dom.mockDocument);
    setGlobal('navigator', { clipboard: undefined });

    let promise!: Promise<void>;
    expect(() => {
      promise = writeClipboardText('http://127.0.0.1:4173/channel/ch-1');
    }).not.toThrow();
    // execCommand fallback runs synchronously inside the click gesture
    expect(dom.execCalls).toEqual([
      {
        command: 'copy',
        valueAtCopy: 'http://127.0.0.1:4173/channel/ch-1',
        mountedIn: 'body',
      },
    ]);

    await expect(promise).resolves.toBeUndefined();
    expect(dom.body.children).toHaveLength(0);
  });

  test('tries execCommand synchronously before Clipboard API in non-secure contexts', async () => {
    const dom = createMockDom({ execCommandResult: true });
    let clipboardCalls = 0;

    setGlobal('window', { isSecureContext: false });
    setGlobal('document', dom.mockDocument);
    setGlobal('navigator', {
      clipboard: {
        writeText() {
          clipboardCalls += 1;
          return Promise.resolve();
        },
      },
    });

    await writeClipboardText('plain-http-text');

    expect(dom.execCalls).toHaveLength(1);
    expect(clipboardCalls).toBe(0);
  });

  test('returns a rejected Promise without throwing synchronously when all clipboard paths fail', async () => {
    const dom = createMockDom({ execCommandResult: false });

    setGlobal('window', { isSecureContext: false });
    setGlobal('document', dom.mockDocument);
    setGlobal('navigator', { clipboard: undefined });

    let promise!: Promise<void>;
    expect(() => {
      promise = writeClipboardText('cannot-copy');
    }).not.toThrow();

    await expect(promise).rejects.toThrow('Clipboard copy failed');
  });
});

describe('shareable link origin resolution', () => {
  test('keeps valid web http/https origins and trims trailing slashes', () => {
    expect(resolveShareableOrigin('https://bubai.app', 'https://fallback.example')).toBe(
      'https://bubai.app',
    );
    expect(resolveShareableOrigin('https://bubai.app/', 'https://fallback.example')).toBe(
      'https://bubai.app',
    );
    expect(resolveShareableOrigin('http://127.0.0.1:4173/', 'https://bubai.app')).toBe(
      'http://127.0.0.1:4173',
    );
  });

  test('falls back to shareable server origin for desktop tauri origins', () => {
    expect(resolveShareableOrigin('tauri://localhost', 'https://bubai.app')).toBe(
      'https://bubai.app',
    );
    expect(resolveShareableOrigin('http://tauri.localhost', 'https://bubai.app/')).toBe(
      'https://bubai.app',
    );
    expect(resolveShareableOrigin('https://tauri.localhost', 'https://bubai.app')).toBe(
      'https://bubai.app',
    );
    expect(resolveShareableOrigin('tauri://localhost')).toBe('tauri://localhost');
  });

  test('builds shareable channel and message links across web and desktop origins', () => {
    expect(buildChannelLink('ch-1', 'https://bubai.app', 'https://fallback.example')).toBe(
      'https://bubai.app/channel/ch-1',
    );
    expect(buildMessageLink('ch-1', 'm-2', 'http://127.0.0.1:4173/', 'https://bubai.app')).toBe(
      'http://127.0.0.1:4173/channel/ch-1?message=m-2',
    );
    expect(buildChannelLink('ch-1', 'tauri://localhost', 'https://bubai.app')).toBe(
      'https://bubai.app/channel/ch-1',
    );
    expect(buildMessageLink('ch-1', 'm-2', 'http://tauri.localhost', 'https://bubai.app/')).toBe(
      'https://bubai.app/channel/ch-1?message=m-2',
    );

    setGlobal('window', { location: { origin: 'http://tauri.localhost' } });
    expect(buildMessageLink('ch-1', 'm-2', undefined, 'https://bubai.app')).toBe(
      'https://bubai.app/channel/ch-1?message=m-2',
    );
  });
});
