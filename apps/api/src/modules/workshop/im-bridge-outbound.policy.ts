import path from 'node:path';
import type { ChatPrismaClient } from '@bubai/db';
import { Injectable } from '@nestjs/common';
import type { UploadStorage } from '../../storage/upload-storage.interface.js';
import {
  MAX_FEISHU_OUTBOUND_FILE_BYTES,
  MAX_FEISHU_OUTBOUND_MEDIA_COUNT,
} from './feishu-media.service.js';
import type { ImBridgePlatform, OutboundAttachmentPayload } from './im-bridge-adapter.interface.js';

interface StoredMessageAttachment {
  name?: unknown;
  mimeType?: unknown;
  size?: unknown;
  durationMs?: unknown;
  url?: unknown;
}

@Injectable()
export class ImBridgeOutboundPolicy {
  static mergeOutboundBridgeMeta(
    existingAdapterMeta: unknown,
    bridgePatch: {
      provider: ImBridgePlatform;
      installationId: string;
      externalChatId: string;
      externalMessageId: string;
    },
  ): Record<string, unknown> {
    const existingMeta =
      existingAdapterMeta && typeof existingAdapterMeta === 'object'
        ? (existingAdapterMeta as Record<string, unknown>)
        : {};
    const existingBridge =
      existingMeta.bridge && typeof existingMeta.bridge === 'object'
        ? (existingMeta.bridge as Record<string, unknown>)
        : {};
    return {
      ...existingMeta,
      bridge: {
        ...existingBridge,
        provider: bridgePatch.provider,
        installationId: bridgePatch.installationId,
        externalChatId: bridgePatch.externalChatId,
        externalMessageId: bridgePatch.externalMessageId,
      },
    };
  }

  static async loadOutboundAttachments(params: {
    prisma: ChatPrismaClient;
    storage?: UploadStorage;
    rawAttachments: unknown;
  }): Promise<OutboundAttachmentPayload[]> {
    const { prisma, storage, rawAttachments } = params;
    if (!storage || !Array.isArray(rawAttachments) || rawAttachments.length === 0) return [];
    const results: OutboundAttachmentPayload[] = [];
    for (const item of rawAttachments.slice(0, MAX_FEISHU_OUTBOUND_MEDIA_COUNT)) {
      if (!item || typeof item !== 'object') continue;
      const att = item as StoredMessageAttachment;
      const url = typeof att.url === 'string' ? att.url.trim() : '';
      const match = /\/api\/uploads\/([^?#]+)$/.exec(url);
      if (!match?.[1]) continue;
      let decodedPath: string;
      try {
        decodedPath = decodeURIComponent(match[1]);
      } catch {
        continue;
      }
      if (
        decodedPath.includes('\0') ||
        decodedPath.includes('\\') ||
        decodedPath.split('/').some((seg) => seg === '..' || seg === '.')
      ) {
        continue;
      }
      const storedName = path.basename(decodedPath);
      if (!storedName || storedName === '.' || storedName === '..') continue;
      const meta = await prisma.upload?.findUnique?.({
        where: { storedName },
        select: { objectKey: true, mimeType: true, originalName: true, size: true },
      });
      const readRes = await storage.get(storedName, undefined, meta?.objectKey).catch(() => null);
      if (!readRes?.stream) continue;
      const chunks: Buffer[] = [];
      let total = 0;
      let oversized = false;
      for await (const chunk of readRes.stream) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > MAX_FEISHU_OUTBOUND_FILE_BYTES) {
          oversized = true;
          readRes.stream.destroy();
          break;
        }
        chunks.push(buf);
      }
      if (oversized || total === 0) continue;
      const durationMs =
        typeof att.durationMs === 'number' && Number.isFinite(att.durationMs) && att.durationMs > 0
          ? Math.round(att.durationMs)
          : undefined;
      results.push({
        name: (typeof att.name === 'string' && att.name.trim()) || meta?.originalName || storedName,
        mimeType:
          (typeof att.mimeType === 'string' && att.mimeType.trim()) ||
          meta?.mimeType ||
          'application/octet-stream',
        size: total,
        ...(durationMs ? { durationMs } : {}),
        buffer: Buffer.concat(chunks),
      });
    }
    return results;
  }
}
