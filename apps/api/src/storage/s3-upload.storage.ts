import { Readable } from 'node:stream';
import { Injectable } from '@nestjs/common';
import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type { S3Config } from '../config/app-config.service.js';
import { CdnUrlSignerService } from './cdn-url-signer.service.js';
import { RangeParserService } from './range-parser.service.js';
import type {
  StoragePutOptions,
  StoragePutResult,
  StorageReadResult,
  UploadStorage,
} from './upload-storage.interface.js';

@Injectable()
export class S3UploadStorage implements UploadStorage {
  readonly driver = 's3' as const;
  readonly detail: string;
  private readonly client: S3Client;
  private readonly cfg: S3Config;

  constructor(
    cfg: S3Config,
    private readonly rangeParser: RangeParserService,
    private readonly cdnSigner: CdnUrlSignerService = new CdnUrlSignerService(),
  ) {
    this.cfg = cfg;
    this.detail = `${cfg.bucket}${cfg.endpoint ? ` @ ${cfg.endpoint}` : ''} (${cfg.region})`;
    this.client = new S3Client({
      region: cfg.region,
      endpoint: cfg.endpoint,
      forcePathStyle: Boolean(cfg.endpoint),
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      credentials: {
        accessKeyId: cfg.accessKeyId,
        secretAccessKey: cfg.secretAccessKey,
      },
    });
  }

  async put(
    storedName: string,
    bytes: Uint8Array | Buffer,
    mimeType: string,
    options?: boolean | StoragePutOptions,
  ): Promise<StoragePutResult> {
    const publicAccess = typeof options === 'boolean' ? options : Boolean(options?.publicAccess);
    const customPath =
      typeof options === 'object' && options?.objectPath
        ? options.objectPath.replace(/^\/+|\/+$/g, '')
        : '';
    const relativePath = customPath || (publicAccess ? storedName : `private/${storedName}`);
    const key = this.keyFor(relativePath);
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.cfg.bucket,
        Key: key,
        Body: bytes,
        ContentType: mimeType || 'application/octet-stream',
        CacheControl: 'public, max-age=31536000, immutable',
      }),
    );
    // Always persist the authenticated app route so messages never embed static CDN links.
    // Authorized reads redirect (302) to short-lived signed CDN URLs when CDN signing is configured.
    const url = `/api/uploads/${encodeURIComponent(storedName)}`;
    return { url, objectKey: key };
  }

  getSignedReadUrl(objectKey: string, nowMs?: number): string | null {
    const normalizedKey = objectKey?.trim().replace(/^\/+/, '');
    if (!normalizedKey || !this.cfg.publicUrl || !this.cfg.cdnSignKey) {
      return null;
    }
    return this.cdnSigner.signUrl({
      baseUrl: this.cfg.publicUrl,
      objectKey: normalizedKey,
      signKey: this.cfg.cdnSignKey,
      ttlSec: this.cfg.cdnSignTtlSec,
      nowMs,
    });
  }

  async get(
    storedName: string,
    range?: string,
    objectKey?: string | null,
  ): Promise<StorageReadResult | null> {
    const found = await this.findKeyAndHead(storedName, objectKey);
    if (!found) return null;

    const resolved = this.rangeParser.resolve(found.size, found.contentType, range);
    if (resolved.kind === 'unsatisfiable') {
      return { status: 416, headers: resolved.headers };
    }

    const rangeHeader =
      resolved.kind === 'partial' ? `bytes=${resolved.start}-${resolved.end}` : undefined;
    const obj = await this.client.send(
      new GetObjectCommand({
        Bucket: this.cfg.bucket,
        Key: found.key,
        ...(rangeHeader ? { Range: rangeHeader } : {}),
      }),
    );
    if (!obj.Body) return null;

    const stream = this.toNodeReadable(obj.Body);
    return {
      status: resolved.kind === 'partial' ? 206 : 200,
      headers: resolved.headers,
      stream,
    };
  }

  private keyFor(name: string): string {
    return this.cfg.prefix ? `${this.cfg.prefix}/${name}` : name;
  }

  private async findKeyAndHead(
    storedName: string,
    objectKey?: string | null,
  ): Promise<{ key: string; size: number; contentType: string } | null> {
    const candidates: string[] = [];
    const normalizedKey = objectKey?.trim().replace(/^\/+/, '');
    if (normalizedKey) candidates.push(normalizedKey);
    for (const legacy of [this.keyFor(`private/${storedName}`), this.keyFor(storedName)]) {
      if (!candidates.includes(legacy)) candidates.push(legacy);
    }

    for (const key of candidates) {
      try {
        const head = await this.client.send(
          new HeadObjectCommand({ Bucket: this.cfg.bucket, Key: key }),
        );
        return {
          key,
          size: Number(head.ContentLength ?? 0),
          contentType: head.ContentType || 'application/octet-stream',
        };
      } catch {
        // try next key
      }
    }
    return null;
  }

  private toNodeReadable(body: unknown): Readable {
    if (body instanceof Readable) return body;
    const maybeWeb = body as { transformToWebStream?: () => ReadableStream };
    if (typeof maybeWeb?.transformToWebStream === 'function') {
      return Readable.fromWeb(maybeWeb.transformToWebStream() as never);
    }
    return Readable.from(body as AsyncIterable<Uint8Array>);
  }
}
