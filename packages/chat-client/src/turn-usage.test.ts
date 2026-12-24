import { describe, expect, test } from 'bun:test';
import {
  accumulateTurnUsage,
  computeCacheHitRate,
  formatCacheHitRate,
  formatCompactTokens,
  formatExactTokens,
  formatTurnDuration,
  formatTurnUsageProviderModel,
  formatUsdCost,
  isTurnUsageVisibleForBot,
  normalizeTurnUsageConfig,
  sanitizeTurnUsage,
} from './turn-usage.js';

describe('turn-usage helpers', () => {
  test('sanitizes valid turn usage and computes cache hit rate and speed', () => {
    const clean = sanitizeTurnUsage({
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      uncachedInputTokens: 21084,
      cacheReadTokens: 62080,
      cacheWriteTokens: 0,
      outputTokens: 2769,
      totalTokens: 85933,
      durationMs: 17600,
      source: 'official_gateway',
    });

    expect(clean).toBeDefined();
    expect(clean!.totalTokens).toBe(85933);
    expect(clean!.uncachedInputTokens).toBe(21084);
    expect(clean!.cacheReadTokens).toBe(62080);
    expect(clean!.cacheWriteTokens).toBe(0);
    expect(clean!.outputTokens).toBe(2769);
    expect(clean!.cacheHitRate).toBeCloseTo(62080 / (21084 + 62080), 4);
    expect(formatCacheHitRate(clean!.cacheHitRate!)).toBe('74.6%');
    expect(clean!.outputTokensPerSec).toBeCloseTo(157.3, 1);
  });

  test('rejects invalid/negative/zero/NaN usage payloads cleanly without throwing', () => {
    expect(sanitizeTurnUsage(null)).toBeUndefined();
    expect(sanitizeTurnUsage({})).toBeUndefined();
    expect(sanitizeTurnUsage({ totalTokens: 0 })).toBeUndefined();
    expect(sanitizeTurnUsage({ totalTokens: -100 })).toBeUndefined();
    expect(sanitizeTurnUsage({ totalTokens: -100, outputTokens: 37 })).toBeUndefined();
    expect(sanitizeTurnUsage({ totalTokens: 100, outputTokens: -5 })).toBeUndefined();
    expect(sanitizeTurnUsage({ totalTokens: 'bad', outputTokens: 37 })).toBeUndefined();
    expect(sanitizeTurnUsage({ totalTokens: Number.NaN })).toBeUndefined();
    expect(sanitizeTurnUsage({ totalTokens: 2_000_000_000 })).toBeUndefined();
    expect(computeCacheHitRate(0, 0, 0)).toBeUndefined();
    const zeroCache = sanitizeTurnUsage({
      uncachedInputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 120,
      source: 'cli_stream',
    });
    expect(zeroCache?.totalTokens).toBe(120);
    expect(zeroCache?.cacheHitRate).toBeUndefined();
  });

  test('accumulates multi-step LLM calls in a single turn accurately', () => {
    const merged = accumulateTurnUsage(
      [
        {
          provider: 'anthropic',
          model: 'claude-sonnet-4-5',
          uncachedInputTokens: 10_000,
          cacheReadTokens: 20_000,
          cacheWriteTokens: 5_000,
          outputTokens: 800,
          costUsd: 0.04,
          contextWindowTokens: 200_000,
          contextUsageRate: 0.175,
          source: 'cli_stream',
        },
        {
          provider: 'anthropic',
          model: 'claude-sonnet-4-5',
          uncachedInputTokens: 1_000,
          cacheReadTokens: 35_000,
          cacheWriteTokens: 0,
          outputTokens: 1_200,
          costUsd: 0.03,
          contextWindowTokens: 200_000,
          contextUsageRate: 0.18,
          source: 'cli_stream',
        },
      ],
      { durationMs: 10_000 },
    );

    expect(merged).toMatchObject({
      v: 1,
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      uncachedInputTokens: 11_000,
      cacheReadTokens: 55_000,
      cacheWriteTokens: 5_000,
      outputTokens: 2_000,
      totalTokens: 73_000,
      llmCalls: 2,
      contextWindowTokens: 200_000,
      contextUsageRate: 0.18,
      durationMs: 10_000,
      outputTokensPerSec: 200,
      source: 'cli_stream',
    });
    expect(merged!.costUsd).toBeCloseTo(0.07, 5);
    expect(merged!.cacheHitRate).toBeCloseTo(55_000 / 71_000, 4);
  });

  test('normalizes config and checks bot/viewer visibility', () => {
    const defaults = normalizeTurnUsageConfig(undefined);
    expect(defaults).toEqual({
      scope: 'workspace',
      botIds: [],
      triggerVisibility: 'always',
      audience: 'all',
      showCacheBreakdown: true,
      showCost: true,
      showLatency: true,
    });

    expect(
      isTurnUsageVisibleForBot({ enabled: false, config: defaults, viewerCanSee: true }, 'bot-1'),
    ).toBe(false);
    expect(
      isTurnUsageVisibleForBot({ enabled: true, config: defaults, viewerCanSee: false }, 'bot-1'),
    ).toBe(false);
    expect(
      isTurnUsageVisibleForBot({ enabled: true, config: defaults, viewerCanSee: true }, 'bot-1'),
    ).toBe(true);

    const selected = normalizeTurnUsageConfig({
      scope: 'selected_bots',
      botIds: ['bot-a', 'bot-a', ' '],
      triggerVisibility: 'hover',
      audience: 'admins',
      showCost: false,
    });
    expect(selected.botIds).toEqual(['bot-a']);
    expect(
      isTurnUsageVisibleForBot({ enabled: true, config: selected, viewerCanSee: true }, 'bot-a'),
    ).toBe(true);
    expect(
      isTurnUsageVisibleForBot({ enabled: true, config: selected, viewerCanSee: true }, 'bot-b'),
    ).toBe(false);
  });

  test('formats compact tokens, exact tokens, provider/model, cost, and duration', () => {
    expect(formatCompactTokens(842)).toBe('842');
    expect(formatCompactTokens(85_933)).toBe('85.9K');
    expect(formatCompactTokens(125_400)).toBe('125K');
    expect(formatCompactTokens(1_240_000)).toBe('1.24M');
    expect(formatExactTokens(85_933)).toBe('85,933');
    expect(formatTurnUsageProviderModel({ provider: 'deepseek-official', model: 'deepseek-flash' }))
      .toBe('deepseek-official/deepseek-flash');
    expect(formatTurnUsageProviderModel({ provider: 'openai', model: 'openai/gpt-5' }))
      .toBe('openai/gpt-5');
    expect(formatUsdCost(0.00004)).toBe('<$0.0001');
    expect(formatUsdCost(0.0042)).toBe('$0.0042');
    expect(formatUsdCost(0.0124)).toBe('$0.012');
    expect(formatUsdCost(1.5)).toBe('$1.50');
    expect(formatTurnDuration(420)).toBe('420ms');
    expect(formatTurnDuration(12_400)).toBe('12.4s');
    expect(formatTurnDuration(134_000)).toBe('2m 14s');
  });
});
