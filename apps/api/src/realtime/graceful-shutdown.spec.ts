import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { ServiceUnavailableException } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket as WsClient } from 'ws';
import { HealthController } from '../modules/health/health.controller.js';
import { HealthService } from '../modules/health/health.service.js';
import { WsUpgradeDispatcher } from './ws-upgrade.dispatcher.js';

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to pick free port')));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function waitForHealthz(baseUrl: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/healthz`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/healthz`);
}

describe('Graceful shutdown (SIGTERM PID-1 exit, WS 1012, /healthz 503)', () => {
  const children: ChildProcess[] = [];
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const child of children.splice(0)) {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
      }
    }
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns 503 from /healthz as soon as HealthService enters shutdown', () => {
    const healthService = new HealthService(
      {} as never,
      'postgres',
      { driver: 's3', detail: 'bucket' } as never,
    );
    const controller = new HealthController(healthService);

    expect(controller.getHealthz()).toEqual({ ok: true, db: 'postgres', storage: 's3' });

    healthService.beforeApplicationShutdown();
    expect(() => controller.getHealthz()).toThrow(ServiceUnavailableException);
  });

  it('rejects new WebSocket upgrades with 503 after WsUpgradeDispatcher enters shutdown', async () => {
    const broadcast = { closeAll: vi.fn() };
    const botGateway = { closeAll: vi.fn() };
    const dispatcher = new WsUpgradeDispatcher(
      {} as never,
      botGateway as never,
      {} as never,
      broadcast as never,
    );
    const closeIdleConnections = vi.fn();
    const fakeServer = {
      on: vi.fn(),
      closeIdleConnections,
      closeAllConnections: vi.fn(),
    };
    dispatcher.attach(fakeServer as never);
    dispatcher.beforeApplicationShutdown('SIGTERM');

    expect(broadcast.closeAll).toHaveBeenCalledWith(1012, 'Service Restart');
    expect(botGateway.closeAll).toHaveBeenCalledWith(1012, 'Service Restart');
    expect(closeIdleConnections).toHaveBeenCalledTimes(1);

    const written: string[] = [];
    const destroyed = vi.fn();
    const fakeSocket = {
      write: (chunk: string) => written.push(chunk),
      destroy: destroyed,
    };
    const upgradeListener = fakeServer.on.mock.calls.find(([ev]) => ev === 'upgrade')?.[1] as
      | ((req: http.IncomingMessage, socket: unknown, head: Buffer) => void)
      | undefined;
    expect(upgradeListener).toBeDefined();
    upgradeListener!({ url: '/ws', headers: { host: '127.0.0.1' } } as http.IncomingMessage, fakeSocket, Buffer.alloc(0));
    await Promise.resolve();

    expect(written.join('')).toContain('HTTP/1.1 503 Service Unavailable');
    expect(destroyed).toHaveBeenCalledTimes(1);
  });

  it('drains active /ws + keep-alive HTTP connections with WS 1012 and exits with code 0 on SIGTERM', async () => {
    const port = await getFreePort();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-sigterm-'));
    tmpDirs.push(tmpDir);
    const baseUrl = `http://127.0.0.1:${port}`;
    const entry = path.resolve(import.meta.dirname, '../../dist/main.js');
    const proc = spawn(process.execPath, [entry], {
      env: {
        ...process.env,
        PORT: String(port),
        BUBAI_BIND_HOST: '127.0.0.1',
        BUBAI_AUTH_REQUIRED: 'false',
        BOTMUX_DISABLED: 'true',
        DATA_DIR: path.join(tmpDir, 'db'),
        UPLOAD_DIR: path.join(tmpDir, 'uploads'),
        DATABASE_URL: '',
      },
      stdio: 'pipe',
    });
    children.push(proc);

    await waitForHealthz(baseUrl);

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?userId=u-owner`);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error('WebSocket failed to open'));
      setTimeout(() => reject(new Error('WebSocket open timeout')), 5_000);
    });
    const wsClosed = new Promise<{ code: number; reason: string }>((resolve) => {
      ws.onclose = (ev) => resolve({ code: ev.code, reason: ev.reason });
    });

    const keepAliveAgent = new http.Agent({ keepAlive: true });
    try {
      await new Promise<void>((resolve, reject) => {
        http
          .get(`${baseUrl}/healthz`, { agent: keepAliveAgent }, (res) => {
            res.resume();
            res.on('end', () => resolve());
          })
          .on('error', reject);
      });

      const startedAt = Date.now();
      proc.kill('SIGTERM');
      const exit = await Promise.race([
        new Promise<{ code: number | null; signal: NodeJS.Signals | null; ms: number }>((resolve) => {
          proc.once('exit', (code, signal) => resolve({ code, signal, ms: Date.now() - startedAt }));
        }),
        new Promise<{ timeout: true; ms: number }>((resolve) => {
          setTimeout(() => resolve({ timeout: true, ms: Date.now() - startedAt }), 8_000);
        }),
      ]);
      const closeEvent = await Promise.race([
        wsClosed,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 3_000)),
      ]);

      expect(closeEvent).toEqual({ code: 1012, reason: 'Service Restart' });
      expect('timeout' in exit).toBe(false);
      if (!('timeout' in exit)) {
        // Explicit code 0 (useProcessExit: true) ensures PID 1 inside Docker exits
        // cleanly instead of ignoring process.kill(1, 'SIGTERM') until SIGKILL.
        expect(exit.code).toBe(0);
        expect(exit.signal).toBeNull();
        expect(exit.ms).toBeLessThan(5_000);
      }
    } finally {
      keepAliveAgent.destroy();
    }
  }, 30_000);

  it('reaps unresponsive half-open /ws/bot sockets via pong tracking while keeping active sockets alive', async () => {
    const port = await getFreePort();
    const closedIds: string[] = [];
    const openedIds: string[] = [];
    const botGateway = {
      authenticateUpgrade: vi.fn(async (_req: http.IncomingMessage, url: URL) => ({
        kind: 'bot-gateway' as const,
        connectionId: url.searchParams.get('cid') || 'gw-default',
        botUserId: 'bot-1',
        isServerKey: false,
        boundAgentIds: new Set<string>(),
      })),
      handleOpen: vi.fn((ws: { data: { connectionId: string } }) => {
        openedIds.push(ws.data.connectionId);
      }),
      handleMessage: vi.fn(async () => {}),
      handleClose: vi.fn(async (ws: { data: { connectionId: string } }) => {
        closedIds.push(ws.data.connectionId);
      }),
      closeAll: vi.fn(),
    };
    const dispatcher = new WsUpgradeDispatcher(
      { closeAll: vi.fn() } as never,
      botGateway as never,
      { closeAll: vi.fn() } as never,
      { closeAll: vi.fn() } as never,
    );

    const server = http.createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    dispatcher.attach(server, { pingIntervalMs: 45 });
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));

    const wsAlive = new WsClient(`ws://127.0.0.1:${port}/ws/bot?cid=gw-alive`, { autoPong: true });
    const wsHalfOpen = new WsClient(`ws://127.0.0.1:${port}/ws/bot?cid=gw-half-open`, { autoPong: false });

    try {
      await Promise.all([
        new Promise<void>((resolve, reject) => {
          wsAlive.once('open', resolve);
          wsAlive.once('error', reject);
        }),
        new Promise<void>((resolve, reject) => {
          wsHalfOpen.once('open', resolve);
          wsHalfOpen.once('error', reject);
        }),
      ]);
      expect(openedIds.sort()).toEqual(['gw-alive', 'gw-half-open']);

      // Wait ~4 ping ticks: wsHalfOpen (no pong, no frames) MUST be terminated; wsAlive stays OPEN.
      await new Promise((r) => setTimeout(r, 220));
      expect(closedIds).toContain('gw-half-open');
      expect(closedIds).not.toContain('gw-alive');
      expect(wsHalfOpen.readyState).toBe(WsClient.CLOSED);
      expect(wsAlive.readyState).toBe(WsClient.OPEN);
    } finally {
      wsAlive.terminate();
      wsHalfOpen.terminate();
      dispatcher.beforeApplicationShutdown('test');
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
