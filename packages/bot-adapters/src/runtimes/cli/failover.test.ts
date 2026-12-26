import { expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
