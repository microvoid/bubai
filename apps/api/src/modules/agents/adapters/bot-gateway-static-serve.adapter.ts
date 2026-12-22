import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  STATIC_SERVE_CAPABILITY,
  type BotGatewayStaticServeDescriptor,
  type BotStaticAppliedMount,
  type BotStaticConfigAckPayload,
  type BotStaticEndPayload,
  type BotStaticHeadPayload,
  type BotStaticRejectedMount,
  type StaticServeSyncedConfig,
} from '@bubx/bot-adapters/runtimes/cli/schema';
import { WebSocket } from 'ws';
import type { BotGatewayWsData, GatewaySocket } from '../../../realtime/interfaces/gateway-socket.interface.js';
import {
  StaticServeStreamError,
  type StaticServeAuditEntry,
  type StaticServeSocketState,
  type StaticServeStreamCallbacks,
  type StaticServeStreamSession,
  type StaticServeSyncSnapshot,
} from './bot-gateway-static-serve.interface.js';

export {
  StaticServeStreamError,
  type StaticServeAuditEntry,
  type StaticServeSocketState,
  type StaticServeStreamCallbacks,
  type StaticServeStreamSession,
  type StaticServeSyncSnapshot,
};

interface PendingConfigSync {
  agentId: string;
  installationId: string;
  revision: number;
  enabled: boolean;
  connectionId: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: (ack: BotStaticConfigAckPayload) => void;
  reject: (err: Error) => void;
}

interface ActiveStaticStream {
  requestId: string;
  agentId: string;
  connectionId: string;
  ws: GatewaySocket<BotGatewayWsData>;
  headReceived: boolean;
  expectedSeq: number;
  totalBytes: number;
  maxBytes: number;
  timer: ReturnType<typeof setTimeout>;
  callbacks: StaticServeStreamCallbacks;
  resolve: (end: BotStaticEndPayload) => void;
  finished: boolean;
}

const MAX_CHUNK_BASE64_BYTES = 256 * 1024 + 64;
const MAX_AUDIT_LOGS_PER_INSTALLATION = 20;

@Injectable()
export class BotGatewayStaticServeTracker {
  static readonly FIRST_PACKET_TIMEOUT_MS = 10_000;
  static readonly IDLE_TIMEOUT_MS = 30_000;
  static readonly SYNC_TIMEOUT_MS = 8_000;

  private readonly pendingSyncs = new Map<string, PendingConfigSync>();
  private readonly activeStreams = new Map<string, ActiveStaticStream>();
  private readonly syncSnapshots = new Map<string, StaticServeSyncSnapshot>();
  private readonly agentHello = new Map<string, BotGatewayStaticServeDescriptor>();
  private readonly auditLogs = new Map<string, StaticServeAuditEntry[]>();

  setAgentHello(agentId: string, descriptor: BotGatewayStaticServeDescriptor | undefined): void {
    if (descriptor) this.agentHello.set(agentId, descriptor);
    else this.agentHello.delete(agentId);
  }

  getAgentHello(agentId: string): BotGatewayStaticServeDescriptor | null {
    return this.agentHello.get(agentId) ?? null;
  }

  getSyncState(installationId: string): StaticServeSyncSnapshot | null {
    return this.syncSnapshots.get(installationId) ?? null;
  }

  clearSyncState(installationId: string): void {
    this.syncSnapshots.delete(installationId);
  }

  recordAuditLog(entry: StaticServeAuditEntry): void {
    const existing = this.auditLogs.get(entry.installationId) ?? [];
    existing.unshift(entry);
    if (existing.length > MAX_AUDIT_LOGS_PER_INSTALLATION) existing.length = MAX_AUDIT_LOGS_PER_INSTALLATION;
    this.auditLogs.set(entry.installationId, existing);
  }

  getRecentAuditLogs(installationId: string): StaticServeAuditEntry[] {
    return [...(this.auditLogs.get(installationId) ?? [])];
  }

