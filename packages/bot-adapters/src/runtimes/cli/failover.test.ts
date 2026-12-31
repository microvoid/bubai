import { expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AuthPoolCooldown,
  classifyTurnError,
  describeFallbackCapabilityGap,
  formatFallbackNotice,
} from '../../core/error-policy.js';
import { executeCli, isAccountVerificationError, isQuotaOrRateLimitError } from './execute.js';
import { sanitizeDirectRuntimeForLoad, validateDirectRuntime } from './options.js';
import {
  executeWithQuotaFailover,
  resolveFallbackCliAgent,
  type DirectCliAgentConfig,
} from './provider.js';

test('isQuotaOrRateLimitError classifies quota/rate-limit errors accurately and ignores normal failures', () => {
  const positives = [
    new Error("You've hit your usage limit. Upgrade to Plus or try again later."),
    new Error("You've hit your weekly limit for gpt-6.2-sol."),
    new Error('Individual quota reached for this account'),
    new Error('API returned HTTP 429: Too Many Requests'),
    new Error('insufficient_quota: credit balance is too low'),
    new Error('rate_limit_exceeded on provider'),
    new Error('RESOURCE_EXHAUSTED: quota exceeded'),
  ];
  for (const err of positives) {
    expect(isQuotaOrRateLimitError(err)).toBe(true);
  }

  const abortErr = new Error('Quota exceeded');
  abortErr.name = 'AbortError';
  const negatives = [
    abortErr,
    new Error('sign in first'),
    new Error('Command exited with status 1'),
    new Error('HTTP 500 Internal Server Error'),
    new Error('HTTP 401 Unauthorized'),
    new Error('no conversation found with session id xyz'),
    null,
    undefined,
  ];
  for (const err of negatives) {
    expect(isQuotaOrRateLimitError(err)).toBe(false);
  }
});

test('validateDirectRuntime validates fallbackRuntime and blocks self-loop configurations', () => {
  expect(() =>
    validateDirectRuntime('codex-app', {
      model: 'gpt-6.2-sol',
      reasoningEffort: 'ultra',
      fallbackRuntime: { cliId: 'antigravity', model: 'gemini-2.5-pro', reasoningEffort: 'high' },
    }),
  ).not.toThrow();

  // Same cliId with a different model is allowed
  expect(() =>
    validateDirectRuntime('codex-app', {
      model: 'gpt-6.2-sol',
      fallbackRuntime: { cliId: 'codex-app', model: 'gpt-5.4' },
    }),
  ).not.toThrow();

  // Self-identical loop is rejected
  expect(() =>
    validateDirectRuntime('codex-app', {
      model: 'gpt-6.2-sol',
      fallbackRuntime: { cliId: 'codex-app', model: 'gpt-6.2-sol' },
    }),
  ).toThrow(/different cliId or model/i);

  // Unknown cliId or unsupported serviceTier on fallback is rejected
  expect(() =>
    validateDirectRuntime('codex-app', {
      fallbackRuntime: { cliId: 'not-a-cli' as never },
    }),
  ).toThrow(/Invalid Direct runtime\.fallbackRuntime\.cliId/i);

  expect(() =>
    validateDirectRuntime('codex-app', {
      fallbackRuntime: { cliId: 'antigravity', serviceTier: 'priority' },
    }),
  ).toThrow(/does not support serviceTier/i);
});

