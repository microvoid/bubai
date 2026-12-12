import { randomUUID } from 'node:crypto';
import zlib from 'node:zlib';
import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  GatewayTimeoutException,
  HttpException,
  Injectable,
  NotFoundException,
  PayloadTooLargeException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { THREAD_EXPORT_CAPABILITY } from '@bubx/bot-adapters/runtimes/cli/schema';
import { WebSocket } from 'ws';
import type {
  BotGatewayWsData,
  GatewaySocket,
} from '../../../realtime/interfaces/gateway-socket.interface.js';

export interface ThreadExportCapableSocketState {
  ws: GatewaySocket<BotGatewayWsData>;
  connectionId: string;
  externalId?: string | null;
  capabilities: string[];
  online: boolean;
}

export interface ThreadExportRequestParams {
  agentId: string;
  externalId?: string | null;
  cliId?: string | null;
  sessionId?: string | null;
  channelId?: string | null;
  threadId?: string | null;
  messageId: string;
  timeoutMs?: number;
}

export interface ThreadExportResult {
  rawJson: string;
  filename: string;
  cliId: string;
  sessionId: string;
  format: string;
  byteLength: number;
}

interface PendingThreadExport {
  agentId: string;
  connectionId: string;
  fallbackCliId: string;
  fallbackSessionId: string;
  total: number | null;
  chunks: Map<number, string>;
  totalBase64Chars: number;
  timer: ReturnType<typeof setTimeout>;
  resolve: (result: ThreadExportResult) => void;
  reject: (err: Error) => void;
}

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

@Injectable()
export class BotGatewayThreadExportTracker {
  static readonly MAX_CHUNKS = 64;
  static readonly MAX_CHUNK_BASE64_BYTES = 512 * 1024;
  static readonly MAX_COMPRESSED_BYTES = 16 * 1024 * 1024;
  static readonly MAX_DECOMPRESSED_BYTES = 50 * 1024 * 1024;
  static readonly DEFAULT_TIMEOUT_MS = 20_000;

  private readonly pending = new Map<string, PendingThreadExport>();

  handleChunk(connectionId: string, payload: Record<string, unknown>): void {
    const requestId = typeof payload.requestId === 'string' ? payload.requestId.trim() : '';
    if (!requestId) return;
    const entry = this.pending.get(requestId);
    if (!entry || entry.connectionId !== connectionId) return;

    const agentId = typeof payload.agentId === 'string' ? payload.agentId.trim() : '';
    if (agentId !== entry.agentId) return;

    if (payload.encoding !== 'gzip-base64') {
      this.failPending(requestId, this.failed('Unsupported thread export chunk encoding'));
      return;
    }

    const { total, seq } = payload;
    if (
      typeof total !== 'number' ||
      !Number.isInteger(total) ||
      total < 1 ||
      total > BotGatewayThreadExportTracker.MAX_CHUNKS ||
      typeof seq !== 'number' ||
      !Number.isInteger(seq) ||
      seq < 0 ||
      seq >= total
    ) {
      this.failPending(requestId, this.failed('Invalid chunk index or total count in thread export'));
      return;
    }

    if (entry.total !== null && entry.total !== total) {
      this.failPending(requestId, this.failed('Inconsistent total chunk count in thread export'));
      return;
    }

    const data = typeof payload.data === 'string' ? payload.data : '';
    if (!data) {
      this.failPending(requestId, this.failed('Empty chunk data in thread export'));
      return;
    }
    if (Buffer.byteLength(data, 'utf8') > BotGatewayThreadExportTracker.MAX_CHUNK_BASE64_BYTES) {
      this.failPending(requestId, this.tooLarge('Thread export chunk exceeds 512KB base64 limit'));
      return;
    }

    const prevLen = entry.chunks.get(seq)?.length ?? 0;
    const nextBase64Chars = entry.totalBase64Chars - prevLen + data.length;
    if (Math.floor((nextBase64Chars * 3) / 4) > BotGatewayThreadExportTracker.MAX_COMPRESSED_BYTES) {
      this.failPending(requestId, this.tooLarge('Compressed thread export exceeds 16MB limit'));
      return;
    }

    entry.total = total;
    entry.chunks.set(seq, data);
    entry.totalBase64Chars = nextBase64Chars;
  }

