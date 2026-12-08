import {
  type SentryEventLike,
  type SentryStackFrame,
  sanitizePath,
} from '@bubai/telemetry';
import {
  GREATEST_LOWER_BOUND,
  LEAST_UPPER_BOUND,
  TraceMap,
  originalPositionFor,
} from '@jridgewell/trace-mapping';
import { utf8ByteLength } from './crypto-utils.js';
import {
  DEFAULT_R2_PREFIX,
  DEFAULT_SOURCEMAP_MAX_PARSE_BYTES,
  type R2BucketLike,
} from './types.js';

interface CacheEntry {
  traceMap: TraceMap;
  expiresAtMs: number;
}

export interface WorkerSymbolicationResult {
  event: SentryEventLike;
  symbolicated: boolean;
  resolvedFrames: number;
}

// Small LRU cache sized for Cloudflare Worker's 128 MiB isolate memory limit
const WORKER_MAX_CACHE_ENTRIES = 3;
const WORKER_CACHE_TTL_MS = 30 * 60 * 1000;

export function sanitizeStorageSegment(raw: string, allowSlashes: boolean): string {
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!cleaned) {
    throw new Error('Empty storage path segment');
  }
  const parts = cleaned.split('/').filter(Boolean);
  if (!allowSlashes && parts.length > 1) {
    throw new Error(`Nested path segments are not allowed: ${raw}`);
  }
  for (const part of parts) {
    if (part === '.' || part === '..' || part.includes('\0')) {
      throw new Error(`Path traversal detected in storage segment: ${raw}`);
    }
  }
  return parts.join('/');
}

export function normalizeR2Prefix(prefix?: string): string {
  const raw = (prefix ?? DEFAULT_R2_PREFIX).trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  return raw || DEFAULT_R2_PREFIX;
}

export function buildSourceMapKey(r2Prefix: string, release: string, filename: string): string {
  const prefix = normalizeR2Prefix(r2Prefix);
  const safeRelease = sanitizeStorageSegment(release, false);
  const safeFile = sanitizeStorageSegment(filename, true);
  const withMapExt = safeFile.endsWith('.map') ? safeFile : `${safeFile}.map`;
  return `${prefix}/sourcemaps/${safeRelease}/${withMapExt}`;
}

export function buildDiagnosticKey(
  r2Prefix: string,
  ticketId: string,
  dateStr: string,
  extension = 'tar.gz',
): string {
  const prefix = normalizeR2Prefix(r2Prefix);
  const safeDate = sanitizeStorageSegment(dateStr, false);
  const safeTicket = sanitizeStorageSegment(ticketId, false);
  const safeExt = sanitizeStorageSegment(extension.replace(/^\.+/, ''), false);
  return `${prefix}/diagnostics/${safeDate}/${safeTicket}.${safeExt}`;
}

