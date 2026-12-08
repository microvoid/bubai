import type { PosthogEventLike, SentryBreadcrumb, SentryEventLike } from './types.js';

export const REDACTED_VALUE = '[REDACTED]' as const;
export const REDACTED_JWT_VALUE = '[REDACTED_JWT]' as const;
export const CIRCULAR_VALUE = '[Circular]' as const;

export const SENSITIVE_FIELD_KEYS: ReadonlySet<string> = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'password',
  'passwd',
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'api_key',
  'apikey',
  'secret',
  'private_key',
  'sign',
  'signature',
  'x-sentry-auth',
  'session_secret',
  'sentry_key',
  'x-diagnostics-key',
  'x-api-key',
]);

export const BLOCKED_CONTENT_FIELD_KEYS: ReadonlySet<string> = new Set([
  'message_content',
  'message_body',
  'prompt',
  'raw_text',
  'content_text',
  'body_text',
  'chat_text',
  'attachment_bytes',
]);

export const SENSITIVE_QUERY_PARAMS: ReadonlySet<string> = new Set([
  'token',
  'sign',
  'sig',
  'key',
  'secret',
  'password',
  'code',
  'auth',
  'access_token',
  'refresh_token',
  'id_token',
  'api_key',
  'apikey',
  'sentry_key',
]);

const URL_LIKE_FIELD_KEYS: ReadonlySet<string> = new Set([
  'url',
  '$current_url',
  '$referrer',
  'referrer',
  'href',
  'uri',
  'request_url',
]);

const PATH_LIKE_FIELD_KEYS: ReadonlySet<string> = new Set([
  'filename',
  'abs_path',
  'filepath',
  'file_path',
  'path',
  'cwd',
  'dir',
]);

export interface SanitizeOptions {
  maxDepth?: number;
  maxStringLength?: number;
  maxArrayLength?: number;
  maxKeys?: number;
}

export interface SanitizePosthogOptions extends SanitizeOptions {
  preserveTransportToken?: boolean;
}

const DEFAULT_MAX_DEPTH = 8;
const DEFAULT_MAX_STRING_LENGTH = 4096;
const DEFAULT_MAX_ARRAY_LENGTH = 100;
const DEFAULT_MAX_KEYS = 128;

