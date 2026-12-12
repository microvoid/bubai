import zlib from 'node:zlib';
import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  GatewayTimeoutException,
  HttpException,
  NotFoundException,
  PayloadTooLargeException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { THREAD_EXPORT_CAPABILITY } from '@bubx/bot-adapters/runtimes/cli/schema';
import type { BotWsGateway } from '../../../realtime/gateways/bot-ws.gateway.js';
import type {
  BotGatewayWsData,
  GatewaySocket,
} from '../../../realtime/interfaces/gateway-socket.interface.js';
import { BotGatewayThreadExportTracker } from './bot-gateway-thread-export.adapter.js';
import { BotGatewayAdapter } from './bot-gateway.adapter.js';
import type { WebhookAgentAdapter } from './webhook-agent.adapter.js';

function createMockSocket(connectionId = 'conn_te_1'): GatewaySocket<BotGatewayWsData> & {
  sent: Array<{ type: string; payload: Record<string, unknown> }>;
} {
  const sent: Array<{ type: string; payload: Record<string, unknown> }> = [];
  return {
    readyState: WebSocket.OPEN,
    sent,
    data: {
      connectionId,
      isServerKey: true,
      boundAgentIds: new Set<string>(),
    },
    send(raw: string) {
      sent.push(JSON.parse(raw) as { type: string; payload: Record<string, unknown> });
    },
    close: vi.fn(),
  } as unknown as GatewaySocket<BotGatewayWsData> & {
    sent: Array<{ type: string; payload: Record<string, unknown> }>;
  };
}

function createAdapter() {
  const tracker = new BotGatewayThreadExportTracker();
  const adapter = new BotGatewayAdapter(
    { registerHandler: vi.fn() } as unknown as BotWsGateway,
    {} as unknown as WebhookAgentAdapter,
    new EventEmitter2(),
    undefined,
    tracker,
  );
  return { adapter, tracker };
}

async function connectBot(
  adapter: BotGatewayAdapter,
  ws: ReturnType<typeof createMockSocket>,
  agentId: string,
  capabilities: string[],
) {
  adapter.handleOpen(ws);
  await adapter.handleMessage(
    ws,
    JSON.stringify({
      type: 'bot.hello',
      payload: {
        adapterType: 'gateway',
        agents: [
          {
            id: agentId,
            externalId: `ext_${agentId}`,
            name: 'Local Bot',
            cliId: 'codex-app',
            capabilities,
          },
        ],
      },
    }),
  );
}

