import { Injectable } from '@nestjs/common';

@Injectable()
export class WorkshopPrismaPolicy {
  static isUniqueConstraintError(err: unknown): boolean {
    const e = err as { code?: unknown; cause?: { code?: unknown; originalCode?: unknown } } | null;
    return (
      e?.code === 'P2002' ||
      e?.code === '23505' ||
      e?.cause?.code === '23505' ||
      e?.cause?.originalCode === '23505'
    );
  }
}

export const isUniqueConstraintError = WorkshopPrismaPolicy.isUniqueConstraintError;
