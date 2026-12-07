import { describe, expect, it, vi } from 'vitest';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { WebSocket } from 'ws';
import { RUNTIME_CONFIG_CAPABILITY } from '@bubx/bot-adapters/runtimes/cli/schema';
import { BotGatewayAdapter } from './bot-gateway.adapter.js';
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
});