function normalizeMappedSourcePath(source: string): string {
  let cleaned = source.trim();
  cleaned = cleaned.replace(/^(?:webpack|vite|rollup|file):\/\/+/i, '');
  cleaned = cleaned.replace(/^(\.\.\/)+/, '');
  cleaned = cleaned.replace(/^\.\//, '');
  return sanitizePath(cleaned);
}

export function extractSourceMapCandidates(rawPath: string | undefined): string[] {
  if (!rawPath || typeof rawPath !== 'string') {
    return [];
  }

  let pathPart = rawPath.trim();
  if (!pathPart) return [];

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(pathPart)) {
    try {
      const parsed = new URL(pathPart);
      pathPart = parsed.pathname;
    } catch {
      const noQuery = pathPart.split(/[?#]/)[0] ?? pathPart;
      pathPart = noQuery.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]*/, '');
    }
  } else {
    pathPart = pathPart.split(/[?#]/)[0] ?? pathPart;
  }

  pathPart = pathPart.replace(/\\/g, '/').replace(/^~\/+/, '').replace(/^\/+/, '');
  if (!pathPart || pathPart.includes('..')) {
    return [];
  }

  const candidates: string[] = [];
  const addCandidate = (p: string) => {
    const clean = p.replace(/^\/+/, '');
    if (!clean || clean.includes('..')) return;
    if (!candidates.includes(clean)) {
      candidates.push(clean);
    }
  };

  addCandidate(pathPart);

  const assetsIdx = pathPart.indexOf('assets/');
  if (assetsIdx > 0) {
    addCandidate(pathPart.slice(assetsIdx));
  }

  const lastSlash = pathPart.lastIndexOf('/');
  if (lastSlash >= 0 && lastSlash < pathPart.length - 1) {
    addCandidate(pathPart.slice(lastSlash + 1));
  }

  return candidates;
}

export class WorkerSymbolicator {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;

  constructor(maxEntries = WORKER_MAX_CACHE_ENTRIES, ttlMs = WORKER_CACHE_TTL_MS) {
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
  }

  async symbolicate(
    event: SentryEventLike,
    bucket: R2BucketLike | undefined,
    r2Prefix: string,
    maxParseBytes = DEFAULT_SOURCEMAP_MAX_PARSE_BYTES,
  ): Promise<WorkerSymbolicationResult> {
    if (!bucket) {
      return { event, symbolicated: false, resolvedFrames: 0 };
    }

    const platform = typeof event.platform === 'string' ? event.platform.toLowerCase() : '';
    const release = typeof event.release === 'string' ? event.release.trim() : '';

    if (platform !== 'javascript' || !release) {
      return { event, symbolicated: false, resolvedFrames: 0 };
    }

    const frameLists: SentryStackFrame[][] = [];
    if (Array.isArray(event.exception?.values)) {
      for (const ex of event.exception.values) {
        if (Array.isArray(ex.stacktrace?.frames) && ex.stacktrace.frames.length > 0) {
          frameLists.push(ex.stacktrace.frames);
        }
      }
    }
    if (Array.isArray(event.stacktrace?.frames) && event.stacktrace.frames.length > 0) {
      frameLists.push(event.stacktrace.frames);
    }

    if (frameLists.length === 0) {
      return { event, symbolicated: false, resolvedFrames: 0 };
    }

    let resolvedFrames = 0;

    for (const frames of frameLists) {
      for (const frame of frames) {
        if (typeof frame.lineno !== 'number' || frame.lineno < 1) {
          continue;
        }
        try {
          const traceMap = await this.resolveTraceMapForFrame(
            release,
            frame,
            bucket,
            r2Prefix,
            maxParseBytes,
          );
          if (!traceMap) continue;

          const col1Based = typeof frame.colno === 'number' && frame.colno > 0 ? frame.colno : 1;
          const col0Based = Math.max(0, col1Based - 1);

          let mapped = originalPositionFor(traceMap, {
            line: frame.lineno,
            column: col0Based,
            bias: GREATEST_LOWER_BOUND,
          });

          if (!mapped.source) {
            mapped = originalPositionFor(traceMap, {
              line: frame.lineno,
              column: col0Based,
              bias: LEAST_UPPER_BOUND,
            });
          }

          if (mapped.source && typeof mapped.line === 'number') {
            const normalizedSource = normalizeMappedSourcePath(mapped.source);
            frame.filename = normalizedSource;
            frame.abs_path = normalizedSource;
            frame.lineno = mapped.line;
            if (typeof mapped.column === 'number' && mapped.column >= 0) {
              frame.colno = mapped.column + 1;
            }
            if (mapped.name) {
              frame.function = mapped.name;
            }
            resolvedFrames += 1;
          }
        } catch {
          // Graceful degradation: preserve original minified frame on any lookup/parse error
        }
      }
    }

    return {
      event,
      symbolicated: resolvedFrames > 0,
      resolvedFrames,
    };
  }

  invalidate(release: string, filename?: string): void {
    const cleanRelease = release.trim();
    if (!cleanRelease) return;

    if (!filename) {
      const prefix = `${cleanRelease}::`;
      for (const key of this.cache.keys()) {
        if (key.startsWith(prefix)) {
          this.cache.delete(key);
        }
      }
      return;
    }

    const cleanFile = filename.trim().replace(/\\/g, '/').replace(/^\/+/, '');
    const withoutMap = cleanFile.endsWith('.map') ? cleanFile.slice(0, -4) : cleanFile;
    const base = withoutMap.includes('/') ? withoutMap.slice(withoutMap.lastIndexOf('/') + 1) : withoutMap;

    for (const key of this.cache.keys()) {
      if (!key.startsWith(`${cleanRelease}::`)) continue;
      const cachedPath = key.slice(cleanRelease.length + 2);
      if (
        cachedPath === cleanFile ||
        cachedPath === withoutMap ||
        cachedPath.endsWith(`/${withoutMap}`) ||
        cachedPath === base
      ) {
        this.cache.delete(key);
      }
    }
  }

  getCacheSize(): number {
    return this.cache.size;
  }

  clear(): void {
    this.cache.clear();
  }

  private async resolveTraceMapForFrame(
    release: string,
    frame: SentryStackFrame,
    bucket: R2BucketLike,
    r2Prefix: string,
    maxParseBytes: number,
  ): Promise<TraceMap | null> {
    const candidates = [
      ...extractSourceMapCandidates(frame.abs_path),
      ...extractSourceMapCandidates(frame.filename),
    ];
    const uniqueCandidates = [...new Set(candidates)];

    for (const candidate of uniqueCandidates) {
      const traceMap = await this.getOrLoadTraceMap(
        release,
        candidate,
        bucket,
        r2Prefix,
        maxParseBytes,
      );
      if (traceMap) {
        return traceMap;
      }
    }
    return null;
  }

  private async getOrLoadTraceMap(
    release: string,
    candidatePath: string,
    bucket: R2BucketLike,
    r2Prefix: string,
    maxParseBytes: number,
  ): Promise<TraceMap | null> {
    const cacheKey = `${release}::${candidatePath}`;
    const now = Date.now();
    const cached = this.cache.get(cacheKey);
    if (cached) {
      if (cached.expiresAtMs > now) {
        this.cache.delete(cacheKey);
        this.cache.set(cacheKey, cached);
        return cached.traceMap;
      }
      this.cache.delete(cacheKey);
    }

    let key: string;
    try {
      key = buildSourceMapKey(r2Prefix, release, candidatePath);
    } catch {
      return null;
    }

    const obj = await bucket.get(key);
    if (!obj) {
      return null;
    }
    if (typeof obj.size === 'number' && obj.size > maxParseBytes) {
      // Skip oversized sourcemaps to protect Worker 128 MiB memory ceiling
      return null;
    }

    const rawMap = await obj.text();
    if (!rawMap || utf8ByteLength(rawMap) > maxParseBytes) {
      return null;
    }

    const parsed = JSON.parse(rawMap);
    const traceMap = new TraceMap(parsed);

    if (this.cache.size >= this.maxEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }

    this.cache.set(cacheKey, {
      traceMap,
      expiresAtMs: now + this.ttlMs,
    });
    return traceMap;
  }
}