test('sanitizeDirectRuntimeForLoad ignores unknown future keys while still enforcing strict security and write-path checks', () => {
  // Future unknown keys on top-level, capabilities, and fallbackRuntime are stripped cleanly in memory
  const futureRes = sanitizeDirectRuntimeForLoad('codex-app', {
    model: 'gpt-5',
    reasoningEffort: 'high',
    futureToggle: true,
    capabilities: { browser: 'off', futureCap: 'v2' },
    fallbackRuntime: {
      cliId: 'claude',
      model: 'sonnet',
      futureFallbackHint: 42,
    },
  } as never);
  expect(futureRes.runtime).toEqual({
    model: 'gpt-5',
    reasoningEffort: 'high',
    capabilities: { browser: 'off' },
    fallbackRuntime: { cliId: 'claude', model: 'sonnet' },
  });
  expect(futureRes.ignoredKeys).toEqual([
    'futureToggle',
    'capabilities.futureCap',
    'fallbackRuntime.futureFallbackHint',
  ]);

  // Unknown future fallbackRuntime.cliId is dropped cleanly without crashing the primary bot
  const unknownFbCli = sanitizeDirectRuntimeForLoad('codex-app', {
    model: 'gpt-5',
    fallbackRuntime: { cliId: 'future-cli-v9', model: 'm1' },
  } as never);
  expect(unknownFbCli.runtime).toEqual({ model: 'gpt-5' });
  expect(unknownFbCli.ignoredKeys).toEqual(['fallbackRuntime']);

  // Runtime consisting solely of future unknown keys sanitizes to undefined cleanly
  const onlyUnknown = sanitizeDirectRuntimeForLoad('codex-app', { futureOnly: 'yes' } as never);
  expect(onlyUnknown.runtime).toBeUndefined();
  expect(onlyUnknown.ignoredKeys).toEqual(['futureOnly']);

  // Counterexamples: strict write-path validation still rejects unknown keys,
  // and sanitizeDirectRuntimeForLoad still enforces security & self-loop guards on known fields.
  expect(() =>
    validateDirectRuntime('codex-app', { model: 'gpt-5', futureToggle: true } as never),
  ).toThrow(/Unknown Direct runtime setting/);
  expect(() =>
    sanitizeDirectRuntimeForLoad('codex-app', { env: { PATH: '/tmp/evil' } }),
  ).toThrow(/Invalid or reserved local Direct runtime\.env setting/);
  expect(() =>
    sanitizeDirectRuntimeForLoad('codex-app', {
      model: 'gpt-5',
      fallbackRuntime: { cliId: 'codex-app', model: 'gpt-5' },
    }),
  ).toThrow(/different cliId or model/i);
});

test('resolveFallbackCliAgent strips nested fallbackRuntime to prevent recursion and preserves shared settings', () => {
  const primary: DirectCliAgentConfig = {
    externalId: 'direct-codex-app-1',
    name: 'bubai-team-test',
    cliId: 'codex-app',
    executable: '/usr/local/bin/codex',
    workingDir: '/tmp',
    permissionMode: 'full-access',
    runtime: {
      model: 'gpt-6.2-sol',
      reasoningEffort: 'ultra',
      serviceTier: 'priority',
      responseStyle: 'concise',
      delegateVisibility: 'progress-only',
      fallbackRuntime: {
        cliId: 'claude',
        model: 'sonnet',
        reasoningEffort: 'high',
        executable: '/usr/local/bin/claude',
      },
    },
  };

  const fallback = resolveFallbackCliAgent(primary);
  expect(fallback).not.toBeNull();
  expect(fallback?.cliId).toBe('claude');
  expect(fallback?.executable).toBe('/usr/local/bin/claude');
  expect(fallback?.runtime).toEqual({
    responseStyle: 'concise',
    delegateVisibility: 'progress-only',
    model: 'sonnet',
    reasoningEffort: 'high',
  });
  // Calling resolveFallbackCliAgent on the fallback itself must return null (no infinite loop)
  expect(resolveFallbackCliAgent(fallback!)).toBeNull();
});

