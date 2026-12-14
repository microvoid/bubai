import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Injectable } from '@nestjs/common';
import { MediaProbeService } from '../../storage/media-probe.service.js';
import type { OutboundAttachmentPayload } from './im-bridge-adapter.interface.js';

const execFileAsync = promisify(execFile);
const COVER_EXTRACT_TIMEOUT_MS = 6_000;

export type FeishuOutboundMediaKind = 'image' | 'media' | 'audio' | 'file';

@Injectable()
export class FeishuMediaOutboundPolicy {
  private static readonly mediaProbe = new MediaProbeService();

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
    fileName?: string;
    durationMs?: number;
  }): string {
    if (params.kind === 'image') {
      return JSON.stringify({ image_key: params.key });
    }
    if (params.kind === 'media') {
      return JSON.stringify({
        file_key: params.key,
        ...(params.coverImageKey ? { image_key: params.coverImageKey } : {}),
        ...(params.fileName ? { file_name: params.fileName } : {}),
        ...(params.durationMs && params.durationMs > 0 ? { duration: Math.round(params.durationMs) } : {}),
      });
    }
    return JSON.stringify({ file_key: params.key });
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
