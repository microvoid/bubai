import { Injectable } from '@nestjs/common';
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
import { R2ArtifactService } from '../storage/r2-artifact.service.js';

interface CacheEntry {
  traceMap: TraceMap;
  expiresAtMs: number;
}

export interface SymbolicationResult {
  event: SentryEventLike;
  symbolicated: boolean;
  resolvedFrames: number;
}

const DEFAULT_MAX_CACHE_ENTRIES = 64;
const DEFAULT_CACHE_TTL_MS = 30 * 60 * 1000;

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

  // Parse URL pathname if this is a full URL (http://, https://, app://, file://)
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

  // 1) Exact relative path
  addCandidate(pathPart);

  // 2) Subpath starting from `assets/...` (handles CDN prefixes like /bubai/public/web/assets/x.js or /demo/assets/x.js)
  const assetsIdx = pathPart.indexOf('assets/');
  if (assetsIdx > 0) {
    addCandidate(pathPart.slice(assetsIdx));
  }

  // 3) Basename fallback (e.g. index-abc123.js)
  const lastSlash = pathPart.lastIndexOf('/');
  if (lastSlash >= 0 && lastSlash < pathPart.length - 1) {
    addCandidate(pathPart.slice(lastSlash + 1));
  }

  return candidates;
}

@Injectable()
export class SymbolicateService {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly maxEntries = DEFAULT_MAX_CACHE_ENTRIES;
  private readonly ttlMs = DEFAULT_CACHE_TTL_MS;

  constructor(private readonly storage: R2ArtifactService) {}

  async symbolicate(event: SentryEventLike): Promise<SymbolicationResult> {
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
          const traceMap = await this.resolveTraceMapForFrame(release, frame);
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

  private async resolveTraceMapForFrame(
    release: string,
    frame: SentryStackFrame,
  ): Promise<TraceMap | null> {
    const candidates = [
      ...extractSourceMapCandidates(frame.abs_path),
      ...extractSourceMapCandidates(frame.filename),
    ];
    const uniqueCandidates = [...new Set(candidates)];

    for (const candidate of uniqueCandidates) {
      const traceMap = await this.getOrLoadTraceMap(release, candidate);
      if (traceMap) {
        return traceMap;
      }
    }
    return null;
  }

  private async getOrLoadTraceMap(release: string, candidatePath: string): Promise<TraceMap | null> {
    const cacheKey = `${release}::${candidatePath}`;
    const now = Date.now();
    const cached = this.cache.get(cacheKey);
    if (cached) {
      if (cached.expiresAtMs > now) {
        // Refresh LRU recency
        this.cache.delete(cacheKey);
        this.cache.set(cacheKey, cached);
        return cached.traceMap;
      }
      this.cache.delete(cacheKey);
    }

    const rawMap = await this.storage.getSourceMap(release, candidatePath);
    if (!rawMap) {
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
