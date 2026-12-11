import { toPathBucket, writeMetric } from './analytics.js';
import {
  classifyTypeDSignature,
  constantTimeEqual,
  DEFAULT_TTL_SEC,
  md5Hex,
  verifyTypeDSignature,
} from './crypto.js';
import { handleProbeRequest } from './probe.js';
import type {
  ExecutionContextLike,
  R2ObjectLike,
  SignatureDenyReason,
  WorkerEnv,
  WorkerRequest,
} from './types.js';

export { classifyTypeDSignature, md5Hex, verifyTypeDSignature };

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Range, If-None-Match, If-Modified-Since',
  'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges, ETag',
  'Access-Control-Max-Age': '86400',
};

const SANDBOX_UPLOAD_CSP = "default-src 'none'; sandbox";

const SAFE_INLINE_MIME_TYPES = new Set<string>([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/heic',
  'image/heif',
  'audio/mpeg',
  'audio/mp3',
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/aac',
  'audio/ogg',
  'audio/opus',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/webm',
  'audio/flac',
  'audio/3gpp',
  'audio/amr',
  'video/mp4',
  'video/webm',
  'video/ogg',
  'video/quicktime',
  'video/x-m4v',
  'video/mpeg',
  'video/3gpp',
  'video/x-matroska',
  'application/pdf',
]);

export function isSafeInlineMimeType(rawMime: string | null | undefined): boolean {
  if (typeof rawMime !== 'string') return false;
  const normalized = (rawMime.split(';')[0] ?? '').trim().toLowerCase();
  return SAFE_INLINE_MIME_TYPES.has(normalized);
}

