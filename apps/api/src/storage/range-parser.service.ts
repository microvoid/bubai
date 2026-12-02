import { Injectable } from '@nestjs/common';

export type ParsedRangeResult =
  | { kind: 'full'; headers: Record<string, string> }
  | { kind: 'partial'; start: number; end: number; headers: Record<string, string> }
  | { kind: 'unsatisfiable'; headers: Record<string, string> };

@Injectable()
export class RangeParserService {
  resolve(size: number, mimeType: string, range?: string): ParsedRangeResult {
    const headers: Record<string, string> = {
      'Content-Type': mimeType || 'application/octet-stream',
      'Cache-Control': 'public, max-age=31536000, immutable',
      'Accept-Ranges': 'bytes',
    };

    const match = range?.trim().match(/^bytes=(\d*)-(\d*)$/i);
    if (match && (match[1] || match[2])) {
      const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
      const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
      if (start > end || start >= size) {
        return {
          kind: 'unsatisfiable',
          headers: {
            ...headers,
            'Content-Range': `bytes */${size}`,
            'Cache-Control': 'no-store',
          },
        };
      }
      return {
        kind: 'partial',
        start,
        end,
        headers: {
          ...headers,
          'Content-Range': `bytes ${start}-${end}/${size}`,
          'Content-Length': String(end - start + 1),
        },
      };
    }

    return {
      kind: 'full',
      headers: {
        ...headers,
        'Content-Length': String(size),
      },
    };
  }
}
