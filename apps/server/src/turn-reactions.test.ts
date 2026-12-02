import { describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_TURN_REACTION_DONE_EMOJI,
  DEFAULT_TURN_REACTION_FAILED_EMOJI,
  DEFAULT_TURN_REACTION_WORKING_EMOJI,
  parseTurnReactionConfig,
  resolveSettledTurnReaction,
  resolveWorkingTurnReaction,
  shouldApplyTurnReaction,
} from './turn-reactions';

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function waitForServer(baseUrl: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return;
    } catch {
      // Server still booting.
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for server at ${baseUrl}`);
}

interface ReactionGroup {
  emoji: string;
  userIds: string[];
}

async function fetchMessageReactions(baseUrl: string, messageId: string): Promise<ReactionGroup[]> {
  const res = await fetch(`${baseUrl}/api/messages/${messageId}`);
  expect(res.ok).toBe(true);
  const data = (await res.json()) as { message: { reactions?: ReactionGroup[] } };
  return data.message.reactions || [];
}

async function waitForReactions(
  baseUrl: string,
  messageId: string,
  predicate: (reactions: ReactionGroup[]) => boolean,
  timeoutMs = 5000,
): Promise<ReactionGroup[]> {
  const deadline = Date.now() + timeoutMs;
  let last: ReactionGroup[] = [];
  while (Date.now() < deadline) {
    last = await fetchMessageReactions(baseUrl, messageId);
    if (predicate(last)) return last;
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`Timed out waiting for reactions on ${messageId}; last=${JSON.stringify(last)}`);
}

describe('turn-reactions', () => {
  test('defaults to enabled for all turns with 👀 -> ✅ and empty failed emoji', () => {
    const config = parseTurnReactionConfig({});
    expect(config).toEqual({
      mode: 'all',
      workingEmoji: DEFAULT_TURN_REACTION_WORKING_EMOJI,
      doneEmoji: DEFAULT_TURN_REACTION_DONE_EMOJI,
      failedEmoji: DEFAULT_TURN_REACTION_FAILED_EMOJI,
    });
    expect(shouldApplyTurnReaction(config, { useAsyncPush: false })).toBe(true);
    expect(shouldApplyTurnReaction(config, { useAsyncPush: true })).toBe(true);
    expect(resolveWorkingTurnReaction(config, { useAsyncPush: false })).toEqual({ addEmoji: '👀' });
    expect(resolveSettledTurnReaction(config, 'completed', { useAsyncPush: false })).toEqual({
      removeEmoji: '👀',
      addEmoji: '✅',
    });
    expect(resolveSettledTurnReaction(config, 'failed', { useAsyncPush: false })).toEqual({
      removeEmoji: '👀',
    });
    expect(resolveSettledTurnReaction(config, 'disconnected', { useAsyncPush: true })).toEqual({
      removeEmoji: '👀',
    });
  });

  test('supports off and async_push modes and custom emojis', () => {
    const offConfig = parseTurnReactionConfig({ BUBAI_TURN_REACTIONS: 'off' });
    expect(offConfig.mode).toBe('off');
    expect(resolveWorkingTurnReaction(offConfig, { useAsyncPush: true })).toBeNull();
    expect(resolveSettledTurnReaction(offConfig, 'completed', { useAsyncPush: true })).toBeNull();

    const asyncOnly = parseTurnReactionConfig({
      BUBAI_TURN_REACTIONS: 'async_push',
      BUBAI_TURN_REACTION_WORKING_EMOJI: '⏳',
      BUBAI_TURN_REACTION_DONE_EMOJI: '🎉',
      BUBAI_TURN_REACTION_FAILED_EMOJI: '⚠️',
    });
    expect(asyncOnly.mode).toBe('async_push');
    expect(resolveWorkingTurnReaction(asyncOnly, { useAsyncPush: false })).toBeNull();
    expect(resolveWorkingTurnReaction(asyncOnly, { useAsyncPush: true })).toEqual({ addEmoji: '⏳' });
    expect(resolveSettledTurnReaction(asyncOnly, 'completed', { useAsyncPush: true })).toEqual({
      removeEmoji: '⏳',
      addEmoji: '🎉',
    });
    expect(resolveSettledTurnReaction(asyncOnly, 'timeout', { useAsyncPush: true })).toEqual({
      removeEmoji: '⏳',
      addEmoji: '⚠️',
    });
  });

  test('applies working/done/failure/disconnect reactions end-to-end and supports bot reaction API', async () => {
    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bubai-turn-reactions-'));
    const botToken = 'test-turn-reactions-token';

    const serverProc = spawn('bun', ['apps/server/src/main.ts'], {
      cwd: path.resolve(import.meta.dir, '../../..'),
      env: {
        ...process.env,
        PORT: String(port),
        PGLITE_DATA_DIR: path.join(dataDir, 'pglite'),
        UPLOADS_DIR: path.join(dataDir, 'uploads'),
        BUBAI_AUTH_REQUIRED: 'false',
        BOTMUX_DISABLED: 'true',
        BUZZ_BOT_TOKEN: botToken,
        BUBAI_ASYNC_PUSH: '1',
        BUBAI_TURN_REACTIONS: 'all',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const receivedTurns: Array<{ botId: string; turnId: string }> = [];
    const reactionEvents: Array<{ messageId: string; reactions: ReactionGroup[] }> = [];
    let gatewayWs: WebSocket | null = null;
    let chatWs: WebSocket | null = null;

    try {
      await waitForServer(baseUrl);

      const bootstrapRes = await fetch(`${baseUrl}/api/bootstrap`);
      expect(bootstrapRes.ok).toBe(true);
      const bootstrap = (await bootstrapRes.json()) as { channels: Array<{ id: string }> };
      const channelId = bootstrap.channels[0]?.id;
      expect(channelId).toBeTruthy();

      const pendingCreatedMessages: Array<(id: string) => void> = [];
      chatWs = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Chat WS open timeout')), 5000);
        chatWs!.onopen = () => {
          clearTimeout(timer);
          resolve();
        };
        chatWs!.onmessage = (ev) => {
          const frame = JSON.parse(String(ev.data)) as { type?: string; payload?: Record<string, unknown> };
          if (frame.type === 'message.created' && frame.payload?.senderRole === 'human') {
            const resolver = pendingCreatedMessages.shift();
            resolver?.(String(frame.payload.id || ''));
          } else if (frame.type === 'reaction.updated' && frame.payload) {
            reactionEvents.push({
              messageId: String(frame.payload.messageId || ''),
              reactions: (frame.payload.reactions as ReactionGroup[]) || [],
            });
          }
        };
        chatWs!.onerror = () => {
          clearTimeout(timer);
          reject(new Error('Chat WS error'));
        };
      });

      const sendHumanMessage = async (content: string) => {
        return await new Promise<string>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Timed out waiting for message.created')), 5000);
          pendingCreatedMessages.push((id) => {
            clearTimeout(timer);
            resolve(id);
          });
          chatWs!.send(
            JSON.stringify({
              type: 'message.send',
              payload: { channelId, userId: 'human_1', content },
            }),
          );
        });
      };

      const connectGateway = async () => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/bot?token=${encodeURIComponent(botToken)}`);
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('WS hello timeout')), 5000);
          ws.onopen = () => {
            ws.send(
              JSON.stringify({
                type: 'bot.hello',
                payload: {
                  agents: [
                    { id: 'agent_sync', name: 'Agent Sync' },
                    { id: 'agent_async', name: 'Agent Async', capabilities: ['async_push'] },
                  ],
                },
              }),
            );
          };
          ws.onmessage = (ev) => {
            const frame = JSON.parse(String(ev.data)) as Record<string, unknown>;
            if (frame.type === 'bot.welcome') {
              clearTimeout(timer);
              resolve();
              return;
            }
            if (frame.type === 'turn.requested') {
              receivedTurns.push({
                botId: String(frame.botId || ''),
                turnId: String(frame.turnId || ''),
              });
            }
          };
          ws.onerror = () => {
            clearTimeout(timer);
            reject(new Error('WS error'));
          };
        });
        return ws;
      };

      gatewayWs = await connectGateway();

      // Send a human message mentioning both a placeholder agent and an async_push agent
      const triggerId = await sendHumanMessage('@Agent Sync @Agent Async 请一起看看');

      // Both agents should add 👀 to the trigger message
      await waitForReactions(baseUrl, triggerId, (reactions) => {
        const working = reactions.find((r) => r.emoji === '👀');
        return Boolean(
          working &&
            working.userIds.includes('agent_sync') &&
            working.userIds.includes('agent_async'),
        );
      });
      expect(reactionEvents.some((ev) => ev.messageId === triggerId)).toBe(true);

      const syncTurn = receivedTurns.find((t) => t.botId === 'agent_sync');
      const asyncTurn = receivedTurns.find((t) => t.botId === 'agent_async');
      expect(syncTurn).toBeTruthy();
      expect(asyncTurn).toBeTruthy();

      // Complete sync agent -> 👀 removed for agent_sync, ✅ added for agent_sync; agent_async still has 👀
      gatewayWs.send(
        JSON.stringify({
          type: 'bot.turn.complete',
          payload: {
            botId: 'agent_sync',
            messageId: syncTurn!.turnId,
            status: 'completed',
            content: 'Sync 完成',
          },
        }),
      );

      await waitForReactions(baseUrl, triggerId, (reactions) => {
        const working = reactions.find((r) => r.emoji === '👀');
        const done = reactions.find((r) => r.emoji === '✅');
        return Boolean(
          working &&
            !working.userIds.includes('agent_sync') &&
            working.userIds.includes('agent_async') &&
            done &&
            done.userIds.includes('agent_sync'),
        );
      });

      // Fail async agent -> 👀 removed for agent_async, no ✅ added for agent_async
      gatewayWs.send(
        JSON.stringify({
          type: 'bot.turn.complete',
          payload: {
            botId: 'agent_async',
            messageId: asyncTurn!.turnId,
            status: 'failed',
            content: '出错了',
          },
        }),
      );

      const afterBothSettled = await waitForReactions(baseUrl, triggerId, (reactions) => {
        const working = reactions.find((r) => r.emoji === '👀');
        const done = reactions.find((r) => r.emoji === '✅');
        return !working && Boolean(done && done.userIds.length === 1 && done.userIds[0] === 'agent_sync');
      });
      expect(afterBothSettled).toEqual([{ emoji: '✅', userIds: ['agent_sync'] }]);

      // Human toggles ✅ -> adds human_1 without removing agent_sync, then toggles off
      const toggleOn = await fetch(`${baseUrl}/api/messages/${triggerId}/reactions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: 'human_1', emoji: '✅' }),
      });
      expect(toggleOn.ok).toBe(true);
      const toggleOnData = (await toggleOn.json()) as { reactions: ReactionGroup[] };
      expect(toggleOnData.reactions.find((r) => r.emoji === '✅')?.userIds).toEqual([
        'agent_sync',
        'human_1',
      ]);

      // Bot active reaction API: add, idempotent add, remove, toggle
      const botAdd = await fetch(`${baseUrl}/api/bot/messages/${triggerId}/reactions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${botToken}`,
        },
        body: JSON.stringify({ botId: 'agent_async', emoji: '🔥', action: 'add' }),
      });
      expect(botAdd.ok).toBe(true);
      const botAddData = (await botAdd.json()) as { ok: boolean; reactions: ReactionGroup[] };
      expect(botAddData.ok).toBe(true);
      expect(botAddData.reactions.find((r) => r.emoji === '🔥')?.userIds).toEqual(['agent_async']);

      const botRemove = await fetch(`${baseUrl}/api/bot/messages/${triggerId}/reactions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${botToken}`,
        },
        body: JSON.stringify({ botId: 'agent_async', emoji: '🔥', action: 'remove' }),
      });
      expect(botRemove.ok).toBe(true);
      const botRemoveData = (await botRemove.json()) as { reactions: ReactionGroup[] };
      expect(botRemoveData.reactions.find((r) => r.emoji === '🔥')).toBeUndefined();

      // Disconnect cleanup: start async_push turn -> gets 👀 -> disconnect WS -> 👀 cleared
      const msg2Id = await sendHumanMessage('@Agent Async 测一下断连清理');

      await waitForReactions(baseUrl, msg2Id, (reactions) =>
        Boolean(reactions.find((r) => r.emoji === '👀')?.userIds.includes('agent_async')),
      );

      gatewayWs.close();
      gatewayWs = null;

      await waitForReactions(baseUrl, msg2Id, (reactions) => reactions.length === 0);
    } finally {
      try {
        gatewayWs?.close();
      } catch {
        // ignore
      }
      try {
        chatWs?.close();
      } catch {
        // ignore
      }
      serverProc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  }, 30_000);

  test('does not add turn reactions when BUBAI_TURN_REACTIONS=off', async () => {
    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bubai-turn-reactions-off-'));
    const botToken = 'test-turn-reactions-off-token';

    const serverProc = spawn('bun', ['apps/server/src/main.ts'], {
      cwd: path.resolve(import.meta.dir, '../../..'),
      env: {
        ...process.env,
        PORT: String(port),
        PGLITE_DATA_DIR: path.join(dataDir, 'pglite'),
        UPLOADS_DIR: path.join(dataDir, 'uploads'),
        BUBAI_AUTH_REQUIRED: 'false',
        BOTMUX_DISABLED: 'true',
        BUZZ_BOT_TOKEN: botToken,
        BUBAI_TURN_REACTIONS: 'off',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let receivedTurnId = '';
    let gatewayWs: WebSocket | null = null;
    let chatWs: WebSocket | null = null;

    try {
      await waitForServer(baseUrl);

      const bootstrapRes = await fetch(`${baseUrl}/api/bootstrap`);
      const bootstrap = (await bootstrapRes.json()) as { channels: Array<{ id: string }> };
      const channelId = bootstrap.channels[0]!.id;

      const pendingCreatedMessages: Array<(id: string) => void> = [];
      chatWs = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Chat WS open timeout')), 5000);
        chatWs!.onopen = () => {
          clearTimeout(timer);
          resolve();
        };
        chatWs!.onmessage = (ev) => {
          const frame = JSON.parse(String(ev.data)) as { type?: string; payload?: Record<string, unknown> };
          if (frame.type === 'message.created' && frame.payload?.senderRole === 'human') {
            pendingCreatedMessages.shift()?.(String(frame.payload.id || ''));
          }
        };
        chatWs!.onerror = () => {
          clearTimeout(timer);
          reject(new Error('Chat WS error'));
        };
      });

      gatewayWs = new WebSocket(`ws://127.0.0.1:${port}/ws/bot?token=${encodeURIComponent(botToken)}`);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('WS hello timeout')), 5000);
        gatewayWs!.onopen = () => {
          gatewayWs!.send(
            JSON.stringify({
              type: 'bot.hello',
              payload: {
                agents: [{ id: 'agent_quiet', name: 'Agent Quiet', capabilities: ['async_push'] }],
              },
            }),
          );
        };
        gatewayWs!.onmessage = (ev) => {
          const frame = JSON.parse(String(ev.data)) as Record<string, unknown>;
          if (frame.type === 'bot.welcome') {
            clearTimeout(timer);
            resolve();
            return;
          }
          if (frame.type === 'turn.requested') {
            receivedTurnId = String(frame.turnId || '');
          }
        };
        gatewayWs!.onerror = () => {
          clearTimeout(timer);
          reject(new Error('WS error'));
        };
      });

      const triggerId = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for message.created')), 5000);
        pendingCreatedMessages.push((id) => {
          clearTimeout(timer);
          resolve(id);
        });
        chatWs!.send(
          JSON.stringify({
            type: 'message.send',
            payload: { channelId, userId: 'human_1', content: '@Agent Quiet 关闭表态测试' },
          }),
        );
      });

      const deadline = Date.now() + 5000;
      while (!receivedTurnId && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(receivedTurnId).toBeTruthy();

      expect(await fetchMessageReactions(baseUrl, triggerId)).toEqual([]);

      gatewayWs.send(
        JSON.stringify({
          type: 'bot.turn.complete',
          payload: {
            botId: 'agent_quiet',
            messageId: receivedTurnId,
            status: 'completed',
            content: '安静完成',
          },
        }),
      );
      await new Promise((r) => setTimeout(r, 300));
      expect(await fetchMessageReactions(baseUrl, triggerId)).toEqual([]);
    } finally {
      try {
        gatewayWs?.close();
      } catch {
        // ignore
      }
      try {
        chatWs?.close();
      } catch {
        // ignore
      }
      serverProc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  }, 30_000);
});
