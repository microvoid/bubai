import assert from 'node:assert/strict';
import test from 'node:test';
import worker, {
  buildObjectHeaders,
  isSafeInlineMimeType,
  md5Hex,
  verifyTypeDSignature,
} from '../dist/worker.js';

const SIGN_KEY = 'unit-test-sign-key';
const ORIGIN_SECRET = 'unit-test-origin-secret';
const SIGNED_KEY = 'organization/org-1/uploads/channel/dm-1/2026/12/sample-文件.png';
const AVATAR_KEY = 'user/u-1/uploads/avatar/sample-avatar.webp';
const PUBLIC_KEY = 'public/web/assets/app.abc123.js';
const PAYLOAD = new Uint8Array(Buffer.from('0123456789abcdef'));
const PUBLIC_PAYLOAD = new Uint8Array(Buffer.from('console.log("ok");'));

function makeSignedUrl(key = SIGNED_KEY, nowSec = Math.floor(Date.now() / 1000), signKey = SIGN_KEY) {
  const pathname = `/${key.split('/').map(encodeURIComponent).join('/')}`;
  const t = nowSec.toString(16);
  const sign = md5Hex(`${signKey}${pathname}${t}`);
  return `https://cdn.marktion.cn${pathname}?sign=${sign}&t=${t}`;
}

function makeEnv() {
  return {
    CDN_SIGN_KEY: SIGN_KEY,
    ORIGIN_SECRET,
    CDN_SIGN_TTL_SEC: '1800',
    PUBLIC_PREFIXES: 'public/',
    SIGNED_PREFIXES: 'organization/,user/',
    R2_BUCKET: {
      async get(key, opts) {
        if (key === PUBLIC_KEY) {
          return {
            body: PUBLIC_PAYLOAD,
            size: PUBLIC_PAYLOAD.length,
            httpEtag: '"etag-public"',
            writeHttpMetadata(h) {
              h.set('Content-Type', 'application/javascript');
              h.set('Cache-Control', 'public, max-age=3600');
            },
          };
        }
        if (key === AVATAR_KEY) {
          return {
            body: PAYLOAD,
            size: PAYLOAD.length,
            httpEtag: '"etag-avatar"',
            writeHttpMetadata(h) {
              h.set('Content-Type', 'image/webp');
            },
          };
        }
        if (key !== SIGNED_KEY) return null;
        if (opts?.range?.get('Range') === 'bytes=4-7') {
          return {
            body: PAYLOAD.subarray(4, 8),
            size: PAYLOAD.length,
            httpEtag: '"etag-abc"',
            range: { offset: 4, length: 4 },
            writeHttpMetadata(h) {
              h.set('Content-Type', 'image/png');
            },
          };
        }
        return {
          body: PAYLOAD,
          size: PAYLOAD.length,
          httpEtag: '"etag-abc"',
          writeHttpMetadata(h) {
            h.set('Content-Type', 'image/png');
          },
        };
      },
      async head(key) {
        if (key === PUBLIC_KEY) {
          return {
            size: PUBLIC_PAYLOAD.length,
            httpEtag: '"etag-public"',
            writeHttpMetadata(h) {
              h.set('Content-Type', 'application/javascript');
            },
          };
        }
        if (key !== SIGNED_KEY) return null;
        return {
          size: PAYLOAD.length,
          httpEtag: '"etag-abc"',
          writeHttpMetadata(h) {
            h.set('Content-Type', 'image/png');
          },
        };
      },
    },
  };
}

test('md5Hex matches RFC 1321 test vectors', () => {
  assert.equal(md5Hex(''), 'd41d8cd98f00b204e9800998ecf8427e');
  assert.equal(md5Hex('abc'), '900150983cd24fb0d6963f7d28e17f72');
});

test('verifyTypeDSignature accepts valid signatures and rejects expired/tampered ones', () => {
  const nowSec = 1796500000;
  const valid = new URL(makeSignedUrl(SIGNED_KEY, nowSec));
  assert.equal(verifyTypeDSignature(valid, SIGN_KEY, 1800, nowSec + 100), true);
  assert.equal(verifyTypeDSignature(valid, SIGN_KEY, 1800, nowSec + 1801), false);
  assert.equal(verifyTypeDSignature(valid, 'wrong-key', 1800, nowSec + 100), false);
});

