import crypto from 'node:crypto';
import zlib from 'node:zlib';
import type { Request } from 'express';
import type { TelemetryProjectId } from '@bubai/telemetry';

export interface TelemetryHttpRequest extends Request {
  rawBody?: Buffer;
  rawCompressedBytes?: number;
  telemetryProjectId?: TelemetryProjectId;
}

export class PayloadTooLargeError extends Error {
  readonly statusCode = 413;
  constructor(
    public readonly limitBytes: number,
    message = `Payload exceeds maximum allowed size of ${limitBytes} bytes`,
  ) {
    super(message);
    this.name = 'PayloadTooLargeError';
  }
}

export class InvalidEncodingError extends Error {
  readonly statusCode = 400;
  constructor(message = 'Invalid compressed request payload') {
    super(message);
    this.name = 'InvalidEncodingError';
  }
}

export function timingSafeTokenEqual(provided: string | undefined, expected: string | undefined): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

export function extractBearerToken(req: Request): string | undefined {
  const authHeader = req.headers.authorization;
  if (typeof authHeader !== 'string') return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return match?.[1]?.trim() || undefined;
}

export function extractClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  } else if (Array.isArray(forwarded) && forwarded[0]) {
    const first = forwarded[0].split(',')[0]?.trim();
    if (first) return first;
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

export function readHeaderString(req: Request, name: string): string | undefined {
  const val = req.headers[name.toLowerCase()];
  if (typeof val === 'string' && val.trim()) return val.trim();
  if (Array.isArray(val) && typeof val[0] === 'string' && val[0].trim()) return val[0].trim();
  return undefined;
}

export async function decompressWithLimit(
  input: Buffer,
  encoding: 'gzip' | 'deflate',
  maxOutputBytes: number,
): Promise<Buffer> {
  if (input.byteLength === 0) {
    return Buffer.alloc(0);
  }
  return new Promise<Buffer>((resolve, reject) => {
    const stream =
      encoding === 'gzip'
        ? zlib.createGunzip({ maxOutputLength: maxOutputBytes })
        : zlib.createInflate({ maxOutputLength: maxOutputBytes });

    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      stream.destroy();
      reject(err);
    };

    stream.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxOutputBytes) {
        fail(new PayloadTooLargeError(maxOutputBytes));
        return;
      }
      chunks.push(chunk);
    });

    stream.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ERR_BUFFER_TOO_LARGE' || /Cannot create a Buffer larger|maxOutputLength/i.test(err.message)) {
        fail(new PayloadTooLargeError(maxOutputBytes));
        return;
      }
      fail(new InvalidEncodingError(`Failed to decompress ${encoding} payload: ${err.message}`));
    });

    stream.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total));
    });

    stream.end(input);
  });
}

async function drainRequestBounded(
  req: Request,
  maxDrainBytes = 1024 * 1024,
  timeoutMs = 500,
): Promise<void> {
  if (req.readableEnded || req.complete) {
    return;
  }
  await new Promise<void>((resolve) => {
    let drained = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', finish);
      req.off('close', finish);
      req.off('error', finish);
      resolve();
    };
    const onData = (chunk: Buffer | string) => {
      drained += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength;
      if (drained >= maxDrainBytes) {
        req.pause();
        finish();
      }
    };
    const timer = setTimeout(() => {
      req.pause();
      finish();
    }, timeoutMs);
    timer.unref?.();

    req.on('data', onData);
    req.once('end', finish);
    req.once('close', finish);
    req.once('error', finish);
    req.resume();
  });
}

export async function readStreamWithLimit(req: Request, maxBytes: number): Promise<Buffer> {
  const drainCap = Math.min(Math.max(maxBytes * 2, 1024 * 1024), 4 * 1024 * 1024);
  const contentLengthHeader = req.headers['content-length'];
  if (typeof contentLengthHeader === 'string') {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await drainRequestBounded(req, drainCap);
      throw new PayloadTooLargeError(maxBytes);
    }
  }

  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > maxBytes) {
        settled = true;
        req.off('data', onData);
        req.off('end', onEnd);
        req.off('error', onError);
        void drainRequestBounded(req, drainCap).finally(() => {
          reject(new PayloadTooLargeError(maxBytes));
        });
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total));
    };

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}
