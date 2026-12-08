import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { AppConfigService } from '../config/app-config.service.js';
import { CdnUrlSignerService } from './cdn-url-signer.service.js';
import { LocalUploadStorage } from './local-upload.storage.js';
import { MediaProbeService } from './media-probe.service.js';
import { RangeParserService } from './range-parser.service.js';
import { S3UploadStorage } from './s3-upload.storage.js';
import { UploadPathService } from './upload-path.service.js';

async function streamToText(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

describe('RangeParserService & LocalUploadStorage', () => {
  const rangeParser = new RangeParserService();
  const uploadPath = new UploadPathService();
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses valid, suffix, open-ended, and unsatisfiable byte ranges', () => {
    expect(rangeParser.resolve(10, 'text/plain', 'bytes=0-3')).toMatchObject({
      kind: 'partial',
      start: 0,
      end: 3,
    });
    expect(rangeParser.resolve(10, 'text/plain', 'bytes=5-')).toMatchObject({
      kind: 'partial',
      start: 5,
      end: 9,
    });
    expect(rangeParser.resolve(10, 'text/plain', 'bytes=-4')).toMatchObject({
      kind: 'partial',
      start: 6,
      end: 9,
    });
    expect(rangeParser.resolve(10, 'text/plain', 'bytes=10-12')).toMatchObject({
      kind: 'unsatisfiable',
    });
    expect(rangeParser.resolve(10, 'text/plain', 'bytes=5-2')).toMatchObject({
      kind: 'unsatisfiable',
    });
    expect(rangeParser.resolve(10, 'text/plain', 'items=0-3')).toMatchObject({
      kind: 'full',
    });
  });

  it('writes, reads full, reads partial range, and handles missing objects on disk', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-storage-'));
    dirs.push(dir);
    const storage = new LocalUploadStorage({ uploadDir: dir } as AppConfigService, rangeParser);

    const payload = Buffer.from('0123456789abcdef', 'utf8');
    await storage.put('sample.txt', payload);

    const full = await storage.get('sample.txt');
    expect(full?.status).toBe(200);
    expect(await streamToText(full!.stream!)).toBe('0123456789abcdef');

    const partial = await storage.get('sample.txt', 'bytes=2-5');
    expect(partial?.status).toBe(206);
    expect(await streamToText(partial!.stream!)).toBe('2345');
    expect(partial?.headers['Content-Range']).toBe('bytes 2-5/16');

    const oob = await storage.get('sample.txt', 'bytes=99-100');
    expect(oob?.status).toBe(416);

    expect(await storage.get('does-not-exist.txt')).toBeNull();

    // Streaming put from filePath
    const srcFile = path.join(dir, 'src-stream.bin');
    fs.writeFileSync(srcFile, 'streamed-local-payload');
    await storage.put('streamed.txt', { filePath: srcFile, size: 22 });
    const streamed = await storage.get('streamed.txt');
    expect(streamed?.status).toBe(200);
    expect(await streamToText(streamed!.stream!)).toBe('streamed-local-payload');
  });

  it('uploads and streams full/206/416 objects via S3UploadStorage (R2-compatible)', async () => {
    const objects = new Map<string, { body: Buffer; contentType: string }>();
    let lastPutHeaders: http.IncomingHttpHeaders = {};

    const server = http.createServer((req, res) => {
      const key = decodeURIComponent((req.url || '/').split('?')[0]!.replace(/^\/+/, ''));
      if (req.method === 'PUT') {
        lastPutHeaders = req.headers;
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          objects.set(key, {
            body: Buffer.concat(chunks),
            contentType: req.headers['content-type'] || 'application/octet-stream',
          });
          res.writeHead(200, { ETag: '"mock-etag"' });
          res.end();
        });
        return;
      }
      const item = objects.get(key);
      if (!item) {
        res.writeHead(404);
        res.end();
        return;
      }
      if (req.method === 'HEAD') {
        res.writeHead(200, {
          'Content-Length': String(item.body.length),
          'Content-Type': item.contentType,
        });
        res.end();
        return;
      }
      if (req.method === 'GET') {
        const range = req.headers.range;
        const match = range?.match(/^bytes=(\d+)-(\d+)$/);
        if (match) {
          const start = Number(match[1]);
          const end = Number(match[2]);
          const slice = item.body.subarray(start, end + 1);
          res.writeHead(206, {
            'Content-Length': String(slice.length),
            'Content-Range': `bytes ${start}-${end}/${item.body.length}`,
            'Content-Type': item.contentType,
          });
          res.end(slice);
          return;
        }
        res.writeHead(200, {
          'Content-Length': String(item.body.length),
          'Content-Type': item.contentType,
        });
        res.end(item.body);
        return;
      }
      res.writeHead(405);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const storage = new S3UploadStorage(
        {
          bucket: 'test-bucket',
          accessKeyId: 'test-key',
          secretAccessKey: 'test-secret',
          endpoint: `http://127.0.0.1:${port}`,
          region: 'auto',
          publicUrl: 'https://cdn.example.test',
          cdnSignKey: 'test-cdn-secret-key',
          cdnSignTtlSec: 1800,
          prefix: '',
        },
        rangeParser,
      );

      const putRes = await storage.put('clip.mp4', Buffer.from('0123456789abcdef'), 'video/mp4');
      expect(putRes.url).toBe('/api/uploads/clip.mp4');
      expect(putRes.objectKey).toBe('clip.mp4');
      expect(lastPutHeaders['x-amz-checksum-crc32']).toBeUndefined();
      expect(lastPutHeaders['cache-control']).toBe('public, max-age=31536000, immutable');

      const full = await storage.get('clip.mp4');
      expect(full?.status).toBe(200);
      expect(await streamToText(full!.stream!)).toBe('0123456789abcdef');

      const partial = await storage.get('clip.mp4', 'bytes=0-1');
      expect(partial?.status).toBe(206);
      expect(partial?.headers['Content-Range']).toBe('bytes 0-1/16');
      expect(await streamToText(partial!.stream!)).toBe('01');

      const oob = await storage.get('clip.mp4', 'bytes=50-60');
      expect(oob?.status).toBe(416);

      expect(await storage.get('missing.mp4')).toBeNull();

      // Structured channel upload path -> persisted /api/uploads/<objectKey> mirrors S3 key 1:1
      const channelPath = uploadPath.buildObjectPath({
        scope: 'chat',
        storedName: 'id1-photo.png',
        organizationId: 'org-1',
        channelId: 'ch-1',
        now: new Date('2026-12-06T00:00:00Z'),
      });
      const channelPut = await storage.put('id1-photo.png', Buffer.from('pngbytes'), 'image/png', {
        objectPath: channelPath,
      });
      expect(channelPut.objectKey).toBe('organization/org-1/uploads/channel/ch-1/2026/12/id1-photo.png');
      expect(channelPut.url).toBe('/api/uploads/organization/org-1/uploads/channel/ch-1/2026/12/id1-photo.png');
      expect(lastPutHeaders['cache-control']).toBe('public, max-age=31536000, immutable');

      const signedChannelUrl = storage.getSignedReadUrl(channelPut.objectKey, Date.UTC(2026, 11, 6, 0, 1, 0));
      expect(signedChannelUrl).toMatch(
        /^https:\/\/cdn\.example\.test\/organization\/org-1\/uploads\/channel\/ch-1\/2026\/12\/id1-photo\.png\?sign=[0-9a-f]{32}&t=[0-9a-f]+$/,
      );

      const byKey = await storage.get('id1-photo.png', undefined, channelPut.objectKey);
      expect(byKey?.status).toBe(200);
      expect(await streamToText(byKey!.stream!)).toBe('pngbytes');

      // DM / private channel uses the exact same organization/{orgId}/uploads/channel path
      const dmPath = uploadPath.buildObjectPath({
        scope: 'chat',
        storedName: 'id2-secret.txt',
        organizationId: 'org-1',
        channelId: 'dm-1',
        now: new Date('2026-12-06T00:00:00Z'),
      });
      const dmPut = await storage.put('id2-secret.txt', Buffer.from('secret'), 'text/plain', {
        objectPath: dmPath,
      });
      expect(dmPut.objectKey).toBe('organization/org-1/uploads/channel/dm-1/2026/12/id2-secret.txt');
      expect(dmPut.url).toBe('/api/uploads/organization/org-1/uploads/channel/dm-1/2026/12/id2-secret.txt');
      expect(lastPutHeaders['cache-control']).toBe('public, max-age=31536000, immutable');

      const signedDmUrl = storage.getSignedReadUrl(dmPut.objectKey, Date.UTC(2026, 11, 6, 0, 1, 0));
      expect(signedDmUrl).toContain('/organization/org-1/uploads/channel/dm-1/2026/12/id2-secret.txt?sign=');

      // Without cdnSignKey, getSignedReadUrl safely returns null (falls back to authenticated proxy)
      const unsignedStorage = new S3UploadStorage(
        {
          bucket: 'test-bucket',
          accessKeyId: 'test-key',
          secretAccessKey: 'test-secret',
          endpoint: `http://127.0.0.1:${port}`,
          region: 'auto',
          publicUrl: 'https://cdn.example.test',
          prefix: '',
        },
        rangeParser,
      );
      expect(unsignedStorage.getSignedReadUrl(dmPut.objectKey)).toBeNull();

      const dmRead = await storage.get('id2-secret.txt', undefined, dmPut.objectKey);
      expect(dmRead?.status).toBe(200);
      expect(await streamToText(dmRead!.stream!)).toBe('secret');

      // Streaming put from filePath sends Content-Length and exact stream bytes
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-s3-stream-'));
      dirs.push(tmpDir);
      const streamSrc = path.join(tmpDir, 'upload.bin');
      const streamBytes = Buffer.from('streamed-s3-object-bytes');
      fs.writeFileSync(streamSrc, streamBytes);
      const streamPut = await storage.put(
        'streamed.bin',
        { filePath: streamSrc, size: streamBytes.length },
        'application/octet-stream',
      );
      expect(lastPutHeaders['content-length']).toBe(String(streamBytes.length));
      const streamRead = await storage.get('streamed.bin', undefined, streamPut.objectKey);
      expect(streamRead?.status).toBe(200);
      expect(await streamToText(streamRead!.stream!)).toBe('streamed-s3-object-bytes');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('builds canonical upload object paths for organization channel, misc, and user avatar scopes', () => {
    const fixedDate = new Date('2026-12-06T03:00:00Z');
    expect(
      uploadPath.buildObjectPath({
        scope: 'chat',
        storedName: 'u1-a.png',
        organizationId: 'org_abc',
        channelId: 'chan-1',
        now: fixedDate,
      }),
    ).toBe('organization/org_abc/uploads/channel/chan-1/2026/12/u1-a.png');

    expect(
      uploadPath.buildObjectPath({
        scope: 'chat',
        storedName: 'u2-b.pdf',
        organizationId: null,
        channelId: 'dm-2',
        now: fixedDate,
      }),
    ).toBe('organization/default/uploads/channel/dm-2/2026/12/u2-b.pdf');

    expect(
      uploadPath.buildObjectPath({
        scope: 'avatar',
        storedName: 'u3-avatar.webp',
        userId: 'user/123',
        now: fixedDate,
      }),
    ).toBe('user/user_123/uploads/avatar/u3-avatar.webp');

    expect(
      uploadPath.buildObjectPath({
        scope: 'chat',
        storedName: 'u4-misc.bin',
        organizationId: 'org_abc',
        now: fixedDate,
      }),
    ).toBe('organization/org_abc/uploads/misc/2026/12/u4-misc.bin');
  });

  it('probes intrinsic dimensions for PNG, GIF, JPEG, WebP, SVG, and MP4 (including duration)', () => {
    const probe = new MediaProbeService();

    // PNG 1280x720
    const png = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
    png.writeUInt32BE(1280, 16);
    png.writeUInt32BE(720, 20);
    expect(probe.probe(png, 'image/png')).toEqual({ width: 1280, height: 720 });

    // GIF 320x240
    const gif = Buffer.alloc(14);
    gif.write('GIF89a', 0, 'ascii');
    gif.writeUInt16LE(320, 6);
    gif.writeUInt16LE(240, 8);
    expect(probe.probe(gif, 'image/gif')).toEqual({ width: 320, height: 240 });

    // JPEG SOF0 800x600
    const jpeg = Buffer.from([
      0xff, 0xd8, // SOI
      0xff, 0xc0, 0x00, 0x0b, 0x08, // SOF0 len=11 precision=8
      0x02, 0x58, // height = 600
      0x03, 0x20, // width = 800
      0x03, 0x01, 0x11, 0x00,
      0xff, 0xd9, // EOI
    ]);
    expect(probe.probe(jpeg, 'image/jpeg')).toEqual({ width: 800, height: 600 });

    // WebP VP8X 1920x1080
    const webp = Buffer.alloc(30);
    webp.write('RIFF', 0, 'ascii');
    webp.write('WEBP', 8, 'ascii');
    webp.write('VP8X', 12, 'ascii');
    const wMinus1 = 1920 - 1;
    const hMinus1 = 1080 - 1;
    webp[24] = wMinus1 & 0xff;
    webp[25] = (wMinus1 >> 8) & 0xff;
    webp[26] = (wMinus1 >> 16) & 0xff;
    webp[27] = hMinus1 & 0xff;
    webp[28] = (hMinus1 >> 8) & 0xff;
    webp[29] = (hMinus1 >> 16) & 0xff;
    expect(probe.probe(webp, 'image/webp')).toEqual({ width: 1920, height: 1080 });

    // SVG viewBox
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200"></svg>');
    expect(probe.probe(svg, 'image/svg+xml')).toEqual({ width: 400, height: 200 });

    // Minimal MP4: ftyp + moov(mvhd + trak(tkhd)) with 1920x1080 and 5000ms duration
    const mkBox = (type: string, payload: Buffer) => {
      const hdr = Buffer.alloc(8);
      hdr.writeUInt32BE(8 + payload.length, 0);
      hdr.write(type, 4, 'ascii');
      return Buffer.concat([hdr, payload]);
    };
    const mvhdPayload = Buffer.alloc(24);
    mvhdPayload.writeUInt32BE(1000, 12); // timescale = 1000
    mvhdPayload.writeUInt32BE(5000, 16); // duration = 5000 (5s)

    const tkhdPayload = Buffer.alloc(84);
    // identity matrix (a=1<<16, d=1<<16)
    tkhdPayload.writeInt32BE(1 << 16, 40);
    tkhdPayload.writeInt32BE(1 << 16, 56);
    tkhdPayload.writeUInt32BE(1920 << 16, 76);
    tkhdPayload.writeUInt32BE(1080 << 16, 80);

    const ftyp = mkBox('ftyp', Buffer.from('isom\x00\x00\x02\x00isom'));
    const moov = mkBox('moov', Buffer.concat([mkBox('mvhd', mvhdPayload), mkBox('trak', mkBox('tkhd', tkhdPayload))]));
    const mp4 = Buffer.concat([ftyp, moov]);
    expect(probe.probe(mp4, 'video/mp4')).toEqual({ width: 1920, height: 1080, durationMs: 5000 });

    // Unknown / text returns empty
    expect(probe.probe(Buffer.from('hello world, this is plain text'), 'text/plain')).toEqual({});
  });

  it('signs and verifies Tencent CDN Type D URLs and interoperates with the Cloudflare R2 Worker', async () => {
    const signer = new CdnUrlSignerService();
    const signKey = 'super-secret-cdn-key';
    const originSecret = 'super-secret-origin-key';
    const nowMs = Date.now();
    const objectKey = 'organization/org-1/uploads/channel/dm-1/2026/12/id-中文 photo.png';

    const signedA = signer.signUrl({
      baseUrl: 'https://cdn.marktion.cn/',
      objectKey,
      signKey,
      ttlSec: 1800,
      nowMs,
    });
    const signedB = signer.signUrl({
      baseUrl: 'https://cdn.marktion.cn',
      objectKey,
      signKey,
      ttlSec: 1800,
      nowMs: nowMs + 1000,
    });

    const parsed = new URL(signedA);
    expect(
      signer.verifySignature({
        pathname: parsed.pathname,
        sign: parsed.searchParams.get('sign'),
        t: parsed.searchParams.get('t'),
        signKey,
        ttlSec: 1800,
        nowMs,
      }),
    ).toBe(true);

    // Reject expired signature
    expect(
      signer.verifySignature({
        pathname: parsed.pathname,
        sign: parsed.searchParams.get('sign'),
        t: parsed.searchParams.get('t'),
        signKey,
        ttlSec: 1800,
        nowMs: nowMs + 2400 * 1000,
      }),
    ).toBe(false);

    // Reject tampered path
    expect(
      signer.verifySignature({
        pathname: '/organization/org-1/uploads/channel/other.png',
        sign: parsed.searchParams.get('sign'),
        t: parsed.searchParams.get('t'),
        signKey,
        ttlSec: 1800,
        nowMs,
      }),
    ).toBe(false);

    // Bucket-aligned timestamp produces identical URLs inside the same 5-minute window
    const windowBase = Math.floor(nowMs / 300_000) * 300_000;
    expect(
      signer.signUrl({ baseUrl: 'https://cdn.marktion.cn', objectKey, signKey, ttlSec: 1800, nowMs: windowBase + 10_000 }),
    ).toBe(
      signer.signUrl({ baseUrl: 'https://cdn.marktion.cn', objectKey, signKey, ttlSec: 1800, nowMs: windowBase + 120_000 }),
    );
    expect(signedB).toBeTruthy();

    // Cross-check with the actual Cloudflare Worker implementation
    const workerUrl = pathToFileURL(path.resolve(process.cwd(), '../../apps/cf-cdn-worker/src/worker.ts')).href;
    const workerMod = (await import(workerUrl)) as {
      default: { fetch: (req: Request, env: unknown) => Promise<Response> };
    };
    const worker = workerMod.default;
    const payload = new Uint8Array(Buffer.from('0123456789abcdef'));
    const mockEnv = {
      CDN_SIGN_KEY: signKey,
      ORIGIN_SECRET: originSecret,
      CDN_SIGN_TTL_SEC: '1800',
      PUBLIC_PREFIXES: 'public/',
      SIGNED_PREFIXES: 'organization/,user/',
      R2_BUCKET: {
        async get(key: string, opts?: { range?: Headers }) {
          if (key !== objectKey) return null;
          const rangeHeader = opts?.range?.get('Range');
          if (rangeHeader === 'bytes=2-5') {
            return {
              body: payload.subarray(2, 6),
              size: payload.length,
              httpEtag: '"etag-1"',
              range: { offset: 2, length: 4 },
              writeHttpMetadata(h: Headers) {
                h.set('Content-Type', 'image/png');
              },
            };
          }
          return {
            body: payload,
            size: payload.length,
            httpEtag: '"etag-1"',
            writeHttpMetadata(h: Headers) {
              h.set('Content-Type', 'image/png');
            },
          };
        },
        async head(key: string) {
          if (key !== objectKey) return null;
          return {
            size: payload.length,
            httpEtag: '"etag-1"',
            writeHttpMetadata(h: Headers) {
              h.set('Content-Type', 'image/png');
            },
          };
        },
      },
    };

    // 1. Valid signed GET succeeds with CORS + immutable cache headers
    const okRes = await worker.fetch(new Request(signedA), mockEnv);
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(okRes.headers.get('Content-Type')).toBe('image/png');
    expect(await okRes.text()).toBe('0123456789abcdef');

    // 2. Valid signed Range GET returns 206 Partial Content
    const rangeRes = await worker.fetch(new Request(signedA, { headers: { Range: 'bytes=2-5' } }), mockEnv);
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get('Content-Range')).toBe('bytes 2-5/16');
    expect(await rangeRes.text()).toBe('2345');

    // 3. Unsigned request is blocked with 403
    const unsignedUrl = `${parsed.origin}${parsed.pathname}`;
    const blockedRes = await worker.fetch(new Request(unsignedUrl), mockEnv);
    expect(blockedRes.status).toBe(403);

    // 4. Trusted Tencent CDN origin pull with X-Origin-Secret succeeds without query sign
    const originRes = await worker.fetch(
      new Request(unsignedUrl, { headers: { 'X-Origin-Secret': originSecret } }),
      mockEnv,
    );
    expect(originRes.status).toBe(200);
    expect(await originRes.text()).toBe('0123456789abcdef');
  });
});
