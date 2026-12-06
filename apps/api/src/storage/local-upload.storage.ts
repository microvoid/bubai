import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Injectable } from '@nestjs/common';
import mime from 'mime-types';
import { AppConfigService } from '../config/app-config.service.js';
import { RangeParserService } from './range-parser.service.js';
import { UploadPathService } from './upload-path.service.js';
import type {
  StoragePutOptions,
  StoragePutResult,
  StorageReadResult,
  UploadStorage,
} from './upload-storage.interface.js';

@Injectable()
export class LocalUploadStorage implements UploadStorage {
  readonly driver = 'local' as const;
  readonly detail: string;
  private readonly uploadsDir: string;

  constructor(
    config: AppConfigService,
    private readonly rangeParser: RangeParserService,
  ) {
    this.uploadsDir = config.uploadDir;
    this.detail = this.uploadsDir;
    fs.mkdirSync(this.uploadsDir, { recursive: true });
  }

  async put(
    storedName: string,
    bytes: Uint8Array | Buffer,
    _mimeType?: string,
    options?: StoragePutOptions,
  ): Promise<StoragePutResult> {
    const fullPath = path.join(this.uploadsDir, storedName);
    await fsp.writeFile(fullPath, bytes);
    const objectKey = options?.objectPath?.replace(/^\/+|\/+$/g, '') || storedName;
    return {
      url: UploadPathService.toAppUploadUrl(objectKey),
      objectKey,
    };
  }

  async get(
    storedName: string,
    range?: string,
    _objectKey?: string | null,
  ): Promise<StorageReadResult | null> {
    const fullPath = path.join(this.uploadsDir, storedName);
    let stat: fs.Stats;
    try {
      stat = await fsp.stat(fullPath);
    } catch {
      return null;
    }
    if (!stat.isFile()) return null;

    const detected = mime.lookup(fullPath);
    const mimeType = typeof detected === 'string' ? detected : 'application/octet-stream';
    const resolved = this.rangeParser.resolve(stat.size, mimeType, range);

    if (resolved.kind === 'unsatisfiable') {
      return { status: 416, headers: resolved.headers };
    }
    if (resolved.kind === 'partial') {
      return {
        status: 206,
        headers: resolved.headers,
        stream: fs.createReadStream(fullPath, { start: resolved.start, end: resolved.end }),
      };
    }
    return {
      status: 200,
      headers: resolved.headers,
      stream: fs.createReadStream(fullPath),
    };
  }
}
