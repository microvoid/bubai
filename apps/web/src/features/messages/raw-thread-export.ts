import { apiFetch } from '../auth/auth-client';
import { isClipboardWriteError, writeAsyncClipboardText } from '../../shared/clipboard';
import type { ChatMessage, Participant } from './types';

export type RawThreadExportErrorCode =
  | 'BOT_OFFLINE'
  | 'SESSION_NOT_FOUND'
  | 'UNSUPPORTED_RUNTIME'
  | 'THREAD_EXPORT_FORBIDDEN'
  | 'FORBIDDEN'
  | 'CLI_UPGRADE_REQUIRED'
  | 'PAYLOAD_TOO_LARGE'
  | 'THREAD_EXPORT_TIMEOUT'
  | 'NOT_AGENT_MESSAGE'
  | 'INVALID_SESSION_ID'
  | 'MESSAGE_NOT_FOUND'
  | 'AGENT_NOT_FOUND'
  | 'UNAUTHORIZED'
  | 'THREAD_EXPORT_FAILED'
  | 'NETWORK_ERROR'
  | (string & {});

export interface RawThreadExportPayload {
  rawJson: string;
  filename: string;
  cliId?: string;
  sessionId?: string;
  format?: string;
}

export interface FetchMessageRawThreadOptions {
  serverHttp: string;
  messageId: string;
  userId?: string;
  download?: boolean;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  fallbackCliId?: string;
  fallbackSessionId?: string;
}

export type CopyRawThreadResult =
  | { outcome: 'copied'; payload: RawThreadExportPayload }
  | { outcome: 'downloaded_fallback'; payload: RawThreadExportPayload };

export type RawThreadTranslator = (key: string, defaultValue: string) => string;

export class RawThreadExportError extends Error {
  readonly code: RawThreadExportErrorCode;
  readonly status?: number;
  readonly serverMessage?: string;

  constructor(options: {
    code: RawThreadExportErrorCode;
    message: string;
    status?: number;
    serverMessage?: string;
    cause?: unknown;
  }) {
    super(options.message, { cause: options.cause });
    this.name = 'RawThreadExportError';
    this.code = options.code;
    this.status = options.status;
    this.serverMessage = options.serverMessage;
  }
}

export function isRawThreadExportError(error: unknown): error is RawThreadExportError {
  return error instanceof RawThreadExportError;
}

function readTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Raw thread export is only meaningful for settled agent messages that carry
 * CLI/runtime session metadata. Human messages, pending deliveries, running
 * placeholders, and plain webhook cards are excluded.
 */
export function canExportRawThread(
  msg: Pick<ChatMessage, 'senderRole' | 'delivery' | 'card' | 'adapterMeta'>,
  sender?: Pick<Participant, 'cliId'>,
): boolean {
  if (msg.senderRole !== 'agent') return false;
  if (msg.delivery) return false;
  if (msg.card?.status === 'running') return false;
  return Boolean(
    readTrimmedString(msg.adapterMeta?.sessionId) ||
      readTrimmedString(msg.adapterMeta?.cliId) ||
      readTrimmedString(sender?.cliId),
  );
}

export function extractRawThreadHints(
  msg: Pick<ChatMessage, 'adapterMeta'>,
  sender?: Pick<Participant, 'cliId'>,
): { cliId?: string; sessionId?: string } {
  return {
    cliId: readTrimmedString(msg.adapterMeta?.cliId) ?? readTrimmedString(sender?.cliId),
    sessionId: readTrimmedString(msg.adapterMeta?.sessionId),
  };
}

