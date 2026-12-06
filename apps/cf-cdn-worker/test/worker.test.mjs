import assert from 'node:assert/strict';
import test from 'node:test';
import worker, { md5Hex, verifyTypeDSignature } from '../src/worker.js';

const SIGN_KEY = 'unit-test-sign-key';
const ORIGIN_SECRET = 'unit-test-origin-secret';
const KEY = 'uploads/private/project/org-1/chat/dm-1/2026/12/sample-文件.png';
const PAYLOAD = new Uint8Array(Buffer.from('0123456789abcdef'));

function makeSignedUrl(key = KEY, nowSec = Math.floor(Date.now() / 1000), signKey = SIGN_KEY) {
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
    ALLOWED_PREFIX: 'uploads/',
    R2_BUCKET: {
      async get(key, opts) {
        if (key !== KEY) return null;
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
        if (key !== KEY) return null;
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
  const valid = new URL(makeSignedUrl(KEY, nowSec));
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
    new Request('https://r2-cdn.microvoid.io/uploads/..%2Fsecrets/db.sql', {
      headers: { 'X-Origin-Secret': ORIGIN_SECRET },
    }),
    env,
  );
  assert.equal(traversal.status, 403);
});