test('worker serves signed GET, HEAD, 206 Range, OPTIONS, and trusted origin pull', async () => {
  const env = makeEnv();
  const signedUrl = makeSignedUrl();

  const optRes = await worker.fetch(new Request(signedUrl, { method: 'OPTIONS' }), env);
  assert.equal(optRes.status, 204);
  assert.equal(optRes.headers.get('Access-Control-Allow-Origin'), '*');

  const getRes = await worker.fetch(new Request(signedUrl), env);
  assert.equal(getRes.status, 200);
  assert.equal(getRes.headers.get('Content-Type'), 'image/png');
  assert.equal(getRes.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(await getRes.text(), '0123456789abcdef');

  const headRes = await worker.fetch(new Request(signedUrl, { method: 'HEAD' }), env);
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get('Content-Length'), '16');

  const rangeRes = await worker.fetch(
    new Request(signedUrl, { headers: { Range: 'bytes=4-7' } }),
    env,
  );
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get('Content-Range'), 'bytes 4-7/16');
  assert.equal(await rangeRes.text(), '4567');

  const unsignedUrl = signedUrl.split('?')[0];
  const blocked = await worker.fetch(new Request(unsignedUrl), env);
  assert.equal(blocked.status, 403);

  const originRes = await worker.fetch(
    new Request(unsignedUrl, { headers: { 'X-Origin-Secret': ORIGIN_SECRET } }),
    env,
  );
  assert.equal(originRes.status, 200);
  assert.equal(await originRes.text(), '0123456789abcdef');

  // user/{userId}/uploads/avatar/* also requires signature
  const unsignedAvatar = `https://cdn.marktion.cn/${AVATAR_KEY}`;
  assert.equal((await worker.fetch(new Request(unsignedAvatar), env)).status, 403);
  const signedAvatarRes = await worker.fetch(new Request(makeSignedUrl(AVATAR_KEY)), env);
  assert.equal(signedAvatarRes.status, 200);
  assert.equal(signedAvatarRes.headers.get('Content-Type'), 'image/webp');
});

test('worker blocks disallowed prefixes and path traversal even with valid origin secret', async () => {
  const env = makeEnv();
  const badPrefix = await worker.fetch(
    new Request('https://r2-cdn.microvoid.io/secrets/db.sql', {
      headers: { 'X-Origin-Secret': ORIGIN_SECRET },
    }),
    env,
  );
  assert.equal(badPrefix.status, 403);

  const traversal = await worker.fetch(
    new Request('https://r2-cdn.microvoid.io/organization/..%2Fsecrets/db.sql', {
      headers: { 'X-Origin-Secret': ORIGIN_SECRET },
    }),
    env,
  );
  assert.equal(traversal.status, 403);
});

test('worker serves PUBLIC_PREFIXES without signature and preserves object Cache-Control', async () => {
  const env = makeEnv();
  const publicUrl = `https://cdn.marktion.cn/${PUBLIC_KEY}`;

  const getRes = await worker.fetch(new Request(publicUrl), env);
  assert.equal(getRes.status, 200);
  assert.equal(getRes.headers.get('Content-Type'), 'application/javascript');
  assert.equal(getRes.headers.get('Cache-Control'), 'public, max-age=3600');
  assert.equal(getRes.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(getRes.headers.get('Content-Disposition'), null);
  assert.equal(getRes.headers.get('Content-Security-Policy'), null);
  assert.equal(await getRes.text(), 'console.log("ok");');

  const headRes = await worker.fetch(new Request(publicUrl, { method: 'HEAD' }), env);
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get('Cache-Control'), 'public, max-age=31536000, immutable');

  const publicTraversal = await worker.fetch(
    new Request('https://cdn.marktion.cn/public/..%2Forganization/org-1/uploads/channel/dm-1/2026/12/sample.png'),
    env,
  );
  assert.equal(publicTraversal.status, 403);
});

