export interface InlineImageAttachmentLike {
  name: string;
  url: string;
  mimeType?: string;
  localPath?: string;
}

const SKIP_TARGET_RE = /^(?:https?:\/\/|data:|blob:|\/\/|\/api\/uploads\/)/i;

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeLocalImageTarget(rawTarget: string): string {
  let target = rawTarget.trim();
  if (target.startsWith('<') && target.endsWith('>') && target.length >= 2) {
    target = target.slice(1, -1).trim();
  }
  // Strip file://localhost or file:// prefix
  if (/^file:\/\//i.test(target)) {
    target = target.replace(/^file:\/\/(?:localhost)?/i, '');
  }
  // Strip ?query and #hash
  const queryOrHashIdx = target.search(/[?#]/);
  if (queryOrHashIdx >= 0) {
    target = target.slice(0, queryOrHashIdx);
  }
  target = safeDecodeURIComponent(target).replace(/\\/g, '/');
  // Normalize /C:/path -> C:/path (from file:///C:/...)
  if (/^\/[A-Za-z]:\//.test(target)) {
    target = target.slice(1);
  }
  // Collapse trailing slashes except root '/'
  if (target.length > 1) {
    target = target.replace(/\/+$/, '');
  }
  return target;
}

function extractBasename(normalizedPath: string): string {
  const idx = normalizedPath.lastIndexOf('/');
  return idx >= 0 ? normalizedPath.slice(idx + 1) : normalizedPath;
}

interface ParsedMarkdownImage {
  endIndex: number;
  alt: string;
  rawTarget: string;
  titleSuffix: string;
}

function parseMarkdownImageAt(content: string, start: number): ParsedMarkdownImage | null {
  if (content[start] !== '!' || content[start + 1] !== '[') return null;

  // 1. Parse ![alt]
  let i = start + 2;
  let altEnd = -1;
  while (i < content.length) {
    const ch = content[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === ']') {
      altEnd = i;
      break;
    }
    if (ch === '\n' && content[i + 1] === '\n') {
      return null;
    }
    i += 1;
  }
  if (altEnd < 0 || content[altEnd + 1] !== '(') return null;

  const alt = content.slice(start + 2, altEnd);
  i = altEnd + 2;

  // Skip optional horizontal whitespace after '('
  while (i < content.length && (content[i] === ' ' || content[i] === '\t')) {
    i += 1;
  }
  if (i >= content.length || content[i] === '\n') return null;

  // 2. Parse destination: either <...> or non-whitespace with balanced parens
  let rawTarget = '';
  if (content[i] === '<') {
    const closeAngle = content.indexOf('>', i + 1);
    if (closeAngle < 0) return null;
    const inside = content.slice(i + 1, closeAngle);
    if (inside.includes('\n')) return null;
    rawTarget = inside;
    i = closeAngle + 1;
  } else {
    const destStart = i;
    let parenDepth = 0;
    while (i < content.length) {
      const ch = content[i];
      if (ch === '\\' && i + 1 < content.length) {
        i += 2;
        continue;
      }
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
        break;
      }
      if (ch === '(') {
        parenDepth += 1;
      } else if (ch === ')') {
        if (parenDepth === 0) break;
        parenDepth -= 1;
      }
      i += 1;
    }
    rawTarget = content.slice(destStart, i);
    if (!rawTarget) return null;
  }

  // 3. Parse optional title and closing ')'
  const afterDest = i;
  while (i < content.length && (content[i] === ' ' || content[i] === '\t')) {
    i += 1;
  }
  if (i >= content.length) return null;

  let titleSuffix = '';
  if (content[i] !== ')') {
    const quote = content[i];
    const closeQuote = quote === '"' ? '"' : quote === "'" ? "'" : quote === '(' ? ')' : null;
    if (!closeQuote || i === afterDest) return null;
    const titleStart = afterDest;
    i += 1;
    let foundClose = false;
    while (i < content.length) {
      const ch = content[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '\n' && content[i + 1] === '\n') return null;
      if (ch === closeQuote) {
        i += 1;
        foundClose = true;
        break;
      }
      i += 1;
    }
    if (!foundClose) return null;
    titleSuffix = content.slice(titleStart, i);
    while (i < content.length && (content[i] === ' ' || content[i] === '\t')) {
      i += 1;
    }
    if (content[i] !== ')') return null;
  }

  return {
    endIndex: i + 1,
    alt,
    rawTarget,
    titleSuffix,
  };
}

function matchFenceLine(content: string, lineStart: number): { char: '`' | '~'; length: number; lineEnd: number } | null {
  let i = lineStart;
  let spaces = 0;
  while (i < content.length && content[i] === ' ' && spaces < 3) {
    spaces += 1;
    i += 1;
  }
  const ch = content[i];
  if (ch !== '`' && ch !== '~') return null;
  let count = 0;
  while (i < content.length && content[i] === ch) {
    count += 1;
    i += 1;
  }
  if (count < 3) return null;
  const nl = content.indexOf('\n', i);
  const lineEnd = nl >= 0 ? nl + 1 : content.length;
  // Backtick info strings cannot contain backticks in CommonMark
  if (ch === '`' && content.slice(i, lineEnd).includes('`')) return null;
  return { char: ch, length: count, lineEnd };
}

function findFenceCloseEnd(content: string, fromIndex: number, fenceChar: '`' | '~', fenceLen: number): number {
  let pos = fromIndex;
  while (pos < content.length) {
    const nl = content.indexOf('\n', pos);
    const lineEnd = nl >= 0 ? nl + 1 : content.length;
    const line = content.slice(pos, nl >= 0 ? nl : content.length);
    const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/.exec(line);
    if (closeMatch && closeMatch[1]![0] === fenceChar && closeMatch[1]!.length >= fenceLen) {
      return lineEnd;
    }
    pos = lineEnd;
  }
  return content.length;
}

export function rewriteInlineMarkdownImageUrls(
  content: string,
  attachments: readonly InlineImageAttachmentLike[],
): string {
  if (!content || !content.includes('![') || attachments.length === 0) {
    return content;
  }

  const imageAttachments = attachments.filter(
    (att) => Boolean(att.url) && (!att.mimeType || att.mimeType.startsWith('image/')),
  );
  if (imageAttachments.length === 0) {
    return content;
  }

  const byLocalPath = new Map<string, InlineImageAttachmentLike>();
  const byNameExact = new Map<string, InlineImageAttachmentLike>();
  const byNameLower = new Map<string, InlineImageAttachmentLike>();

  for (const att of imageAttachments) {
    if (att.localPath) {
      const normalized = normalizeLocalImageTarget(att.localPath);
      if (normalized && !byLocalPath.has(normalized)) {
        byLocalPath.set(normalized, att);
      }
    }
    const baseName = extractBasename(att.name.replace(/\\/g, '/').trim());
    if (baseName) {
      if (!byNameExact.has(baseName)) {
        byNameExact.set(baseName, att);
      }
      const lower = baseName.toLowerCase();
      if (!byNameLower.has(lower)) {
        byNameLower.set(lower, att);
      }
    }
  }

  let out = '';
  let lastCopied = 0;
  let i = 0;

  while (i < content.length) {
    const atLineStart = i === 0 || content[i - 1] === '\n';
    if (atLineStart) {
      const fence = matchFenceLine(content, i);
      if (fence) {
        i = findFenceCloseEnd(content, fence.lineEnd, fence.char, fence.length);
        continue;
      }
      if (content.startsWith('    ', i) || content[i] === '\t') {
        const nl = content.indexOf('\n', i);
        i = nl >= 0 ? nl + 1 : content.length;
        continue;
      }
    }

    if (content[i] === '`') {
      let ticks = 0;
      while (i + ticks < content.length && content[i + ticks] === '`') {
        ticks += 1;
      }
      const delimiter = '`'.repeat(ticks);
      let searchFrom = i + ticks;
      let closeIdx = -1;
      while (searchFrom < content.length) {
        const found = content.indexOf(delimiter, searchFrom);
        if (found < 0) break;
        const beforeOk = found === 0 || content[found - 1] !== '`';
        const afterOk = found + ticks >= content.length || content[found + ticks] !== '`';
        if (beforeOk && afterOk) {
          closeIdx = found;
          break;
        }
        searchFrom = found + 1;
      }
      i = closeIdx >= 0 ? closeIdx + ticks : i + ticks;
      continue;
    }

    if (content[i] === '!' && content[i + 1] === '[') {
      const parsed = parseMarkdownImageAt(content, i);
      if (parsed) {
        const targetTrimmed = parsed.rawTarget.trim();
        if (targetTrimmed && !SKIP_TARGET_RE.test(targetTrimmed)) {
          const normalized = normalizeLocalImageTarget(targetTrimmed);
          const basename = extractBasename(normalized);
          const matched =
            (normalized ? byLocalPath.get(normalized) : undefined) ??
            (basename ? byNameExact.get(basename) : undefined) ??
            (basename ? byNameLower.get(basename.toLowerCase()) : undefined);

          if (matched) {
            if (i > lastCopied) {
              out += content.slice(lastCopied, i);
            }
            const formattedUrl = /\s/.test(matched.url) ? `<${matched.url}>` : matched.url;
            out += `![${parsed.alt}](${formattedUrl}${parsed.titleSuffix})`;
            lastCopied = parsed.endIndex;
          }
        }
        i = parsed.endIndex;
        continue;
      }
    }

    i += 1;
  }

  if (lastCopied === 0) return content;
  if (lastCopied < content.length) {
    out += content.slice(lastCopied);
  }
  return out;
}
