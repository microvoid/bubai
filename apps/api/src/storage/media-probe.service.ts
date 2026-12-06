import { Injectable } from '@nestjs/common';

export interface MediaDimensions {
  width?: number;
  height?: number;
  durationMs?: number;
}

@Injectable()
export class MediaProbeService {
  /**
   * Probes image/video intrinsic dimensions (and video duration) from raw bytes
   * without native binaries. Returns `{}` for unsupported or malformed inputs.
   */
  probe(bytes: Buffer, mimeType: string): MediaDimensions {
    if (!bytes || bytes.length < 12) return {};
    const mime = mimeType.toLowerCase().split(';')[0]?.trim() ?? '';

    try {
      if (mime === 'image/png' || this.isPng(bytes)) {
        return this.probePng(bytes);
      }
      if (mime === 'image/gif' || this.isGif(bytes)) {
        return this.probeGif(bytes);
      }
      if (mime === 'image/webp' || this.isWebp(bytes)) {
        return this.probeWebp(bytes);
      }
      if (mime === 'image/jpeg' || mime === 'image/jpg' || this.isJpeg(bytes)) {
        return this.probeJpeg(bytes);
      }
      if (mime === 'image/bmp' || this.isBmp(bytes)) {
        return this.probeBmp(bytes);
      }
      if (mime === 'image/svg+xml') {
        return this.probeSvg(bytes);
      }
      if (
        mime === 'video/mp4' ||
        mime === 'video/quicktime' ||
        mime === 'video/x-m4v' ||
        this.isIsoBmff(bytes)
      ) {
        return this.probeIsoBmff(bytes);
      }
    } catch {
      return {};
    }
    return {};
  }

  private isPng(b: Buffer): boolean {
    return (
      b.length >= 24 &&
      b[0] === 0x89 &&
      b[1] === 0x50 &&
      b[2] === 0x4e &&
      b[3] === 0x47 &&
      b[4] === 0x0d &&
      b[5] === 0x0a &&
      b[6] === 0x1a &&
      b[7] === 0x0a
    );
  }

  private probePng(b: Buffer): MediaDimensions {
    if (!this.isPng(b)) return {};
    const width = b.readUInt32BE(16);
    const height = b.readUInt32BE(20);
    return this.validSize(width, height);
  }

  private isGif(b: Buffer): boolean {
    if (b.length < 10) return false;
    const sig = b.toString('ascii', 0, 6);
    return sig === 'GIF87a' || sig === 'GIF89a';
  }

  private probeGif(b: Buffer): MediaDimensions {
    if (!this.isGif(b)) return {};
    const width = b.readUInt16LE(6);
    const height = b.readUInt16LE(8);
    return this.validSize(width, height);
  }

  private isBmp(b: Buffer): boolean {
    return b.length >= 26 && b[0] === 0x42 && b[1] === 0x4d;
  }

  private probeBmp(b: Buffer): MediaDimensions {
    if (!this.isBmp(b)) return {};
    const width = Math.abs(b.readInt32LE(18));
    const height = Math.abs(b.readInt32LE(22));
    return this.validSize(width, height);
  }

  private isWebp(b: Buffer): boolean {
    return (
      b.length >= 16 &&
      b.toString('ascii', 0, 4) === 'RIFF' &&
      b.toString('ascii', 8, 12) === 'WEBP'
    );
  }

  private probeWebp(b: Buffer): MediaDimensions {
    if (!this.isWebp(b)) return {};
    const chunk = b.toString('ascii', 12, 16);
    if (chunk === 'VP8X' && b.length >= 30) {
      const width = 1 + (b[24]! | (b[25]! << 8) | (b[26]! << 16));
      const height = 1 + (b[27]! | (b[28]! << 8) | (b[29]! << 16));
      return this.validSize(width, height);
    }
    if (chunk === 'VP8 ' && b.length >= 30) {
      // Lossy VP8 bitstream frame header starts at offset 20; sync code 0x9d 0x01 0x2a at 23..25
      if (b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) {
        const width = b.readUInt16LE(26) & 0x3fff;
        const height = b.readUInt16LE(28) & 0x3fff;
        return this.validSize(width, height);
      }
    }
    if (chunk === 'VP8L' && b.length >= 25 && b[20] === 0x2f) {
      const bits = b.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return this.validSize(width, height);
    }
    return {};
  }

