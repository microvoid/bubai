import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AppConfigService } from '../config/app-config.service.js';
import { LocalUploadStorage } from './local-upload.storage.js';
import { RangeParserService } from './range-parser.service.js';
import { S3UploadStorage } from './s3-upload.storage.js';

async function streamToText(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

describe('RangeParserService & LocalUploadStorage', () => {
  const rangeParser = new RangeParserService();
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
          prefix: 'uploads',
        },
        rangeParser,
      );

      const putRes = await storage.put('clip.mp4', Buffer.from('0123456789abcdef'), 'video/mp4', false);
      expect(putRes.url).toBe('/api/uploads/clip.mp4');
      expect(lastPutHeaders['x-amz-checksum-crc32']).toBeUndefined();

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
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