function buildAttachmentDisposition(key?: string): string {
  if (!key) return 'attachment';
  const base = key.split('/').pop() ?? '';
  const cleaned = base.replace(/[\u0000-\u001f\u007f"\\;]/g, '_').trim().slice(0, 180);
  if (!cleaned) return 'attachment';
  const ascii = cleaned.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download';
  const encoded = encodeURIComponent(cleaned).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export function buildObjectHeaders(
  object: R2ObjectLike,
  extra: Record<string, string> = {},
  key?: string,
  options: { sandboxUnsafeMime?: boolean } = {},
): Headers {
  const { sandboxUnsafeMime = true } = options;
  const headers = new Headers(CORS_HEADERS);
  if (typeof object.writeHttpMetadata === 'function') {
    object.writeHttpMetadata(headers);
  }
  if (!headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/octet-stream');
  }
  if (object.httpEtag) {
    headers.set('ETag', object.httpEtag);
  }
  headers.set('Accept-Ranges', 'bytes');
  if (!headers.has('Cache-Control')) {
    headers.set('Cache-Control', 'public, max-age=31536000, immutable');
  }
  headers.set('X-Content-Type-Options', 'nosniff');
  if (sandboxUnsafeMime && !isSafeInlineMimeType(headers.get('Content-Type'))) {
    headers.set('Content-Disposition', buildAttachmentDisposition(key));
    headers.set('Content-Security-Policy', SANDBOX_UPLOAD_CSP);
  }
  for (const [k, v] of Object.entries(extra)) {
    headers.set(k, v);
  }
  return headers;
}

function parsePrefixes(raw: string | undefined, fallback: string): string[] {
  const value = typeof raw === 'string' ? raw : fallback;
  return value
    .split(',')
    .map((p) => p.trim().replace(/^\/+/, ''))
    .filter(Boolean);
}

function parseOriginHostnames(raw: string | undefined): Set<string> {
  const hosts = new Set<string>();
  if (typeof raw !== 'string') return hosts;
  for (const part of raw.split(',')) {
    const normalized = part
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/\/.*$/, '');
    if (normalized) hosts.add(normalized);
  }
  return hosts;
}

interface DefaultCacheStorage {
  default?: Cache;
}

export default {
  async fetch(
    request: WorkerRequest,
    env: WorkerEnv,
    ctx?: ExecutionContextLike,
  ): Promise<Response> {
    const startedAt = Date.now();
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const originSecret = request.headers.get('X-Origin-Secret');
    const isTrustedOriginPull = Boolean(
      env.ORIGIN_SECRET && originSecret && constantTimeEqual(originSecret, env.ORIGIN_SECRET),
    );
    const isOriginHostname = parseOriginHostnames(env.ORIGIN_HOSTNAMES).has(
      url.hostname.toLowerCase(),
    );
    const source: 'tc-origin' | 'cf-direct' =
      isTrustedOriginPull || isOriginHostname ? 'tc-origin' : 'cf-direct';

    if (url.pathname === '/__probe' || url.pathname === '/__probe.js') {
      return handleProbeRequest({
        request,
        url,
        env,
        ctx,
        corsHeaders: CORS_HEADERS,
        isTrustedOriginPull,
        source,
        startedAt,
      });
    }

    let key: string;
    try {
      key = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
    } catch {
      return new Response('Bad Request', { status: 400, headers: CORS_HEADERS });
    }

    const publicPrefixes = parsePrefixes(env.PUBLIC_PREFIXES, 'public/');
    const signedPrefixes = parsePrefixes(env.SIGNED_PREFIXES, 'organization/,user/');
    const isPublic = publicPrefixes.some((prefix) => key.startsWith(prefix));
    const isSigned = signedPrefixes.some((prefix) => key.startsWith(prefix));
    const pathBucket = toPathBucket(key);

    const denyReason: SignatureDenyReason | null = !key
      ? 'empty_path'
      : key.includes('..')
        ? 'path_traversal'
        : !isPublic && !isSigned
          ? 'bad_prefix'
          : null;

    if (denyReason) {
      writeMetric(env, ctx, request, {
        zone: 'denied',
        source,
        cacheStatus: 'BYPASS',
        denyReason,
        pathBucket,
        statusCode: 403,
        bytes: 0,
        startedAt,
      });
      return new Response('Forbidden', { status: 403, headers: CORS_HEADERS });
    }

    if (!isPublic) {
      const ttlSec = Math.max(
        60,
        Number.parseInt(env.CDN_SIGN_TTL_SEC || String(DEFAULT_TTL_SEC), 10) || DEFAULT_TTL_SEC,
      );
      const nowSec = Math.floor(Date.now() / 1000);
      const sig = classifyTypeDSignature(url, env.CDN_SIGN_KEY, ttlSec, nowSec);

      if (!isTrustedOriginPull && !sig.ok) {
        writeMetric(env, ctx, request, {
          zone: 'signed',
          source,
          cacheStatus: 'BYPASS',
          denyReason: sig.reason,
          pathBucket,
          statusCode: 403,
          bytes: 0,
          startedAt,
        });
        return new Response('Forbidden', { status: 403, headers: CORS_HEADERS });
      }
    }

    const zone: 'public' | 'signed' = isPublic ? 'public' : 'signed';
    const hasRange = request.headers.has('Range');
    const cache =
      typeof caches !== 'undefined' ? (caches as unknown as DefaultCacheStorage).default ?? null : null;
    const cacheKey = new Request(`https://cache.internal${url.pathname}`, { method: 'GET' });

    if (request.method === 'GET' && !hasRange && cache) {
      const cached = await cache.match(cacheKey);
      if (cached) {
        writeMetric(env, ctx, request, {
          zone,
          source,
          cacheStatus: 'HIT',
          pathBucket,
          statusCode: cached.status,
          bytes: Number(cached.headers.get('Content-Length') || 0),
          startedAt,
        });
        return cached;
      }
    }

    if (request.method === 'HEAD') {
      const head = await env.R2_BUCKET.head(key);
      if (!head) {
        return new Response('Not Found', { status: 404, headers: CORS_HEADERS });
      }
      const headers = buildObjectHeaders(head, { 'Content-Length': String(head.size) }, key, {
        sandboxUnsafeMime: !isPublic,
      });
      writeMetric(env, ctx, request, {
        zone,
        source,
        cacheStatus: 'HEAD',
        pathBucket,
        statusCode: 200,
        bytes: 0,
        startedAt,
      });
      return new Response(null, { status: 200, headers });
    }

    const object = hasRange
      ? await env.R2_BUCKET.get(key, { range: request.headers })
      : await env.R2_BUCKET.get(key);

    if (!object) {
      return new Response('Not Found', { status: 404, headers: CORS_HEADERS });
    }

    if (hasRange && object.range) {
      const offset = object.range.offset ?? 0;
      const length = object.range.length ?? object.size - offset;
      const end = offset + length - 1;
      const headers = buildObjectHeaders(
        object,
        {
          'Content-Range': `bytes ${offset}-${end}/${object.size}`,
          'Content-Length': String(length),
        },
        key,
        { sandboxUnsafeMime: !isPublic },
      );
      writeMetric(env, ctx, request, {
        zone,
        source,
        cacheStatus: 'RANGE',
        pathBucket,
        statusCode: 206,
        bytes: length,
        startedAt,
      });
      return new Response(object.body as BodyInit, { status: 206, headers });
    }

    const headers = buildObjectHeaders(object, { 'Content-Length': String(object.size) }, key, {
      sandboxUnsafeMime: !isPublic,
    });
    const response = new Response(object.body as BodyInit, { status: 200, headers });

    writeMetric(env, ctx, request, {
      zone,
      source,
      cacheStatus: 'MISS',
      pathBucket,
      statusCode: 200,
      bytes: object.size,
      startedAt,
    });

    if (cache && ctx?.waitUntil) {
      ctx.waitUntil(cache.put(cacheKey, response.clone()));
    }

    return response;
  },
};
