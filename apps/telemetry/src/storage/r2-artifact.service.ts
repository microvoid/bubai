import { Injectable } from '@nestjs/common';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { TelemetryConfigService } from '../config/telemetry-config.service.js';

export interface StoredArtifactResult {
  key: string;
  bytes: number;
}

export interface StorageStatusInfo {
  mode: 'r2' | 'memory';
  configured: boolean;
  bucket?: string;
  prefix: string;
}

interface MemoryObject {
  body: Buffer;
  contentType: string;
  uploadedAt: string;
}

function sanitizeSegment(raw: string, allowSlashes: boolean): string {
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

@Injectable()
export class R2ArtifactService {
  private readonly client: S3Client | null;
  private readonly memoryStore = new Map<string, MemoryObject>();
  private readonly basePrefix: string;

  constructor(private readonly config: TelemetryConfigService) {
    const r2 = config.r2;
    this.basePrefix = r2.prefix ? `${r2.prefix}/telemetry` : 'telemetry';

    if (r2.mode === 'r2' && r2.bucket && r2.accessKeyId && r2.secretAccessKey) {
      this.client = new S3Client({
        region: r2.region,
        endpoint: r2.endpoint,
        forcePathStyle: Boolean(r2.endpoint),
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
        credentials: {
          accessKeyId: r2.accessKeyId,
          secretAccessKey: r2.secretAccessKey,
        },
      });
    } else {
      this.client = null;
    }
  }

  getStatus(): StorageStatusInfo {
    const r2 = this.config.r2;
    return {
      mode: r2.mode,
      configured: r2.mode === 'memory' || this.client !== null,
      ...(r2.bucket ? { bucket: r2.bucket } : {}),
      prefix: this.basePrefix,
    };
  }

  buildSourceMapKey(release: string, filename: string): string {
    const safeRelease = sanitizeSegment(release, false);
    const safeFile = sanitizeSegment(filename, true);
    const withMapExt = safeFile.endsWith('.map') ? safeFile : `${safeFile}.map`;
    return `${this.basePrefix}/sourcemaps/${safeRelease}/${withMapExt}`;
  }

  buildDiagnosticKey(ticketId: string, dateStr: string, extension = 'tar.gz'): string {
    const safeDate = sanitizeSegment(dateStr, false);
    const safeTicket = sanitizeSegment(ticketId, false);
    const safeExt = sanitizeSegment(extension.replace(/^\.+/, ''), false);
    return `${this.basePrefix}/diagnostics/${safeDate}/${safeTicket}.${safeExt}`;
  }

  async putSourceMap(
    release: string,
    filename: string,
    content: Buffer | string,
  ): Promise<StoredArtifactResult> {
    const key = this.buildSourceMapKey(release, filename);
    const body = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    await this.putRaw(key, body, 'application/json; charset=utf-8');
    return { key, bytes: body.byteLength };
  }

  async getSourceMap(release: string, filename: string): Promise<string | null> {
    let key: string;
    try {
      key = this.buildSourceMapKey(release, filename);
    } catch {
      return null;
    }
    const buf = await this.getObjectByKey(key);
    return buf ? buf.toString('utf8') : null;
  }

  async putDiagnostic(
    ticketId: string,
    body: Buffer,
    options?: { dateStr?: string; extension?: string; contentType?: string },
  ): Promise<StoredArtifactResult> {
    const dateStr = options?.dateStr ?? new Date().toISOString().slice(0, 10);
    const extension = options?.extension ?? 'tar.gz';
    const contentType = options?.contentType ?? 'application/gzip';
    const key = this.buildDiagnosticKey(ticketId, dateStr, extension);
    await this.putRaw(key, body, contentType);
    return { key, bytes: body.byteLength };
  }

  async putRaw(key: string, body: Buffer, contentType: string): Promise<void> {
    if (this.config.r2.mode === 'memory') {
      this.memoryStore.set(key, {
        body: Buffer.from(body),
        contentType,
        uploadedAt: new Date().toISOString(),
      });
      return;
    }

    if (!this.client || !this.config.r2.bucket) {
      throw new Error(
        'R2 storage is not configured (set S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY or TELEMETRY_STORAGE_MODE=memory)',
      );
    }

    await this.client.send(
      new PutObjectCommand({
        Bucket: this.config.r2.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        CacheControl: 'private, no-store',
      }),
    );
  }

  async getObjectByKey(key: string): Promise<Buffer | null> {
    if (this.config.r2.mode === 'memory') {
      const found = this.memoryStore.get(key);
      return found ? Buffer.from(found.body) : null;
    }

    if (!this.client || !this.config.r2.bucket) {
      return null;
    }

    try {
      const response = await this.client.send(
        new GetObjectCommand({
          Bucket: this.config.r2.bucket,
          Key: key,
        }),
      );
      if (!response.Body) return null;
      const bodyWithTransform = response.Body as {
        transformToByteArray?: () => Promise<Uint8Array>;
      };
      if (typeof bodyWithTransform.transformToByteArray === 'function') {
        const arr = await bodyWithTransform.transformToByteArray();
        return Buffer.from(arr);
      }
      const chunks: Buffer[] = [];
      for await (const chunk of response.Body as AsyncIterable<Uint8Array | Buffer | string>) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      return Buffer.concat(chunks);
    } catch (err) {
      const code = (err as { name?: string; $metadata?: { httpStatusCode?: number } })?.name;
      const status = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
      if (code === 'NoSuchKey' || code === 'NotFound' || status === 404) {
        return null;
      }
      throw err;
    }
  }

  clearMemoryStore(): void {
    this.memoryStore.clear();
  }
}