  handleAck(connectionId: string, payload: Record<string, unknown>): void {
    const requestId = typeof payload.requestId === 'string' ? payload.requestId.trim() : '';
    if (!requestId) return;
    const entry = this.pending.get(requestId);
    if (!entry || entry.connectionId !== connectionId) return;

    const agentId = typeof payload.agentId === 'string' ? payload.agentId.trim() : '';
    if (agentId !== entry.agentId) return;

    this.pending.delete(requestId);
    clearTimeout(entry.timer);

    if (payload.ok !== true) {
      const code = typeof payload.code === 'string' && payload.code.trim()
        ? payload.code.trim()
        : 'THREAD_EXPORT_FAILED';
      const message = typeof payload.error === 'string' && payload.error.trim()
        ? payload.error.trim()
        : 'Local agent failed to export raw thread';
      entry.reject(this.mapErrorCode(code, message));
      return;
    }

    const expectedTotal = this.resolveExpectedTotal(entry.total, payload.totalChunks);
    if (expectedTotal === null) {
      entry.reject(this.failed('Invalid or mismatched totalChunks in thread export ACK'));
      return;
    }
    if (entry.chunks.size !== expectedTotal) {
      entry.reject(this.failed('Incomplete thread export chunks received'));
      return;
    }

    const parts: string[] = [];
    for (let seq = 0; seq < expectedTotal; seq += 1) {
      const part = entry.chunks.get(seq);
      if (part === undefined) {
        entry.reject(this.failed(`Missing thread export chunk ${seq}`));
        return;
      }
      parts.push(part);
    }

    const combinedBase64 = parts.join('');
    if (!BASE64_RE.test(combinedBase64)) {
      entry.reject(this.failed('Invalid base64 payload in thread export'));
      return;
    }

    const compressed = Buffer.from(combinedBase64, 'base64');
    if (compressed.byteLength > BotGatewayThreadExportTracker.MAX_COMPRESSED_BYTES) {
      entry.reject(this.tooLarge('Compressed thread export exceeds 16MB limit'));
      return;
    }

    let decompressed: Buffer;
    try {
      decompressed = zlib.gunzipSync(compressed, {
        maxOutputLength: BotGatewayThreadExportTracker.MAX_DECOMPRESSED_BYTES,
      });
    } catch (err) {
      const errCode = (err as NodeJS.ErrnoException)?.code;
      entry.reject(
        errCode === 'ERR_BUFFER_TOO_LARGE'
          ? this.tooLarge('Decompressed thread export exceeds 50MB limit')
          : this.failed('Failed to decompress thread export payload'),
      );
      return;
    }

    if (decompressed.byteLength > BotGatewayThreadExportTracker.MAX_DECOMPRESSED_BYTES) {
      entry.reject(this.tooLarge('Decompressed thread export exceeds 50MB limit'));
      return;
    }

    const rawJson = decompressed.toString('utf8');
    try {
      JSON.parse(rawJson);
    } catch {
      entry.reject(this.failed('Thread export payload is not valid JSON'));
      return;
    }

    const cliId = this.sanitizeHeaderValue(payload.cliId) || entry.fallbackCliId || 'agent';
    const sessionId = this.sanitizeHeaderValue(payload.sessionId) || entry.fallbackSessionId;
    const format = this.sanitizeHeaderValue(payload.format) || 'raw-thread-json';
    const filename =
      this.sanitizeFilename(payload.filename) ||
      `${this.sanitizeFilename(cliId) || 'agent'}-thread-${this.sanitizeFilename(sessionId) || 'export'}.json`;

    entry.resolve({ rawJson, filename, cliId, sessionId, format, byteLength: decompressed.byteLength });
  }

  rejectConnection(connectionId: string): void {
    for (const [requestId, entry] of this.pending) {
      if (entry.connectionId === connectionId) {
        this.pending.delete(requestId);
        clearTimeout(entry.timer);
        entry.reject(
          new ConflictException({
            code: 'BOT_OFFLINE',
            message: 'Agent disconnected before completing thread export',
          }),
        );
      }
    }
  }

