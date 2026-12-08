export const TRACEPARENT_HEADER = 'traceparent' as const;
export const REQUEST_ID_HEADER = 'x-request-id' as const;
export const TURN_ID_HEADER = 'x-bubai-turn-id' as const;
export const TURN_ID_LOG_FIELD = 'bubai.turn_id' as const;

export interface ParsedTraceparent {
  version: string;
  traceId: string;
  parentSpanId: string;
  traceFlags: string;
  sampled: boolean;
}

export interface GenerateTraceparentOptions {
  traceId?: string;
  parentSpanId?: string;
  sampled?: boolean;
}

const TRACE_ID_RE = /^[0-9a-f]{32}$/;
const SPAN_ID_RE = /^[0-9a-f]{16}$/;
const ALL_ZEROS_32 = '00000000000000000000000000000000';
const ALL_ZEROS_16 = '0000000000000000';
const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

function randomHex(byteCount: number): string {
  const bytes = new Uint8Array(byteCount);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < byteCount; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

function generateNonZeroHex(byteCount: number): string {
  const allZeros = '0'.repeat(byteCount * 2);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidate = randomHex(byteCount);
    if (candidate !== allZeros) {
      return candidate;
    }
  }
  return `${'0'.repeat(byteCount * 2 - 1)}1`;
}

export function generateRequestId(prefix = 'req'): string {
  const ts = Date.now().toString(36);
  const rand = randomHex(8);
  return `${prefix}_${ts}${rand}`;
}

export function generateTraceId(): string {
  return generateNonZeroHex(16);
}

export function generateSpanId(): string {
  return generateNonZeroHex(8);
}

export function generateTraceparent(options?: GenerateTraceparentOptions): string {
  const traceId =
    options?.traceId && TRACE_ID_RE.test(options.traceId.toLowerCase()) && options.traceId !== ALL_ZEROS_32
      ? options.traceId.toLowerCase()
      : generateTraceId();
  const parentSpanId =
    options?.parentSpanId &&
    SPAN_ID_RE.test(options.parentSpanId.toLowerCase()) &&
    options.parentSpanId !== ALL_ZEROS_16
      ? options.parentSpanId.toLowerCase()
      : generateSpanId();
  const flags = options?.sampled === false ? '00' : '01';
  return `00-${traceId}-${parentSpanId}-${flags}`;
}

export function parseTraceparent(header: string | null | undefined): ParsedTraceparent | null {
  if (typeof header !== 'string') {
    return null;
  }
  const normalized = header.trim().toLowerCase();
  const match = TRACEPARENT_RE.exec(normalized);
  if (!match) {
    return null;
  }
  const [, version, traceId, parentSpanId, traceFlags] = match;
  if (!version || !traceId || !parentSpanId || !traceFlags) {
    return null;
  }
  // Per W3C Trace Context spec, version ff is invalid and all-zero trace/span IDs are invalid
  if (version === 'ff' || traceId === ALL_ZEROS_32 || parentSpanId === ALL_ZEROS_16) {
    return null;
  }
  const flagsNum = Number.parseInt(traceFlags, 16);
  return {
    version,
    traceId,
    parentSpanId,
    traceFlags,
    sampled: (flagsNum & 0x01) === 1,
  };
}

export function formatGcpTrace(projectId: string, traceIdOrTraceparent: string): string | undefined {
  const cleanProject = projectId.trim();
  if (!cleanProject || !traceIdOrTraceparent) {
    return undefined;
  }
  const parsed = parseTraceparent(traceIdOrTraceparent);
  const traceId = parsed ? parsed.traceId : traceIdOrTraceparent.trim().toLowerCase();
  if (!TRACE_ID_RE.test(traceId) || traceId === ALL_ZEROS_32) {
    return undefined;
  }
  return `projects/${cleanProject}/traces/${traceId}`;
}
