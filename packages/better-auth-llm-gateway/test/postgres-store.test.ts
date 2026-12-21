import assert from 'node:assert/strict';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import {
  llmGateway,
  resolveReserveWindows,
  type QuotaWindowRule,
} from '../src/index.js';
import { deepseekProvider } from '../src/providers/index.js';
import { createPostgresQuotaStore, LLM_GATEWAY_DDL } from '../src/stores/index.js';

async function openPGliteStore(staleReservationTtlMs?: number) {
  const pglite = new PGlite();
  await pglite.waitReady;
  await pglite.exec(LLM_GATEWAY_DDL);
  const store = createPostgresQuotaStore(
    pglite,
    staleReservationTtlMs !== undefined ? { staleReservationTtlMs } : {},
  );
  return { pglite, store };
}

test('PostgresQuotaStore prevents overselling under 10 concurrent reservations and rolls back partial windows atomically', async () => {
  const { pglite, store } = await openPGliteStore();
  try {
    const now = new Date('2026-12-21T04:30:00.000Z');
    const rules: QuotaWindowRule[] = [
      { kind: 'hour', maxTokens: 10_000, align: 'utc_hour' },
      { kind: 'month', maxTokens: 100_000, align: 'utc_month' },
    ];
    const windows = resolveReserveWindows('org-race', rules, now);

    // 10 concurrent reservations of 3_000 tokens each against 10_000 hourly cap -> at most 3 allowed (9_000 <= 10_000)
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        store.reserve({
          scopeId: 'org-race',
          plan: 'free',
          mode: 'enforce',
          estimatedTokens: 3_000,
          windows,
          now,
        }),
      ),
    );

    const allowed = results.filter((r) => r.allowed);
    const denied = results.filter((r) => !r.allowed);
    assert.equal(allowed.length, 3);
    assert.equal(denied.length, 7);
    for (const d of denied) {
      assert.equal(d.violation?.resource, 'llm_tokens_hourly');
      assert.equal(d.violation?.limit, 10_000);
      assert.equal(d.violation?.resetAt, '2026-12-21T05:00:00.000Z');
    }

    const usageBeforeSettle = await store.getUsage('org-race', rules, now);
    const hourSnap = usageBeforeSettle.find((w) => w.kind === 'hour');
    const monthSnap = usageBeforeSettle.find((w) => w.kind === 'month');
    assert.equal(hourSnap?.reservedTokens, 9_000);
    assert.equal(monthSnap?.reservedTokens, 9_000);

    // Settle 2 of them with real usage (1200 + 800) and refund 1 (simulated 502)
    await store.settle({
      scopeId: 'org-race',
      reservationId: allowed[0]!.reservationId,
      estimatedTokens: 3_000,
      windows: allowed[0]!.windows,
      promptTokens: 800,
      completionTokens: 400,
      billedTokens: 1_200,
      now,
    });
    await store.settle({
      scopeId: 'org-race',
      reservationId: allowed[1]!.reservationId,
      estimatedTokens: 3_000,
      windows: allowed[1]!.windows,
      promptTokens: 500,
      completionTokens: 300,
      billedTokens: 800,
      now,
    });
    await store.refund({
      scopeId: 'org-race',
      reservationId: allowed[2]!.reservationId,
      estimatedTokens: 3_000,
      windows: allowed[2]!.windows,
      now,
    });

    const usageAfter = await store.getUsage('org-race', rules, now);
    const hourAfter = usageAfter.find((w) => w.kind === 'hour')!;
    const monthAfter = usageAfter.find((w) => w.kind === 'month')!;
    assert.equal(hourAfter.promptTokens, 1_300);
    assert.equal(hourAfter.completionTokens, 700);
    assert.equal(hourAfter.totalTokens, 2_000);
    assert.equal(hourAfter.reservedTokens, 0);
    assert.equal(hourAfter.requestCount, 2);
    assert.equal(monthAfter.totalTokens, 2_000);
    assert.equal(monthAfter.reservedTokens, 0);
    assert.equal(monthAfter.requestCount, 2);
  } finally {
    await pglite.close();
  }
});

