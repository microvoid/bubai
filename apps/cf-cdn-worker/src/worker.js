/**
 * Cloudflare Worker: Unified CDN Edge Gateway for Private R2 Bucket
 *
 * Serves two top-level zones from the same private R2 bucket:
 * - PUBLIC_PREFIXES (default "public/"): Unsigned public static assets (e.g. `public/web/...`).
 * - SIGNED_PREFIXES (default "organization/,user/"): Authenticated uploads requiring Tencent Cloud CDN
 *   Type D signature (`?sign=<md5>&t=<hexUnixSec>`) or trusted origin pull header (`X-Origin-Secret`).
 *   Examples:
 *     - `organization/{orgId}/uploads/channel/{channelId}/{yyyy}/{mm}/{storedName}`
 *     - `organization/{orgId}/uploads/misc/{yyyy}/{mm}/{storedName}`
 *     - `user/{userId}/uploads/avatar/{storedName}`
 *
 * Any path outside PUBLIC_PREFIXES and SIGNED_PREFIXES (or containing `..`) is rejected with 403.
 *
 * Bindings / Env:
 * - R2_BUCKET: R2Bucket binding (e.g. cyber-express)
 * - CDN_SIGN_KEY: secret, shared with BubAI (`S3_CDN_SIGN_KEY`) and Tencent Cloud CDN Type D
 * - ORIGIN_SECRET: secret, shared with Tencent Cloud CDN custom origin header `X-Origin-Secret`
 * - CDN_SIGN_TTL_SEC: optional string, default "1800"
 * - PUBLIC_PREFIXES: optional comma-separated prefixes, default "public/"
 * - SIGNED_PREFIXES: optional comma-separated prefixes, default "organization/,user/"
 */

const DEFAULT_TTL_SEC = 1800;
const CLOCK_SKEW_SEC = 300;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Range, If-None-Match, If-Modified-Since',
  'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges, ETag',
  'Access-Control-Max-Age': '86400',
};

// RFC 1321 MD5 (UTF-8 string -> lowercase hex), zero-dependency & deterministic across CF Workers and Node.
export function md5Hex(input) {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const padLen = ((bytes.length + 8) >> 6) * 64 + 64;
  const buf = new Uint8Array(padLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(padLen - 8, bitLen >>> 0, true);
  view.setUint32(padLen - 4, Math.floor(bitLen / 0x100000000) >>> 0, true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  const s = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const K = new Uint32Array(64);
  for (let i = 0; i < 64; i++) {
    K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
  }

  const M = new Uint32Array(16);
  for (let offset = 0; offset < padLen; offset += 64) {
    for (let j = 0; j < 16; j++) {
      M[j] = view.getUint32(offset + j * 4, true);
    }
    let A = a0;
    let B = b0;
    let C = c0;
    let D = d0;
    for (let i = 0; i < 64; i++) {
      let F;
      let g;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) % 16;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) % 16;
      }
      const sum = (A + F + K[i] + M[g]) >>> 0;
      const rot = (sum << s[i]) | (sum >>> (32 - s[i]));
      A = D;
      D = C;
      C = B;
      B = (B + rot) >>> 0;
    }
    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }

  const out = new Uint8Array(16);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, a0, true);
  outView.setUint32(4, b0, true);
  outView.setUint32(8, c0, true);
  outView.setUint32(12, d0, true);
  return Array.from(out, (b) => b.toString(16).padStart(2, '0')).join('');
}

function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function verifyTypeDSignature(url, signKey, ttlSec, nowSec) {
  if (!signKey) return false;
  const sign = url.searchParams.get('sign');
  const t = url.searchParams.get('t');
  if (!sign || !t) return false;
  if (!/^[0-9a-f]{32}$/i.test(sign) || !/^[0-9a-f]+$/i.test(t)) return false;

  const issuedSec = Number.parseInt(t, 16);
  if (!Number.isFinite(issuedSec)) return false;
  if (nowSec > issuedSec + ttlSec || nowSec < issuedSec - CLOCK_SKEW_SEC) {
    return false;
  }

  const expected = md5Hex(`${signKey}${url.pathname}${t}`);
  return constantTimeEqual(sign.toLowerCase(), expected);
}

function buildObjectHeaders(object, extra = {}) {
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
  for (const [k, v] of Object.entries(extra)) {
    headers.set(k, v);
  }
  return headers;
}

function parsePrefixes(raw, fallback) {
  const value = typeof raw === 'string' ? raw : fallback;
  return value
    .split(',')
    .map((p) => p.trim().replace(/^\/+/, ''))
    .filter(Boolean);
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);

    let key;
    try {
      key = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
    } catch {
      return new Response('Bad Request', { status: 400, headers: CORS_HEADERS });
    }

    const publicPrefixes = parsePrefixes(env.PUBLIC_PREFIXES, 'public/');
    const signedPrefixes = parsePrefixes(env.SIGNED_PREFIXES, 'organization/,user/');
    const isPublic = publicPrefixes.some((prefix) => key.startsWith(prefix));
    const isSigned = signedPrefixes.some((prefix) => key.startsWith(prefix));

    if (!key || key.includes('..') || (!isPublic && !isSigned)) {
      return new Response('Forbidden', { status: 403, headers: CORS_HEADERS });
    }

    if (!isPublic) {
      const ttlSec = Math.max(
        60,
        Number.parseInt(env.CDN_SIGN_TTL_SEC || String(DEFAULT_TTL_SEC), 10) || DEFAULT_TTL_SEC,
      );
      const nowSec = Math.floor(Date.now() / 1000);

      const originSecret = request.headers.get('X-Origin-Secret');
      const isTrustedOriginPull = Boolean(
        env.ORIGIN_SECRET && originSecret && constantTimeEqual(originSecret, env.ORIGIN_SECRET),
      );
      const isValidSigned =
        isTrustedOriginPull || verifyTypeDSignature(url, env.CDN_SIGN_KEY, ttlSec, nowSec);

      if (!isValidSigned) {
        return new Response('Forbidden', { status: 403, headers: CORS_HEADERS });
      }
    }

    const hasRange = request.headers.has('Range');
    const cache = typeof caches !== 'undefined' ? caches.default : null;
    // Strip auth query params so Edge Cache is keyed only by the canonical object path.
    const cacheKey = new Request(`${url.origin}${url.pathname}`, { method: 'GET' });

    if (request.method === 'GET' && !hasRange && cache) {
      const cached = await cache.match(cacheKey);
      if (cached) return cached;
    }

    if (request.method === 'HEAD') {
      const head = await env.R2_BUCKET.head(key);
      if (!head) {
        return new Response('Not Found', { status: 404, headers: CORS_HEADERS });
      }
      const headers = buildObjectHeaders(head, {
        'Content-Length': String(head.size),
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
      const { offset = 0, length = object.size - offset } = object.range;
      const end = offset + length - 1;
      const headers = buildObjectHeaders(object, {
        'Content-Range': `bytes ${offset}-${end}/${object.size}`,
        'Content-Length': String(length),
      });
      return new Response(object.body, { status: 206, headers });
    }

    const headers = buildObjectHeaders(object, {
      'Content-Length': String(object.size),
    });
    const response = new Response(object.body, { status: 200, headers });

    if (cache && ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(cache.put(cacheKey, response.clone()));
    }

    return response;
  },
};
