import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'bun:test';
import {
  botCapabilityAdapter,
  localizeStaticServeError,
} from '../../apps/web/src/features/workshop/adapters/bot-capability.adapter';
import type { WorkshopInstallation } from '../../apps/web/src/features/workshop/types';
import { setLocalePreference } from '../../apps/web/src/shared/i18n';

function makeStaticInstallation(
  overrides: Partial<WorkshopInstallation> = {},
): WorkshopInstallation {
  return {
    id: 'inst-static-1',
    pluginId: 'bub.static-serve',
    version: '1.0.0',
    kind: 'bot-capability',
    name: '静态文件服务 (Static File Server)',
    enabled: true,
    config: { botId: 'bot-1', mode: 'gateway_tunnel' },
    botId: 'bot-1',
    endpointUrl: null,
    transportMode: 'gateway_tunnel',
    status: 'degraded',
    consecutiveFailures: 0,
    lastError: null,
    lastTestedAt: '2026-12-22T14:56:00.000Z',
    createdAt: '2026-12-22T14:00:00.000Z',
    updatedAt: '2026-12-22T14:56:00.000Z',
    secrets: [],
    ...overrides,
  };
}

describe('bub.static-serve UI localization & status resolution', () => {
  afterEach(async () => {
    await setLocalePreference('en');
  });

  it('localizes known backend static-serve errors into zh-CN without leaking raw English into top banners', async () => {
    await setLocalePreference('zh-CN');

    const unsupported = botCapabilityAdapter.resolveStatus(
      makeStaticInstallation({
        lastError: 'Connected bot does not advertise static_serve capability; please upgrade bub CLI',
      }),
      undefined,
      [],
    );
    assert.equal(unsupported.state, 'degraded');
    assert.equal(unsupported.label, '异常');
    assert.equal(unsupported.detail, '当前 Bot 未声明 static_serve 能力，请升级 bub CLI');

    const missingOrigin = botCapabilityAdapter.resolveStatus(
      makeStaticInstallation({
        lastError: 'BUBAI_STATIC_ORIGIN / BUBAI_STATIC_PORT is not configured as a distinct origin',
      }),
      undefined,
      [],
    );
    assert.equal(
      missingOrigin.detail,
      '未配置独立的 BUBAI_STATIC_ORIGIN / BUBAI_STATIC_PORT 隔离源',
    );

    assert.equal(
      localizeStaticServeError('Bot direct-antigravity-1 is offline (not connected to /ws/bot)'),
      'Bot direct-antigravity-1 当前离线（未连接 /ws/bot）',
    );
    assert.equal(
      localizeStaticServeError('Cannot probe /out: target bot is offline or unsupported'),
      '无法探测 /out：目标 Bot 离线或不支持',
    );
  });

  it('keeps unknown custom error strings intact instead of dropping diagnostics', async () => {
    await setLocalePreference('zh-CN');
    assert.equal(localizeStaticServeError('Custom upstream 502 error'), 'Custom upstream 502 error');
  });
});