  private isJpeg(b: Buffer): boolean {
    return b.length >= 4 && b[0] === 0xff && b[1] === 0xd8;
  }

  private probeJpeg(b: Buffer): MediaDimensions {
    if (!this.isJpeg(b)) return {};
    let offset = 2;
    let orientation = 1;
    let width = 0;
    let height = 0;

    while (offset + 4 <= b.length) {
      if (b[offset] !== 0xff) break;
      while (offset < b.length && b[offset] === 0xff) offset++;
      if (offset >= b.length) break;
      const marker = b[offset++]!;
      if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
      if (offset + 2 > b.length) break;
      const segLen = b.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > b.length) break;

      // APP1 EXIF orientation
      if (marker === 0xe1 && segLen >= 16) {
        const exifOrientation = this.readExifOrientation(b, offset + 2, segLen - 2);
        if (exifOrientation) orientation = exifOrientation;
      }

      // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segLen >= 7) {
        height = b.readUInt16BE(offset + 3);
        width = b.readUInt16BE(offset + 5);
        break;
      }
      offset += segLen;
    }

    if (orientation >= 5 && orientation <= 8) {
      return this.validSize(height, width);
    }
    return this.validSize(width, height);
  }

  private readExifOrientation(b: Buffer, start: number, len: number): number | null {
    if (len < 14 || b.toString('ascii', start, start + 6) !== 'Exif\0\0') return null;
    const tiff = start + 6;
    const end = start + len;
    if (tiff + 8 > end) return null;
    const endian = b.toString('ascii', tiff, tiff + 2);
    const le = endian === 'II';
    if (!le && endian !== 'MM') return null;
    const readU16 = (p: number) => (le ? b.readUInt16LE(p) : b.readUInt16BE(p));
    const readU32 = (p: number) => (le ? b.readUInt32LE(p) : b.readUInt32BE(p));
    if (readU16(tiff + 2) !== 0x2a) return null;
    const ifd0 = tiff + readU32(tiff + 4);
    if (ifd0 + 2 > end) return null;
    const count = readU16(ifd0);
    for (let i = 0; i < count; i++) {
      const entry = ifd0 + 2 + i * 12;
      if (entry + 12 > end) break;
      if (readU16(entry) === 0x0112) {
        return readU16(entry + 8);
      }
    }
    return null;
  }

  private probeSvg(b: Buffer): MediaDimensions {
    const head = b.toString('utf8', 0, Math.min(b.length, 4096));
    const svgMatch = head.match(/<svg\b[^>]*>/i);
    if (!svgMatch) return {};
    const tag = svgMatch[0];
    const wMatch = tag.match(/\bwidth\s*=\s*["']\s*([0-9.]+)(?:px)?\s*["']/i);
    const hMatch = tag.match(/\bheight\s*=\s*["']\s*([0-9.]+)(?:px)?\s*["']/i);
    if (wMatch && hMatch) {
      return this.validSize(Math.round(Number(wMatch[1])), Math.round(Number(hMatch[1])));
    }
    const vbMatch = tag.match(
      /\bviewBox\s*=\s*["']\s*[0-9.-]+[\s,]+[0-9.-]+[\s,]+([0-9.]+)[\s,]+([0-9.]+)\s*["']/i,
    );
    if (vbMatch) {
      return this.validSize(Math.round(Number(vbMatch[1])), Math.round(Number(vbMatch[2])));
    }
    return {};
  }

  private isIsoBmff(b: Buffer): boolean {
    return b.length >= 12 && b.toString('ascii', 4, 8) === 'ftyp';
  }

  private probeIsoBmff(b: Buffer): MediaDimensions {
    const moov = this.findBox(b, 0, b.length, 'moov');
    if (!moov) return {};

    let durationMs: number | undefined;
    const mvhd = this.findBox(b, moov.dataStart, moov.end, 'mvhd');
    if (mvhd && mvhd.dataStart + 20 <= mvhd.end) {
      const version = b[mvhd.dataStart];
      if (version === 0 && mvhd.dataStart + 20 <= mvhd.end) {
        const timescale = b.readUInt32BE(mvhd.dataStart + 12);
        const duration = b.readUInt32BE(mvhd.dataStart + 16);
        if (timescale > 0 && duration > 0) {
          durationMs = Math.round((duration / timescale) * 1000);
        }
      } else if (version === 1 && mvhd.dataStart + 32 <= mvhd.end) {
        const timescale = b.readUInt32BE(mvhd.dataStart + 20);
        const duration = Number(b.readBigUInt64BE(mvhd.dataStart + 24));
        if (timescale > 0 && duration > 0) {
          durationMs = Math.round((duration / timescale) * 1000);
        }
      }
    }

    let width: number | undefined;
    let height: number | undefined;
    let cursor = moov.dataStart;
    while (cursor + 8 <= moov.end) {
      const box = this.readBoxHeader(b, cursor, moov.end);
      if (!box) break;
      if (box.type === 'trak') {
        const tkhd = this.findBox(b, box.dataStart, box.end, 'tkhd');
        if (tkhd) {
          const dim = this.readTkhdDimensions(b, tkhd.dataStart, tkhd.end);
          if (dim.width && dim.height) {
            width = dim.width;
            height = dim.height;
            break;
          }
        }
      }
      cursor = box.end;
    }

    return {
      ...(width && height ? { width, height } : {}),
      ...(durationMs && durationMs > 0 ? { durationMs } : {}),
    };
  }

  private readTkhdDimensions(b: Buffer, start: number, end: number): MediaDimensions {
    if (start + 84 > end) return {};
    const version = b[start];
    // matrix starts at offset 40 (v0) or 52 (v1); width/height follow 36 bytes later
    const matrixOffset = version === 1 ? start + 52 : start + 40;
    const widthOffset = matrixOffset + 36;
    if (widthOffset + 8 > end) return {};

    const rawW = Math.round(b.readUInt32BE(widthOffset) / 65536);
    const rawH = Math.round(b.readUInt32BE(widthOffset + 4) / 65536);
    if (rawW <= 0 || rawH <= 0) return {};

    // Check 3x3 transformation matrix (a, b, u, c, d, v, ...) for 90°/270° rotation
    const a = b.readInt32BE(matrixOffset);
    const bVal = b.readInt32BE(matrixOffset + 4);
    const c = b.readInt32BE(matrixOffset + 12);
    const d = b.readInt32BE(matrixOffset + 16);
    const rotated = a === 0 && d === 0 && bVal !== 0 && c !== 0;

    return rotated ? this.validSize(rawH, rawW) : this.validSize(rawW, rawH);
  }

  private readBoxHeader(
    b: Buffer,
    offset: number,
    limit: number,
  ): { type: string; dataStart: number; end: number } | null {
    if (offset + 8 > limit) return null;
    const size32 = b.readUInt32BE(offset);
    const type = b.toString('ascii', offset + 4, offset + 8);
    if (size32 === 1) {
      if (offset + 16 > limit) return null;
      const size64 = Number(b.readBigUInt64BE(offset + 8));
      if (size64 < 16 || offset + size64 > limit) return null;
      return { type, dataStart: offset + 16, end: offset + size64 };
    }
    if (size32 === 0) {
      return { type, dataStart: offset + 8, end: limit };
    }
    if (size32 < 8 || offset + size32 > limit) return null;
    return { type, dataStart: offset + 8, end: offset + size32 };
  }

  private findBox(
    b: Buffer,
    start: number,
    limit: number,
    target: string,
  ): { type: string; dataStart: number; end: number } | null {
    let cursor = start;
    while (cursor + 8 <= limit) {
      const box = this.readBoxHeader(b, cursor, limit);
      if (!box) break;
      if (box.type === target) return box;
      cursor = box.end;
    }
    return null;
  }

  private validSize(width: number, height: number): MediaDimensions {
    if (
      Number.isFinite(width) &&
      Number.isFinite(height) &&
      width > 0 &&
      height > 0 &&
      width <= 100_000 &&
      height <= 100_000
    ) {
      return { width, height };
    }
    return {};
  }
}
