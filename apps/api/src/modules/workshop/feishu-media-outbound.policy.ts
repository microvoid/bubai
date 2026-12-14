import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { deflateSync } from 'node:zlib';
import { Injectable } from '@nestjs/common';
import { MediaProbeService } from '../../storage/media-probe.service.js';
import type { OutboundAttachmentPayload } from './im-bridge-adapter.interface.js';

const execFileAsync = promisify(execFile);
const COVER_EXTRACT_TIMEOUT_MS = 6_000;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  let crc = 0xffffffff;
  for (const byte of typeBuf) crc = CRC32_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  for (const byte of data) crc = CRC32_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

export type FeishuOutboundMediaKind = 'image' | 'media' | 'audio' | 'file';

@Injectable()
export class FeishuMediaOutboundPolicy {
  private static readonly mediaProbe = new MediaProbeService();
  private static cachedDefaultCoverPng: Buffer | null = null;

  static detectMagicMime(buf: Buffer): { mime: string; ext: string } | null {
    if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return { mime: 'image/png', ext: '.png' };
    }
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      return { mime: 'image/jpeg', ext: '.jpg' };
    }
    if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'GIF8') {
      return { mime: 'image/gif', ext: '.gif' };
    }
    if (
      buf.length >= 12 &&
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
      return { mime: 'image/webp', ext: '.webp' };
    }
    return null;
  }

  static extFromMime(mime: string): string {
    const map: Record<string, string> = {
      'image/png': '.png',
      'image/jpeg': '.jpg',
      'image/gif': '.gif',
      'image/webp': '.webp',
      'application/pdf': '.pdf',
      'text/plain': '.txt',
      'application/json': '.json',
      'video/mp4': '.mp4',
    };
    return map[mime.toLowerCase()] ?? '';
  }

  static extractDispositionFilename(header: string | null): string | undefined {
    if (!header) return undefined;
    const utf8Match = /filename\*=UTF-8''([^;\s]+)/i.exec(header);
    if (utf8Match?.[1]) {
      try {
        return decodeURIComponent(utf8Match[1]).trim() || undefined;
      } catch {
        // fall through
      }
    }
    const plainMatch = /filename="?([^";\r\n]+)"?/i.exec(header);
    return plainMatch?.[1]?.trim() || undefined;
  }

  static extractExtension(name: string): string {
    return name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '';
  }

  static classifyAttachment(name: string, mimeType: string): FeishuOutboundMediaKind {
    const mime = mimeType.toLowerCase().split(';')[0]?.trim() ?? '';
    const ext = FeishuMediaOutboundPolicy.extractExtension(name);
    if (mime.startsWith('image/') && !mime.includes('svg')) return 'image';
    if (ext === 'mp4' || mime === 'video/mp4') return 'media';
    if (ext === 'opus' || mime === 'audio/opus') return 'audio';
    return 'file';
  }

  static resolveUploadFileType(name: string, mimeType: string, forceStream = false): string {
    if (forceStream) return 'stream';
    const mime = mimeType.toLowerCase().split(';')[0]?.trim() ?? '';
    const ext = FeishuMediaOutboundPolicy.extractExtension(name);
    if (ext === 'pdf' || mime === 'application/pdf') return 'pdf';
    if (ext === 'doc' || ext === 'docx') return 'doc';
    if (ext === 'xls' || ext === 'xlsx') return 'xls';
    if (ext === 'ppt' || ext === 'pptx') return 'ppt';
    if (ext === 'mp4' || mime === 'video/mp4') return 'mp4';
    if (ext === 'opus' || mime === 'audio/opus') return 'opus';
    return 'stream';
  }

  static resolveDurationMs(attachment: OutboundAttachmentPayload): number | undefined {
    if (typeof attachment.durationMs === 'number' && Number.isFinite(attachment.durationMs) && attachment.durationMs > 0) {
      return Math.round(attachment.durationMs);
    }
    const probed = FeishuMediaOutboundPolicy.mediaProbe.probe(attachment.buffer, attachment.mimeType);
    if (typeof probed.durationMs === 'number' && Number.isFinite(probed.durationMs) && probed.durationMs > 0) {
      return Math.round(probed.durationMs);
    }
    return undefined;
  }

  static buildMessageContent(params: {
    kind: FeishuOutboundMediaKind;
    key: string;
    coverImageKey?: string | null;
  }): string {
    if (params.kind === 'image') {
      return JSON.stringify({ image_key: params.key });
    }
    if (params.kind === 'media') {
      return JSON.stringify({
        file_key: params.key,
        ...(params.coverImageKey ? { image_key: params.coverImageKey } : {}),
      });
    }
    return JSON.stringify({ file_key: params.key });
  }

  /**
   * Pure-Node 320x180 (16:9) video poster PNG fallback used when host `ffmpeg` is unavailable.
   * Ensures Feishu `msg_type: 'media'` always receives a valid required `image_key`.
   */
  static getDefaultVideoCoverPng(): Buffer {
    if (FeishuMediaOutboundPolicy.cachedDefaultCoverPng) {
      return FeishuMediaOutboundPolicy.cachedDefaultCoverPng;
    }
    const width = 320;
    const height = 180;
    const cx = width / 2;
    const cy = height / 2;
    const stride = 1 + width * 3;
    const raw = Buffer.alloc(stride * height);
    for (let y = 0; y < height; y += 1) {
      const rowOffset = y * stride;
      raw[rowOffset] = 0; // filter: None
      for (let x = 0; x < width; x += 1) {
        const dx = x - cx;
        const dy = y - cy;
        const inCircle = dx * dx + dy * dy <= 34 * 34;
        // Centered right-pointing play triangle inside the circular badge
        const inTriangle = dx >= -10 && dx <= 16 && Math.abs(dy) <= ((16 - dx) * 14) / 26;
        const px = rowOffset + 1 + x * 3;
        if (inTriangle) {
          raw[px] = 248;
          raw[px + 1] = 250;
          raw[px + 2] = 252;
        } else if (inCircle) {
          raw[px] = 42;
          raw[px + 1] = 49;
          raw[px + 2] = 64;
        } else {
          raw[px] = 24;
          raw[px + 1] = 28;
          raw[px + 2] = 36;
        }
      }
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // color type: Truecolor RGB
    const png = Buffer.concat([
      PNG_SIG,
      pngChunk('IHDR', ihdr),
      pngChunk('IDAT', deflateSync(raw, { level: 9 })),
      pngChunk('IEND', Buffer.alloc(0)),
    ]);
    FeishuMediaOutboundPolicy.cachedDefaultCoverPng = png;
    return png;
  }

  /**
   * Best-effort first-frame JPEG extraction via host `ffmpeg` for Feishu native `media` video previews.
   * Returns `null` cleanly if `ffmpeg` is unavailable or the video bytes cannot be decoded.
   */
  static async extractVideoCoverJpeg(buffer: Buffer): Promise<Buffer | null> {
    if (!buffer.length) return null;
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bubai-feishu-cover-')).catch(() => null);
    if (!tmpDir) return null;
    const videoPath = path.join(tmpDir, 'input.mp4');
    const coverPath = path.join(tmpDir, 'cover.jpg');
    try {
      await fs.writeFile(videoPath, buffer);
      await execFileAsync(
        'ffmpeg',
        ['-y', '-loglevel', 'error', '-i', videoPath, '-frames:v', '1', '-q:v', '4', coverPath],
        { timeout: COVER_EXTRACT_TIMEOUT_MS },
      );
      const cover = await fs.readFile(coverPath);
      return cover.length > 0 ? cover : null;
    } catch {
      return null;
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