  handleIncomingFrame(connectionId: string, type: string, payload: Record<string, unknown>): void {
    if (type === 'bot.static.config.ack') this.handleConfigAck(connectionId, payload);
    else if (type === 'bot.static.head') this.handleStreamHead(connectionId, payload);
    else if (type === 'bot.static.chunk') this.handleStreamChunk(connectionId, payload);
    else if (type === 'bot.static.end') this.handleStreamEnd(connectionId, payload);
  }

  rejectConnection(connectionId: string): void {
    for (const [reqId, sync] of this.pendingSyncs) {
      if (sync.connectionId === connectionId) {
        this.pendingSyncs.delete(reqId);
        clearTimeout(sync.timer);
        sync.reject(new StaticServeStreamError(503, 'BOT_OFFLINE', 'Bot disconnected before config ACK'));
      }
    }
    for (const [reqId, stream] of this.activeStreams) {
      if (stream.connectionId === connectionId) {
        this.failStream(reqId, new StaticServeStreamError(503, 'BOT_OFFLINE', 'Bot disconnected during static transfer'));
      }
    }
  }

  async dispatchConfigSync(
    state: StaticServeSocketState | undefined,
    params: {
      agentId: string;
      installationId: string;
      revision: number;
      enabled: boolean;
      config: StaticServeSyncedConfig;
      timeoutMs?: number;
    },
  ): Promise<BotStaticConfigAckPayload> {
    if (!state || !state.online || state.ws.readyState !== WebSocket.OPEN) {
      throw new StaticServeStreamError(503, 'BOT_OFFLINE', 'Agent is offline');
    }
    if (!state.capabilities.includes(STATIC_SERVE_CAPABILITY)) {
      throw new StaticServeStreamError(400, 'CAPABILITY_UNSUPPORTED', 'Bot does not advertise static_serve capability');
    }
    const requestId = randomUUID();
    const timeoutMs = params.timeoutMs ?? BotGatewayStaticServeTracker.SYNC_TIMEOUT_MS;
    return await new Promise<BotStaticConfigAckPayload>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingSyncs.delete(requestId)) {
          reject(new StaticServeStreamError(504, 'SYNC_TIMEOUT', 'Timed out waiting for bot.static.config.ack'));
        }
      }, timeoutMs);
      timer.unref?.();
      this.pendingSyncs.set(requestId, {
        agentId: params.agentId, installationId: params.installationId, revision: params.revision,
        enabled: params.enabled, connectionId: state.connectionId, timer, resolve, reject,
      });
      try {
        state.ws.send(JSON.stringify({
          type: 'bot.static.config.sync',
          payload: {
            requestId, agentId: params.agentId, externalId: state.externalId ?? params.agentId,
            installationId: params.installationId, revision: params.revision, enabled: params.enabled, config: params.config,
          },
        }));
      } catch (err) {
        this.pendingSyncs.delete(requestId);
        clearTimeout(timer);
        reject(new StaticServeStreamError(503, 'BOT_OFFLINE', err instanceof Error ? err.message : 'WS send failed'));
      }
    });
  }

  startStream(
    state: StaticServeSocketState | undefined,
    params: {
      installationId: string;
      agentId: string;
      method: 'GET' | 'HEAD';
      mount: string;
      path: string;
      range?: string;
      ifNoneMatch?: string;
      maxBytes?: number;
      firstPacketTimeoutMs?: number;
      idleTimeoutMs?: number;
    },
    callbacks: StaticServeStreamCallbacks,
  ): StaticServeStreamSession {
    if (!state || !state.online || state.ws.readyState !== WebSocket.OPEN) {
      throw new StaticServeStreamError(503, 'BOT_OFFLINE', 'Target bot is currently offline');
    }
    if (!state.capabilities.includes(STATIC_SERVE_CAPABILITY)) {
      throw new StaticServeStreamError(501, 'STATIC_SERVE_UNSUPPORTED', 'Target bot does not support static_serve');
    }
    const requestId = randomUUID();
    const firstTimeoutMs = params.firstPacketTimeoutMs ?? BotGatewayStaticServeTracker.FIRST_PACKET_TIMEOUT_MS;
    const idleTimeoutMs = params.idleTimeoutMs ?? BotGatewayStaticServeTracker.IDLE_TIMEOUT_MS;
    let resolveDone!: (end: BotStaticEndPayload) => void;
    const done = new Promise<BotStaticEndPayload>((resolve) => { resolveDone = resolve; });

    const sendAbort = (reason: 'client_closed' | 'timeout' | 'limit_exceeded') => {
      if (state.ws.readyState === WebSocket.OPEN) {
        try {
          state.ws.send(JSON.stringify({ type: 'bot.static.abort', payload: { requestId, agentId: params.agentId, reason } }));
        } catch { /* ignore */ }
      }
    };
    const scheduleTimeout = (ms: number) => {
      const timer = setTimeout(() => {
        sendAbort('timeout');
        this.failStream(requestId, new StaticServeStreamError(504, 'STATIC_STREAM_TIMEOUT', 'Static serve stream timed out'));
      }, ms);
      timer.unref?.();
      return timer;
    };

    const stream: ActiveStaticStream = {
      requestId, agentId: params.agentId, connectionId: state.connectionId, ws: state.ws,
      headReceived: false, expectedSeq: 0, totalBytes: 0, maxBytes: params.maxBytes ?? 50 * 1024 * 1024,
      timer: scheduleTimeout(firstTimeoutMs), resolve: resolveDone, finished: false,
      callbacks: {
        ...callbacks,
        onHead: (head) => { clearTimeout(stream.timer); stream.timer = scheduleTimeout(idleTimeoutMs); callbacks.onHead(head); },
        onChunk: (chunk) => { clearTimeout(stream.timer); stream.timer = scheduleTimeout(idleTimeoutMs); callbacks.onChunk(chunk); },
      },
    };
    this.activeStreams.set(requestId, stream);
    try {
      state.ws.send(JSON.stringify({
        type: 'bot.static.request',
        payload: {
          requestId, installationId: params.installationId, agentId: params.agentId,
          externalId: state.externalId ?? params.agentId, method: params.method, mount: params.mount, path: params.path,
          ...(params.range ? { range: params.range } : {}),
          ...(params.ifNoneMatch ? { ifNoneMatch: params.ifNoneMatch } : {}),
        },
      }));
    } catch (err) {
      this.failStream(requestId, new StaticServeStreamError(503, 'BOT_OFFLINE', err instanceof Error ? err.message : 'WS send failed'));
    }

    return {
      requestId,
      abort: (reason = 'client_closed') => {
        const active = this.activeStreams.get(requestId);
        if (!active || active.finished) return;
        active.finished = true;
        this.activeStreams.delete(requestId);
        clearTimeout(active.timer);
        sendAbort(reason);
        active.resolve({ requestId, agentId: params.agentId, ok: false, totalBytes: active.totalBytes, code: reason });
      },
      done,
    };
  }

  async probeMount(
    state: StaticServeSocketState | undefined,
    params: { installationId: string; agentId: string; mount: string; timeoutMs?: number },
  ): Promise<{ ok: boolean; status: number; code?: string; detail: string }> {
    return await new Promise((resolve) => {
      let head: BotStaticHeadPayload | null = null;
      let settled = false;
      const finish = (res: { ok: boolean; status: number; code?: string; detail: string }) => {
        if (settled) return;
        settled = true;
        resolve(res);
      };
      try {
        this.startStream(
          state,
          {
            installationId: params.installationId, agentId: params.agentId, method: 'HEAD',
            mount: params.mount, path: '', firstPacketTimeoutMs: params.timeoutMs ?? 5_000, idleTimeoutMs: params.timeoutMs ?? 5_000,
          },
          {
            onHead: (h) => { head = h; },
            onChunk: () => {},
            onEnd: () => {
              const status = head?.status ?? 502;
              const code = head?.code;
              const readable = status === 200 || status === 206 || status === 304 || (status === 404 && code === 'INDEX_NOT_FOUND');
              finish({
                ok: readable, status, code,
                detail: readable
                  ? status === 404 ? `Mount /${params.mount} readable (empty directory, no index.html)` : `Mount /${params.mount} readable (HTTP ${status})`
                  : head?.error || `HTTP ${status}${code ? ` (${code})` : ''}`,
              });
            },
            onError: (err) => finish({ ok: false, status: err.status, code: err.code, detail: err.message }),
          },
        );
      } catch (err) {
        const se = err instanceof StaticServeStreamError ? err : null;
        finish({ ok: false, status: se?.status ?? 503, code: se?.code ?? 'PROBE_FAILED', detail: err instanceof Error ? err.message : String(err) });
      }
    });
  }

  private handleConfigAck(connectionId: string, payload: Record<string, unknown>): void {
    const requestId = typeof payload.requestId === 'string' ? payload.requestId.trim() : '';
    const installationId = typeof payload.installationId === 'string' ? payload.installationId.trim() : '';
    const agentId = typeof payload.agentId === 'string' ? payload.agentId.trim() : '';
    const pending = requestId ? this.pendingSyncs.get(requestId) : undefined;
    if (pending && pending.connectionId !== connectionId) return;

    const appliedMounts: BotStaticAppliedMount[] = Array.isArray(payload.appliedMounts)
      ? payload.appliedMounts
          .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object'))
          .map((m) => ({ prefix: String(m.prefix ?? ''), rootId: String(m.rootId ?? ''), readOnly: m.readOnly !== false, ...(typeof m.exists === 'boolean' ? { exists: m.exists } : {}) }))
          .filter((m) => m.prefix.length > 0)
      : [];
    const rejectedMounts: BotStaticRejectedMount[] = Array.isArray(payload.rejectedMounts)
      ? payload.rejectedMounts
          .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object'))
          .map((m) => ({ prefix: String(m.prefix ?? ''), ...(typeof m.rootId === 'string' ? { rootId: m.rootId } : {}), code: (typeof m.code === 'string' ? m.code : 'MOUNT_OUTSIDE_ALLOWED_ROOTS') as BotStaticRejectedMount['code'], error: String(m.error ?? 'Rejected mount') }))
      : [];

    const ack: BotStaticConfigAckPayload = {
      requestId, agentId: pending?.agentId || agentId, installationId: pending?.installationId || installationId,
      revision: typeof payload.revision === 'number' ? payload.revision : pending?.revision,
      ok: payload.ok === true, appliedMounts,
      ...(rejectedMounts.length > 0 ? { rejectedMounts } : {}),
      ...(typeof payload.error === 'string' ? { error: payload.error } : {}),
    };
    if (ack.installationId) {
      this.syncSnapshots.set(ack.installationId, {
        installationId: ack.installationId, agentId: ack.agentId, revision: ack.revision ?? 0,
        enabled: pending ? pending.enabled : appliedMounts.length > 0, ok: ack.ok,
        syncedAt: new Date().toISOString(), appliedMounts, rejectedMounts, ...(ack.error ? { error: ack.error } : {}),
      });
    }
    if (pending) {
      this.pendingSyncs.delete(requestId);
      clearTimeout(pending.timer);
      pending.resolve(ack);
    }
  }

  private handleStreamHead(connectionId: string, payload: Record<string, unknown>): void {
    const requestId = typeof payload.requestId === 'string' ? payload.requestId.trim() : '';
    const stream = requestId ? this.activeStreams.get(requestId) : undefined;
    if (!stream || stream.finished || stream.connectionId !== connectionId || stream.headReceived) return;
    stream.headReceived = true;
    const status = typeof payload.status === 'number' && Number.isInteger(payload.status) ? payload.status : 502;
    stream.callbacks.onHead({
      requestId, agentId: stream.agentId, status,
      ...(typeof payload.contentType === 'string' ? { contentType: payload.contentType } : {}),
      ...(typeof payload.contentLength === 'number' ? { contentLength: payload.contentLength } : {}),
      ...(typeof payload.etag === 'string' ? { etag: payload.etag } : {}),
      ...(typeof payload.lastModified === 'string' ? { lastModified: payload.lastModified } : {}),
      ...(typeof payload.acceptRanges === 'string' ? { acceptRanges: payload.acceptRanges } : {}),
      ...(typeof payload.contentRange === 'string' ? { contentRange: payload.contentRange } : {}),
      ...(typeof payload.code === 'string' ? { code: payload.code } : {}),
      ...(typeof payload.error === 'string' ? { error: payload.error } : {}),
    });
  }

  private handleStreamChunk(connectionId: string, payload: Record<string, unknown>): void {
    const requestId = typeof payload.requestId === 'string' ? payload.requestId.trim() : '';
    const stream = requestId ? this.activeStreams.get(requestId) : undefined;
    if (!stream || stream.finished || stream.connectionId !== connectionId || !stream.headReceived) return;
    const seq = typeof payload.seq === 'number' && Number.isInteger(payload.seq) ? payload.seq : -1;
    if (seq !== stream.expectedSeq) {
      this.abortAndFail(stream, 'limit_exceeded', new StaticServeStreamError(502, 'OUT_OF_ORDER_CHUNK', 'Out-of-order static chunk'));
      return;
    }
    const data = typeof payload.data === 'string' ? payload.data : '';
    if (Buffer.byteLength(data, 'utf8') > MAX_CHUNK_BASE64_BYTES) {
      this.abortAndFail(stream, 'limit_exceeded', new StaticServeStreamError(502, 'CHUNK_TOO_LARGE', 'Static chunk exceeds 256KB base64 limit'));
      return;
    }
    const decoded = Buffer.from(data, 'base64');
    if (stream.totalBytes + decoded.byteLength > stream.maxBytes) {
      this.abortAndFail(stream, 'limit_exceeded', new StaticServeStreamError(413, 'FILE_TOO_LARGE', 'Static stream exceeded file size limit'));
      return;
    }
    stream.expectedSeq += 1;
    stream.totalBytes += decoded.byteLength;
    stream.callbacks.onChunk(decoded);
  }

  private handleStreamEnd(connectionId: string, payload: Record<string, unknown>): void {
    const requestId = typeof payload.requestId === 'string' ? payload.requestId.trim() : '';
    const stream = requestId ? this.activeStreams.get(requestId) : undefined;
    if (!stream || stream.finished || stream.connectionId !== connectionId) return;
    stream.finished = true;
    this.activeStreams.delete(requestId);
    clearTimeout(stream.timer);
    const end: BotStaticEndPayload = {
      requestId, agentId: stream.agentId, ok: payload.ok === true,
      totalBytes: typeof payload.totalBytes === 'number' ? payload.totalBytes : stream.totalBytes,
      ...(typeof payload.code === 'string' ? { code: payload.code } : {}),
      ...(typeof payload.error === 'string' ? { error: payload.error } : {}),
    };
    stream.callbacks.onEnd(end);
    stream.resolve(end);
  }

  private abortAndFail(stream: ActiveStaticStream, reason: 'client_closed' | 'timeout' | 'limit_exceeded', err: StaticServeStreamError): void {
    if (stream.ws.readyState === WebSocket.OPEN) {
      try {
        stream.ws.send(JSON.stringify({ type: 'bot.static.abort', payload: { requestId: stream.requestId, agentId: stream.agentId, reason } }));
      } catch { /* ignore */ }
    }
    this.failStream(stream.requestId, err);
  }

  private failStream(requestId: string, err: StaticServeStreamError): void {
    const stream = this.activeStreams.get(requestId);
    if (!stream || stream.finished) return;
    stream.finished = true;
    this.activeStreams.delete(requestId);
    clearTimeout(stream.timer);
    stream.callbacks.onError(err);
    stream.resolve({ requestId, agentId: stream.agentId, ok: false, totalBytes: stream.totalBytes, code: err.code, error: err.message });
  }
}