test('PostgresQuotaStore rolls back hourly reservation when monthly window rejects', async () => {
  const { pglite, store } = await openPGliteStore();
  try {
    const now = new Date('2026-12-21T04:30:00.000Z');
    const rules: QuotaWindowRule[] = [
      { kind: 'hour', maxTokens: 100_000, align: 'utc_hour' },
      { kind: 'month', maxTokens: 5_000, align: 'utc_month' },
    ];
    const windows = resolveReserveWindows('org-month-cap', rules, now);

    const first = await store.reserve({
      scopeId: 'org-month-cap',
      plan: 'free',
      mode: 'enforce',
      estimatedTokens: 4_000,
      windows,
      now,
    });
    assert.equal(first.allowed, true);
    await store.settle({
      scopeId: 'org-month-cap',
      reservationId: first.reservationId,
      estimatedTokens: 4_000,
      windows: first.windows,
      promptTokens: 3_000,
      completionTokens: 1_500,
      billedTokens: 4_500,
      now,
    });

    // Hour still has 95_500 remaining, but month only has 500 remaining -> reserve 2_000 must reject AND leave hour reserved_tokens = 0
    const denied = await store.reserve({
      scopeId: 'org-month-cap',
      plan: 'free',
      mode: 'enforce',
      estimatedTokens: 2_000,
      windows,
      now,
    });
    assert.equal(denied.allowed, false);
    assert.equal(denied.violation?.resource, 'llm_tokens_monthly');
    assert.equal(denied.violation?.used, 4_500);
    assert.equal(denied.violation?.limit, 5_000);

    const snap = await store.getUsage('org-month-cap', rules, now);
    assert.equal(snap.find((w) => w.kind === 'hour')?.reservedTokens, 0);
    assert.equal(snap.find((w) => w.kind === 'month')?.reservedTokens, 0);
  } finally {
    await pglite.close();
  }
});

test('PostgresQuotaStore automatically reclaims stale reservations older than 15 minutes and isolates next hour window', async () => {
  const { pglite, store } = await openPGliteStore(15 * 60 * 1000);
  try {
    const t0 = new Date('2026-12-21T04:05:00.000Z');
    const rules: QuotaWindowRule[] = [
      { kind: 'hour', maxTokens: 10_000, align: 'utc_hour' },
      { kind: 'month', maxTokens: 100_000, align: 'utc_month' },
    ];
    const w0 = resolveReserveWindows('org-stale', rules, t0);

    // Simulate a crashed process that reserved 9_000 tokens and never settled
    const leaked = await store.reserve({
      scopeId: 'org-stale',
      plan: 'free',
      mode: 'enforce',
      estimatedTokens: 9_000,
      windows: w0,
      now: t0,
    });
    assert.equal(leaked.allowed, true);

    // 5 minutes later: reservation is NOT stale -> 2_000 tokens denied
    const t5 = new Date('2026-12-21T04:10:00.000Z');
    const blocked = await store.reserve({
      scopeId: 'org-stale',
      plan: 'free',
      mode: 'enforce',
      estimatedTokens: 2_000,
      windows: resolveReserveWindows('org-stale', rules, t5),
      now: t5,
    });
    assert.equal(blocked.allowed, false);

    // 16 minutes later: stale reservation is automatically reclaimed by both getUsage & reserve!
    const t16 = new Date('2026-12-21T04:21:00.000Z');
    const usageAt16 = await store.getUsage('org-stale', rules, t16);
    assert.equal(usageAt16.find((w) => w.kind === 'hour')?.reservedTokens, 0);

    const recovered = await store.reserve({
      scopeId: 'org-stale',
      plan: 'free',
      mode: 'enforce',
      estimatedTokens: 4_000,
      windows: resolveReserveWindows('org-stale', rules, t16),
      now: t16,
    });
    assert.equal(recovered.allowed, true);
    const usageAfterRecover = await store.getUsage('org-stale', rules, t16);
    assert.equal(usageAfterRecover.find((w) => w.kind === 'hour')?.reservedTokens, 4_000);

    await store.settle({
      scopeId: 'org-stale',
      reservationId: recovered.reservationId,
      estimatedTokens: 4_000,
      windows: recovered.windows,
      promptTokens: 1_000,
      completionTokens: 500,
      billedTokens: 1_500,
      now: t16,
    });

    // Next UTC hour resets hourly bucket to 0 while keeping monthly bucket at 1_500
    const nextHour = new Date('2026-12-21T05:01:00.000Z');
    const nextHourUsage = await store.getUsage('org-stale', rules, nextHour);
    assert.equal(nextHourUsage.find((w) => w.kind === 'hour')?.totalTokens, 0);
    assert.equal(nextHourUsage.find((w) => w.kind === 'month')?.totalTokens, 1_500);
  } finally {
    await pglite.close();
  }
});