  async dispatchExport(
    state: ThreadExportCapableSocketState | undefined,
    params: ThreadExportRequestParams,
  ): Promise<ThreadExportResult> {
    if (!state || !state.online || state.ws.readyState !== WebSocket.OPEN) {
      throw new ConflictException({
        code: 'BOT_OFFLINE',
        message: 'Agent is offline (not connected to /ws/bot)',
      });
    }
    if (!state.capabilities.includes(THREAD_EXPORT_CAPABILITY)) {
      throw new BadRequestException({
        code: 'CLI_UPGRADE_REQUIRED',
        message: 'Connected local agent does not support raw thread export; please upgrade bub CLI',
      });
    }

    const requestId = randomUUID();
    const timeoutMs = params.timeoutMs ?? BotGatewayThreadExportTracker.DEFAULT_TIMEOUT_MS;

    return await new Promise<ThreadExportResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(requestId)) {
          reject(
            new GatewayTimeoutException({
              code: 'THREAD_EXPORT_TIMEOUT',
              message: 'Timed out waiting for local agent thread export',
            }),
          );
        }
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(requestId, {
        agentId: params.agentId,
        connectionId: state.connectionId,
        fallbackCliId: this.sanitizeHeaderValue(params.cliId),
        fallbackSessionId: this.sanitizeHeaderValue(params.sessionId),
        total: null,
        chunks: new Map<number, string>(),
        totalBase64Chars: 0,
        timer,
        resolve,
        reject,
      });

      try {
        state.ws.send(
          JSON.stringify({
            type: 'bot.thread.export',
            payload: {
              requestId,
              agentId: params.agentId,
              externalId: params.externalId ?? state.externalId ?? params.agentId,
              ...(params.cliId ? { cliId: params.cliId } : {}),
              ...(params.sessionId ? { sessionId: params.sessionId } : {}),
              ...(params.channelId ? { channelId: params.channelId } : {}),
              ...(params.threadId ? { threadId: params.threadId } : {}),
              messageId: params.messageId,
            },
          }),
        );
      } catch (err) {
        this.pending.delete(requestId);
        clearTimeout(timer);
        reject(
          new ConflictException({
            code: 'BOT_OFFLINE',
            message: err instanceof Error ? err.message : 'Failed to send thread export request to agent',
          }),
        );
      }
    });
  }

  private resolveExpectedTotal(chunkTotal: number | null, ackTotal: unknown): number | null {
    if (ackTotal === undefined) {
      return chunkTotal !== null && chunkTotal >= 1 ? chunkTotal : null;
    }
    if (
      typeof ackTotal !== 'number' ||
      !Number.isInteger(ackTotal) ||
      ackTotal < 1 ||
      ackTotal > BotGatewayThreadExportTracker.MAX_CHUNKS
    ) {
      return null;
    }
    if (chunkTotal !== null && chunkTotal !== ackTotal) {
      return null;
    }
    return ackTotal;
  }

  private failPending(requestId: string, err: Error): void {
    const entry = this.pending.get(requestId);
    if (!entry) return;
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    entry.reject(err);
  }

  private failed(message: string): BadGatewayException {
    return new BadGatewayException({ code: 'THREAD_EXPORT_FAILED', message });
  }

  private tooLarge(message: string): PayloadTooLargeException {
    return new PayloadTooLargeException({ code: 'PAYLOAD_TOO_LARGE', message });
  }

  private mapErrorCode(code: string, message: string): HttpException {
    switch (code) {
      case 'SESSION_NOT_FOUND':
        return new NotFoundException({ code, message });
      case 'UNSUPPORTED_RUNTIME':
        return new UnprocessableEntityException({ code, message });
      case 'PAYLOAD_TOO_LARGE':
        return new PayloadTooLargeException({ code, message });
      case 'BOT_OFFLINE':
        return new ConflictException({ code, message });
      case 'CLI_UPGRADE_REQUIRED':
      case 'INVALID_SESSION_ID':
        return new BadRequestException({ code, message });
      case 'THREAD_EXPORT_TIMEOUT':
        return new GatewayTimeoutException({ code, message });
      default:
        return new BadGatewayException({ code, message });
    }
  }

  private sanitizeHeaderValue(raw: unknown): string {
    if (typeof raw !== 'string') return '';
    let cleaned = '';
    for (let i = 0; i < raw.length; i += 1) {
      const code = raw.charCodeAt(i);
      if (code >= 0x20 && code !== 0x7f) {
        cleaned += raw[i]!;
      }
    }
    return cleaned.trim().slice(0, 200);
  }

  private sanitizeFilename(raw: unknown): string {
    const cleaned = this.sanitizeHeaderValue(raw).replace(/[^A-Za-z0-9._-]/g, '_');
    return cleaned.replace(/^\.+/, '').slice(0, 160);
  }
}
