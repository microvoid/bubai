import { describe, expect, test } from 'bun:test';
import {
  BUILTIN_WORKSHOP_PLUGINS,
  validateWorkshopManifest,
} from '../../packages/bot-adapters/src/workshop';
import {
  partitionWorkshopPluginsByTier,
  shouldAutoExpandCommunityTier,
} from '../../apps/web/src/features/workshop/workshop-tiers';

describe('Workshop support tiers (Tier-1 vs collapsible Community)', () => {
  test('marks Feishu bridge as tier1 and Slack/Telegram bridges as community in builtin catalog', () => {
    const feishu = BUILTIN_WORKSHOP_PLUGINS.find((p) => p.id === 'bub.feishu-bridge');
    const slack = BUILTIN_WORKSHOP_PLUGINS.find((p) => p.id === 'bub.slack-bridge');
    const telegram = BUILTIN_WORKSHOP_PLUGINS.find((p) => p.id === 'bub.telegram-bridge');

    expect(feishu?.supportTier).toBe('tier1');
    expect(slack?.supportTier).toBe('community');
    expect(telegram?.supportTier).toBe('community');

    const remotePlugins = BUILTIN_WORKSHOP_PLUGINS.filter((p) => p.kind === 'remote-bot');
    const { primary, community } = partitionWorkshopPluginsByTier(remotePlugins);
    expect(primary.map((p) => p.id)).toContain('bub.feishu-bridge');
    expect(primary.map((p) => p.id)).not.toContain('bub.slack-bridge');
    expect(community.map((p) => p.id)).toEqual(['bub.slack-bridge', 'bub.telegram-bridge']);
  });

  test('counterexample: validateWorkshopManifest preserves valid supportTier and drops invalid tier values', () => {
    const valid = validateWorkshopManifest({
      id: 'community.demo',
      version: '1.0.0',
      kind: 'remote-bot',
      name: 'Demo',
      tagline: 'Demo plugin',
      supportTier: 'community',
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.manifest.supportTier).toBe('community');
    }

    const invalidTier = validateWorkshopManifest({
      id: 'community.bad-tier',
      version: '1.0.0',
      kind: 'remote-bot',
      name: 'Bad Tier',
      tagline: 'Should ignore invalid tier',
      supportTier: 'tier99',
    });
    expect(invalidTier.ok).toBe(true);
    if (invalidTier.ok) {
      expect(invalidTier.manifest.supportTier).toBeUndefined();
    }
  });

  test('counterexample: community section stays collapsed by default and auto-expands on search or selection', () => {
    const community = BUILTIN_WORKSHOP_PLUGINS.filter((p) => p.supportTier === 'community');

    expect(shouldAutoExpandCommunityTier('', community, null)).toBe(false);
    expect(shouldAutoExpandCommunityTier('   ', community, 'bub.feishu-bridge')).toBe(false);
    expect(shouldAutoExpandCommunityTier('slack', community, null)).toBe(true);
    expect(shouldAutoExpandCommunityTier('', community, 'bub.telegram-bridge')).toBe(true);
    expect(shouldAutoExpandCommunityTier('slack', [], null)).toBe(false);
  });
});
