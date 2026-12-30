function normalizeInline(input: string): string {
  return input.replace(/\s+/g, ' ').trim();
}

function truncateInline(input: string, maxLen: number): string {
  const cleaned = normalizeInline(input);
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLen - 1))}…`;
}

function basenameInline(pathLike: string): string {
  const normalized = pathLike.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function stripInlineMarkdown(input: string): string {
  return input
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/[`*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[：:。.]+$/g, '')
    .trim();
}

function isNoiseHeadline(text: string): boolean {
  if (text.length < 2) return true;
  if (/^[\p{P}\p{S}\d\s]+$/u.test(text)) return true;
  if (/^[{}\[\]<>]/.test(text) && /["':=]/.test(text)) return true;
  if (/^(?:at\s+\S+\s+\(|(?:Type|Syntax|Reference)?Error:)/.test(text)) return true;
  return false;
}

function isJsonBlob(trimmed: string): boolean {
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      JSON.parse(trimmed);
      return true;
    } catch {
      return /^[\[{]\s*["'\d{\[]/.test(trimmed);
    }
  }
  return false;
}

function firstSentenceOf(line: string): string {
  const match = line.match(/^([\s\S]*?)(?:[。！？]|[.!?](?=\s|$))/);
  if (!match) return line;
  const candidate = match[1]?.trim() ?? '';
  return candidate.length >= 2 ? candidate : line;
}

/**
 * Extracts a concise single-line headline from model reasoning/thinking/commentary text.
 * Prefers the latest Markdown bold heading (`**...**`), otherwise falls back to the first
 * meaningful prose sentence without display-width truncation (the UI handles visual clamping).
 */
export function extractThoughtHeadline(raw: string): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || isJsonBlob(trimmed)) return undefined;

  // Reject unclosed fenced code blocks that contain only code.
  if (trimmed.startsWith('```') && !trimmed.slice(3).includes('```')) {
    return undefined;
  }

  const withoutCode = trimmed.replace(/```[\s\S]*?```/g, '\n');
  const lines = withoutCode.split(/\r?\n/);

  let latestBoldHeading: string | undefined;
  for (const line of lines) {
    const match = line.match(/^\s*(?:[#>*\-•]+\s+|\d+[.)]\s+)?\*\*([^*\n]{2,300})\*\*/);
    if (!match?.[1]) continue;
    const cleaned = stripInlineMarkdown(match[1]);
    if (!isNoiseHeadline(cleaned)) {
      latestBoldHeading = normalizeInline(cleaned);
    }
  }
  if (latestBoldHeading) return latestBoldHeading;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^\|?[\s:|-]+\|?$/.test(line) || /^[-=*_]{3,}$/.test(line)) continue;
    if (isJsonBlob(line)) continue;
    if (/^[{}\[\]]/.test(line)) continue;
    if (/^(?:const|let|var|function|import|export|class|interface|type|return)\s+/.test(line)) continue;

    const strippedPrefix = line.replace(/^(?:[#>*\-•]+\s+|\d+[.)]\s+)+/, '').trim();
    if (!strippedPrefix) continue;
    const sentence = firstSentenceOf(strippedPrefix);
    const cleaned = stripInlineMarkdown(sentence);
    if (!isNoiseHeadline(cleaned)) {
      return normalizeInline(cleaned);
    }
  }

  return undefined;
}

function stripTrailingPunctuation(input: string): string {
  return input.replace(/[：:。.!?！？…]+$/g, '').trim();
}

/**
 * Cleans multi-sentence or long reasoning/commentary prose for optional full-text expansion.
 * Returns `undefined` when the cleaned text adds nothing beyond `headline`.
 */
export function extractThoughtFullText(
  raw: string,
  headline?: string,
  maxLen?: number,
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || isJsonBlob(trimmed)) return undefined;

  if (trimmed.startsWith('```') && !trimmed.slice(3).includes('```')) {
    return undefined;
  }

  const withoutCode = trimmed.replace(/```[\s\S]*?```/g, ' ');
  const cleanedLines: string[] = [];
  for (const rawLine of withoutCode.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^\|?[\s:|-]+\|?$/.test(line) || /^[-=*_]{3,}$/.test(line)) continue;
    if (isJsonBlob(line)) continue;
    const stripped = line
      .replace(/^(?:[#>*\-•]+\s+|\d+[.)]\s+)+/, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/[`*_~]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!stripped) continue;
    cleanedLines.push(stripped);
  }

  const merged = cleanedLines.join(' ').replace(/\s+/g, ' ').trim();
  if (!merged || isNoiseHeadline(merged)) return undefined;
  const fullText = typeof maxLen === 'number' ? truncateInline(merged, maxLen) : merged;

  const normalizedHeadline = headline?.trim();
  if (
    normalizedHeadline &&
    (fullText === normalizedHeadline ||
      stripTrailingPunctuation(fullText) === stripTrailingPunctuation(normalizedHeadline))
  ) {
    return undefined;
  }

  return fullText;
}

const SHELL_WRAPPER_RE =
  /^(?:(?:\/[\w./-]+\/)?(?:env\s+)?(?:ba|z|da|a)?sh)\s+-[a-zA-Z]*c\s+([\s\S]+)$/;

export function isShellWrapperCommand(raw?: string): boolean {
  if (typeof raw !== 'string') return false;
  return SHELL_WRAPPER_RE.test(raw.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim());
}

export function unwrapShellCommand(raw: string): string {
  let cmd = raw.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cmd) return '';

  const shellWrapper = cmd.match(SHELL_WRAPPER_RE);
  if (shellWrapper?.[1]) {
    let inner = shellWrapper[1].trim();
    if (
      (inner.startsWith('"') && inner.endsWith('"')) ||
      (inner.startsWith("'") && inner.endsWith("'"))
    ) {
      inner = inner.slice(1, -1).trim();
    }
    cmd = inner;
  }

  // Strip leading `cd <dir> &&` or `cd <dir>;` prefixes
  for (let i = 0; i < 3; i += 1) {
    const cdMatch = cmd.match(/^cd\s+(?:'[^']*'|"[^"]*"|\S+)\s*(?:&&|;)\s*([\s\S]+)$/);
    if (!cdMatch?.[1]) break;
    cmd = cdMatch[1].trim();
  }

  // Strip leading environment variable assignments
  cmd = cmd.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S*)\s+)+/, '').trim();
  return cmd;
}

function extractFlagValue(cmd: string, flag: string): string | undefined {
  const pattern = new RegExp(`--${flag}(?:=|\\s+)(?:"([^"]+)"|'([^']+)'|([^\\s"']+))`);
  const match = cmd.match(pattern);
  const val = match?.[1] ?? match?.[2] ?? match?.[3];
  return val?.trim() || undefined;
}

function extractFilterScope(cmd: string): string | undefined {
  const match = cmd.match(/--filter(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s"']+))/);
  const val = (match?.[1] ?? match?.[2] ?? match?.[3])?.trim();
  if (!val) return undefined;
  return val.length <= 28 ? val : undefined;
}

function extractFirstReadableFile(cmd: string): string | undefined {
  const tokens = cmd.split(/\s+/).slice(1);
  let skipNext = false;
  for (const token of tokens) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (token === '|' || token === '&&' || token === ';' || token === '>' || token === '>>') break;
    if (token === '-n' || token === '-c' || token === '-e' || token === '-f') {
      skipNext = true;
      continue;
    }
    if (token.startsWith('-')) continue;
    const unquoted = token.replace(/^['"]|['"]$/g, '');
    if (!unquoted || /^\d+(?:,\d+)?[p]?$/.test(unquoted)) continue;
    if (unquoted.includes('/') || /\.[a-zA-Z0-9]{1,8}$/.test(unquoted)) {
      const base = basenameInline(unquoted);
      if (base && base.length <= 48) return base;
    }
  }
  return undefined;
}

/**
 * Maps high-frequency raw shell commands to concise human-readable action phrases.
 * Returns `undefined` for unrecognized commands so callers can fall back to truncated raw commands.
 */
export function summarizeShellCommand(command: string): string | undefined {
  if (typeof command !== 'string') return undefined;
  const cmd = unwrapShellCommand(command);
  if (!cmd) return undefined;

  // BubAI delegate & CLI commands
  if (/(?:^|\s|\/)bub(?:\.mjs)?\s+agent\s+delegate\b/.test(cmd)) {
    if (/\s--list(?:\s|$)/.test(cmd)) return '列出本地 Agent';
    const agent = extractFlagValue(cmd, 'agent');
    const title = extractFlagValue(cmd, 'title');
    if (agent && title) return normalizeInline(`委派 ${agent}：${title}`);
    if (title) return normalizeInline(`委派任务：${title}`);
    if (agent) return normalizeInline(`委派 ${agent}`);
    return '委派子 Agent';
  }
  if (/(?:^|\s|\/)bub(?:\.mjs)?\s+chat\s+post\b/.test(cmd)) return '发送消息';
  if (/(?:^|\s|\/)bub(?:\.mjs)?\s+schedule\b/.test(cmd)) return '管理定时任务';

  const scope = extractFilterScope(cmd);
  const withScope = (base: string) => (scope ? `${base} (${scope})` : base);

  // Tests
  if (
    /\b(?:bun\s+test|vitest|jest|pytest|go\s+test|cargo\s+test)\b/.test(cmd) ||
    /\b(?:pnpm|npm|yarn)\s+(?:--filter\s+\S+\s+)?(?:run\s+)?test(?::[\w-]+)?\b/.test(cmd)
  ) {
    return withScope('运行测试');
  }

  // Typecheck
  if (/\b(?:typecheck|tsc)\b/.test(cmd)) {
    return withScope('类型检查');
  }

  // Build
  if (
    /\b(?:vite\s+build|next\s+build|esbuild|cargo\s+build|go\s+build)\b/.test(cmd) ||
    /\b(?:pnpm|npm|yarn|bun)\s+(?:--filter\s+\S+\s+)?(?:run\s+)?build(?::[\w-]+)?\b/.test(cmd)
  ) {
    return withScope('构建项目');
  }

  // Lint / format
  if (
    /\b(?:eslint|biome|prettier)\b/.test(cmd) ||
    /\b(?:pnpm|npm|yarn|bun)\s+(?:--filter\s+\S+\s+)?(?:run\s+)?lint(?::[\w-]+)?\b/.test(cmd)
  ) {
    return withScope('代码检查');
  }

  // Git
  const gitMatch = cmd.match(/^git\s+(?:-C\s+\S+\s+)?([a-z-]+)\b/);
  if (gitMatch?.[1]) {
    switch (gitMatch[1]) {
      case 'status':
        return '查看 Git 状态';
      case 'diff':
        return '查看代码变更';
      case 'log':
      case 'show':
        return '查看提交历史';
      case 'commit':
        return '提交代码';
      case 'push':
        return '推送代码';
      case 'pull':
      case 'fetch':
        return '拉取代码';
      case 'checkout':
      case 'switch':
        return '切换分支';
      case 'branch':
        return '查看分支';
      case 'add':
        return '暂存变更';
      default:
        return `执行 git ${gitMatch[1]}`;
    }
  }

  // Search
  if (/^(?:rg|ripgrep|grep|egrep|fgrep|ag|fd|find)\b/.test(cmd)) {
    return '搜索代码';
  }

  // Directory listing
  if (/^(?:ls|tree)\b/.test(cmd)) {
    return '查看目录';
  }

  // File read / inspect
  if (/^(?:cat|head|tail|nl|bat|wc|stat|sed\s+-n|awk)\b/.test(cmd)) {
    const file = extractFirstReadableFile(cmd);
    return file ? `读取 ${file}` : '读取文件';
  }

  // HTTP requests
  if (/^(?:curl|wget|http)\b/.test(cmd)) {
    const urlMatch = cmd.match(/https?:\/\/([^/\s'"]+)/);
    return urlMatch?.[1] ? normalizeInline(`请求 ${urlMatch[1]}`) : '请求接口';
  }

  // Dependency installation
  if (/\b(?:(?:pnpm|npm|yarn|bun)\s+(?:install|i|add)|pip3?\s+install)\b/.test(cmd)) {
    return '安装依赖';
  }

  return undefined;
}
