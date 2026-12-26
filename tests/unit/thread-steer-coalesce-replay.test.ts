import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runFullPiBotReplay } from '../../packages/bub-agent/scripts/replay-thread-steer-pibot.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const fixturePath = path.join(repoRoot, 'tests/fixtures/recent-24h-parallel-channels.json');

describe('Thread Steer + Single-Inbox Coalesce — Real PiBot 24h Parallel Channel Replay', () => {
  test('replays all 6 active 24h channels through real @mariozechner/pi-agent-core Agent & eliminates FIFO queue storms with zero loss', async () => {
    const report = await runFullPiBotReplay(fixturePath);

    expect(report.channels.length).toBe(6);
    expect(report.fixtureMeta.parallelChannelCount).toBe(4);
    expect(report.grandTotals.totalCollisions).toBeGreaterThanOrEqual(20);

    // 1. Legacy FIFO exhibits real production queue storms, redundant turns & 30m stuck zombies
    expect(report.grandTotals.legacyFifo.queuedCards).toBe(report.grandTotals.totalCollisions);
    expect(report.grandTotals.legacyFifo.totalQueueWaitSec).toBeGreaterThan(10_000);
    expect(report.grandTotals.legacyFifo.stuckZombies).toBe(2);

    // 2. PiBot Live Steer eliminates 100% of queued placeholder cards, queue wait, and zombie timeouts
    expect(report.grandTotals.pibotSteer.queuedCards).toBe(0);
    expect(report.grandTotals.pibotSteer.totalQueueWaitSec).toBe(0);
    expect(report.grandTotals.pibotSteer.stuckZombies).toBe(0);
    expect(report.grandTotals.pibotSteer.steeredInjections).toBe(report.grandTotals.totalCollisions);
    expect(report.grandTotals.pibotSteer.droppedMessages).toBe(0);
    expect(report.grandTotals.pibotSteer.droppedAttachments).toBe(0);
    expect(report.grandTotals.pibotSteer.llmRuns).toBeLessThan(report.grandTotals.legacyFifo.llmRuns);

    // 3. Universal Single-Inbox Coalesce eliminates 100% of queued cards & compresses multi-arrival bursts into <=1 follow-up
    expect(report.grandTotals.inboxCoalesce.queuedCards).toBe(0);
    expect(report.grandTotals.inboxCoalesce.stuckZombies).toBe(0);
    expect(report.grandTotals.inboxCoalesce.silentAbsorptions).toBe(report.grandTotals.totalCollisions);
    expect(report.grandTotals.inboxCoalesce.coalescedFollowups).toBeLessThan(report.grandTotals.totalCollisions);
    expect(report.grandTotals.inboxCoalesce.droppedMessages).toBe(0);
    expect(report.grandTotals.inboxCoalesce.droppedAttachments).toBe(0);

    // 4. Hotspot #10-37-112-91-4000 specifically verifies 17 collisions -> 0 queued cards & all attachments preserved
    const shuihu = report.channels.find((c) => c.name === '10-37-112-91-4000');
    expect(shuihu).toBeDefined();
    expect(shuihu!.totals.legacyFifo.queuedCards).toBe(17);
    expect(shuihu!.totals.pibotSteer.queuedCards).toBe(0);
    expect(shuihu!.totals.pibotSteer.steeredInjections).toBe(17);
    for (const sc of shuihu!.scopes) {
      for (const cl of sc.clusters) {
        expect(cl.pibotSteer.attachmentsPreserved).toBe(cl.pibotSteer.attachmentsExpected);
        expect(cl.inboxCoalesce.attachmentsPreserved).toBe(cl.inboxCoalesce.attachmentsExpected);
        expect(cl.pibotSteer.transcript.some((s) => s.role === 'user_steer')).toBe(true);
      }
    }

    // 5. Parallel-clean (#6-3-中-win) and serial controls (#bubai-e2e, #github-com-microvoid-reverse) have 0 regression
    for (const name of ['6-3-中-win-你现在是开机自动启动', 'bubai-e2e', 'github-com-microvoid-reverse']) {
      const ch = report.channels.find((c) => c.name === name);
      expect(ch).toBeDefined();
      expect(ch!.totals.pibotSteer.llmRuns).toBe(ch!.totals.legacyFifo.llmRuns);
      expect(ch!.totals.inboxCoalesce.llmRuns).toBe(ch!.totals.legacyFifo.llmRuns);
      expect(ch!.totals.pibotSteer.totalQueueWaitSec).toBe(0);
    }

    // 6. All 8 mandatory negative / counterexample tests pass on real M1-M4 production stack
    expect(report.negativeTests.length).toBe(8);
    for (const nt of report.negativeTests) {
      expect(nt.passed).toBe(true);
    }
  }, 30_000);
});
