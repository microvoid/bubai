import type { Readable } from 'node:stream';
import { Injectable } from '@nestjs/common';
import type { Response } from 'express';

const ESCAPE_BRIDGE_SNIPPET =
  "<script>(function(){addEventListener('keydown',function(e){if(e.key==='Escape'&&!e.defaultPrevented&&parent&&parent!==window){parent.postMessage({type:'bubai:preview-escape'},'*');}});})();</script>";

@Injectable()
export class StaticEmbedEscapePolicy {
  static readonly SCRIPT_BUFFER = Buffer.from(ESCAPE_BRIDGE_SNIPPET, 'utf8');

  static isEmbedRequested(raw: unknown): boolean {
    if (typeof raw === 'boolean') return raw;
    if (typeof raw !== 'string') return false;
    const trimmed = raw.trim().toLowerCase();
    return trimmed === '1' || trimmed === 'true';
  }

  static shouldInject(params: {
    embed: boolean;
    method: string;
    status: number;
    contentType?: string | null;
    hasRange?: boolean;
  }): boolean {
    if (!params.embed) return false;
    if (params.method !== 'GET') return false;
    if (params.status !== 200) return false;
    if (params.hasRange) return false;
    const baseMime = (params.contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    return baseMime === 'text/html';
  }

  static adjustContentLength(rawLength: number | string | undefined): string | undefined {
    if (rawLength === undefined || rawLength === null) return undefined;
    const num = typeof rawLength === 'number' ? rawLength : Number(rawLength);
    if (!Number.isFinite(num) || num < 0) return undefined;
    return String(num + StaticEmbedEscapePolicy.SCRIPT_BUFFER.byteLength);
  }

  static adjustEtag(rawEtag: string | undefined): string | undefined {
    if (!rawEtag) return undefined;
    const trimmed = rawEtag.trim();
    if (!trimmed) return undefined;
    if (trimmed.endsWith('"')) {
      return `${trimmed.slice(0, -1)}-embed"`;
    }
    return `${trimmed}-embed`;
  }

  static normalizeIfNoneMatchForEmbed(
    rawHeader: string | undefined,
    embed: boolean,
  ): string | undefined {
    if (!rawHeader) return undefined;
    if (!embed) return rawHeader;
    // Only forward If-None-Match to origin when client cached the -embed variant.
    const trimmed = rawHeader.trim();
    if (trimmed.endsWith('-embed"')) {
      return `${trimmed.slice(0, -'-embed"'.length)}"`;
    }
    return undefined;
  }

  static pipeStreamWithOptionalInject(
    stream: Readable,
    res: Response,
    injectEmbed: boolean,
  ): void {
    res.on('close', () => {
      if (!res.writableEnded) stream.destroy();
    });
    if (!injectEmbed) {
      stream.pipe(res);
      return;
    }
    stream.on('end', () => {
      if (!res.writableEnded) {
        res.write(StaticEmbedEscapePolicy.SCRIPT_BUFFER);
        res.end();
      }
    });
    stream.on('error', () => {
      if (!res.writableEnded) res.destroy();
    });
    stream.pipe(res, { end: false });
  }
}