test('llmGateway with PostgresQuotaStore (PGlite) settles conservatively on disconnect and refunds 100% on upstream 5xx', async () => {
  const { pglite, store } = await openPGliteStore();
  let mode: '502' | 'stream-disconnect' = '502';
  let upstreamAborted = false;

  try {
    const auth = betterAuth({
      baseURL: 'http://localhost:43211',
      secret: 'test-only-pglite-llm-gateway-secret-43-characters',
      database: memoryAdapter({ user: [], account: [], session: [], verification: [] }),
      plugins: [
        llmGateway({
          providers: [deepseekProvider({ apiKey: 'sk-pg', baseUrl: 'https://pg.deepseek.test' })],
          store,
          resolvePrincipal: () => ({
            scopeId: 'org-pg-e2e',
            scopeKind: 'organization',
            actorId: 'bot-pg',
          }),
          fetch: async (_input, init) => {
            if (mode === '502') {
              return new Response('Upstream error', { status: 502 });
            }
            const encoder = new TextEncoder();
            const signal = init?.signal;
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  encoder.encode(
                    `data: ${JSON.stringify({ choices: [{ delta: { content: 'Chunk before disconnect 123456' } }] })}\n\n`,
                  ),
                );
                const timer = setTimeout(() => controller.close(), 10_000);
                signal?.addEventListener('abort', () => {
                  upstreamAborted = true;
                  clearTimeout(timer);
                  try {
                    controller.error(new Error('aborted'));
                  } catch {
                    // closed
                  }
                });
              },
            });
            return new Response(stream, {
              status: 200,
              headers: { 'Content-Type': 'text/event-stream' },
            });
          },
        }),
      ],
    });

    // 1) Upstream 502 -> 100% refund in PGlite
    const res502 = await auth.handler(
      new Request('http://localhost:43211/api/auth/llm/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'bubai-default', messages: [{ role: 'user', content: 'test 502' }] }),
      }),
    );
    assert.equal(res502.status, 502);
    const after502 = await auth.api.getLlmQuota({ query: { scopeId: 'org-pg-e2e' } });
    assert.equal(after502.windows.find((w) => w.kind === 'hour')?.totalTokens, 0);
    assert.equal(after502.windows.find((w) => w.kind === 'hour')?.reservedTokens, 0);
    assert.equal(after502.windows.find((w) => w.kind === 'hour')?.requestCount, 0);

    // 2) Client disconnect mid-stream -> upstream aborted & conservative tokens persisted in PGlite
    mode = 'stream-disconnect';
    const ac = new AbortController();
    const resStream = await auth.handler(
      new Request('http://localhost:43211/api/auth/llm/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'bubai-default',
          stream: true,
          messages: [{ role: 'user', content: 'Tell me a long story please' }],
        }),
        signal: ac.signal,
      }),
    );
    assert.equal(resStream.status, 200);
    const reader = resStream.body!.getReader();
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    ac.abort();
    await reader.cancel();

    assert.equal(upstreamAborted, true);
    const afterAbort = await auth.api.getLlmQuota({ query: { scopeId: 'org-pg-e2e' } });
    const hourAfterAbort = afterAbort.windows.find((w) => w.kind === 'hour')!;
    assert.equal(hourAfterAbort.reservedTokens, 0);
    assert.equal(hourAfterAbort.requestCount, 1);
    assert.ok(hourAfterAbort.totalTokens > 0);
  } finally {
    await pglite.close();
  }
});