describe('BotGatewayThreadExportTracker & BotGatewayAdapter thread export', () => {
  it('reassembles multi-chunk out-of-order gzip-base64 frames and decompresses raw JSON', async () => {
    const { adapter } = createAdapter();
    const ws = createMockSocket('conn_te_order');
    await connectBot(adapter, ws, 'bot_1', ['progress_steps', THREAD_EXPORT_CAPABILITY]);

    const payloadObj = {
      id: 'sess-order-1',
      turns: Array.from({ length: 40 }, (_, i) => ({
        turn: i,
        content: `Turn content #${i} - ${'你好世界 '.repeat(15)}`,
      })),
    };
    const rawJson = JSON.stringify(payloadObj, null, 2);
    const gzipped = zlib.gzipSync(Buffer.from(rawJson, 'utf8'));
    const b64 = gzipped.toString('base64');
    const sliceLen = Math.ceil(b64.length / 3);
    const chunks = [
      b64.slice(0, sliceLen),
      b64.slice(sliceLen, sliceLen * 2),
      b64.slice(sliceLen * 2),
    ];

    const exportPromise = adapter.requestThreadExport({
      agentId: 'bot_1',
      cliId: 'codex-app',
      sessionId: 'sess-order-1',
      channelId: 'ch-1',
      threadId: 'thr-1',
      messageId: 'msg-1',
    });

    const outbound = ws.sent.find((m) => m.type === 'bot.thread.export');
    expect(outbound).toBeDefined();
    expect(outbound?.payload).toMatchObject({
      agentId: 'bot_1',
      externalId: 'ext_bot_1',
      cliId: 'codex-app',
      sessionId: 'sess-order-1',
      channelId: 'ch-1',
      threadId: 'thr-1',
      messageId: 'msg-1',
    });
    const requestId = outbound!.payload.requestId as string;

    // Send chunks out of order: 2, 0, 1
    for (const seq of [2, 0, 1]) {
      await adapter.handleMessage(
        ws,
        JSON.stringify({
          type: 'bot.thread.export.chunk',
          payload: {
            requestId,
            agentId: 'bot_1',
            seq,
            total: 3,
            encoding: 'gzip-base64',
            data: chunks[seq],
          },
        }),
      );
    }

    await adapter.handleMessage(
      ws,
      JSON.stringify({
        type: 'bot.thread.export.ack',
        payload: {
          requestId,
          agentId: 'bot_1',
          ok: true,
          cliId: 'codex-app\r\nX-Injected: 1',
          sessionId: 'sess-order-1',
          format: 'codex-thread-json',
          filename: 'codex-thread-sess-order-1.json',
          totalChunks: 3,
        },
      }),
    );

    const result = await exportPromise;
    expect(result.rawJson).toBe(rawJson);
    expect(result.byteLength).toBe(Buffer.byteLength(rawJson, 'utf8'));
    expect(result.filename).toBe('codex-thread-sess-order-1.json');
    expect(result.cliId).toBe('codex-appX-Injected: 1');
    expect(result.sessionId).toBe('sess-order-1');
    expect(result.format).toBe('codex-thread-json');
  });

  it('rejects immediately with 409 BOT_OFFLINE when socket disconnects before ACK', async () => {
    const { adapter } = createAdapter();
    const ws = createMockSocket('conn_te_disc');
    await connectBot(adapter, ws, 'bot_disc', [THREAD_EXPORT_CAPABILITY]);

    const pending = adapter.requestThreadExport({
      agentId: 'bot_disc',
      messageId: 'msg-disc',
    });
    await adapter.handleClose(ws);

    try {
      await pending;
      expect.unreachable('should have rejected');
    } catch (err) {
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as HttpException).getResponse()).toMatchObject({
        code: 'BOT_OFFLINE',
        message: expect.any(String),
      });
    }
  });

  it('rejects offline agents with 409 BOT_OFFLINE and old CLIs lacking capability with 400 CLI_UPGRADE_REQUIRED', async () => {
    const { adapter } = createAdapter();

    await expect(
      adapter.requestThreadExport({ agentId: 'bot_missing', messageId: 'm1' }),
    ).rejects.toMatchObject({
      status: 409,
      response: { code: 'BOT_OFFLINE' },
    });

    const ws = createMockSocket('conn_old_cli');
    await connectBot(adapter, ws, 'bot_old', ['progress_steps', 'interactive_ask']);

    try {
      await adapter.requestThreadExport({ agentId: 'bot_old', messageId: 'm2' });
      expect.unreachable('should reject');
    } catch (err) {
      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as HttpException).getResponse()).toMatchObject({
        code: 'CLI_UPGRADE_REQUIRED',
        message: expect.any(String),
      });
    }
  });

  it('maps error codes from ok:false ACK to exact NestJS exceptions with { code, message } body', async () => {
    const cases: Array<{
      code: string;
      ctor: new (...args: any[]) => HttpException;
      status: number;
    }> = [
      { code: 'SESSION_NOT_FOUND', ctor: NotFoundException, status: 404 },
      { code: 'UNSUPPORTED_RUNTIME', ctor: UnprocessableEntityException, status: 422 },
      { code: 'PAYLOAD_TOO_LARGE', ctor: PayloadTooLargeException, status: 413 },
      { code: 'BOT_OFFLINE', ctor: ConflictException, status: 409 },
      { code: 'CLI_UPGRADE_REQUIRED', ctor: BadRequestException, status: 400 },
      { code: 'INVALID_SESSION_ID', ctor: BadRequestException, status: 400 },
      { code: 'THREAD_EXPORT_TIMEOUT', ctor: GatewayTimeoutException, status: 504 },
      { code: 'UNKNOWN_ERR', ctor: BadGatewayException, status: 502 },
    ];

    for (const c of cases) {
      const { adapter } = createAdapter();
      const ws = createMockSocket(`conn_err_${c.code}`);
      await connectBot(adapter, ws, 'bot_err', [THREAD_EXPORT_CAPABILITY]);

      const pending = adapter.requestThreadExport({
        agentId: 'bot_err',
        messageId: 'msg-err',
      });
      const reqId = ws.sent.find((m) => m.type === 'bot.thread.export')!.payload.requestId as string;

      await adapter.handleMessage(
        ws,
        JSON.stringify({
          type: 'bot.thread.export.ack',
          payload: {
            requestId: reqId,
            agentId: 'bot_err',
            ok: false,
            code: c.code,
            error: `Failure: ${c.code}`,
          },
        }),
      );

      try {
        await pending;
        expect.unreachable(`expected ${c.code} to reject`);
      } catch (err) {
        expect(err).toBeInstanceOf(c.ctor);
        expect((err as HttpException).getStatus()).toBe(c.status);
        expect((err as HttpException).getResponse()).toEqual({
          code: c.code,
          message: `Failure: ${c.code}`,
        });
      }
    }
  });

  it('times out with 504 THREAD_EXPORT_TIMEOUT when bot never responds', async () => {
    vi.useFakeTimers();
    try {
      const { adapter } = createAdapter();
      const ws = createMockSocket('conn_timeout');
      await connectBot(adapter, ws, 'bot_to', [THREAD_EXPORT_CAPABILITY]);

      const pending = adapter.requestThreadExport({
        agentId: 'bot_to',
        messageId: 'msg-to',
        timeoutMs: 20_000,
      });
      const assertion = expect(pending).rejects.toSatisfy((err: unknown) => {
        return (
          err instanceof GatewayTimeoutException &&
          (err.getResponse() as { code?: string }).code === 'THREAD_EXPORT_TIMEOUT'
        );
      });

      await vi.advanceTimersByTimeAsync(20_001);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects oversized chunk, total > 64, cumulative > 16MB, zip bomb > 50MB, and missing chunks', async () => {
    const tracker = new BotGatewayThreadExportTracker();

    // 1. total > 64
    const ws1 = createMockSocket('conn_lim_1');
    const state1 = { ws: ws1, connectionId: 'conn_lim_1', capabilities: [THREAD_EXPORT_CAPABILITY], online: true };
    const p1 = tracker.dispatchExport(state1, { agentId: 'bot_1', messageId: 'm1' });
    const req1 = ws1.sent[0]!.payload.requestId as string;
    tracker.handleChunk('conn_lim_1', {
      requestId: req1,
      agentId: 'bot_1',
      seq: 0,
      total: 65,
      encoding: 'gzip-base64',
      data: 'AAAA',
    });
    await expect(p1).rejects.toBeInstanceOf(BadGatewayException);

    // 2. single chunk > 512KB base64
    const ws2 = createMockSocket('conn_lim_2');
    const state2 = { ws: ws2, connectionId: 'conn_lim_2', capabilities: [THREAD_EXPORT_CAPABILITY], online: true };
    const p2 = tracker.dispatchExport(state2, { agentId: 'bot_1', messageId: 'm2' });
    const req2 = ws2.sent[0]!.payload.requestId as string;
    tracker.handleChunk('conn_lim_2', {
      requestId: req2,
      agentId: 'bot_1',
      seq: 0,
      total: 1,
      encoding: 'gzip-base64',
      data: 'A'.repeat(512 * 1024 + 4),
    });
    await expect(p2).rejects.toBeInstanceOf(PayloadTooLargeException);

    // 3. cumulative compressed size > 16MB across valid <=512KB chunks
    const ws3 = createMockSocket('conn_lim_3');
    const state3 = { ws: ws3, connectionId: 'conn_lim_3', capabilities: [THREAD_EXPORT_CAPABILITY], online: true };
    const p3 = tracker.dispatchExport(state3, { agentId: 'bot_1', messageId: 'm3' });
    const req3 = ws3.sent[0]!.payload.requestId as string;
    const chunk512k = 'A'.repeat(512 * 1024);
    // 43 * 512KB * 3/4 = 16.125MB > 16MB
    for (let seq = 0; seq < 43; seq += 1) {
      tracker.handleChunk('conn_lim_3', {
        requestId: req3,
        agentId: 'bot_1',
        seq,
        total: 43,
        encoding: 'gzip-base64',
        data: chunk512k,
      });
    }
    await expect(p3).rejects.toBeInstanceOf(PayloadTooLargeException);

    // 4. Zip bomb: highly compressible >50MB JSON compresses to ~60KB, rejected on gunzipSync maxOutputLength
    const ws4 = createMockSocket('conn_lim_4');
    const state4 = { ws: ws4, connectionId: 'conn_lim_4', capabilities: [THREAD_EXPORT_CAPABILITY], online: true };
    const p4 = tracker.dispatchExport(state4, { agentId: 'bot_1', messageId: 'm4' });
    const req4 = ws4.sent[0]!.payload.requestId as string;
    const hugeZeros = Buffer.alloc(51 * 1024 * 1024, 0x20); // 51MB spaces
    const bombB64 = zlib.gzipSync(hugeZeros).toString('base64');
    tracker.handleChunk('conn_lim_4', {
      requestId: req4,
      agentId: 'bot_1',
      seq: 0,
      total: 1,
      encoding: 'gzip-base64',
      data: bombB64,
    });
    tracker.handleAck('conn_lim_4', {
      requestId: req4,
      agentId: 'bot_1',
      ok: true,
      totalChunks: 1,
    });
    await expect(p4).rejects.toBeInstanceOf(PayloadTooLargeException);

    // 5. Missing chunk on ACK + spoofed connectionId ignored
    const ws5 = createMockSocket('conn_lim_5');
    const state5 = { ws: ws5, connectionId: 'conn_lim_5', capabilities: [THREAD_EXPORT_CAPABILITY], online: true };
    const p5 = tracker.dispatchExport(state5, { agentId: 'bot_1', messageId: 'm5' });
    const req5 = ws5.sent[0]!.payload.requestId as string;
    // Spoofed connectionId must be ignored
    tracker.handleAck('conn_evil', {
      requestId: req5,
      agentId: 'bot_1',
      ok: false,
      code: 'SESSION_NOT_FOUND',
    });
    tracker.handleChunk('conn_lim_5', {
      requestId: req5,
      agentId: 'bot_1',
      seq: 0,
      total: 2,
      encoding: 'gzip-base64',
      data: 'H4sI',
    });
    tracker.handleAck('conn_lim_5', {
      requestId: req5,
      agentId: 'bot_1',
      ok: true,
      totalChunks: 2,
    });
    await expect(p5).rejects.toBeInstanceOf(BadGatewayException);
  });
});
