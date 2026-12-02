import type { Readable } from 'node:stream';

export interface StorageReadResult {
  status: 200 | 206 | 416;
  headers: Record<string, string>;
  stream?: Readable;
}

export interface UploadStorage {
  readonly driver: 's3' | 'local';
  readonly detail: string;
  put(
    storedName: string,
    bytes: Uint8Array | Buffer,
    mimeType: string,
    publicChannel?: boolean,
  ): Promise<{ url: string }>;
  get(storedName: string, range?: string): Promise<StorageReadResult | null>;
}
