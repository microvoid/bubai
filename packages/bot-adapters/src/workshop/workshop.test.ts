import { describe, expect, test } from 'bun:test';
import {
  BUILTIN_WORKSHOP_PLUGINS,
  pluginRequiresEndpointUrl,
  resolveBotTemplateStatus,
  resolveRemoteBotStatus,
  validateWorkshopManifest,
  type WorkshopStatusInstallation,
} from './index.js';

function makeInstallation(
  overrides: Partial<WorkshopStatusInstallation> = {},
): WorkshopStatusInstallation {
  return {
    id: 'inst_1',
    name: '即梦创作助手',
    kind: 'bot-template',
    botId: null,
    endpointUrl: null,
    transportMode: 'cli',
    status: 'active',
    lastError: null,
    lastTestedAt: null,
    ...overrides,
  };
}

describe('Workshop manifest validation & builtins', () => {
  test('all builtin plugins pass validateWorkshopManifest and declare icon glyph/tone', () => {
    expect(BUILTIN_WORKSHOP_PLUGINS.length).toBeGreaterThan(0);
    for (const plugin of BUILTIN_WORKSHOP_PLUGINS) {
      const result = validateWorkshopManifest(plugin);
      expect(result.ok).toBe(true);
      expect(plugin.icon?.glyph).toBeDefined();
      expect(plugin.icon?.tone).toBeDefined();
    }
  });

  test('validateWorkshopManifest preserves valid onboarding examples and strips empty ones', () => {
    const res = validateWorkshopManifest({
      id: 'community.demo',
      version: '1.0.0',
      kind: 'bot-template',
      name: 'Demo Bot',
      tagline: 'Demo',
      onboarding: {
        examples: [
          { label: '  Say hi  ', prompt: '  Hello world  ' },
          { label: '', prompt: 'missing label' },
          { label: 'missing prompt', prompt: '   ' },
        ],
      },
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.manifest.onboarding?.examples).toEqual([
        { label: 'Say hi', prompt: 'Hello world' },
      ]);
    }
  });

  test('feishu bridge explicitly declares requiresEndpointUrl: false', () => {
    const feishu = BUILTIN_WORKSHOP_PLUGINS.find((p) => p.id === 'bub.feishu-bridge');
    expect(feishu).toBeDefined();
    expect(pluginRequiresEndpointUrl(feishu?.spec)).toBe(false);
  });
});

describe('Workshop status resolution', () => {
  test('bot-template returns pending when no matching agent exists', () => {
    const res = resolveBotTemplateStatus(makeInstallation(), []);
    expect(res.state).toBe('pending');
    expect(res.label).toBe('Needs Desktop');
    expect(res.detail).toBe('Open in BubAI Desktop to activate');
    expect(res.matchedAgent).toBeNull();
  });

  test('bot-template returns active when matched agent is online', () => {
    const res = resolveBotTemplateStatus(makeInstallation({ botId: 'bot_1' }), [
      { id: 'bot_1', name: '即梦创作助手', status: 'online' },
    ]);
    expect(res.state).toBe('active');
    expect(res.matchedAgent?.id).toBe('bot_1');
  });

  test('bot-template returns offline when matched agent is offline', () => {
    const res = resolveBotTemplateStatus(makeInstallation(), [
      { id: 'bot_1', name: '即梦创作助手', status: 'offline' },
    ]);
    expect(res.state).toBe('offline');
    expect(res.label).toBe('Offline');
    expect(res.detail).toBe('Open BubAI Desktop to reconnect');
    expect(res.matchedAgent?.id).toBe('bot_1');
  });

  test('remote-bot returns pending when outbound endpointUrl is required and missing', () => {
    const res = resolveRemoteBotStatus(
      makeInstallation({ kind: 'remote-bot', transportMode: 'webhook', endpointUrl: null }),
      { spec: { transport: 'webhook' } },
    );
    expect(res.state).toBe('pending');
    expect(res.label).toBe('Needs endpoint');
  });

  test('inbound-only remote-bot returns pending until tested or delivery arrives', () => {
    const inst = makeInstallation({
      kind: 'remote-bot',
      transportMode: 'webhook',
      endpointUrl: null,
      lastTestedAt: null,
    });
    const spec = { spec: { transport: 'webhook', requiresEndpointUrl: false } };

    expect(resolveRemoteBotStatus(inst, spec, { deliveryCount: 0 }).state).toBe('pending');
    expect(resolveRemoteBotStatus({ ...inst, deliveryCount: 2 }, spec).state).toBe('active');
    expect(resolveRemoteBotStatus(inst, spec, { deliveryCount: 1 }).state).toBe('active');
    expect(
      resolveRemoteBotStatus({ ...inst, lastTestedAt: '2026-12-06T00:00:00Z' }, spec).state,
    ).toBe('active');
  });

  test('remote-bot returns degraded when status is degraded', () => {
    const res = resolveRemoteBotStatus(
      makeInstallation({
        kind: 'remote-bot',
        status: 'degraded',
        lastError: 'HTTP 502',
      }),
      { spec: { transport: 'webhook' } },
    );
    expect(res.state).toBe('degraded');
    expect(res.detail).toBe('HTTP 502');
  });
});
