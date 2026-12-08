import { createHash, timingSafeEqual } from 'node:crypto';
import { Injectable } from '@nestjs/common';

@Injectable()
export class CryptoUtil {
  /**
   * Constant-time string comparison for secrets, verification tokens, and signatures.
   * Hashes both inputs to fixed-length 32-byte digests before `timingSafeEqual` so
   * mismatched lengths never leak timing information.
   */
  static safeTokenEquals(
    a: string | null | undefined,
    b: string | null | undefined,
  ): boolean {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0 || b.length === 0) {
      return false;
    }
    const digestA = createHash('sha256').update(a, 'utf8').digest();
    const digestB = createHash('sha256').update(b, 'utf8').digest();
    return timingSafeEqual(digestA, digestB) && a.length === b.length;
  }
}

export const safeTokenEquals = CryptoUtil.safeTokenEquals;
