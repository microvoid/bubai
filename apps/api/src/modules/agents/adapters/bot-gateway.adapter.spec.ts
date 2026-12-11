import { describe, expect, it, vi } from 'vitest';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { WebSocket } from 'ws';
import { RUNTIME_CONFIG_CAPABILITY } from '@bubx/bot-adapters/runtimes/cli/schema';
import { BotGatewayAdapter } from './bot-gateway.adapter.js';
import { AgentDispatchListener } from '../listeners/agent-dispatch.listener.js';
import { TurnStateService } from '../services/turn-state.service.js';
import type { BotWsGateway } from '../../../realtime/gateways/bot-ws.gateway.js';
import type { WebhookAgentAdapter } from './webhook-agent.adapter.js';
import type {
  BotGatewayWsData,
  GatewaySocket,
} from '../../../realtime/interfaces/gateway-socket.interface.js';

function createMockSocket(connectionId = 'conn_1'): GatewaySocket<BotGatewayWsData> & {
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

describe('BotGatewayAdapter runtime configuration protocol', () => {
  it('captures sanitized runtime & schema on bot.hello and completes requestRuntimeUpdate on ACK', async () => {
    const adapter = new BotGatewayAdapter(
      { registerHandler: vi.fn() } as unknown as BotWsGateway,
      {} as unknown as WebhookAgentAdapter,
      new EventEmitter2(),
    );
    const registered: unknown[] = [];
    adapter.registerHooks({
      onAgentsRegistered: async (agents) => {
        registered.push(...agents);
      },
      onTurnProgress: async () => {},
      onTurnComplete: async () => {},
    });

    const ws = createMockSocket('conn_rt_1');
    adapter.handleOpen(ws);
    await adapter.handleMessage(
      ws,
      JSON.stringify({
        type: 'bot.hello',
        payload: {
          adapterType: 'gateway',
          agents: [
            {
              id: 'bot_1',
              externalId: 'ext_1',
              name: 'Local Codex',
              cliId: 'codex-app',
              capabilities: ['progress_steps', 'interactive_ask', RUNTIME_CONFIG_CAPABILITY],
              runtime: {
                model: 'gpt-5',
                reasoningEffort: 'medium',
                env: { CODEX_API_KEY: 'should-be-dropped' },
              },
              runtimeSchema: {
                cliId: 'codex-app',
                mutable: true,
                fields: [
                  {
                    key: 'model',
                    label: 'Model',
                    options: [{ value: 'gpt-5.4', label: 'GPT-5.4' }],
                    allowCustom: true,
                    nullable: true,
                  },
                ],
              },
            },
          ],
        },
      }),
    );

    const presence = adapter.getAgentPresence('bot_1');
    expect(presence?.runtime).toEqual({ model: 'gpt-5', reasoningEffort: 'medium' });
    expect(presence?.runtimeSchema?.fields[0]?.key).toBe('model');

    const updatePromise = adapter.requestRuntimeUpdate({
      agentId: 'bot_1',
      externalId: 'ext_1',
      runtime: { model: 'gpt-5.4', reasoningEffort: 'high' },
    });

    const outbound = ws.sent.find((m) => m.type === 'bot.runtime.update');
    expect(outbound).toBeDefined();
    expect(outbound?.payload.agentId).toBe('bot_1');
    expect(outbound?.payload.externalId).toBe('ext_1');

    await adapter.handleMessage(
      ws,
      JSON.stringify({
        type: 'bot.runtime.ack',
        payload: {
          requestId: outbound!.payload.requestId,
          agentId: 'bot_1',
          ok: true,
          runtime: { model: 'gpt-5.4', reasoningEffort: 'high' },
        },
      }),
    );

    const resolved = await updatePromise;
    expect(resolved).toEqual({ model: 'gpt-5.4', reasoningEffort: 'high' });
    expect(adapter.getAgentPresence('bot_1')?.runtime).toEqual({
      model: 'gpt-5.4',
      reasoningEffort: 'high',
    });
  });

  it('rejects pending runtime update immediately if the socket closes before ACK', async () => {
    const adapter = new BotGatewayAdapter(
      { registerHandler: vi.fn() } as unknown as BotWsGateway,
      {} as unknown as WebhookAgentAdapter,
      new EventEmitter2(),
    );
    const ws = createMockSocket('conn_rt_2');
    adapter.handleOpen(ws);
    await adapter.handleMessage(
      ws,
      JSON.stringify({
        type: 'bot.hello',
        payload: {
          agents: [
            {
              id: 'bot_2',
              name: 'Local Claude',
              cliId: 'claude',
              capabilities: [RUNTIME_CONFIG_CAPABILITY],
            },
          ],
        },
      }),
    );

    const pending = adapter.requestRuntimeUpdate({
      agentId: 'bot_2',
      runtime: { model: 'opus' },
    });
    await adapter.handleClose(ws);

    await expect(pending).rejects.toThrow(/disconnected/i);
  });

  it('serializes slow bot.hello and subsequent bot.runtime.ack on the same connection without overwriting newer runtime', async () => {
    const adapter = new BotGatewayAdapter(
      { registerHandler: vi.fn() } as unknown as BotWsGateway,
      {} as unknown as WebhookAgentAdapter,
      new EventEmitter2(),
    );

    const order: string[] = [];
    let markHello2Started: (() => void) | null = null;
    const hello2Started = new Promise<void>((resolve) => {
      markHello2Started = resolve;
    });
    let releaseSlowHello: (() => void) | null = null;
    let helloCount = 0;

    adapter.registerHooks({
      onAgentsRegistered: async () => {
        helloCount += 1;
        if (helloCount === 2) {
          order.push('hello2:start');
          markHello2Started?.();
          await new Promise<void>((resolve) => {
            releaseSlowHello = resolve;
          });
          order.push('hello2:end');
        }
      },
      onTurnProgress: async () => {},
      onTurnComplete: async () => {},
    });

    const ws = createMockSocket('conn_serial_1');
    adapter.handleOpen(ws);

    // Initial hello to establish online agent state
    await adapter.handleMessage(
      ws,
      JSON.stringify({
        type: 'bot.hello',
        payload: {
          agents: [
            {
              id: 'bot_serial',
              name: 'Serial Bot',
              cliId: 'codex-app',
              capabilities: [RUNTIME_CONFIG_CAPABILITY],
              runtime: { model: 'gpt-5', reasoningEffort: 'low' },
            },
          ],
        },
      }),
    );

    // Enqueue a slow bot.hello carrying stale runtime, followed immediately by bot.runtime.ack
    const slowHelloPromise = adapter.handleMessage(
      ws,
      JSON.stringify({
        type: 'bot.hello',
        payload: {
          agents: [
            {
              id: 'bot_serial',
              name: 'Serial Bot',
              cliId: 'codex-app',
              capabilities: [RUNTIME_CONFIG_CAPABILITY],
              runtime: { model: 'gpt-5', reasoningEffort: 'low' },
            },
          ],
        },
      }),
    );

    const updatePromise = adapter
      .requestRuntimeUpdate({
        agentId: 'bot_serial',
        runtime: { model: 'gpt-5.4', reasoningEffort: 'high' },
      })
      .then((res) => {
        order.push('ack:resolved');
        return res;
      });

    const outbound = ws.sent.find((m) => m.type === 'bot.runtime.update');
    expect(outbound).toBeDefined();

    const ackPromise = adapter.handleMessage(
      ws,
      JSON.stringify({
        type: 'bot.runtime.ack',
        payload: {
          requestId: outbound!.payload.requestId,
          agentId: 'bot_serial',
          ok: true,
          runtime: { model: 'gpt-5.4', reasoningEffort: 'high' },
        },
      }),
    );

    // Wait until slow hello has started and flush microtasks to confirm ack stays queued behind it
    await hello2Started;
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(['hello2:start']);
    expect(adapter.getAgentPresence('bot_serial')?.runtime).toEqual({
      model: 'gpt-5',
      reasoningEffort: 'low',
    });

    // Release slow hello; ack must execute strictly afterwards and win
    releaseSlowHello!();
    const [, , resolvedRuntime] = await Promise.all([slowHelloPromise, ackPromise, updatePromise]);

    expect(order).toEqual(['hello2:start', 'hello2:end', 'ack:resolved']);
    expect(resolvedRuntime).toEqual({ model: 'gpt-5.4', reasoningEffort: 'high' });
    expect(adapter.getAgentPresence('bot_serial')?.runtime).toEqual({
      model: 'gpt-5.4',
      reasoningEffort: 'high',
    });
  });

  it('continues processing subsequent frames on the same connection if one frame throws', async () => {
    const adapter = new BotGatewayAdapter(
      { registerHandler: vi.fn() } as unknown as BotWsGateway,
      {} as unknown as WebhookAgentAdapter,
      new EventEmitter2(),
    );
    let call = 0;
    adapter.registerHooks({
      onAgentsRegistered: async () => {
        call += 1;
        if (call === 1) throw new Error('Transient DB failure');
      },
      onTurnProgress: async () => {},
      onTurnComplete: async () => {},
    });

    const ws = createMockSocket('conn_err_1');
    adapter.handleOpen(ws);

    const first = adapter.handleMessage(
      ws,
      JSON.stringify({
        type: 'bot.hello',
        payload: { agents: [{ id: 'bot_err', name: 'Err Bot' }] },
      }),
    );
    const second = adapter.handleMessage(ws, JSON.stringify({ type: 'bot.ping', payload: {} }));

    await Promise.all([first, second]);
    expect(ws.sent.some((m) => m.type === 'bot.pong')).toBe(true);
  });

  it('enforces boundAgentIds ownership and expiresAt on bot.ask.create', async () => {
    vi.useFakeTimers();
    try {
      const adapter = new BotGatewayAdapter(
        { registerHandler: vi.fn() } as unknown as BotWsGateway,
        {} as unknown as WebhookAgentAdapter,
        new EventEmitter2(),
      );
      const ws = createMockSocket('conn_ask_1');
      ws.data.isServerKey = false;
      ws.data.botUserId = 'bot_owned';
      adapter.handleOpen(ws);

      // Spoof attempt for another agent must be rejected
      await adapter.handleMessage(
        ws,
        JSON.stringify({
          type: 'bot.ask.create',
          payload: { askId: 'ask_spoof', agentId: 'bot_victim', title: 'Spoofed' },
        }),
      );
      expect(await adapter.getPendingAsks()).toHaveLength(0);

      // Valid ask for bound agent with expiresAt
      const expiresAt = Date.now() + 5_000;
      await adapter.handleMessage(
        ws,
        JSON.stringify({
          type: 'bot.ask.create',
          payload: {
            askId: 'ask_valid',
            agentId: 'bot_owned',
            title: 'Confirm deploy',
            expiresAt,
          },
        }),
      );
      expect(await adapter.getPendingAsks()).toHaveLength(1);

      vi.advanceTimersByTime(5_100);
      expect(await adapter.getPendingAsks()).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('parses and forwards attachments on bot.turn.complete and recovers DB async turns on bot.turn.progress', async () => {
    const gateway = new BotGatewayAdapter(
      { registerHandler: vi.fn() } as unknown as BotWsGateway,
      {} as unknown as WebhookAgentAdapter,
      new EventEmitter2(),
    );

    const turnId = '11111111-1111-4111-8111-111111111111';
    const broadcasted: Array<{ event: unknown; channel: unknown }> = [];
    const executedSql: unknown[] = [];
    const prisma = {
      channel: {
        findUnique: vi.fn(async () => ({ id: '22222222-2222-4222-8222-222222222222', kind: 'channel', visibility: 'public' })),
      },
      asyncAgentTurn: {
        findFirst: vi.fn(async ({ where }: { where: { id: string } }) =>
          where.id === turnId
            ? {
                id: turnId,
                channelId: '22222222-2222-4222-8222-222222222222',
                settledSilently: false,
                context: {
                  threadId: null,
                  agentRequestId: null,
                  botId: 'bot_ws_1',
                  botName: 'WS Bot',
                  startedAt: Date.now() - 1000,
                  phase: 'thinking',
                  initialAdapterMeta: null,
                  nextHop: 0,
                },
              }
            : null,
        ),
      },
      message: { findFirst: vi.fn(async () => null) },
      $executeRaw: vi.fn(async (sql: unknown) => {
        executedSql.push(sql);
        return 1;
      }),
    };
    const broadcast = {
      broadcastChannel: vi.fn(async (event: unknown, channel: unknown) => {
        broadcasted.push({ event, channel });
      }),
    };
    const turnState = new TurnStateService(
      prisma as never,
      broadcast as never,
      {} as never,
      {} as never,
    );
    const completeActiveWorkingTurn = vi.fn(async () => ({ settled: true, message: null }));
    const listener = new AgentDispatchListener(
      prisma as never,
      {
        requiresAgentMembership: () => false,
        isBotChannelMember: async () => true,
      } as never,
      { registerRuntimeProvider: vi.fn() } as never,
      { upsertAgents: vi.fn() } as never,
      gateway,
      { isEnabled: () => false, checkHealth: async () => ({}) } as never,
      turnState,
      { completeActiveWorkingTurn, settleBotTurn: vi.fn() } as never,
      {} as never,
    );
    listener.onModuleInit();

    const ws = createMockSocket('conn_parity_1');
    ws.data.isServerKey = false;
    ws.data.botUserId = 'bot_ws_1';
    gateway.handleOpen(ws);

    // 1. In-memory turnState is empty (simulating API restart), progress must recover from async_agent_turns
    await gateway.handleMessage(
      ws,
      JSON.stringify({
        type: 'bot.turn.progress',
        payload: {
          botId: 'bot_ws_1',
          messageId: turnId,
          progress: {
            activeLabel: 'Running tests',
            toolCount: 1,
            steps: [{ id: 's1', kind: 'shell', label: 'vitest', status: 'running' }],
          },
        },
      }),
    );

    expect(broadcasted).toHaveLength(1);
    expect(broadcasted[0]?.event).toMatchObject({
      type: 'agent.working',
      payload: {
        turnId,
        botId: 'bot_ws_1',
        phase: 'working',
      },
    });
    // Progress + phase + lastActivityAt are persisted in a single merged UPDATE
    expect(executedSql).toHaveLength(1);
    const mergedSql = String((executedSql[0] as { strings?: readonly string[] })?.strings?.join(' ') ?? '');
    expect(mergedSql).toContain('lastActivityAt');
    expect(mergedSql).toContain('{phase}');
    expect(mergedSql).toContain('{progress}');

    // 2. Unsafe attachment URL on bot.turn.complete is rejected
    await gateway.handleMessage(
      ws,
      JSON.stringify({
        type: 'bot.turn.complete',
        payload: {
          botId: 'bot_ws_1',
          messageId: turnId,
          content: 'done',
          attachments: [{ id: 'a1', name: 'x', mimeType: 'text/html', size: 1, url: 'javascript:alert(1)' }],
        },
      }),
    );
    expect(completeActiveWorkingTurn).not.toHaveBeenCalled();
    expect(ws.sent.some((m) => m.type === 'bot.error')).toBe(true);

    // 3. Valid attachments on bot.turn.complete are forwarded to TurnSettlementService
    const validAttachment = {
      id: 'att_1',
      name: 'report.png',
      mimeType: 'image/png',
      size: 2048,
      url: '/api/uploads/report.png',
      width: 800,
      height: 600,
    };
    await gateway.handleMessage(
      ws,
      JSON.stringify({
        type: 'bot.turn.complete',
        payload: {
          botId: 'bot_ws_1',
          messageId: turnId,
          content: 'Screenshot attached',
          status: 'completed',
          attachments: [validAttachment],
        },
      }),
    );
    expect(completeActiveWorkingTurn).toHaveBeenCalledWith(
      expect.objectContaining({ turnId, botId: 'bot_ws_1' }),
      expect.objectContaining({
        content: 'Screenshot attached',
        status: 'completed',
        attachments: [validAttachment],
      }),
      expect.any(Object),
    );
  });
});