test('executeWithQuotaFailover transparently fails over to fallback CLI with real child processes on quota error, and does not failover on non-quota or aborted errors', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'direct-failover-'));
  const primaryBin = path.join(dir, 'primary-codex');
  const fallbackBin = path.join(dir, 'fallback-codex');
  const fallbackInvocations: string[] = [];

  try {
    fs.writeFileSync(
      primaryBin,
      `#!/usr/bin/env node
const fs = require('node:fs');
const prompt = fs.readFileSync(0, 'utf8');
if (prompt.includes('TRIGGER_QUOTA')) {
  console.error("You've hit your weekly limit. Please try again later.");
  process.exit(1);
}
if (prompt.includes('TRIGGER_SYNTAX')) {
  console.error('unexpected syntax error in user script');
  process.exit(1);
}
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'primary-sess-1' }));
console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'primary ok' } }));
`,
      { mode: 0o700 },
    );

    fs.writeFileSync(
      fallbackBin,
      `#!/usr/bin/env node
const fs = require('node:fs');
const prompt = fs.readFileSync(0, 'utf8');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'fallback-sess-1' }));
const resumed = process.argv.includes('resume');
console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm2', type: 'agent_message', text: 'fallback ok resumed=' + resumed + ' prompt=' + prompt.trim() } }));
`,
      { mode: 0o700 },
    );

    const primaryAgent: DirectCliAgentConfig = {
      externalId: 'direct-test-1',
      name: 'Quota Bot',
      cliId: 'codex',
      executable: primaryBin,
      workingDir: dir,
      permissionMode: 'read-only',
      runtime: {
        model: 'gpt-6.2-sol',
        fallbackRuntime: {
          cliId: 'codex',
          model: 'gpt-5.4',
          executable: fallbackBin,
        },
      },
    };

    // 1. Quota error triggers failover and runs fallback with fresh isolated session
    const failoverEvents: string[] = [];
    const quotaResult = await executeWithQuotaFailover({
      primaryAgent,
      signal: AbortSignal.timeout(5000),
      runPrimary: () =>
        executeCli(primaryAgent, 'TRIGGER_QUOTA', 'primary-sess-old', AbortSignal.timeout(5000), () => {}),
      onFailover: (fb) => {
        failoverEvents.push(`${fb.cliId}:${fb.runtime?.model}`);
      },
      runFallback: (fb) => {
        fallbackInvocations.push(fb.executable ?? '');
        return executeCli(fb, 'TRIGGER_QUOTA', undefined, AbortSignal.timeout(5000), () => {});
      },
    });
    expect(quotaResult.usedFallback).toBe(true);
    expect(quotaResult.activeAgent.runtime?.model).toBe('gpt-5.4');
    expect(quotaResult.reply.content).toBe('fallback ok resumed=false prompt=TRIGGER_QUOTA');
    expect(failoverEvents).toEqual(['codex:gpt-5.4']);
    expect(fallbackInvocations).toHaveLength(1);

    // 2. Counter-example: non-quota error must NOT trigger fallback
    await expect(
      executeWithQuotaFailover({
        primaryAgent,
        signal: AbortSignal.timeout(5000),
        runPrimary: () =>
          executeCli(primaryAgent, 'TRIGGER_SYNTAX', undefined, AbortSignal.timeout(5000), () => {}),
        runFallback: (fb) => {
          fallbackInvocations.push(fb.executable ?? '');
          return executeCli(fb, 'TRIGGER_SYNTAX', undefined, AbortSignal.timeout(5000), () => {});
        },
      }),
    ).rejects.toThrow(/syntax error/i);
    expect(fallbackInvocations).toHaveLength(1);

    // 3. Counter-example: aborted signal must NOT trigger fallback even if error looks like quota
    const ac = new AbortController();
    ac.abort(new Error('user cancelled'));
    await expect(
      executeWithQuotaFailover({
        primaryAgent,
        signal: ac.signal,
        runPrimary: async () => {
          throw new Error('HTTP 429 Too Many Requests');
        },
        runFallback: async () => {
          fallbackInvocations.push('should-not-run');
          return { content: 'never' };
        },
      }),
    ).rejects.toThrow(/429/);
    expect(fallbackInvocations).toHaveLength(1);

    // 4. Account verification challenge (e.g. Antigravity HTTP 403 Verification Required) triggers fallback when configured,
    // while keeping isQuotaOrRateLimitError strictly scoped to quota/rate-limit errors.
    const verifyErr = new Error('Antigravity ACP error: Verification Required');
    expect(isQuotaOrRateLimitError(verifyErr)).toBe(false);
    expect(isAccountVerificationError(verifyErr)).toBe(true);
    expect(isAccountVerificationError(new Error('HTTP 401 Unauthorized'))).toBe(false);
    const verifyFailover = await executeWithQuotaFailover({
      primaryAgent,
      signal: AbortSignal.timeout(5000),
      runPrimary: async () => {
        throw verifyErr;
      },
      runFallback: (fb) => {
        fallbackInvocations.push(fb.executable ?? '');
        return executeCli(fb, 'VERIFY_FALLBACK', undefined, AbortSignal.timeout(5000), () => {});
      },
    });
    expect(verifyFailover.usedFallback).toBe(true);
    expect(verifyFailover.reply.content).toContain('fallback ok');
    expect(fallbackInvocations).toHaveLength(2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('classifyTurnError maps all 4 error classes cleanly and ignores AbortError', () => {
  const abortErr = new Error('HTTP 503 Unavailable');
  abortErr.name = 'AbortError';
  expect(classifyTurnError(abortErr)).toBeNull();

  expect(classifyTurnError(new Error('Antigravity ACP error: Verification Required'))).toMatchObject({
    errorClass: 'account_or_quota',
    errorCode: 'verification_required',
    failurePhase: 'cold_start',
    retryable: false,
    allowsFallback: true,
    coolDownPrimary: true,
  });
  expect(
    classifyTurnError(new Error('FAILED_PRECONDITION (code 400): User location is not supported for the API use.')),
  ).toMatchObject({
    errorClass: 'account_or_quota',
    errorCode: 'geo_restricted',
    allowsFallback: true,
    coolDownPrimary: true,
  });
  expect(
    classifyTurnError(new Error('Antigravity ACP error: Verification Required (mid-turn after 3 tool step(s))')),
  ).toMatchObject({
    errorClass: 'account_or_quota',
    errorCode: 'verification_required',
    failurePhase: 'mid_turn',
    allowsFallback: false,
    coolDownPrimary: true,
  });
  expect(classifyTurnError(new Error('Attachment download failed: HTTP 403'))).toMatchObject({
    errorClass: 'scope_or_config',
    errorCode: 'attachment_forbidden',
    retryable: false,
    allowsFallback: false,
  });
  expect(classifyTurnError(new Error('You are not logged into Antigravity'))).toMatchObject({
    errorClass: 'scope_or_config',
    errorCode: 'auth_required',
    retryable: false,
    allowsFallback: false,
  });
  expect(classifyTurnError(new Error('One or more triggerMessageIds do not belong to this channel (BAD_REQUEST)'))).toMatchObject({
    errorClass: 'scope_or_config',
    errorCode: 'bad_request',
    retryable: false,
    allowsFallback: false,
  });
  expect(classifyTurnError(new Error('UNAVAILABLE (code 503): Service is currently unavailable'))).toMatchObject({
    errorClass: 'transient',
    errorCode: 'upstream_unavailable',
    failurePhase: 'cold_start',
    retryable: true,
    allowsFallback: false,
  });
  expect(
    classifyTurnError(new Error('stream idle timeout (5m0s): context deadline exceeded'), { toolCount: 2 }),
  ).toMatchObject({
    errorClass: 'transient',
    errorCode: 'stream_idle_timeout',
    failurePhase: 'mid_turn',
    retryable: false,
    allowsFallback: false,
  });
  expect(classifyTurnError(new Error('Antigravity ACP returned no final reply (stopReason=end_turn, chunks=0, tools=0, thoughts=0)'))).toMatchObject({
    errorClass: 'runtime_bug',
    errorCode: 'empty_reply',
    retryable: false,
    allowsFallback: false,
  });
});

test('executeWithQuotaFailover enforces cold-start transient retry, mid-turn no-fallback guard, scope no-retry guard, and fallback-aware cooldown', async () => {
  const withFallback: DirectCliAgentConfig = {
    externalId: 'direct-guard-1',
    name: 'Guard Bot',
    cliId: 'codex-app',
    workingDir: os.tmpdir(),
    permissionMode: 'full-access',
    runtime: {
      fallbackRuntime: { cliId: 'antigravity' },
    },
  };
  const withoutFallback: DirectCliAgentConfig = {
    externalId: 'direct-guard-2',
    name: 'No Fallback Bot',
    cliId: 'antigravity',
    workingDir: os.tmpdir(),
    permissionMode: 'full-access',
  };

  // 1. Cold-start transient error retries once and succeeds.
  let transientCalls = 0;
  const retryEvents: string[] = [];
  const retryRes = await executeWithQuotaFailover({
    primaryAgent: withFallback,
    signal: AbortSignal.timeout(5000),
    maxTransientRetries: 1,
    transientRetryDelayMs: 0,
    getToolCount: () => 0,
    onRetry: (attempt, _err, cls) => {
      retryEvents.push(`${attempt}:${cls.errorCode}`);
    },
    runPrimary: async () => {
      transientCalls += 1;
      if (transientCalls === 1) throw new Error('HTTP 503 Service Unavailable');
      return { content: 'recovered-on-retry' };
    },
    runFallback: async () => {
      throw new Error('fallback must not run on transient error');
    },
  });
  expect(transientCalls).toBe(2);
  expect(retryEvents).toEqual(['1:upstream_unavailable']);
  expect(retryRes.usedFallback).toBe(false);
  expect(retryRes.reply.content).toBe('recovered-on-retry');

  // 2. Counterexample: mid-turn account verification after tools MUST NOT auto-retry or auto-fallback.
  let midTurnPrimaryCalls = 0;
  let midTurnFallbackCalls = 0;
  await expect(
    executeWithQuotaFailover({
      primaryAgent: withFallback,
      signal: AbortSignal.timeout(5000),
      maxTransientRetries: 1,
      transientRetryDelayMs: 0,
      getToolCount: () => 2,
      runPrimary: async () => {
        midTurnPrimaryCalls += 1;
        throw new Error('Antigravity ACP error: Verification Required');
      },
      runFallback: async () => {
        midTurnFallbackCalls += 1;
        return { content: 'duplicate-side-effect' };
      },
    }),
  ).rejects.toThrow(/skipped automatic fallback/i);
  expect(midTurnPrimaryCalls).toBe(1);
  expect(midTurnFallbackCalls).toBe(0);

  // 3. Counterexample: scope_or_config errors never retry and never fallback.
  let scopeCalls = 0;
  let scopeFallbackCalls = 0;
  await expect(
    executeWithQuotaFailover({
      primaryAgent: withFallback,
      signal: AbortSignal.timeout(5000),
      maxTransientRetries: 1,
      transientRetryDelayMs: 0,
      runPrimary: async () => {
        scopeCalls += 1;
        throw new Error('Attachment download failed: HTTP 403');
      },
      runFallback: async () => {
        scopeFallbackCalls += 1;
        return { content: 'should-not-run' };
      },
    }),
  ).rejects.toThrow(/403/);
  expect(scopeCalls).toBe(1);
  expect(scopeFallbackCalls).toBe(0);

  // 4. Cooldown WITH fallback routes directly to fallback until TTL expires.
  let now = 1_000;
  const cooldowns = new AuthPoolCooldown(() => now);
  let cdPrimaryCalls = 0;
  let cdFallbackCalls = 0;
  const firstFailover = await executeWithQuotaFailover({
    primaryAgent: withFallback,
    signal: AbortSignal.timeout(5000),
    cooldowns,
    cooldownKey: 'shared-oauth',
    runPrimary: async () => {
      cdPrimaryCalls += 1;
      throw new Error('Antigravity ACP error: Verification Required');
    },
    runFallback: async () => {
      cdFallbackCalls += 1;
      return { content: 'fallback-1' };
    },
  });
  expect(firstFailover.cooldownHit).toBe(false);
  expect(cdPrimaryCalls).toBe(1);
  expect(cdFallbackCalls).toBe(1);

  const cooledFailover = await executeWithQuotaFailover({
    primaryAgent: withFallback,
    signal: AbortSignal.timeout(5000),
    cooldowns,
    cooldownKey: 'shared-oauth',
    runPrimary: async () => {
      cdPrimaryCalls += 1;
      return { content: 'should-be-bypassed' };
    },
    runFallback: async () => {
      cdFallbackCalls += 1;
      return { content: 'fallback-2' };
    },
  });
  expect(cooledFailover.cooldownHit).toBe(true);
  expect(cdPrimaryCalls).toBe(1);
  expect(cdFallbackCalls).toBe(2);

  // After TTL expires, primary is tried again and clears cooldown on success.
  now += 2 * 60_000 + 1;
  const recovered = await executeWithQuotaFailover({
    primaryAgent: withFallback,
    signal: AbortSignal.timeout(5000),
    cooldowns,
    cooldownKey: 'shared-oauth',
    runPrimary: async () => {
      cdPrimaryCalls += 1;
      return { content: 'primary-recovered' };
    },
    runFallback: async () => {
      cdFallbackCalls += 1;
      return { content: 'never' };
    },
  });
  expect(recovered.usedFallback).toBe(false);
  expect(cdPrimaryCalls).toBe(2);
  expect(cooldowns.isCoolingDown('shared-oauth').active).toBe(false);

  // 5. Counterexample: cooldown WITHOUT fallback MUST NOT block manual retry.
  const noFbCooldowns = new AuthPoolCooldown(() => 10_000);
  noFbCooldowns.recordFailure('antigravity', { coolDownPrimary: true, errorCode: 'verification_required' });
  let manualCalls = 0;
  const manualRes = await executeWithQuotaFailover({
    primaryAgent: withoutFallback,
    signal: AbortSignal.timeout(5000),
    cooldowns: noFbCooldowns,
    cooldownKey: 'antigravity',
    runPrimary: async () => {
      manualCalls += 1;
      return { content: 'manual-retry-ok' };
    },
    runFallback: async () => {
      throw new Error('no fallback');
    },
  });
  expect(manualCalls).toBe(1);
  expect(manualRes.reply.content).toBe('manual-retry-ok');

  // 6. Capability gap disclosure for codex-app browser -> antigravity fallback.
  const gap = describeFallbackCapabilityGap(withFallback, { cliId: 'antigravity' });
  expect(gap).toBe('原生 Chrome 浏览器插件');
  const notice = formatFallbackNotice({
    primaryCli: 'codex-app',
    fallbackLabel: 'antigravity',
    reasonCode: 'verification_required',
    capabilityGap: gap,
  });
  expect(notice).toContain('原生 Chrome 浏览器插件');
  expect(notice).toContain('上游账号触发验证挑战');
});
