import type { Readable } from 'node:stream';

export interface StorageReadResult {
  status: 200 | 206 | 302 | 416;
  headers: Record<string, string>;
  stream?: Readable;
}

export interface StoragePutOptions {
  /**
   * Canonical object path relative to optional S3_PREFIX (without leading/trailing slashes),
   * e.g. `organization/{orgId}/uploads/channel/{channelId}/{yyyy}/{mm}/{storedName}`.
   */
  objectPath?: string;
}

export interface StoragePutResult {
  url: string;
  objectKey: string;
}

export interface StorageFileInput {
  filePath: string;
  size: number;
}

export type StoragePutBody = Uint8Array | Buffer | StorageFileInput;

export interface UploadStorage {
  readonly driver: 's3' | 'local';
  readonly detail: string;
  put(
    storedName: string,
    bytes: StoragePutBody,
    mimeType: string,
    options?: StoragePutOptions,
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
