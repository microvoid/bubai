import type { SignatureDenyReason } from './types.js';

export const DEFAULT_TTL_SEC = 1800;
export const CLOCK_SKEW_SEC = 300;

// RFC 1321 MD5 (UTF-8 string -> lowercase hex), zero-dependency & deterministic across CF Workers and Node.
export function md5Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const padLen = ((bytes.length + 8) >> 6) * 64 + 64;
  const buf = new Uint8Array(padLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(padLen - 8, bitLen >>> 0, true);
  view.setUint32(padLen - 4, Math.floor(bitLen / 0x100000000) >>> 0, true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  const s = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const K = new Uint32Array(64);
  for (let i = 0; i < 64; i++) {
    K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
  }

  const M = new Uint32Array(16);
  for (let offset = 0; offset < padLen; offset += 64) {
    for (let j = 0; j < 16; j++) {
      M[j] = view.getUint32(offset + j * 4, true);
    }
    let A = a0;
    let B = b0;
    let C = c0;
    let D = d0;
    for (let i = 0; i < 64; i++) {
      let F: number;
      let g: number;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) % 16;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) % 16;
      }
      const sum = (A + F + K[i]! + M[g]!) >>> 0;
      const rot = (sum << s[i]!) | (sum >>> (32 - s[i]!));
      A = D;
      D = C;
      C = B;
      B = (B + rot) >>> 0;
    }
    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }

  const out = new Uint8Array(16);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, a0, true);
  outView.setUint32(4, b0, true);
  outView.setUint32(8, c0, true);
  outView.setUint32(12, d0, true);
  return Array.from(out, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function constantTimeEqual(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function classifyTypeDSignature(
  url: URL,
  signKey: string | undefined,
  ttlSec: number,
  nowSec: number,
): { ok: boolean; reason: SignatureDenyReason } {
  if (!signKey) return { ok: false, reason: 'missing_key' };
  const sign = url.searchParams.get('sign');
  const t = url.searchParams.get('t');
  if (!sign || !t) return { ok: false, reason: 'missing_sign' };
  if (!/^[0-9a-f]{32}$/i.test(sign) || !/^[0-9a-f]+$/i.test(t)) {
    return { ok: false, reason: 'bad_format' };
  }

  const issuedSec = Number.parseInt(t, 16);
  if (!Number.isFinite(issuedSec)) return { ok: false, reason: 'bad_format' };
  if (nowSec > issuedSec + ttlSec || nowSec < issuedSec - CLOCK_SKEW_SEC) {
    return { ok: false, reason: 'expired' };
  }

  const expected = md5Hex(`${signKey}${url.pathname}${t}`);
  if (!constantTimeEqual(sign.toLowerCase(), expected)) {
    return { ok: false, reason: 'invalid_sign' };
  }
  return { ok: true, reason: '' };
}

export function verifyTypeDSignature(
  url: URL,
  signKey: string | undefined,
  ttlSec: number,
  nowSec: number,
): boolean {
  return classifyTypeDSignature(url, signKey, ttlSec, nowSec).ok;
}
