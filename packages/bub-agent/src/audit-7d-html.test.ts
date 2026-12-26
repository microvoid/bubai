import { expect, test } from 'bun:test';
import { render7dPiBotAuditHtml } from '../scripts/build-7d-pibot-audit-html.js';
import type { Audit7dReport } from '../scripts/audit-7d-pibot-replay.js';

test('render7dPiBotAuditHtml escapes embedded JSON safely and renders all 3 tabs + Light/Dark theme tokens', () => {
  const sample: Audit7dReport = {
    schemaVersion: 1,
    generatedAt: '2026-12-26T20:00:00.000Z',
    windowDays: 7,
    windowStartIso: '2026-12-19T20:00:00.000Z',
    windowEndIso: '2026-12-26T20:00:00.000Z',
    serverOrigin: 'https://bubai.app',
    dataSource: 'live_api',
    totals: {
      channelsScanned: 10,
      activeChannels7d: 2,
      totalMessages7d: 50,
      totalThreads7d: 4,
      totalBotTurns7d: 20,
      totalImageAttachments7d: 5,
      totalAttachments7d: 8,
      slowTurns30s7d: 6,
      oversizedMsgs32Kb7d: 1,
      sameBotCollisions7d: 2,
      crossBotConcurrent7d: 3,
      piHistoryCacheBustScopes: 1,
      piHistoryIdleEvictions30m: 3,
      channelsWithCanvasOrPins: 1,
      windowTruncatedScopes24Kb: 1,
      threadsOver20Msgs: 1,
      p2SummarizedThreads: 4,
      probesOpen: 8,
      probesResolved: 1,
      probesTotal: 9,
    },
    probes: [
      {
        id: 'L1-1',
        layer: 'L1',
        layerLabel: 'L1',
        title: 'XSS test </script><img onerror=alert(1)>',
        status: 'gap_open',
        severity: 'high',
        codeRef: 'runner.ts',
        bubaiObserved: 'obs',
        pibotReference: 'ref',
        liveProbeEvidence: 'ev',
        impact7dLabel: 'imgs',
        impact7dCount: 5,
      },
    ],
    channels: [],
    capabilityComparison: [],
  };
  const html = render7dPiBotAuditHtml(sample);
  expect(html).toContain('data-theme="light"');
  expect(html).toContain('[data-theme="dark"]');
  expect(html).toContain('data-tab="probes"');
  expect(html).toContain('data-tab="channels"');
  expect(html).toContain('data-tab="matrix"');
  expect(html).not.toContain('</script><img onerror=alert(1)>');
  expect(html).toContain('\\u003c/script\\u003e');
});