export function parseFilenameFromContentDisposition(
  header: string | null | undefined,
): string | null {
  if (!header || typeof header !== 'string') return null;

  // RFC 5987 extended parameter: filename*=UTF-8''encoded-name.json
  const extMatch = /filename\*\s*=\s*(?:UTF-8''|utf-8'')?([^;\r\n]+)/i.exec(header);
  if (extMatch?.[1]) {
    const raw = extMatch[1].trim().replace(/^"(.*)"$/, '$1');
    try {
      const decoded = decodeURIComponent(raw);
      if (decoded.trim()) return decoded.trim();
    } catch {
      if (raw) return raw;
    }
  }

  // Standard parameter: filename="name.json" or filename=name.json
  const quotedMatch = /filename\s*=\s*"([^"\r\n]+)"/i.exec(header);
  if (quotedMatch?.[1]?.trim()) {
    return quotedMatch[1].trim();
  }

  const bareMatch = /filename\s*=\s*([^;\r\n]+)/i.exec(header);
  if (bareMatch?.[1]?.trim()) {
    return bareMatch[1].trim();
  }

  return null;
}

export function sanitizeRawThreadFilename(
  raw: string | null | undefined,
  fallback = 'thread.json',
): string {
  if (typeof raw !== 'string') return fallback;

  let withoutControls = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      withoutControls += raw[i]!;
    }
  }

  const trimmed = withoutControls.trim();
  if (!trimmed) return fallback;

  // Keep only the final path segment so traversal sequences cannot leak into the download name.
  const segments = trimmed.split(/[/\\]+/).filter(Boolean);
  const base = segments.at(-1) ?? '';
  if (!base) return fallback;

  let cleaned = base
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^[._-]+/, '')
    .slice(0, 160);

  if (!cleaned) return fallback;

  if (!cleaned.toLowerCase().endsWith('.json')) {
    cleaned = `${cleaned.replace(/\.+$/, '').slice(0, 155)}.json`;
  }

  return cleaned || fallback;
}

export function resolveRawThreadFilename(
  headers: Pick<Headers, 'get'>,
  fallbacks?: { cliId?: string; sessionId?: string; messageId?: string },
): string {
  const headerName = readTrimmedString(headers.get('X-Bubai-Filename'));
  if (headerName) {
    return sanitizeRawThreadFilename(headerName);
  }

  const dispositionName = parseFilenameFromContentDisposition(
    headers.get('Content-Disposition'),
  );
  if (dispositionName) {
    return sanitizeRawThreadFilename(dispositionName);
  }

  const cliId = readTrimmedString(headers.get('X-Bubai-Cli-Id')) ?? readTrimmedString(fallbacks?.cliId);
  const sessionId =
    readTrimmedString(headers.get('X-Bubai-Session-Id')) ?? readTrimmedString(fallbacks?.sessionId);

  if (cliId && sessionId) {
    return sanitizeRawThreadFilename(`${cliId}-thread-${sessionId}.json`);
  }
  if (sessionId) {
    return sanitizeRawThreadFilename(`thread-${sessionId}.json`);
  }
  if (cliId && fallbacks?.messageId) {
    return sanitizeRawThreadFilename(`${cliId}-thread-${fallbacks.messageId}.json`);
  }
  if (fallbacks?.messageId) {
    return sanitizeRawThreadFilename(`thread-${fallbacks.messageId}.json`);
  }
  return 'thread.json';
}

export function formatDisplayFilename(filename: string, maxLength = 36): string {
  if (filename.length <= maxLength) return filename;
  const suffix = filename.toLowerCase().endsWith('.json') ? '.json' : '';
  const tailLen = suffix ? Math.min(10, suffix.length + 4) : 8;
  const headLen = Math.max(8, maxLength - tailLen - 1);
  return `${filename.slice(0, headLen)}…${filename.slice(-tailLen)}`;
}

function inferErrorCodeFromStatus(status: number): RawThreadExportErrorCode {
  switch (status) {
    case 401:
      return 'UNAUTHORIZED';
    case 403:
      return 'THREAD_EXPORT_FORBIDDEN';
    case 404:
      return 'SESSION_NOT_FOUND';
    case 409:
      return 'BOT_OFFLINE';
    case 413:
      return 'PAYLOAD_TOO_LARGE';
    case 422:
      return 'UNSUPPORTED_RUNTIME';
    case 504:
      return 'THREAD_EXPORT_TIMEOUT';
    default:
      return 'THREAD_EXPORT_FAILED';
  }
}

