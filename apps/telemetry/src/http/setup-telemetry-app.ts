import fs from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { TelemetryConfigService } from '../config/telemetry-config.service.js';
import {
  InvalidEncodingError,
  PayloadTooLargeError,
  type TelemetryHttpRequest,
  decompressWithLimit,
  readStreamWithLimit,
} from './http-utils.js';

export const INGEST_MAX_BODY_BYTES = 256 * 1024; // 256 KB
export const DIAGNOSTICS_MAX_BODY_BYTES = 5 * 1024 * 1024; // 5 MB
export const SOURCEMAPS_MAX_BODY_BYTES = 20 * 1024 * 1024; // 20 MB

const ALLOWED_CORS_HEADERS = [
  'X-Sentry-Auth',
  'Content-Type',
  'Authorization',
  'X-Request-Id',
  'traceparent',
  'X-Telemetry-Release',
  'X-Telemetry-Filename',
  'X-Diagnostics-Key',
  'X-Bubai-Diagnostics-Token',
  'X-Telemetry-App',
  'X-Telemetry-Platform',
  'X-Bubai-App',
  'X-Bubai-Release',
  'X-Bubai-Platform',
  'X-Bubai-Turn-Id',
].join(', ');

export function resolveMaxBodyBytes(reqPath: string): number {
  const normalized = reqPath.replace(/\/+$/, '') || '/';
  if (normalized === '/v1/sourcemaps') {
    return SOURCEMAPS_MAX_BODY_BYTES;
  }
  if (normalized === '/v1/diagnostics') {
    return DIAGNOSTICS_MAX_BODY_BYTES;
  }
  return INGEST_MAX_BODY_BYTES;
}

export function configureTelemetryApp(app: NestExpressApplication): void {
  const config = app.get(TelemetryConfigService);
  app.set('trust proxy', 1);

  const expressApp = app.getHttpAdapter().getInstance();

  // CORS handling with explicit header allowlist and 204 preflight
  expressApp.use((req: Request, res: Response, next: NextFunction) => {
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    if (origin && config.isOriginAllowed(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', ALLOWED_CORS_HEADERS);
      res.setHeader('Access-Control-Max-Age', '86400');
    } else if (!origin) {
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', ALLOWED_CORS_HEADERS);
    }

    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  // Optional Preview Chrome E2E demo hosting (NEVER serves .map files!)
  if (config.previewDemoDir) {
    const resolvedDemoDir = path.resolve(config.previewDemoDir);
    if (fs.existsSync(resolvedDemoDir)) {
      expressApp.use('/demo', (req: Request, res: Response, next: NextFunction) => {
        if (/\.map$/i.test(req.path)) {
          res.status(404).json({ error: 'Not Found' });
          return;
        }
        next();
      });
      expressApp.use(
        '/demo',
        express.static(resolvedDemoDir, {
          index: 'index.html',
          dotfiles: 'deny',
        }),
      );
    }
  }

  // Raw body reader + zip-bomb-safe gzip/deflate decompression + per-route hard size cap
  expressApp.use((req: TelemetryHttpRequest, res: Response, next: NextFunction) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
      req.rawBody = Buffer.alloc(0);
      req.rawCompressedBytes = 0;
      next();
      return;
    }

    const maxBytes = resolveMaxBodyBytes(req.path);
    const encodingHeader =
      typeof req.headers['content-encoding'] === 'string'
        ? req.headers['content-encoding'].trim().toLowerCase()
        : '';

    void (async () => {
      try {
        // 1) Enforce size limit on raw (possibly compressed) wire bytes first
        const rawWire = await readStreamWithLimit(req, maxBytes);
        req.rawCompressedBytes = rawWire.byteLength;

        // 2) Auto-decompress Content-Encoding: gzip / deflate with hard decompressed limit (anti zip-bomb)
        if (encodingHeader === 'gzip' || encodingHeader === 'x-gzip') {
          req.rawBody = await decompressWithLimit(rawWire, 'gzip', maxBytes);
        } else if (encodingHeader === 'deflate') {
          req.rawBody = await decompressWithLimit(rawWire, 'deflate', maxBytes);
        } else if (encodingHeader && encodingHeader !== 'identity') {
          res.status(415).json({ error: `Unsupported Content-Encoding: ${encodingHeader}` });
          return;
        } else {
          req.rawBody = rawWire;
        }

        next();
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          if (!req.complete) {
            res.setHeader('Connection', 'close');
          }
          res.status(413).json({
            error: 'Payload Too Large',
            limitBytes: err.limitBytes,
          });
          return;
        }
        if (err instanceof InvalidEncodingError) {
          res.status(400).json({ error: err.message });
          return;
        }
        next(err);
      }
    })();
  });
}
