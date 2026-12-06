import type { Readable } from 'node:stream';

export interface StorageReadResult {
  status: 200 | 206 | 302 | 416;
  headers: Record<string, string>;
  stream?: Readable;
}

export interface StoragePutOptions {
  /** Whether the upload originates from a non-private channel or avatar (used for storage path grouping only; all reads still require app authorization). */
  publicAccess?: boolean;
  /**
   * Canonical object path relative to S3_PREFIX (without leading/trailing slashes),
   * e.g. `public/project/{orgId}/chat/{channelId}/{yyyy}/{mm}/{storedName}`.
   */
  objectPath?: string;
}

export interface StoragePutResult {
  url: string;
  objectKey: string;
}

export interface UploadStorage {
  readonly driver: 's3' | 'local';
  readonly detail: string;
  put(
    storedName: string,
    bytes: Uint8Array | Buffer,
    mimeType: string,
    options?: boolean | StoragePutOptions,
  ): Promise<StoragePutResult>;
  get(
    storedName: string,
    range?: string,
    objectKey?: string | null,
  ): Promise<StorageReadResult | null>;
  /**
   * Builds a short-lived signed CDN URL for redirecting authenticated `/api/uploads/*`
   * requests when CDN edge signing is configured. Returns null to fall back to streaming.
   */
  getSignedReadUrl?(objectKey: string, nowMs?: number): string | null;
}
