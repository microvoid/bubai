import { createHash, timingSafeEqual } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { UploadPathService } from './upload-path.service.js';

export const DEFAULT_CDN_SIGN_TTL_SEC = 1800;
const MAX_TIME_BUCKET_SEC = 300;
const CLOCK_SKEW_TOLERANCE_SEC = 300;

export interface SignCdnUrlParams {
  baseUrl: string;
  objectKey: string;
  signKey: string;
  ttlSec?: number;
  nowMs?: number;
}

export interface VerifyCdnSignatureParams {
  pathname: string;
  sign: string | null | undefined;
  t: string | null | undefined;
  signKey: string;
  ttlSec?: number;
  nowMs?: number;
}

/**
 * Signs and verifies Tencent Cloud CDN Type D (hex timestamp) URLs:
 *   `<baseUrl>/<encodedObjectKey>?sign=<md5>&t=<hexUnixSec>`
 *   `sign = md5(signKey + pathname + t)`
 *
 * Compatible with both Tencent Cloud CDN Type D (hex, TTL = ttlSec)
 * and the companion Cloudflare R2 edge Worker.
 */
@Injectable()
export class CdnUrlSignerService {
  encodeObjectKeyPath(objectKey: string): string {
    const encoded = UploadPathService.encodeObjectKeyPath(objectKey);
    return encoded ? `/${encoded}` : '/';
  }

  signUrl(params: SignCdnUrlParams): string {
    const baseUrl = params.baseUrl.trim().replace(/\/+$/, '');
    const ttlSec = Math.max(60, Math.floor(params.ttlSec ?? DEFAULT_CDN_SIGN_TTL_SEC));
    const bucketSec = Math.min(MAX_TIME_BUCKET_SEC, Math.max(1, Math.floor(ttlSec / 6)));
    const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
    const alignedSec = Math.floor(nowSec / bucketSec) * bucketSec;
    const t = alignedSec.toString(16);
    const pathname = this.encodeObjectKeyPath(params.objectKey);
    const sign = createHash('md5').update(`${params.signKey}${pathname}${t}`).digest('hex');
    return `${baseUrl}${pathname}?sign=${sign}&t=${t}`;
  }

  verifySignature(params: VerifyCdnSignatureParams): boolean {
    const { pathname, sign, t, signKey } = params;
    if (!sign || !t || !signKey) return false;
    if (!/^[0-9a-f]{32}$/i.test(sign) || !/^[0-9a-f]+$/i.test(t)) return false;

    const issuedSec = Number.parseInt(t, 16);
    if (!Number.isFinite(issuedSec)) return false;

    const ttlSec = Math.max(60, Math.floor(params.ttlSec ?? DEFAULT_CDN_SIGN_TTL_SEC));
    const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
    if (nowSec > issuedSec + ttlSec || nowSec < issuedSec - CLOCK_SKEW_TOLERANCE_SEC) {
      return false;
    }

    const expected = createHash('md5').update(`${signKey}${pathname}${t}`).digest('hex');
    const a = Buffer.from(sign.toLowerCase(), 'utf8');
    const b = Buffer.from(expected, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  }
}