test('public-only deployment rejects private paths before cache or R2, even with valid credentials', async (t) => {
  const env = {
    ...makeEnv(),
    PUBLIC_PREFIXES: 'bubai/public/',
    SIGNED_PREFIXES: '',
  };
  let cacheReads = 0;
  let objectReads = 0;
  const savedCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', {
    configurable: true,
    value: {
      default: {
        async match() {
          cacheReads++;
          return new Response('cached object');
        },
      },
    },
  });
  t.after(() => {
    if (savedCaches) Object.defineProperty(globalThis, 'caches', savedCaches);
    else delete globalThis.caches;
  });
  env.R2_BUCKET = {
    async get() { objectReads++; throw new Error('Private object must not be read'); },
    async head() { objectReads++; throw new Error('Private object must not be read'); },
  };

  for (const key of [`bubai/${SIGNED_KEY}`, `bubai/${AVATAR_KEY}`]) {
    for (const method of ['GET', 'HEAD']) {
      for (const headers of [{}, { 'X-Origin-Secret': ORIGIN_SECRET }]) {
        const response = await worker.fetch(new Request(makeSignedUrl(key), { method, headers }), env);
        assert.equal(response.status, 403);
      }
    }
  }
  assert.equal(cacheReads, 0, 'Private paths must be rejected before a cached object can be returned');
  assert.equal(objectReads, 0);

  const publicResponse = await worker.fetch(
    new Request(`https://cdn.marktion.cn/bubai/${PUBLIC_KEY}`), env,
  );
  assert.equal(publicResponse.status, 200);
  assert.equal(cacheReads, 1, 'Unsigned public objects remain cacheable');
});

test('worker serves /__probe with Type D signature or X-Probe-Token, supports Range 206, and writes Analytics Engine metrics', async () => {
  const points = [];
  const env = {
    ...makeEnv(),
    PROBE_TOKEN: 'probe-secret-123',
    CDN_ANALYTICS: {
      writeDataPoint(pt) {
        points.push(pt);
      },
    },
  };

  const denied = await worker.fetch(new Request('https://cdn.marktion.cn/__probe'), env);
  assert.equal(denied.status, 403);
  assert.equal(points[0].blobs[0], 'probe');
  assert.equal(points[0].blobs[5], 'missing_sign');

  const okToken = await worker.fetch(
    new Request('https://cdn.marktion.cn/__probe', {
      headers: { 'X-Probe-Token': 'probe-secret-123' },
    }),
    env,
  );
  assert.equal(okToken.status, 200);
  assert.equal(okToken.headers.get('Content-Length'), '10240');
  assert.equal((await okToken.arrayBuffer()).byteLength, 10240);

  const rangeRes = await worker.fetch(
    new Request('https://cdn.marktion.cn/__probe', {
      headers: { 'X-Probe-Token': 'probe-secret-123', Range: 'bytes=0-255' },
    }),
    env,
  );
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get('Content-Range'), 'bytes 0-255/10240');
  assert.equal((await rangeRes.arrayBuffer()).byteLength, 256);

  const publicProbeRes = await worker.fetch(
    new Request('https://cdn.marktion.cn/__probe'),
    { ...env, CDN_SIGN_KEY: undefined, PUBLIC_PROBE: 'true' },
  );
  assert.equal(publicProbeRes.status, 200);
  assert.equal(publicProbeRes.headers.get('Content-Length'), '10240');
  assert.equal(publicProbeRes.headers.get('Cache-Control'), 'public, max-age=86400');

  const jsProbeRes = await worker.fetch(
    new Request('https://cdn.marktion.cn/__probe.js', {
      headers: { 'X-Probe-Token': 'probe-secret-123' },
    }),
    env,
  );
  assert.equal(jsProbeRes.status, 200);
  assert.equal(jsProbeRes.headers.get('Content-Type'), 'application/javascript; charset=utf-8');
  assert.equal(jsProbeRes.headers.get('Cache-Control'), 'public, max-age=86400');
  assert.equal(jsProbeRes.headers.get('ETag'), '"bubai-probe-js-v1"');
  assert.equal(jsProbeRes.headers.get('Content-Length'), '10240');
  assert.equal((await jsProbeRes.text()).startsWith('/* bubai cdn static probe */'), true);
});

