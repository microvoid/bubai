import type { SlashInvocation, SlashQueryMatch } from './types';

const SLASH_INVOCATION_RE = /^\/([a-z0-9?][a-z0-9_-]*)(?:\s+([\s\S]*))?$/i;
const SLASH_ARGS_RE = /^\/([a-z0-9?][a-z0-9_-]*)\s+([\s\S]*)$/i;

/**
 * Extracts active slash-command state at the cursor position.
 *
 * Anti-false-positive contract:
 * - Only triggers when the entire message starts at offset 0 with `/` and the cursor
 *   is in the leading segment with no preceding non-empty text.
 * - Never triggers on mid-sentence slashes (`请看 /api/v1`), URLs (`https://a.com/b`),
 *   or multi-slash file paths (`/usr/local/bin`, `//comment`).
 */
export function extractSlashQuery(
  textBeforeCursor: string,
  fullText: string,
): SlashQueryMatch | null {
  if (!fullText.startsWith('/') || !textBeforeCursor.startsWith('/')) {
    return null;
  }
  if (!fullText.startsWith(textBeforeCursor)) {
    return null;
  }

  const firstWhitespaceIndex = fullText.search(/\s/);
  const firstToken =
    firstWhitespaceIndex === -1 ? fullText : fullText.slice(0, firstWhitespaceIndex);

  // Reject multi-slash tokens like `/usr/local/bin`, `/api/v1`, or `//comment`.
  if (firstToken.slice(1).includes('/')) {
    return null;
  }

  // Reject a lone slash followed by whitespace, e.g. `/ hello`.
  if (firstToken === '/' && fullText.length > 1) {
    return null;
  }

  // Still typing the command name (before any whitespace).
  if (!/\s/.test(textBeforeCursor)) {
    const query = textBeforeCursor.slice(1);
    return {
      mode: 'command',
      query,
      fromOffset: 0,
      toOffset: firstToken.length,
    };
  }

  // Past the first whitespace: argument input phase (e.g. `/new-channel release-ops`).
  const beforeMatch = SLASH_ARGS_RE.exec(textBeforeCursor);
  if (!beforeMatch) {
    return null;
  }
  const fullMatch = SLASH_ARGS_RE.exec(fullText);
  if (!fullMatch) {
    return null;
  }

  return {
    mode: 'args',
    commandName: fullMatch[1]!.toLowerCase(),
    args: (fullMatch[2] ?? '').trim(),
    fromOffset: 0,
    toOffset: textBeforeCursor.length,
  };
}

/**
 * Parses a submitted message to check whether it is a valid slash invocation.
 *
 * Only matches when the trimmed message starts with `/` and its first token strictly
 * satisfies `/^\/([a-z0-9?][a-z0-9_-]*)(?:\s+([\s\S]*))?$/i`.
 * Paths such as `/usr/local/bin` or `/etc/hosts` always return `null`.
 */
export function parseSlashInvocation(rawText: string): SlashInvocation | null {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith('/')) {
    return null;
  }
  const match = SLASH_INVOCATION_RE.exec(trimmed);
  if (!match) {
    return null;
  }
  return {
    commandName: match[1]!.toLowerCase(),
    args: (match[2] ?? '').trim(),
  };
}
