import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { AUTH_DDL, botCredentials, buildBucketId, resolveWindowBounds } from '@bubai/auth';
import { openChatDatabase } from '@bubai/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppConfigService } from '../config/app-config.service.js';
import type { ServerLoggerService } from '../logging/server-logger.service.js';
import { QuotaPlansPolicy } from '../modules/quotas/quota-plans.policy.js';
import { WorkspaceQuotaRepository } from '../modules/quotas/workspace-quota.repository.js';
import { WorkspaceQuotaService } from '../modules/quotas/workspace-quota.service.js';
import { AccountEmailService } from './account-email.service.js';
import { AuthService } from './auth.service.js';
import { BetterAuthMiddleware } from './better-auth.middleware.js';
import { OfficialLlmAuthBridgeService } from './official-llm-auth-bridge.service.js';
import { WorkspaceAccessPolicy } from './workspace-access.policy.js';

interface MockUpstreamCapture {
  url: string;
  auth: string | undefined;
  body: Record<string, unknown>;
}

describe('Official LLM Gateway real PGlite + HTTP SSE E2E integration', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function startMockDeepSeekServer() {
    let behavior: 'sse-normal' | 'sse-slow' | 'sse-abortable' | '502' = 'sse-normal';
    let slowRelease: (() => void) | null = null;
    let slowGate = new Promise<void>((r) => {
      slowRelease = r;
    });
    let abortObserved = false;
    let abortResolve: (() => void) | null = null;
    let abortPromise = new Promise<void>((r) => {
      abortResolve = r;
    });
    const captures: MockUpstreamCapture[] = [];

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', async () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        captures.push({
          url: req.url || '',
          auth: req.headers.authorization,
          body,
        });

        if (behavior === '502') {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'DeepSeek upstream unavailable' } }));
          return;
        }

        if (behavior === 'sse-abortable') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          res.write(
            `data: ${JSON.stringify({ id: 'ds-abort', choices: [{ delta: { content: 'First streamed chunk for disconnect billing test.' } }] })}\n\n`,
          );
          const timer = setTimeout(() => {
            if (!res.writableEnded) {
              res.write(
                `data: ${JSON.stringify({ id: 'ds-abort', choices: [], usage: { prompt_tokens: 10, completion_tokens: 500, total_tokens: 510 } })}\n\n`,
              );
              res.write('data: [DONE]\n\n');
              res.end();
            }
          }, 15_000);
          res.once('close', () => {
            if (!res.writableEnded) {
              abortObserved = true;
              clearTimeout(timer);
              abortResolve?.();
            }
          });
          return;
        }

        if (behavior === 'sse-slow') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
          });
          res.write(
            `data: ${JSON.stringify({ id: 'ds-slow', choices: [{ delta: { content: 'Working...' } }] })}\n\n`,
          );
          await slowGate;
          if (!res.writableEnded) {
            res.write(
              `data: ${JSON.stringify({ id: 'ds-slow', choices: [], usage: { prompt_tokens: 300, completion_tokens: 200, total_tokens: 500 } })}\n\n`,
            );
            res.write('data: [DONE]\n\n');
            res.end();
          }
          return;
        }

        // sse-normal: emit two chunks separated by 40ms then final usage frame
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        res.write(
          `data: ${JSON.stringify({ id: 'ds-1', choices: [{ delta: { content: 'Hello ' } }] })}\n\n`,
        );
        await new Promise((r) => setTimeout(r, 40));
        res.write(
          `data: ${JSON.stringify({ id: 'ds-1', choices: [{ delta: { content: 'from DeepSeek!' } }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ id: 'ds-1', choices: [], usage: { prompt_tokens: 120, completion_tokens: 80, total_tokens: 200 } })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind mock DeepSeek server');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    cleanups.push(async () => {
      slowRelease?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    return {
      baseUrl,
      captures,
      setBehavior(next: typeof behavior) {
        behavior = next;
      },
      resetSlowGate() {
        slowGate = new Promise<void>((r) => {
          slowRelease = r;
        });
      },
      releaseSlow() {
        slowRelease?.();
      },
      resetAbort() {
        abortObserved = false;
        abortPromise = new Promise<void>((r) => {
          abortResolve = r;
        });
      },
      get abortObserved() {
        return abortObserved;
      },
      waitForAbort(timeoutMs = 3_000) {
        return Promise.race([
          abortPromise,
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('Timed out waiting for upstream abort')), timeoutMs),
          ),
        ]);
      },
    };
  }

  async function createHarness(mockBaseUrl: string) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-llm-gw-'));
    const db = await openChatDatabase({
      dataDir: tmpDir,
      databaseUrl: '',
      beforeDdl: AUTH_DDL,
    });
    cleanups.push(async () => {
      await db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const savedEnv = {
      BUBAI_OFFICIAL_LLM_API_KEY: process.env.BUBAI_OFFICIAL_LLM_API_KEY,
      BUBAI_OFFICIAL_LLM_BASE_URL: process.env.BUBAI_OFFICIAL_LLM_BASE_URL,
      BUBAI_OFFICIAL_LLM_MODEL: process.env.BUBAI_OFFICIAL_LLM_MODEL,
      BUBAI_OFFICIAL_LLM_DISPLAY_NAME: process.env.BUBAI_OFFICIAL_LLM_DISPLAY_NAME,
      BUBAI_OFFICIAL_LLM_QUOTA_MODE: process.env.BUBAI_OFFICIAL_LLM_QUOTA_MODE,
    };
    process.env.BUBAI_OFFICIAL_LLM_API_KEY = 'sk-test-deepseek-key';
    process.env.BUBAI_OFFICIAL_LLM_BASE_URL = mockBaseUrl;
    process.env.BUBAI_OFFICIAL_LLM_MODEL = 'deepseek-chat';
    process.env.BUBAI_OFFICIAL_LLM_DISPLAY_NAME = 'BubAI Assistant';
    process.env.BUBAI_OFFICIAL_LLM_QUOTA_MODE = 'enforce';
    cleanups.push(async () => {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });

    const config = new AppConfigService();
    const logs: Array<{ level: string; message: string; fields: Record<string, unknown> }> = [];
    const serverLogger = {
      info: vi.fn((message: string, fields?: Record<string, unknown>) => {
        logs.push({ level: 'info', message, fields: fields ?? {} });
      }),
      warn: vi.fn((message: string, fields?: Record<string, unknown>) => {
        logs.push({ level: 'warn', message, fields: fields ?? {} });
      }),
      error: vi.fn((message: string, fields?: Record<string, unknown>) => {
        logs.push({ level: 'error', message, fields: fields ?? {} });
      }),
    } as unknown as ServerLoggerService;

    const policy = new QuotaPlansPolicy();
    const quotaRepo = new WorkspaceQuotaRepository(db.prisma, policy);
    const quotaService = new WorkspaceQuotaService(db.prisma, config, policy, serverLogger, quotaRepo);
    const workspaceAccess = new WorkspaceAccessPolicy(db.prisma, config);
    const officialLlmBridge = new OfficialLlmAuthBridgeService(
      db.prisma,
      config,
      quotaService,
      workspaceAccess,
      serverLogger,
    );
    const accountEmail = new AccountEmailService(config);
    const authService = new AuthService(db.prisma, config, accountEmail, officialLlmBridge);
    const middleware = new BetterAuthMiddleware(authService, db.prisma);

    const app = express();
    app.use('/api/auth', (req, res, next) => {
      void middleware.use(req, res, next);
    });
    app.get('/api/workspaces/quota', async (req, res) => {
      const session = await authService.resolveAuthSession(req.headers);
      if (!session) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      const orgId =
        (typeof req.query.organizationId === 'string' && req.query.organizationId.trim()) ||
        session.organizationId;
      if (orgId && !(await workspaceAccess.isOrgMember(session.userId, orgId))) {
        res.status(403).json({ error: 'Forbidden' });
        return;
      }
      const snapshot = await quotaService.getQuotaSnapshot(orgId ?? null);
      res.json(snapshot);
    });

    const httpServer = http.createServer(app);
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const addr = httpServer.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind API test server');
    const apiBaseUrl = `http://127.0.0.1:${addr.port}`;

    cleanups.push(async () => {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    });

    // Seed humans, orgs, channels, bots, and bot keys via real Better Auth APIs
    const ownerSignUp = await authService.auth.api.signUpEmail({
      body: { name: 'Owner Alice', email: 'alice@example.test', password: 'password-123456' },
    });
    const ownerId = ownerSignUp.user.id;
    await db.prisma.user.update({
      where: { id: ownerId },
      data: { role: 'admin', emailVerified: true },
    });
    const ownerSignIn = await authService.auth.api.signInEmail({
      body: { email: 'alice@example.test', password: 'password-123456' },
      returnHeaders: true,
    });
    const ownerCookie = ownerSignIn.headers.get('set-cookie')!;

    const outsiderSignUp = await authService.auth.api.signUpEmail({
      body: { name: 'Outsider Bob', email: 'bob@example.test', password: 'password-123456' },
    });
    const outsiderId = outsiderSignUp.user.id;
    await db.prisma.user.update({
      where: { id: outsiderId },
      data: { emailVerified: true },
    });
    const outsiderSignIn = await authService.auth.api.signInEmail({
      body: { email: 'bob@example.test', password: 'password-123456' },
      returnHeaders: true,
    });
    const outsiderCookie = outsiderSignIn.headers.get('set-cookie')!;

    const orgA = await authService.auth.api.createOrganization({
      headers: new Headers({ cookie: ownerCookie }),
      body: { name: 'Workspace A', slug: 'workspace-a' },
    });
    const orgB = await authService.auth.api.createOrganization({
      headers: new Headers({ cookie: ownerCookie }),
      body: { name: 'Workspace B', slug: 'workspace-b' },
    });
    const orgC = await authService.auth.api.createOrganization({
      headers: new Headers({ cookie: outsiderCookie }),
      body: { name: 'Workspace C', slug: 'workspace-c' },
    });
    const orgAId = orgA!.id;
    const orgBId = orgB!.id;
    const orgCId = orgC!.id;

    // Set owner's active org to orgA
    await authService.auth.api.setActiveOrganization({
      headers: new Headers({ cookie: ownerCookie }),
      body: { organizationId: orgAId },
    });

    const creds = botCredentials(authService.auth.api);
    const botA = await authService.auth.api.createBotUser({
      body: { name: 'Official Bot A', email: 'bot-a@bot.bubai.local', createdByUserId: ownerId },
    });
    const botA2 = await authService.auth.api.createBotUser({
      body: { name: 'Other Bot A2', email: 'bot-a2@bot.bubai.local', createdByUserId: ownerId },
    });
    const botArchived = await authService.auth.api.createBotUser({
      body: { name: 'Archived Bot', email: 'bot-arch@bot.bubai.local', createdByUserId: ownerId },
    });
    const botDisabled = await authService.auth.api.createBotUser({
      body: { name: 'Disabled Bot', email: 'bot-dis@bot.bubai.local', createdByUserId: ownerId },
    });

    await db.prisma.agentProfile.createMany({
      data: [
        { agentId: botA.id, organizationId: orgAId, ownerUserId: ownerId, displayName: 'Official Bot A', archived: false },
        { agentId: botA2.id, organizationId: orgAId, ownerUserId: ownerId, displayName: 'Other Bot A2', archived: false },
        { agentId: botArchived.id, organizationId: orgAId, ownerUserId: ownerId, displayName: 'Archived Bot', archived: true },
        { agentId: botDisabled.id, organizationId: orgAId, ownerUserId: ownerId, displayName: 'Disabled Bot', archived: false },
      ],
    });

    const botAKey = (await creds.issueBotKey(botA.id)).key;
    const botArchivedKey = (await creds.issueBotKey(botArchived.id)).key;
    const botDisabledKey = (await creds.issueBotKey(botDisabled.id)).key;
    await authService.auth.api.disableBotUser({ body: { userId: botDisabled.id } });

    const channelA = await db.prisma.channel.create({
      data: { name: 'general-a', organizationId: orgAId, createdByUserId: ownerId },
    });
    const channelB = await db.prisma.channel.create({
      data: { name: 'general-b', organizationId: orgBId, createdByUserId: ownerId },
    });

    const activeTurnA = randomUUID();
    const settledTurnA = randomUUID();
    const otherBotTurnA = randomUUID();
    const crossOrgTurnB = randomUUID();

    await db.prisma.asyncAgentTurn.createMany({
      data: [
        { id: activeTurnA, channelId: channelA.id, context: { botId: botA.id }, settledSilently: false },
        { id: settledTurnA, channelId: channelA.id, context: { botId: botA.id }, settledSilently: true },
        { id: otherBotTurnA, channelId: channelA.id, context: { botId: botA2.id }, settledSilently: false },
        { id: crossOrgTurnB, channelId: channelB.id, context: { botId: botA.id }, settledSilently: false },
      ],
    });

    return {
      db,
      apiBaseUrl,
      authService,
      quotaService,
      logs,
      ownerId,
      ownerCookie,
      outsiderId,
      outsiderCookie,
      orgAId,
      orgBId,
      orgCId,
      channelAId: channelA.id,
      channelBId: channelB.id,
      botA,
      botAId: botA.id,
      botA2Id: botA2.id,
      botAKey,
      botArchivedKey,
      botDisabledKey,
      activeTurnA,
      settledTurnA,
      otherBotTurnA,
      crossOrgTurnB,
    };
  }

  it('streams SSE incrementally for valid bot key + active turn, clamps max_tokens, and settles exact usage into /api/workspaces/quota', async () => {
    const mock = await startMockDeepSeekServer();
    const h = await createHarness(mock.baseUrl);

    const res = await fetch(`${h.apiBaseUrl}/api/auth/llm/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${h.botAKey}`,
        'X-Bubai-Turn-Id': h.activeTurnA,
      },
      body: JSON.stringify({
        model: 'bubai-default',
        stream: true,
        max_tokens: 16_384,
        messages: [{ role: 'user', content: 'Say hello via SSE' }],
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type') || '').toContain('text/event-stream');

    const chunkTimes: number[] = [];
    const chunks: string[] = [];
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunkTimes.push(Date.now());
      chunks.push(decoder.decode(value, { stream: true }));
    }
    const fullSse = chunks.join('');
    expect(fullSse).toContain('Hello ');
    expect(fullSse).toContain('from DeepSeek!');
    expect(fullSse).toContain('[DONE]');
    // Proves true incremental streaming (multiple chunks arrived across the 40ms gap)
    expect(chunkTimes.length).toBeGreaterThanOrEqual(2);
    expect(chunkTimes[chunkTimes.length - 1]! - chunkTimes[0]!).toBeGreaterThanOrEqual(25);

    // Upstream received translated model, clamped max_tokens (Free=4096), and stream_options
    expect(mock.captures).toHaveLength(1);
    expect(mock.captures[0]!.auth).toBe('Bearer sk-test-deepseek-key');
    expect(mock.captures[0]!.body.model).toBe('deepseek-chat');
    expect(mock.captures[0]!.body.max_tokens).toBe(4096);
    expect(mock.captures[0]!.body.stream_options).toEqual({ include_usage: true });

    // GET /api/workspaces/quota reflects exact hour & month settled tokens
    const quotaRes = await fetch(`${h.apiBaseUrl}/api/workspaces/quota`, {
      headers: { cookie: h.ownerCookie },
    });
    expect(quotaRes.status).toBe(200);
    const quota = (await quotaRes.json()) as {
      officialLlmEnabled: boolean;
      limits: { maxMembers: number; maxLlmTokensPerHour: number; maxLlmTokensPerMonth: number };
      usage: {
        llmHourly: { usedTokens: number; reservedTokens: number; limitTokens: number; requestCount: number; resetAt: string };
        llmMonthly: { usedTokens: number; reservedTokens: number; limitTokens: number; requestCount: number; resetAt: string };
      };
    };
    expect(quota.officialLlmEnabled).toBe(true);
    expect(quota.limits.maxMembers).toBe(10);
    expect(quota.usage.llmHourly.usedTokens).toBe(200);
    expect(quota.usage.llmHourly.reservedTokens).toBe(0);
    expect(quota.usage.llmHourly.limitTokens).toBe(100_000);
    expect(quota.usage.llmHourly.requestCount).toBe(1);
    expect(quota.usage.llmMonthly.usedTokens).toBe(200);
    expect(quota.usage.llmMonthly.reservedTokens).toBe(0);
    expect(quota.usage.llmMonthly.limitTokens).toBe(2_000_000);
    expect(quota.usage.llmMonthly.requestCount).toBe(1);
  });

  it('enforces Free concurrency limit (429 LLM_CONCURRENCY_LIMIT) and prevents overselling under 10 concurrent streams hitting remaining token quota (429 WORKSPACE_QUOTA_EXCEEDED + Retry-After)', async () => {
    const mock = await startMockDeepSeekServer();
    const h = await createHarness(mock.baseUrl);

    // Part A: Free default maxLlmConcurrentStreams = 2 -> 3rd concurrent stream gets 429 LLM_CONCURRENCY_LIMIT
    mock.setBehavior('sse-slow');
    mock.resetSlowGate();
    const makeSlowReq = () =>
      fetch(`${h.apiBaseUrl}/api/auth/llm/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${h.botAKey}`,
          'X-Bubai-Turn-Id': h.activeTurnA,
        },
        body: JSON.stringify({
          model: 'bubai-default',
          stream: true,
          max_tokens: 1000,
          messages: [{ role: 'user', content: 'slow stream' }],
        }),
      });

    const p1 = makeSlowReq();
    const p2 = makeSlowReq();
    // Wait until both streams have entered upstream
    await vi.waitFor(() => expect(mock.captures.length).toBe(2), { timeout: 2_000 });

    const third = await makeSlowReq();
    expect(third.status).toBe(429);
    const thirdJson = (await third.json()) as { error: { code: string } };
    expect(thirdJson.error.code).toBe('LLM_CONCURRENCY_LIMIT');

    mock.releaseSlow();
    const [r1, r2] = await Promise.all([p1, p2]);
    await Promise.all([r1.text(), r2.text()]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);

    // Part B: 10 concurrent streams hitting Free remaining 10,000 tokens (raise stream concurrency override to 20 so token atomicity is directly stressed)
    await h.quotaService.setWorkspacePlan(h.ownerId, h.orgAId, {
      plan: 'free',
      overrides: { maxLlmConcurrentStreams: 20 },
    });
    const now = new Date();
    const hourBounds = resolveWindowBounds('utc_hour', now);
    const hourId = buildBucketId(h.orgAId, 'hour', hourBounds.windowStart);
    // Set hour bucket to 90_000 used tokens (10_000 remaining out of 100_000)
    await h.db.prisma.llmUsageBucket.update({
      where: { id: hourId },
      data: { totalTokens: BigInt(90_000), reservedTokens: BigInt(0), reservedAt: null },
    });

    mock.resetSlowGate();
    const tenReqs = Array.from({ length: 10 }, () =>
      fetch(`${h.apiBaseUrl}/api/auth/llm/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${h.botAKey}`,
          'X-Bubai-Turn-Id': h.activeTurnA,
        },
        body: JSON.stringify({
          model: 'bubai-default',
          stream: true,
          max_tokens: 3_000,
          messages: [{ role: 'user', content: 'burst' }],
        }),
      }),
    );

    // Let all 10 hit reserve() while accepted ones wait on slowGate
    await new Promise((r) => setTimeout(r, 150));
    mock.releaseSlow();
    const responses = await Promise.all(tenReqs);

    const okResponses = responses.filter((r) => r.status === 200);
    const deniedResponses = responses.filter((r) => r.status === 429);
    // Each estimates ~3_007 tokens -> at most 3 fit in 10_000 remaining tokens!
    expect(okResponses.length).toBe(3);
    expect(deniedResponses.length).toBe(7);

    await Promise.all(okResponses.map((r) => r.text()));
    for (const denied of deniedResponses) {
      expect(Number(denied.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      const errBody = (await denied.json()) as {
        error: {
          code: string;
          resource: string;
          plan: string;
          used: number;
          limit: number;
          resetAt: string;
          message: string;
        };
      };
      expect(errBody.error.code).toBe('WORKSPACE_QUOTA_EXCEEDED');
      expect(errBody.error.resource).toBe('llm_tokens_hourly');
      expect(errBody.error.plan).toBe('free');
      expect(errBody.error.limit).toBe(100_000);
      expect(errBody.error.resetAt).toBe(hourBounds.resetAt.toISOString());
    }

    const snap = await h.quotaService.getQuotaSnapshot(h.orgAId);
    expect(snap.usage.llmHourly.reservedTokens).toBe(0);
    // 90_000 seeded + 3 * 500 settled = 91_500 (never oversold!)
    expect(snap.usage.llmHourly.usedTokens).toBe(91_500);
  });

  it('aborts upstream and settles conservatively on client disconnect, and refunds 100% on upstream 502', async () => {
    const mock = await startMockDeepSeekServer();
    const h = await createHarness(mock.baseUrl);

    // 1) Client mid-stream disconnect -> upstream aborted & conservative tokens settled
    mock.setBehavior('sse-abortable');
    mock.resetAbort();
    const ac = new AbortController();
    const streamRes = await fetch(`${h.apiBaseUrl}/api/auth/llm/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${h.botAKey}`,
        'X-Bubai-Turn-Id': h.activeTurnA,
      },
      body: JSON.stringify({
        model: 'bubai-default',
        stream: true,
        messages: [{ role: 'user', content: 'Please write a very detailed explanation of consensus protocols' }],
      }),
      signal: ac.signal,
    });
    expect(streamRes.status).toBe(200);
    const reader = streamRes.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(new TextDecoder().decode(first.value)).toContain('First streamed chunk');

    ac.abort();
    await reader.cancel().catch(() => {});
    await mock.waitForAbort(3_000);
    expect(mock.abortObserved).toBe(true);

    // Wait for async settle to commit cleanly
    await vi.waitFor(async () => {
      const snap = await h.quotaService.getQuotaSnapshot(h.orgAId);
      expect(snap.usage.llmHourly.reservedTokens).toBe(0);
      expect(snap.usage.llmHourly.usedTokens).toBeGreaterThan(0);
      expect(snap.usage.llmHourly.requestCount).toBe(1);
    });

    const snapAfterAbort = await h.quotaService.getQuotaSnapshot(h.orgAId);
    const tokensAfterAbort = snapAfterAbort.usage.llmHourly.usedTokens;

    // 2) Upstream 502 zero output -> 100% refund
    mock.setBehavior('502');
    const errRes = await fetch(`${h.apiBaseUrl}/api/auth/llm/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${h.botAKey}`,
        'X-Bubai-Turn-Id': h.activeTurnA,
      },
      body: JSON.stringify({
        model: 'bubai-default',
        stream: true,
        messages: [{ role: 'user', content: 'trigger 502' }],
      }),
    });
    expect(errRes.status).toBe(502);
    const snapAfter502 = await h.quotaService.getQuotaSnapshot(h.orgAId);
    expect(snapAfter502.usage.llmHourly.reservedTokens).toBe(0);
    expect(snapAfter502.usage.llmHourly.usedTokens).toBe(tokensAfterAbort);
    expect(snapAfter502.usage.llmHourly.requestCount).toBe(1);
  });

  it('rejects missing/forged/settled/cross-bot/cross-org turns, archived/disabled bots, and direct human calls while isolating bot org billing across human workspace switches', async () => {
    const mock = await startMockDeepSeekServer();
    const h = await createHarness(mock.baseUrl);
    const endpoint = `${h.apiBaseUrl}/api/auth/llm/v1/chat/completions`;
    const payload = JSON.stringify({
      model: 'bubai-default',
      stream: true,
      messages: [{ role: 'user', content: 'counterexample check' }],
    });

    // 1) Unauthenticated -> 401
    expect(
      (await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload })).status,
    ).toBe(401);

    // 2) Missing X-Bubai-Turn-Id -> 403
    expect(
      (
        await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${h.botAKey}` },
          body: payload,
        })
      ).status,
    ).toBe(403);

    // 3) Forged non-existent UUID X-Bubai-Turn-Id -> 403
    expect(
      (
        await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${h.botAKey}`,
            'X-Bubai-Turn-Id': randomUUID(),
          },
          body: payload,
        })
      ).status,
    ).toBe(403);

    // 4) Settled turn -> 403
    expect(
      (
        await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${h.botAKey}`,
            'X-Bubai-Turn-Id': h.settledTurnA,
          },
          body: payload,
        })
      ).status,
    ).toBe(403);

    // 5) Another bot's active turn -> 403
    expect(
      (
        await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${h.botAKey}`,
            'X-Bubai-Turn-Id': h.otherBotTurnA,
          },
          body: payload,
        })
      ).status,
    ).toBe(403);

    // 6) Cross-org channel turn -> 403
    expect(
      (
        await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${h.botAKey}`,
            'X-Bubai-Turn-Id': h.crossOrgTurnB,
          },
          body: payload,
        })
      ).status,
    ).toBe(403);

    // 7) Cross-org spoof header -> 403
    expect(
      (
        await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${h.botAKey}`,
            'X-Bubai-Turn-Id': h.activeTurnA,
            'X-Bubai-Organization-Id': h.orgBId,
          },
          body: payload,
        })
      ).status,
    ).toBe(403);

    // 8) Archived bot key -> 403
    expect(
      (
        await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${h.botArchivedKey}`,
            'X-Bubai-Turn-Id': h.activeTurnA,
          },
          body: payload,
        })
      ).status,
    ).toBe(403);

    // 9) Disabled bot key -> 403
    expect(
      (
        await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${h.botDisabledKey}`,
            'X-Bubai-Turn-Id': h.activeTurnA,
          },
          body: payload,
        })
      ).status,
    ).toBe(403);

    // 10) Human session cookie calling /chat/completions directly -> 403
    expect(
      (
        await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: h.apiBaseUrl,
            cookie: h.ownerCookie,
            'X-Bubai-Turn-Id': h.activeTurnA,
          },
          body: payload,
        })
      ).status,
    ).toBe(403);

    // Zero upstream calls made for any rejected request!
    expect(mock.captures).toHaveLength(0);

    // 11) Human switches active workspace on Web from orgA -> orgB; botA still bills strictly to orgA!
    await h.authService.auth.api.setActiveOrganization({
      headers: new Headers({ cookie: h.ownerCookie }),
      body: { organizationId: h.orgBId },
    });

    const okRes = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${h.botAKey}`,
        'X-Bubai-Turn-Id': h.activeTurnA,
      },
      body: payload,
    });
    expect(okRes.status).toBe(200);
    await okRes.text();

    const snapA = await h.quotaService.getQuotaSnapshot(h.orgAId);
    const snapB = await h.quotaService.getQuotaSnapshot(h.orgBId);
    expect(snapA.usage.llmHourly.usedTokens).toBe(200);
    expect(snapB.usage.llmHourly.usedTokens).toBe(0);

    // 12) Human session can read GET /llm/v1/models and GET /llm/quota for own workspace, but NOT outsider's workspace orgC
    const modelsRes = await fetch(`${h.apiBaseUrl}/api/auth/llm/v1/models`, {
      headers: { cookie: h.ownerCookie },
    });
    expect(modelsRes.status).toBe(200);
    const modelsJson = (await modelsRes.json()) as { data: Array<{ id: string }> };
    expect(modelsJson.data[0]?.id).toBe('bubai-default');

    const ownQuotaRes = await fetch(`${h.apiBaseUrl}/api/auth/llm/quota?organizationId=${h.orgAId}`, {
      headers: { cookie: h.ownerCookie },
    });
    expect(ownQuotaRes.status).toBe(200);
    const ownQuota = (await ownQuotaRes.json()) as {
      scopeId: string;
      windows: Array<{ kind: string; totalTokens: number }>;
    };
    expect(ownQuota.scopeId).toBe(h.orgAId);
    expect(ownQuota.windows.find((w) => w.kind === 'hour')?.totalTokens).toBe(200);

    const crossOrgQuotaRes = await fetch(`${h.apiBaseUrl}/api/auth/llm/quota?organizationId=${h.orgCId}`, {
      headers: { cookie: h.ownerCookie },
    });
    expect(crossOrgQuotaRes.status).toBe(403);
  });

  it('accepts default placeholder-running message turns (BUBAI_ASYNC_PUSH=off) and rejects settled, deleted, or cross-bot/org placeholders', async () => {
    const mock = await startMockDeepSeekServer();
    mock.setBehavior('sse-fast');
    const h = await createHarness(mock.baseUrl);
    const endpoint = `${h.apiBaseUrl}/api/auth/llm/v1/chat/completions`;
    const payload = JSON.stringify({
      model: 'bubai-default',
      stream: true,
      messages: [{ role: 'user', content: 'run on default placeholder turn' }],
    });

    const runningPlaceholder = await h.db.prisma.message.create({
      data: {
        channelId: h.channelAId,
        senderAgentId: h.botAId,
        content: '',
        card: { title: 'Official Bot A', status: 'running', phase: 'thinking' },
      },
    });

    const okRes = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${h.botAKey}`,
        'X-Bubai-Turn-Id': runningPlaceholder.id,
      },
      body: payload,
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.text()).toContain('ok');
    expect(mock.captures).toHaveLength(1);

    const snapAfter = await h.quotaService.getQuotaSnapshot(h.orgAId);
    expect(snapAfter.usage.llmHourly.usedTokens).toBeGreaterThan(0);

    // Counterexample A: once placeholder transitions to completed -> 403
    await h.db.prisma.message.update({
      where: { id: runningPlaceholder.id },
      data: { content: 'Placeholder OK', card: { title: 'Official Bot A', status: 'completed' } },
    });
    expect(
      (
        await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${h.botAKey}`,
            'X-Bubai-Turn-Id': runningPlaceholder.id,
          },
          body: payload,
        })
      ).status,
    ).toBe(403);

    // Counterexample B: deleted running placeholder -> 403
    const deletedPlaceholder = await h.db.prisma.message.create({
      data: {
        channelId: h.channelAId,
        senderAgentId: h.botAId,
        content: '',
        deletedAt: new Date(),
        card: { title: 'Official Bot A', status: 'running' },
      },
    });
    expect(
      (
        await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${h.botAKey}`,
            'X-Bubai-Turn-Id': deletedPlaceholder.id,
          },
          body: payload,
        })
      ).status,
    ).toBe(403);

    // Counterexample C: another bot's running placeholder in same org -> 403
    const otherBotPlaceholder = await h.db.prisma.message.create({
      data: {
        channelId: h.channelAId,
        senderAgentId: h.botA2Id,
        content: '',
        card: { title: 'Bot A2', status: 'running' },
      },
    });
    expect(
      (
        await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${h.botAKey}`,
            'X-Bubai-Turn-Id': otherBotPlaceholder.id,
          },
          body: payload,
        })
      ).status,
    ).toBe(403);

    // Counterexample D: running placeholder in another org -> 403
    const crossOrgPlaceholder = await h.db.prisma.message.create({
      data: {
        channelId: h.channelBId,
        senderAgentId: h.botAId,
        content: '',
        card: { title: 'Cross Org', status: 'running' },
      },
    });
    expect(
      (
        await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${h.botAKey}`,
            'X-Bubai-Turn-Id': crossOrgPlaceholder.id,
          },
          body: payload,
        })
      ).status,
    ).toBe(403);

    // No extra upstream calls for any of the 4 rejected counterexamples
    expect(mock.captures).toHaveLength(1);
  });
});