test('buildObjectHeaders enforces safe inline MIME whitelist, attachment disposition, and sandbox CSP', async () => {
  for (const safeMime of [
    'image/png',
    'image/jpeg',
    'image/gif',
    'image/webp',
    'image/avif',
    'image/heic',
    'image/heif',
    'audio/mpeg',
    'video/mp4',
    'application/pdf',
  ]) {
    assert.equal(isSafeInlineMimeType(safeMime), true, `${safeMime} should be allowed inline`);
    const headers = buildObjectHeaders(
      {
        size: 16,
        httpEtag: '"etag-safe"',
        writeHttpMetadata(h) {
          h.set('Content-Type', safeMime);
        },
      },
      {},
      'organization/org-1/uploads/safe.bin',
    );
    assert.equal(headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(headers.get('Content-Disposition'), null);
    assert.equal(headers.get('Content-Security-Policy'), null);
  }

  for (const unsafeMime of [
    'image/svg+xml',
    'text/html',
    'text/html; charset=utf-8',
    'application/xhtml+xml',
    'text/xml',
    'application/xml',
    'application/javascript',
    'text/javascript',
    'application/octet-stream',
  ]) {
    assert.equal(isSafeInlineMimeType(unsafeMime), false, `${unsafeMime} must not be inline`);
    const headers = buildObjectHeaders(
      {
        size: 16,
        httpEtag: '"etag-unsafe"',
        writeHttpMetadata(h) {
          h.set('Content-Type', unsafeMime);
        },
      },
      {},
      'organization/org-1/uploads/evil.svg',
    );
    assert.equal(headers.get('X-Content-Type-Options'), 'nosniff');
    assert.match(headers.get('Content-Disposition') || '', /^attachment; filename="evil\.svg"/);
    assert.equal(headers.get('Content-Security-Policy'), "default-src 'none'; sandbox");
  }

  // End-to-end signed fetch of SVG receives attachment + sandbox CSP
  const svgKey = 'organization/org-1/uploads/channel/ch-1/2026/12/evil.svg';
  const env = {
    ...makeEnv(),
    R2_BUCKET: {
      async get(key) {
        if (key !== svgKey) return null;
        return {
          body: new Uint8Array(Buffer.from('<svg onload="alert(1)"/>')),
          size: 24,
          httpEtag: '"etag-svg"',
          writeHttpMetadata(h) {
            h.set('Content-Type', 'image/svg+xml');
          },
        };
      },
      async head() {
        return null;
      },
    },
  };
  const svgRes = await worker.fetch(new Request(makeSignedUrl(svgKey)), env);
  assert.equal(svgRes.status, 200);
  assert.equal(svgRes.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.match(svgRes.headers.get('Content-Disposition') || '', /^attachment;/);
  assert.equal(svgRes.headers.get('Content-Security-Policy'), "default-src 'none'; sandbox");
});

test('worker classifies ORIGIN_HOSTNAMES as tc-origin without relaxing auth, shares normalized cacheKey, and refines 403 denyReason', async (t) => {
  const points = [];
  const cacheStore = new Map();
  const seenCacheKeys = [];
  let r2Reads = 0;

  const savedCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', {
    configurable: true,
    value: {
      default: {
        async match(req) {
          seenCacheKeys.push(req.url);
          const hit = cacheStore.get(req.url);
          return hit ? hit.clone() : undefined;
        },
        async put(req, res) {
          cacheStore.set(req.url, res.clone());
        },
      },
    },
  });
  t.after(() => {
    if (savedCaches) Object.defineProperty(globalThis, 'caches', savedCaches);
    else delete globalThis.caches;
  });

  const pendingWaitUntil = [];
  const ctx = {
    waitUntil(p) {
      pendingWaitUntil.push(Promise.resolve(p));
    },
  };

  const baseEnv = makeEnv();
  const env = {
    ...baseEnv,
    ORIGIN_HOSTNAMES: 'r2-public.microvoid.io, r2-cdn.microvoid.io',
    CDN_ANALYTICS: {
      writeDataPoint(pt) {
        points.push(pt);
      },
    },
    R2_BUCKET: {
      async get(key, opts) {
        r2Reads += 1;
        return baseEnv.R2_BUCKET.get(key, opts);
      },
      async head(key) {
        return baseEnv.R2_BUCKET.head(key);
      },
    },
  };

  // 1) Public origin pull via r2-public.microvoid.io (no ORIGIN_SECRET) -> classified as tc-origin
  const pubOriginEnv = { ...env, ORIGIN_SECRET: undefined, SIGNED_PREFIXES: '' };
  const pubOriginRes = await worker.fetch(
    new Request(`https://r2-public.microvoid.io/${PUBLIC_KEY}`),
    pubOriginEnv,
    ctx,
  );
  assert.equal(pubOriginRes.status, 200);
  await Promise.all(pendingWaitUntil.splice(0));
  assert.equal(points.at(-1).blobs[1], 'tc-origin');
  assert.equal(points.at(-1).blobs[2], 'MISS');
  assert.equal(seenCacheKeys.at(-1), `https://cache.internal/${PUBLIC_KEY}`);

  // 2) Signed path on ORIGIN_HOSTNAMES WITHOUT X-Origin-Secret or signature MUST STILL 403!
  const unauthOriginSigned = await worker.fetch(
    new Request(`https://r2-cdn.microvoid.io/${SIGNED_KEY.split('/').map(encodeURIComponent).join('/')}`),
    env,
    ctx,
  );
  assert.equal(unauthOriginSigned.status, 403);
  assert.equal(points.at(-1).blobs[1], 'tc-origin');
  assert.equal(points.at(-1).blobs[5], 'missing_sign');

  // 3) Authorized origin pull via r2-cdn.microvoid.io caches under normalized https://cache.internal/...
  //    and subsequent signed request via files.marktion.cn hits the SAME cache entry without hitting R2!
  const signedPathname = `/${SIGNED_KEY.split('/').map(encodeURIComponent).join('/')}`;
  const readsBefore = r2Reads;
  const originSignedRes = await worker.fetch(
    new Request(`https://r2-cdn.microvoid.io${signedPathname}`, {
      headers: { 'X-Origin-Secret': ORIGIN_SECRET },
    }),
    env,
    ctx,
  );
  assert.equal(originSignedRes.status, 200);
  await Promise.all(pendingWaitUntil.splice(0));
  assert.equal(r2Reads, readsBefore + 1);
  assert.equal(points.at(-1).blobs[2], 'MISS');

  const filesSignedUrl = makeSignedUrl(SIGNED_KEY).replace('https://cdn.marktion.cn', 'https://files.marktion.cn');
  const filesSignedRes = await worker.fetch(new Request(filesSignedUrl), env, ctx);
  assert.equal(filesSignedRes.status, 200);
  assert.equal(r2Reads, readsBefore + 1, 'files.marktion.cn must hit normalized cache populated by r2-cdn.microvoid.io');
  assert.equal(points.at(-1).blobs[1], 'cf-direct');
  assert.equal(points.at(-1).blobs[2], 'HIT');
  assert.equal(seenCacheKeys.at(-1), `https://cache.internal${signedPathname}`);

  // 4) Granular 403 denyReason: empty_path vs path_traversal vs bad_prefix
  const emptyPathRes = await worker.fetch(new Request('https://files.marktion.cn/'), env, ctx);
  assert.equal(emptyPathRes.status, 403);
  assert.equal(points.at(-1).blobs[5], 'empty_path');

  const traversalRes = await worker.fetch(
    new Request('https://files.marktion.cn/organization/..%2Fsecrets/db.sql'),
    env,
    ctx,
  );
  assert.equal(traversalRes.status, 403);
  assert.equal(points.at(-1).blobs[5], 'path_traversal');

  const badPrefixRes = await worker.fetch(new Request('https://files.marktion.cn/wp-login.php'), env, ctx);
  assert.equal(badPrefixRes.status, 403);
  assert.equal(points.at(-1).blobs[5], 'bad_prefix');
});