async function parseErrorResponse(
  response: Response,
): Promise<{ code: RawThreadExportErrorCode; serverMessage?: string }> {
  const rawText = await response.text().catch(() => '');
  if (rawText.trim()) {
    try {
      const parsed = JSON.parse(rawText) as {
        code?: unknown;
        error?: unknown;
        message?: unknown;
      };
      const code = readTrimmedString(parsed.code) ?? inferErrorCodeFromStatus(response.status);
      const serverMessage =
        readTrimmedString(parsed.error) ?? readTrimmedString(parsed.message);
      return { code, serverMessage };
    } catch {
      return {
        code: inferErrorCodeFromStatus(response.status),
        serverMessage: rawText.trim().slice(0, 200),
      };
    }
  }
  return {
    code: inferErrorCodeFromStatus(response.status),
    serverMessage: readTrimmedString(response.statusText),
  };
}

export async function fetchMessageRawThread(
  options: FetchMessageRawThreadOptions,
): Promise<RawThreadExportPayload> {
  const {
    serverHttp,
    messageId,
    userId,
    download = false,
    signal,
    fetchImpl = apiFetch,
    fallbackCliId,
    fallbackSessionId,
  } = options;

  const base = serverHttp.replace(/\/+$/, '');
  const params = new URLSearchParams();
  if (download) params.set('download', '1');
  if (userId?.trim()) params.set('userId', userId.trim());
  const qs = params.toString();
  const url = `${base}/api/messages/${encodeURIComponent(messageId)}/raw-thread${qs ? `?${qs}` : ''}`;

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw error;
    }
    throw new RawThreadExportError({
      code: 'NETWORK_ERROR',
      message: error instanceof Error ? error.message : 'Network error while exporting raw thread',
      cause: error,
    });
  }

  if (!response.ok) {
    const { code, serverMessage } = await parseErrorResponse(response);
    throw new RawThreadExportError({
      code,
      status: response.status,
      serverMessage,
      message: serverMessage || `Raw thread export failed (${response.status})`,
    });
  }

  const rawJson = await response.text();
  if (!rawJson.trim()) {
    throw new RawThreadExportError({
      code: 'THREAD_EXPORT_FAILED',
      status: response.status,
      message: 'Raw thread export returned an empty payload',
    });
  }

  const cliId = readTrimmedString(response.headers.get('X-Bubai-Cli-Id')) ?? fallbackCliId;
  const sessionId =
    readTrimmedString(response.headers.get('X-Bubai-Session-Id')) ?? fallbackSessionId;
  const format = readTrimmedString(response.headers.get('X-Bubai-Thread-Format'));
  const filename = resolveRawThreadFilename(response.headers, {
    cliId,
    sessionId,
    messageId,
  });

  return { rawJson, filename, cliId, sessionId, format };
}

export function downloadRawThreadPayload(
  payload: RawThreadExportPayload,
  options?: { revokeDelayMs?: number },
): void {
  if (
    typeof document === 'undefined' ||
    typeof document.createElement !== 'function' ||
    !document.body ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    throw new Error('Browser download APIs are unavailable');
  }

  const safeFilename = sanitizeRawThreadFilename(payload.filename);
  const blob = new Blob([payload.rawJson], { type: 'application/json;charset=utf-8' });
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = safeFilename;
  link.rel = 'noopener';
  link.style.display = 'none';

  const revokeDelayMs = options?.revokeDelayMs ?? 10_000;
  const revoke = () => {
    try {
      URL.revokeObjectURL(objectUrl);
    } catch {
      // Ignore cleanup errors.
    }
  };

  try {
    document.body.appendChild(link);
    link.click();
  } finally {
    try {
      if (typeof link.remove === 'function') {
        link.remove();
      } else if (link.parentNode && typeof link.parentNode.removeChild === 'function') {
        link.parentNode.removeChild(link);
      }
    } catch {
      // Ignore detach errors.
    }
    if (revokeDelayMs <= 0) {
      revoke();
    } else {
      globalThis.setTimeout(revoke, revokeDelayMs);
    }
  }
}

