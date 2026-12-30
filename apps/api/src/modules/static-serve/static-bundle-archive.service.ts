import path from 'node:path';
import { crc32 } from 'node:zlib';
import { Inject, Injectable, NotFoundException, PayloadTooLargeException } from '@nestjs/common';
import type { Response } from 'express';
import { UPLOAD_STORAGE } from '../../common/constants/injection-tokens.js';
import type { UploadStorage } from '../../storage/upload-storage.interface.js';
import { MAX_BUNDLE_TOTAL_BYTES, type StoredBundleManifest } from './static-bundle.policy.js';
import { StaticBundleService } from './static-bundle.service.js';

interface ZipEntryInput {
  name: string;
  data: Buffer;
}

function buildContentDispositionAttachment(filename: string): string {
  const safeFallback = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_') || 'download';
  const encoded = encodeURIComponent(filename);
  return `attachment; filename="${safeFallback}"; filename*=UTF-8''${encoded}`;
}

@Injectable()
export class StaticBundleArchiveService {
  constructor(
    @Inject(UPLOAD_STORAGE) private readonly storage: UploadStorage,
    private readonly bundleService: StaticBundleService,
  ) {}

  /**
   * Pure zero-dependency store-mode (method 0) ZIP archive builder with UTF-8 flag (0x0800)
   * so CJK / Unicode relative paths unpack cleanly on macOS, Windows, and Linux.
   */
  static buildStoreZipArchive(entries: readonly ZipEntryInput[]): Buffer {
    const localParts: Buffer[] = [];
    const centralParts: Buffer[] = [];
    let offset = 0;

    for (const entry of entries) {
      const nameBuf = Buffer.from(entry.name.replace(/^\/+/, ''), 'utf8');
      const data = entry.data;
      const checksum = crc32(data) >>> 0;
      const size = data.byteLength;

      const localHeader = Buffer.alloc(30 + nameBuf.byteLength);
      localHeader.writeUInt32LE(0x04034b50, 0);
      localHeader.writeUInt16LE(20, 4); // version needed: 2.0
      localHeader.writeUInt16LE(0x0800, 6); // general purpose bit flag: UTF-8
      localHeader.writeUInt16LE(0, 8); // compression method: store
      localHeader.writeUInt16LE(0, 10); // mod time
      localHeader.writeUInt16LE(0, 12); // mod date
      localHeader.writeUInt32LE(checksum, 14);
      localHeader.writeUInt32LE(size, 18);
      localHeader.writeUInt32LE(size, 22);
      localHeader.writeUInt16LE(nameBuf.byteLength, 26);
      localHeader.writeUInt16LE(0, 28); // extra length
      nameBuf.copy(localHeader, 30);

      localParts.push(localHeader, data);

      const centralHeader = Buffer.alloc(46 + nameBuf.byteLength);
      centralHeader.writeUInt32LE(0x02014b50, 0);
      centralHeader.writeUInt16LE(20, 4); // version made by
      centralHeader.writeUInt16LE(20, 6); // version needed
      centralHeader.writeUInt16LE(0x0800, 8); // UTF-8
      centralHeader.writeUInt16LE(0, 10); // store
      centralHeader.writeUInt16LE(0, 12);
      centralHeader.writeUInt16LE(0, 14);
      centralHeader.writeUInt32LE(checksum, 16);
      centralHeader.writeUInt32LE(size, 20);
      centralHeader.writeUInt32LE(size, 24);
      centralHeader.writeUInt16LE(nameBuf.byteLength, 28);
      centralHeader.writeUInt16LE(0, 30); // extra length
      centralHeader.writeUInt16LE(0, 32); // comment length
      centralHeader.writeUInt16LE(0, 34); // disk number start
      centralHeader.writeUInt16LE(0, 36); // internal attrs
      centralHeader.writeUInt32LE(0, 38); // external attrs
      centralHeader.writeUInt32LE(offset, 42);
      nameBuf.copy(centralHeader, 46);
      centralParts.push(centralHeader);

      offset += localHeader.byteLength + size;
    }

    const centralDir = Buffer.concat(centralParts);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralDir.byteLength, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);

    return Buffer.concat([...localParts, centralDir, eocd]);
  }

  async serveBundleDownload(
    res: Response,
    params: {
      bundleId: string;
      authUserId: string | null;
      viewerUserId: string;
      orgId: string | null;
    },
  ): Promise<void> {
    const { manifest } = await this.bundleService.authorizeBundleRead(params);
    const relPaths = Object.keys(manifest.files).sort();
    if (!relPaths.length) {
      throw new NotFoundException('Bundle contains no downloadable files');
    }

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");

    if (relPaths.length === 1) {
      const onlyRel = relPaths[0]!;
      const entry = manifest.files[onlyRel]!;
      const readRes = await this.storage.get(entry.storedName, undefined, entry.objectKey);
      if (!readRes?.stream) {
        throw new NotFoundException('Bundle file not found');
      }
      const downloadName = path.basename(manifest.name || onlyRel) || 'file';
      res.setHeader('Content-Type', entry.mimeType || 'application/octet-stream');
      res.setHeader('Content-Disposition', buildContentDispositionAttachment(downloadName));
      if (readRes.headers['Content-Length']) {
        res.setHeader('Content-Length', readRes.headers['Content-Length']);
      }
      res.status(200);
      readRes.stream.pipe(res);
      return;
    }

    const zipEntries = await this.loadAllBundleEntries(manifest, relPaths);
    const archive = StaticBundleArchiveService.buildStoreZipArchive(zipEntries);
    const baseName = (manifest.name || manifest.bundleId).replace(/[/\\]+/g, '_').trim() || 'bundle';
    const zipFilename = /\.zip$/i.test(baseName) ? baseName : `${baseName}.zip`;
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', buildContentDispositionAttachment(zipFilename));
    res.setHeader('Content-Length', String(archive.byteLength));
    res.status(200).send(archive);
  }

  private async loadAllBundleEntries(
    manifest: StoredBundleManifest,
    relPaths: readonly string[],
  ): Promise<ZipEntryInput[]> {
    const out: ZipEntryInput[] = [];
    let totalBytes = 0;

    for (const relPath of relPaths) {
      const entry = manifest.files[relPath];
      if (!entry) continue;
      const readRes = await this.storage.get(entry.storedName, undefined, entry.objectKey);
      if (!readRes?.stream) continue;
      const chunks: Buffer[] = [];
      for await (const chunk of readRes.stream) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.byteLength;
        if (totalBytes > MAX_BUNDLE_TOTAL_BYTES) {
          readRes.stream.destroy();
          throw new PayloadTooLargeException('Bundle exceeds maximum downloadable archive size');
        }
        chunks.push(buf);
      }
      out.push({ name: relPath, data: Buffer.concat(chunks) });
    }

    if (!out.length) {
      throw new NotFoundException('Bundle files could not be read');
    }
    return out;
  }
}
