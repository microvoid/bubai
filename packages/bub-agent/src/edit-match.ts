export interface FuzzyEditResult {
  updatedContent: string;
  replacements: number;
  matchKind: 'exact' | 'fuzzy';
  diff: string;
}

function normalizeFuzzyChars(text: string): string {
  return text
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, '-')
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, ' ');
}

function normalizeFuzzyLine(line: string): string {
  return normalizeFuzzyChars(line).replace(/[ \t]+$/g, '');
}

interface LineSpan {
  line: string;
  start: number;
  end: number;
  hasNewline: boolean;
}

function splitLinesWithSpans(lfText: string): LineSpan[] {
  const spans: LineSpan[] = [];
  let pos = 0;
  while (pos <= lfText.length) {
    const nl = lfText.indexOf('\n', pos);
    if (nl === -1) {
      spans.push({
        line: lfText.slice(pos),
        start: pos,
        end: lfText.length,
        hasNewline: false,
      });
      break;
    }
    spans.push({
      line: lfText.slice(pos, nl),
      start: pos,
      end: nl,
      hasNewline: true,
    });
    pos = nl + 1;
  }
  return spans;
}

function buildCompactDiff(filePath: string, beforeLf: string, afterLf: string): string {
  const beforeLines = beforeLf.split('\n');
  const afterLines = afterLf.split('\n');

  let prefix = 0;
  const minLen = Math.min(beforeLines.length, afterLines.length);
  while (prefix < minLen && beforeLines[prefix] === afterLines[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const oldStart = Math.max(0, prefix - 2);
  const oldEnd = Math.min(beforeLines.length, beforeLines.length - suffix + 2);
  const newEnd = Math.min(afterLines.length, afterLines.length - suffix + 2);

  const out: string[] = [
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    `@@ -${oldStart + 1},${Math.max(0, oldEnd - oldStart)} +${oldStart + 1},${Math.max(0, newEnd - oldStart)} @@`,
  ];

  const MAX_DIFF_LINES = 40;
  let emitted = 0;
  const pushLine = (line: string) => {
    if (emitted < MAX_DIFF_LINES) {
      out.push(line);
      emitted += 1;
    }
  };

  for (let i = oldStart; i < prefix; i += 1) {
    pushLine(` ${beforeLines[i]!}`);
  }
  for (let i = prefix; i < beforeLines.length - suffix; i += 1) {
    pushLine(`-${beforeLines[i]!}`);
  }
  for (let i = prefix; i < afterLines.length - suffix; i += 1) {
    pushLine(`+${afterLines[i]!}`);
  }
  for (let i = beforeLines.length - suffix; i < oldEnd; i += 1) {
    pushLine(` ${beforeLines[i]!}`);
  }
  if (emitted >= MAX_DIFF_LINES) {
    out.push('... [diff truncated]');
  }
  return out.join('\n');
}

function findFuzzySpans(lfContent: string, lfOldText: string): Array<{ start: number; end: number }> {
  const trailingNewline = lfOldText.endsWith('\n');
  const strippedOld = trailingNewline ? lfOldText.slice(0, -1) : lfOldText;
  const oldLines = strippedOld.split('\n');
  const normOldLines = oldLines.map(normalizeFuzzyLine);

  const fileSpans = splitLinesWithSpans(lfContent);
  const normFileLines = fileSpans.map((s) => normalizeFuzzyLine(s.line));
  const matches: Array<{ start: number; end: number }> = [];

  if (normOldLines.length > 0 && fileSpans.length >= normOldLines.length) {
    let i = 0;
    while (i <= fileSpans.length - normOldLines.length) {
      let ok = true;
      for (let j = 0; j < normOldLines.length; j += 1) {
        if (normFileLines[i + j] !== normOldLines[j]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        const firstSpan = fileSpans[i]!;
        const lastSpan = fileSpans[i + normOldLines.length - 1]!;
        const end = trailingNewline && lastSpan.hasNewline ? lastSpan.end + 1 : lastSpan.end;
        matches.push({ start: firstSpan.start, end });
        i += normOldLines.length;
      } else {
        i += 1;
      }
    }
  }

  if (matches.length > 0) return matches;

  // Fallback for single-line inline substring edits with smart quotes / dashes / nbsp
  if (oldLines.length === 1 && !trailingNewline) {
    const normNeedle = normalizeFuzzyChars(strippedOld);
    if (normNeedle.length > 0) {
      const normContent = normalizeFuzzyChars(lfContent);
      // Character-by-character replacement above is 1-to-1, so offsets map directly!
      if (normContent.length === lfContent.length) {
        let idx = normContent.indexOf(normNeedle, 0);
        while (idx !== -1) {
          matches.push({ start: idx, end: idx + normNeedle.length });
          idx = normContent.indexOf(normNeedle, idx + normNeedle.length);
        }
      }
    }
  }

  return matches;
}

/**
 * Applies an edit with exact-first semantics and Pi-compatible fuzzy fallback:
 * - Preserves UTF-8 BOM and original CRLF/LF line endings.
 * - Tries exact match on LF-normalized text first.
 * - Falls back to line-normalized fuzzy match (trailing whitespace, smart quotes, dashes, nbsp).
 * - Enforces uniqueness unless `replaceAll` is true.
 */
export function applyFuzzyEdit(params: {
  filePath: string;
  currentContent: string;
  oldText: string;
  newText: string;
  replaceAll?: boolean;
}): FuzzyEditResult {
  const { filePath, currentContent, oldText, newText, replaceAll = false } = params;
  if (!oldText) {
    throw new Error('edit_file requires non-empty oldText');
  }

  const hasBom = currentContent.startsWith('\uFEFF');
  const body = hasBom ? currentContent.slice(1) : currentContent;
  const usesCrlf = body.includes('\r\n');
  const lfBody = body.replace(/\r\n/g, '\n');
  const lfOld = oldText.replace(/\r\n/g, '\n');
  const lfNew = newText.replace(/\r\n/g, '\n');

  let updatedLf: string;
  let replacements = 0;
  let matchKind: 'exact' | 'fuzzy' = 'exact';

  const exactOccurrences = lfBody.split(lfOld).length - 1;
  if (exactOccurrences > 0) {
    if (!replaceAll && exactOccurrences > 1) {
      throw new Error(
        `edit_file matched ${exactOccurrences} occurrences in ${filePath}; provide more context or set replaceAll=true`,
      );
    }
    updatedLf = replaceAll ? lfBody.replaceAll(lfOld, lfNew) : lfBody.replace(lfOld, lfNew);
    replacements = replaceAll ? exactOccurrences : 1;
  } else {
    const fuzzySpans = findFuzzySpans(lfBody, lfOld);
    if (fuzzySpans.length === 0) {
      throw new Error(`edit_file target text not found in ${filePath}`);
    }
    if (!replaceAll && fuzzySpans.length > 1) {
      throw new Error(
        `edit_file matched ${fuzzySpans.length} occurrences (fuzzy) in ${filePath}; provide more context or set replaceAll=true`,
      );
    }
    const spansToApply = replaceAll ? fuzzySpans : [fuzzySpans[0]!];
    let result = '';
    let cursor = 0;
    for (const span of spansToApply) {
      result += lfBody.slice(cursor, span.start) + lfNew;
      cursor = span.end;
    }
    result += lfBody.slice(cursor);
    updatedLf = result;
    replacements = spansToApply.length;
    matchKind = 'fuzzy';
  }

  const diff = buildCompactDiff(filePath, lfBody, updatedLf);
  const restored = usesCrlf ? updatedLf.replace(/\n/g, '\r\n') : updatedLf;
  const updatedContent = hasBom ? `\uFEFF${restored}` : restored;

  return { updatedContent, replacements, matchKind, diff };
}
