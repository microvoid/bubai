import { describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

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
      // Still booting.
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for server at ${baseUrl}`);
}

describe('thread fork ancestor history', () => {
  test('includes main-channel messages before the fork point and excludes messages after it', async () => {
    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bubai-thread-history-'));
    const botToken = 'test-thread-history-token';
    const child = spawn('bun', ['apps/server/src/main.ts'], {
      cwd: path.resolve(import.meta.dir, '../../..'),
      env: {
        ...process.env,
        DATABASE_URL: '',
        PORT: String(port),
        PGLITE_DATA_DIR: path.join(dataDir, 'pglite'),
        UPLOADS_DIR: path.join(dataDir, 'uploads'),
        BUBAI_AUTH_REQUIRED: 'false',
        BOTMUX_DISABLED: 'true',
        BUZZ_BOT_TOKEN: botToken,
        BUZZ_DEFAULT_REPLY_MODE: 'channel_stream',
        BUZZ_THREAD_ANCESTOR_LIMIT: '8',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let gatewayWs: WebSocket | null = null;
    let chatWs: WebSocket | null = null;
    try {
      await waitForServer(baseUrl);

      const channelRes = await fetch(`${baseUrl}/api/channels`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: `fork-history-${Date.now()}` }),
      });
      expect(channelRes.ok).toBe(true);
      const { channel } = (await channelRes.json()) as { channel: { id: string } };
      const channelId = channel.id;
      expect(channelId).toBeTruthy();

      const pendingCreated: Array<(id: string) => void> = [];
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
            pendingCreated.shift()?.(String(frame.payload.id || ''));
          }
        };
        chatWs!.onerror = () => {
          clearTimeout(timer);
          reject(new Error('Chat WS error'));
        };
      });

      const sendMsg = async (content: string, threadId?: string) =>
        await new Promise<string>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Timed out waiting for message.created')), 5000);
          pendingCreated.push((id) => {
            clearTimeout(timer);
            resolve(id);
          });
          chatWs!.send(
            JSON.stringify({
              type: 'message.send',
              payload: { channelId, userId: 'human_1', content, ...(threadId ? { threadId } : {}) },
            }),
          );
        });

      const receivedTurns: Array<{
        turnId: string;
        replyTarget: { messageId: string; threadId?: string };
        history: Array<{ sender: string; role: 'human' | 'agent'; content: string }>;
      }> = [];
      let waitTurn: ((turn: (typeof receivedTurns)[number]) => void) | null = null;
      const nextTurn = () =>
        new Promise<(typeof receivedTurns)[number]>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Timed out waiting for bot turn')), 5000);
          waitTurn = (turn) => {
            clearTimeout(timer);
            waitTurn = null;
            resolve(turn);
          };
        });

      const wsReady = Promise.withResolvers<void>();
      gatewayWs = new WebSocket(`ws://127.0.0.1:${port}/ws/bot?token=${encodeURIComponent(botToken)}`);
      gatewayWs.addEventListener('open', () => {
        gatewayWs!.send(
          JSON.stringify({
            type: 'bot.hello',
            payload: {
              adapterType: 'gateway',
              agents: [{ id: 'fork_bot', name: 'ForkBot', cliId: 'codex' }],
            },
          }),
        );
      });
      gatewayWs.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data)) as Record<string, any>;
        if (msg.type === 'bot.welcome') {
          wsReady.resolve();
        } else if (msg.type === 'turn.requested') {
          const turn = {
            turnId: String(msg.turnId || ''),
            replyTarget: msg.replyTarget as { messageId: string; threadId?: string },
            history: (msg.history || []) as Array<{ sender: string; role: 'human' | 'agent'; content: string }>,
          };
          receivedTurns.push(turn);
          waitTurn?.(turn);
        }
      });
      await wsReady.promise;

      // Join channel
      const joinRes = await fetch(`${baseUrl}/api/channels/${channelId}/members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: 'fork_bot' }),
      });
      expect(joinRes.ok).toBe(true);

      // Main-channel background before the fork point: M1, M2
      await sendMsg('M1 background context');
      await new Promise((r) => setTimeout(r, 15));
      await sendMsg('M2 additional detail');
      await new Promise((r) => setTimeout(r, 15));

      // M3 triggers bot reply card R3
      const firstTurnPromise = nextTurn();
      await sendMsg('@ForkBot M3 implement feature');
      const firstTurn = await firstTurnPromise;

      gatewayWs.send(
        JSON.stringify({
          type: 'bot.turn.complete',
          payload: {
            botId: 'fork_bot',
            messageId: firstTurn.replyTarget.messageId,
            status: 'completed',
            content: 'R3 feature implemented',
          },
        }),
      );
      await new Promise((r) => setTimeout(r, 150));

      // M4 arrives in main channel AFTER the fork point
      await sendMsg('M4 unrelated later main-channel message');
      await new Promise((r) => setTimeout(r, 15));

      // Fork a thread under R3
      const threadTurnPromise = nextTurn();
      await sendMsg('@ForkBot commit and push', firstTurn.replyTarget.messageId);
      const threadTurn = await threadTurnPromise;

      const contents = threadTurn.history.map((m) => m.content);
      expect(contents).toEqual([
        'M1 background context',
        'M2 additional detail',
        '@ForkBot M3 implement feature',
        'R3 feature implemented',
      ]);
      expect(contents.some((c) => c.includes('M4 unrelated later'))).toBe(false);
    } finally {
      try {
        chatWs?.close();
      } catch {
        // ignore
      }
      try {
        gatewayWs?.close();
      } catch {
        // ignore
      }
      child.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  }, 30_000);
});