/**
 * Copies raw thread JSON using `writeAsyncClipboardText` synchronously inside
 * the user gesture. If the JSON fetch succeeds but clipboard write fails (for
 * example, oversized payload or restricted clipboard context), automatically
 * falls back to downloading the `.json` file.
 *
 * API/network errors from `loadPayload` are never swallowed or disguised as
 * clipboard failures.
 */
export async function copyMessageRawThread(
  loadPayload: () => Promise<RawThreadExportPayload>,
  options?: {
    writeAsync?: typeof writeAsyncClipboardText;
    downloadPayload?: (payload: RawThreadExportPayload) => void;
  },
): Promise<CopyRawThreadResult> {
  const writeAsync = options?.writeAsync ?? writeAsyncClipboardText;
  const triggerDownload = options?.downloadPayload ?? downloadRawThreadPayload;

  let loadedPayload: RawThreadExportPayload | null = null;
  try {
    await writeAsync(() =>
      loadPayload().then((payload) => {
        loadedPayload = payload;
        return payload.rawJson;
      }),
    );
    if (!loadedPayload) {
      throw new RawThreadExportError({
        code: 'THREAD_EXPORT_FAILED',
        message: 'Raw thread export returned an empty payload',
      });
    }
    return { outcome: 'copied', payload: loadedPayload };
  } catch (error) {
    if (isClipboardWriteError(error) && loadedPayload) {
      triggerDownload(loadedPayload);
      return { outcome: 'downloaded_fallback', payload: loadedPayload };
    }
    throw error;
  }
}

export async function downloadMessageRawThread(
  loadPayload: () => Promise<RawThreadExportPayload>,
  options?: {
    downloadPayload?: (payload: RawThreadExportPayload) => void;
  },
): Promise<RawThreadExportPayload> {
  const triggerDownload = options?.downloadPayload ?? downloadRawThreadPayload;
  const payload = await loadPayload();
  triggerDownload(payload);
  return payload;
}

export function resolveRawThreadErrorMessage(
  error: unknown,
  t: RawThreadTranslator,
): string {
  const code = isRawThreadExportError(error) ? error.code : undefined;

  switch (code) {
    case 'BOT_OFFLINE':
      return t(
        'chat:message.rawThreadErrorBotOffline',
        'Agent is offline. Reconnect the local agent and try again.',
      );
    case 'SESSION_NOT_FOUND':
    case 'MESSAGE_NOT_FOUND':
    case 'AGENT_NOT_FOUND':
      return t(
        'chat:message.rawThreadErrorSessionNotFound',
        'Raw thread session was not found on the local agent.',
      );
    case 'UNSUPPORTED_RUNTIME':
      return t(
        'chat:message.rawThreadErrorUnsupportedRuntime',
        'This agent runtime does not support raw thread export.',
      );
    case 'THREAD_EXPORT_FORBIDDEN':
    case 'FORBIDDEN':
      return t(
        'chat:message.rawThreadErrorForbidden',
        'Only the agent owner or a workspace admin can export raw threads.',
      );
    case 'CLI_UPGRADE_REQUIRED':
      return t(
        'chat:message.rawThreadErrorCliUpgradeRequired',
        'Local bub CLI is outdated. Upgrade bub CLI to export raw threads.',
      );
    case 'PAYLOAD_TOO_LARGE':
      return t(
        'chat:message.rawThreadErrorPayloadTooLarge',
        'Raw thread is too large to export.',
      );
    case 'THREAD_EXPORT_TIMEOUT':
      return t(
        'chat:message.rawThreadErrorTimeout',
        'Timed out waiting for the local agent to export the thread.',
      );
    case 'NOT_AGENT_MESSAGE':
      return t(
        'chat:message.rawThreadErrorNotAgentMessage',
        'Only agent messages support raw thread export.',
      );
    case 'INVALID_SESSION_ID':
      return t(
        'chat:message.rawThreadErrorInvalidSession',
        'This message does not have a valid runtime session ID.',
      );
    default:
      return t(
        'chat:message.rawThreadErrorFailed',
        'Failed to export raw thread JSON. Please try again.',
      );
  }
}