// Match POSIX home dirs (/Users/<name>, /home/<name>) and Windows home dirs (C:\Users\<name>, C:/Users/<name>)
const POSIX_HOME_PATH_RE = /(?:\/Users\/|\/home\/)[^/\s"'`<>|?#:]+/g;
const WINDOWS_HOME_PATH_RE = /[A-Za-z]:[\\/]Users[\\/][^\\/\s"'`<>|?#:]+/gi;

// Match Bearer tokens and JWTs in free text
const BEARER_TOKEN_RE = /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;

// Match embedded HTTP(S)/WS(S) URLs with query strings inside free text
const EMBEDDED_URL_WITH_QUERY_RE = /\b(?:https?|wss?):\/\/[^\s"'<>`]+\?[^\s"'<>`]+/gi;

function normalizeKey(key: string): string {
  // Convert camelCase to snake_case and lowercase, preserve hyphenated header forms via sibling check
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .trim()
    .toLowerCase();
}

export function isSensitiveFieldKey(key: string): boolean {
  const lower = key.trim().toLowerCase();
  const snake = normalizeKey(key).replace(/-/g, '_');
  const kebab = snake.replace(/_/g, '-');
  return (
    SENSITIVE_FIELD_KEYS.has(lower) ||
    SENSITIVE_FIELD_KEYS.has(snake) ||
    SENSITIVE_FIELD_KEYS.has(kebab) ||
    BLOCKED_CONTENT_FIELD_KEYS.has(lower) ||
    BLOCKED_CONTENT_FIELD_KEYS.has(snake)
  );
}

export function sanitizePath(input: string): string {
  if (!input) return input;
  return input
    .replace(WINDOWS_HOME_PATH_RE, '~')
    .replace(POSIX_HOME_PATH_RE, '~');
}

function scrubQueryString(query: string): string {
  const leading = query.startsWith('?') ? '?' : '';
  const raw = leading ? query.slice(1) : query;
  if (!raw) return '';
  const params = new URLSearchParams(raw);
  const keysToDelete: string[] = [];
  for (const key of params.keys()) {
    const normalized = key.trim().toLowerCase().replace(/-/g, '_');
    if (SENSITIVE_QUERY_PARAMS.has(key.trim().toLowerCase()) || SENSITIVE_QUERY_PARAMS.has(normalized)) {
      keysToDelete.push(key);
    }
  }
  for (const key of keysToDelete) {
    params.delete(key);
  }
  const serialized = params.toString();
  return serialized ? `${leading}${serialized}` : '';
}

export function sanitizeUrl(rawUrl: string): string {
  if (!rawUrl) return rawUrl;
  const trimmed = rawUrl.trim();
  if (!trimmed) return rawUrl;

  // Handle full URLs with scheme
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.username) parsed.username = '';
      if (parsed.password) parsed.password = '';

      const keysToDelete: string[] = [];
      for (const key of parsed.searchParams.keys()) {
        const lower = key.trim().toLowerCase();
        const normalized = lower.replace(/-/g, '_');
        if (SENSITIVE_QUERY_PARAMS.has(lower) || SENSITIVE_QUERY_PARAMS.has(normalized)) {
          keysToDelete.push(key);
        }
      }
      for (const key of keysToDelete) {
        parsed.searchParams.delete(key);
      }

      // Also scrub hash query fragments if they contain ?token=... or key=value pairs
      if (parsed.hash && parsed.hash.includes('=')) {
        const hashIdx = parsed.hash.indexOf('?');
        if (hashIdx >= 0) {
          const hashPrefix = parsed.hash.slice(0, hashIdx);
          const cleanedHashQuery = scrubQueryString(parsed.hash.slice(hashIdx));
          parsed.hash = `${hashPrefix}${cleanedHashQuery}`;
        }
      }

      return sanitizePath(parsed.toString());
    } catch {
      // Fall through to relative/manual scrubbing
    }
  }

  // Handle relative paths with query strings (e.g., /api/chat?token=secret&page=2)
  const hashSplit = trimmed.split('#');
  const beforeHash = hashSplit[0] ?? '';
  const hashPart = hashSplit.length > 1 ? `#${hashSplit.slice(1).join('#')}` : '';
  const qIndex = beforeHash.indexOf('?');
  if (qIndex >= 0) {
    const basePath = sanitizePath(beforeHash.slice(0, qIndex));
    const cleanedQuery = scrubQueryString(beforeHash.slice(qIndex));
    return `${basePath}${cleanedQuery}${sanitizePath(hashPart)}`;
  }

  return sanitizePath(trimmed);
}

export function sanitizeString(input: string, maxLength = DEFAULT_MAX_STRING_LENGTH): string {
  if (typeof input !== 'string') return '';
  let result = input;

  // Scrub embedded URLs with query strings first
  result = result.replace(EMBEDDED_URL_WITH_QUERY_RE, (match) => sanitizeUrl(match));

  // Scrub Bearer tokens and JWTs
  result = result.replace(BEARER_TOKEN_RE, `Bearer ${REDACTED_VALUE}`);
  result = result.replace(JWT_RE, REDACTED_JWT_VALUE);

  // Scrub local user home paths
  result = sanitizePath(result);

  if (maxLength > 0 && result.length > maxLength) {
    const suffix = '...[TRUNCATED]';
    const sliceLen = Math.max(0, maxLength - suffix.length);
    result = `${result.slice(0, sliceLen)}${suffix}`;
  }

  return result;
}

