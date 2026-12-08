/**
 * Adapted from references/buzz-app/src/shared/clipboard.ts (Tauri invoke stripped for Web).
 * Hardened with execCommand('copy') fallback for non-HTTPS contexts, WebViews, and focus traps.
 */
const FOCUS_CONTAINER_SELECTOR = '[role="dialog"], [role="menu"], [data-buzz-ui]';

function getClipboardWriter(): ((text: string) => Promise<void>) | null {
  try {
    if (typeof navigator === 'undefined') return null;
    const clipboard = navigator.clipboard;
    if (!clipboard || typeof clipboard.writeText !== 'function') return null;
    return (text: string) => clipboard.writeText(text);
  } catch {
    return null;
  }
}

function isNonSecureContext(): boolean {
  try {
    return typeof window !== 'undefined' && window.isSecureContext === false;
  } catch {
    return false;
  }
}

function resolveCopyMountTarget(activeElement: Element | null): HTMLElement | null {
  const activeContainer =
    activeElement && typeof activeElement.closest === 'function'
      ? activeElement.closest(FOCUS_CONTAINER_SELECTOR)
      : null;
  const candidate = activeContainer ?? document.body;
  return candidate && typeof candidate.appendChild === 'function'
    ? (candidate as HTMLElement)
    : null;
}

function execCommandCopy(text: string): boolean {
  if (
    typeof document === 'undefined' ||
    typeof document.createElement !== 'function' ||
    typeof document.execCommand !== 'function'
  ) {
    return false;
  }

  const activeElement = document.activeElement;
  const container = resolveCopyMountTarget(activeElement);
  if (!container) return false;

  const selection = typeof document.getSelection === 'function' ? document.getSelection() : null;
  const savedRanges: Range[] = [];
  if (selection && selection.rangeCount > 0) {
    for (let i = 0; i < selection.rangeCount; i += 1) {
      const range = selection.getRangeAt(i);
      savedRanges.push(typeof range.cloneRange === 'function' ? range.cloneRange() : range);
    }
  }

  const textarea = document.createElement('textarea');
  textarea.readOnly = true;
  if (typeof textarea.setAttribute === 'function') {
    textarea.setAttribute('readonly', '');
    textarea.setAttribute('aria-hidden', 'true');
  }
  textarea.tabIndex = -1;
  textarea.value = text;
  textarea.style.position = 'fixed';
  textarea.style.top = '0';
  textarea.style.left = '0';
  textarea.style.width = '1px';
  textarea.style.height = '1px';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';
  textarea.style.fontSize = '16px';

  let appended = false;
  let copied = false;
  try {
    container.appendChild(textarea);
    appended = true;
    textarea.focus({ preventScroll: true });
    textarea.select();
    if (typeof textarea.setSelectionRange === 'function') {
      textarea.setSelectionRange(0, text.length);
    }
    copied = document.execCommand('copy') === true;
  } catch {
    copied = false;
  } finally {
    if (appended) {
      try {
        if (typeof textarea.remove === 'function') {
          textarea.remove();
        } else if (textarea.parentNode && typeof textarea.parentNode.removeChild === 'function') {
          textarea.parentNode.removeChild(textarea);
        }
      } catch {
        // Ignore cleanup errors.
      }
    }

    if (selection) {
      try {
        selection.removeAllRanges();
        for (const range of savedRanges) {
          selection.addRange(range);
        }
      } catch {
        // Ignore selection restoration errors.
      }
    }

    if (
      activeElement &&
      activeElement !== document.body &&
      typeof (activeElement as HTMLElement).focus === 'function'
    ) {
      try {
        (activeElement as HTMLElement).focus({ preventScroll: true });
      } catch {
        // Ignore focus restoration errors if element was detached.
      }
    }
  }

  return copied;
}

export function writeClipboardText(text: string): Promise<void> {
  try {
    const writeText = getClipboardWriter();
    if (isNonSecureContext() || !writeText) {
      if (execCommandCopy(text)) {
        return Promise.resolve();
      }
      if (writeText) {
        try {
          return Promise.resolve(writeText(text)).catch(() =>
            Promise.reject(new Error('Clipboard copy failed')),
          );
        } catch {
          return Promise.reject(new Error('Clipboard copy failed'));
        }
      }
      return Promise.reject(new Error('Clipboard copy failed'));
    }

    let writePromise: Promise<void>;
    try {
      writePromise = Promise.resolve(writeText(text));
    } catch (error) {
      if (execCommandCopy(text)) {
        return Promise.resolve();
      }
      return Promise.reject(error);
    }

    return writePromise.catch((error) => {
      if (execCommandCopy(text)) {
        return;
      }
      throw error;
    });
  } catch (error) {
    return Promise.reject(error);
  }
}