function sanitizeValueInternal(
  value: unknown,
  opts: Required<SanitizeOptions>,
  depth: number,
  seen: WeakSet<object>,
  keyHint?: string,
): unknown {
  if (value === null || value === undefined) {
    return value;
  }

  const valueType = typeof value;
  if (valueType === 'boolean' || valueType === 'number') {
    return value;
  }
  if (valueType === 'bigint') {
    return value.toString();
  }
  if (valueType === 'string') {
    const normalizedHint = keyHint ? normalizeKey(keyHint) : '';
    if (normalizedHint && URL_LIKE_FIELD_KEYS.has(normalizedHint)) {
      return sanitizeString(sanitizeUrl(value as string), opts.maxStringLength);
    }
    if (normalizedHint && PATH_LIKE_FIELD_KEYS.has(normalizedHint)) {
      return sanitizeString(sanitizePath(value as string), opts.maxStringLength);
    }
    return sanitizeString(value as string, opts.maxStringLength);
  }
  if (valueType === 'function' || valueType === 'symbol') {
    return undefined;
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
  }

  if (value instanceof Error) {
    return {
      name: sanitizeString(value.name, opts.maxStringLength),
      message: sanitizeString(value.message, opts.maxStringLength),
      ...(value.stack ? { stack: sanitizeString(value.stack, opts.maxStringLength) } : {}),
    };
  }

  if (typeof Uint8Array !== 'undefined' && value instanceof Uint8Array) {
    return `[Binary ${value.byteLength} bytes]`;
  }

  if (typeof value !== 'object') {
    return undefined;
  }

  const obj = value as object;
  if (seen.has(obj)) {
    return CIRCULAR_VALUE;
  }
  if (depth >= opts.maxDepth) {
    return '[MaxDepth]';
  }

  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      const limit = Math.min(obj.length, opts.maxArrayLength);
      const out: unknown[] = [];
      for (let i = 0; i < limit; i += 1) {
        out.push(sanitizeValueInternal(obj[i], opts, depth + 1, seen));
      }
      if (obj.length > limit) {
        out.push(`[+${obj.length - limit} items truncated]`);
      }
      return out;
    }

    const record = obj as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    const keys = Object.keys(record);
    const keyLimit = Math.min(keys.length, opts.maxKeys);
    for (let i = 0; i < keyLimit; i += 1) {
      const k = keys[i]!;
      if (isSensitiveFieldKey(k)) {
        out[k] = REDACTED_VALUE;
        continue;
      }
      const sanitized = sanitizeValueInternal(record[k], opts, depth + 1, seen, k);
      if (sanitized !== undefined) {
        out[k] = sanitized;
      }
    }
    if (keys.length > keyLimit) {
      out.__truncated_keys__ = keys.length - keyLimit;
    }
    return out;
  } finally {
    seen.delete(obj);
  }
}

export function sanitizeRecord<T extends Record<string, unknown>>(
  input: T,
  options?: SanitizeOptions,
): Record<string, unknown> {
  const opts: Required<SanitizeOptions> = {
    maxDepth: options?.maxDepth ?? DEFAULT_MAX_DEPTH,
    maxStringLength: options?.maxStringLength ?? DEFAULT_MAX_STRING_LENGTH,
    maxArrayLength: options?.maxArrayLength ?? DEFAULT_MAX_ARRAY_LENGTH,
    maxKeys: options?.maxKeys ?? DEFAULT_MAX_KEYS,
  };
  const result = sanitizeValueInternal(input, opts, 0, new WeakSet<object>());
  return result && typeof result === 'object' && !Array.isArray(result)
    ? (result as Record<string, unknown>)
    : {};
}

function sanitizeHeaderTuples(headers: Array<[string, unknown]>, maxStringLength: number): Array<[string, unknown]> {
  return headers.map(([name, val]) => {
    if (typeof name === 'string' && isSensitiveFieldKey(name)) {
      return [name, REDACTED_VALUE];
    }
    if (typeof val === 'string') {
      return [name, sanitizeString(val, maxStringLength)];
    }
    return [name, val];
  });
}

export function sanitizeSentryBreadcrumb<T extends SentryBreadcrumb>(
  breadcrumb: T,
  options?: SanitizeOptions,
): T {
  const sanitized = sanitizeRecord(breadcrumb as Record<string, unknown>, options) as T;
  if (sanitized.data && typeof sanitized.data === 'object' && !Array.isArray(sanitized.data)) {
    const data = sanitized.data as Record<string, unknown>;
    if (typeof data.url === 'string') {
      data.url = sanitizeUrl(data.url);
    }
    if (typeof data.from === 'string') {
      data.from = sanitizeUrl(data.from);
    }
    if (typeof data.to === 'string') {
      data.to = sanitizeUrl(data.to);
    }
  }
  return sanitized;
}

export function sanitizeSentryEvent<T extends SentryEventLike>(
  event: T,
  options?: SanitizeOptions,
): T {
  const maxStringLength = options?.maxStringLength ?? DEFAULT_MAX_STRING_LENGTH;
  const sanitized = sanitizeRecord(event as Record<string, unknown>, {
    maxDepth: options?.maxDepth ?? 10,
    maxStringLength,
    maxArrayLength: options?.maxArrayLength ?? 100,
    maxKeys: options?.maxKeys ?? 128,
  }) as T;

  if (sanitized.request && typeof sanitized.request === 'object') {
    const req = sanitized.request;
    if (typeof req.url === 'string') {
      req.url = sanitizeUrl(req.url);
    }
    if (typeof req.query_string === 'string') {
      req.query_string = scrubQueryString(req.query_string);
    } else if (Array.isArray(req.query_string)) {
      req.query_string = req.query_string.filter(([k]) => {
        const lower = String(k).trim().toLowerCase();
        return !SENSITIVE_QUERY_PARAMS.has(lower) && !SENSITIVE_QUERY_PARAMS.has(lower.replace(/-/g, '_'));
      });
    }
    if (Array.isArray(req.headers)) {
      req.headers = sanitizeHeaderTuples(req.headers as Array<[string, unknown]>, maxStringLength);
    }
    if (req.cookies !== undefined) {
      req.cookies = REDACTED_VALUE;
    }
  }

  if (Array.isArray(sanitized.breadcrumbs)) {
    sanitized.breadcrumbs = sanitized.breadcrumbs.map((bc) => sanitizeSentryBreadcrumb(bc, options));
  } else if (
    sanitized.breadcrumbs &&
    typeof sanitized.breadcrumbs === 'object' &&
    Array.isArray(sanitized.breadcrumbs.values)
  ) {
    sanitized.breadcrumbs = {
      ...sanitized.breadcrumbs,
      values: sanitized.breadcrumbs.values.map((bc) => sanitizeSentryBreadcrumb(bc, options)),
    };
  }

  if (sanitized.exception?.values && Array.isArray(sanitized.exception.values)) {
    for (const ex of sanitized.exception.values) {
      if (typeof ex.value === 'string') {
        ex.value = sanitizeString(ex.value, maxStringLength);
      }
      if (ex.stacktrace?.frames && Array.isArray(ex.stacktrace.frames)) {
        for (const frame of ex.stacktrace.frames) {
          if (typeof frame.filename === 'string') {
            frame.filename = sanitizeUrl(frame.filename);
          }
          if (typeof frame.abs_path === 'string') {
            frame.abs_path = sanitizeUrl(frame.abs_path);
          }
        }
      }
    }
  }

  return sanitized;
}

export function sanitizePosthogEvent<T extends PosthogEventLike>(
  event: T,
  options?: SanitizePosthogOptions,
): T {
  const sanitized = sanitizeRecord(event as Record<string, unknown>, options) as T;
  if (sanitized.properties && typeof sanitized.properties === 'object' && !Array.isArray(sanitized.properties)) {
    const props = sanitized.properties as Record<string, unknown>;
    for (const urlKey of ['$current_url', '$referrer', '$pathname', 'url', 'referrer']) {
      if (typeof props[urlKey] === 'string') {
        props[urlKey] = sanitizeUrl(props[urlKey] as string);
      }
    }
  }

  if (options?.preserveTransportToken) {
    const rawEvent = event as Record<string, unknown>;
    if (typeof rawEvent.api_key === 'string' && rawEvent.api_key.trim().length > 0) {
      (sanitized as Record<string, unknown>).api_key = rawEvent.api_key;
    }
    if (
      rawEvent.properties &&
      typeof rawEvent.properties === 'object' &&
      !Array.isArray(rawEvent.properties)
    ) {
      const rawProps = rawEvent.properties as Record<string, unknown>;
      if (typeof rawProps.token === 'string' && rawProps.token.trim().length > 0) {
        if (
          !sanitized.properties ||
          typeof sanitized.properties !== 'object' ||
          Array.isArray(sanitized.properties)
        ) {
          (sanitized as Record<string, unknown>).properties = {};
        }
        (sanitized.properties as Record<string, unknown>).token = rawProps.token;
      }
    }
  }

  return sanitized;
}
