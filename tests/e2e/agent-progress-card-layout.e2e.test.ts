import assert from 'node:assert/strict';
import { afterAll, beforeAll, describe, it } from 'bun:test';
import {
  assertNoSeriousAxeViolations,
  runAxeAudit,
  setColorMode,
  setViewport,
} from './a11y-audit';
import { channelApi, message, openBrowser, until } from './channel-history-fixture';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];

interface CardAuditResult {
  id: string;
  bubbleW: number;
  headerRows: number;
  overflowIssues: Array<{ kind: string; text: string; delta: number }>;
  staticNarrativeClipped: boolean;
}

async function auditProgressCards(page: Awaited<ReturnType<typeof openBrowser>>['page']) {
  return page.eval<{ pageOverflowX: number; cards: CardAuditResult[] }>(`(() => {
    const pageOverflowX = document.documentElement.scrollWidth - document.documentElement.clientWidth;
    const rows = Array.from(document.querySelectorAll('[data-message-id]'));
    const cards = rows.map((row) => {
      const id = row.getAttribute('data-message-id') || '';
      const bubble = row.querySelector('[data-message-action-anchor]');
      const card = row.querySelector('[data-testid="agent-progress-card"]');
      if (!bubble || !card) {
        return { id, bubbleW: 0, headerRows: 0, overflowIssues: [{ kind: 'missing', text: '', delta: 0 }], staticNarrativeClipped: false };
      }
      const br = bubble.getBoundingClientRect();
      const header = card.querySelector('[data-testid="agent-progress-header"]');
      const headerRight = header ? header.lastElementChild : null;
      const headerLeft = header ? header.firstElementChild : null;
      const headerRows =
        headerLeft && headerRight && headerLeft !== headerRight
          ? Math.abs(headerLeft.getBoundingClientRect().top - headerRight.getBoundingClientRect().top) > 8
            ? 2
            : 1
          : 1;

      const overflowIssues = [];
      if (bubble.scrollWidth > bubble.clientWidth + 1) {
        overflowIssues.push({
          kind: 'bubble-scroll-overflow',
          text: '',
          delta: bubble.scrollWidth - bubble.clientWidth,
        });
      }
      if (card.scrollWidth > card.clientWidth + 1) {
        overflowIssues.push({
          kind: 'card-scroll-overflow',
          text: '',
          delta: card.scrollWidth - card.clientWidth,
        });
      }

      for (const el of card.querySelectorAll('*')) {
        const style = getComputedStyle(el);
        if (style.position === 'absolute' && el.classList.contains('sr-only')) continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;

        let clippingAncestor = null;
        let p = el.parentElement;
        while (p && p !== bubble) {
          const ps = getComputedStyle(p);
          if (ps.overflowX === 'hidden' || ps.overflowX === 'clip' || ps.overflowX === 'auto' || ps.overflowX === 'scroll') {
            clippingAncestor = p;
            break;
          }
          p = p.parentElement;
        }
        if (!clippingAncestor && r.right > br.right + 1.5) {
          overflowIssues.push({
            kind: 'visible-escape',
            text: (el.textContent || '').trim().slice(0, 40),
            delta: Math.round(r.right - br.right),
          });
        }
        if (clippingAncestor && clippingAncestor !== el) {
          const pr = clippingAncestor.getBoundingClientRect();
          const pcs = getComputedStyle(clippingAncestor);
          // Flag mid-character flex clipping where a child overflows a flex overflow:hidden parent.
          if (pcs.display.includes('flex') && r.right > pr.right + 1.5) {
            overflowIssues.push({
              kind: 'flex-meta-clip',
              text: (el.textContent || '').trim().slice(0, 40),
              delta: Math.round(r.right - pr.right),
            });
          }
        }
      }

      let staticNarrativeClipped = false;
      for (const item of card.querySelectorAll('[data-testid="agent-progress-narrative-item"]')) {
        if (item.querySelector('[data-testid="agent-progress-narrative-toggle"]')) continue;
        const staticWrap = item.firstElementChild;
        const body = staticWrap?.firstElementChild;
        if (body && body.scrollHeight > body.clientHeight + 2) {
          staticNarrativeClipped = true;
        }
      }

      return {
        id,
        bubbleW: Math.round(br.width),
        headerRows,
        overflowIssues,
        staticNarrativeClipped,
      };
    });
    return { pageOverflowX, cards };
  })()`);
}

describe('AgentProgressCard containment and responsive layout E2E', () => {
  const api = channelApi(false);
  let browser!: Awaited<ReturnType<typeof openBrowser>>;

  beforeAll(async () => {
    const now = Date.now();
    api.data.set('progress-layout', [
      {
        ...message('progress-layout', 1, ''),
        card: {
          status: 'running',
          startedAt: now - 45_000,
          progress: {
            activeLabel: '已基于 origin/main 创建隔离 worktree (feat/workspace-quotas)，正在初始化依赖并准备派单 bubai-team-dev 落地 M1~M3 及全清单 ...',
            steps: [
              {
                id: 'explicit:1',
                kind: 'phase',
                label: '已基于 origin/main 创建隔离 worktree (feat/workspace-quotas)，正在初始化依赖并准备派单 bubai-team-dev 落地 M1~M3 及全清单 ...',
                status: 'running',
              },
            ],
            narrative: [
              {
                id: 'explicit:1',
                kind: 'phase',
                text: '已基于 origin/main 创建隔离 worktree (feat/workspace-quotas)，正在初始化依赖并准备派单 bubai-team-dev 落地 M1~M3 及全清单 ...',
                status: 'running',
              },
            ],
            toolCount: 1,
            updatedAt: now,
          },
        },
      } as any,
      {
        ...message('progress-layout', 2, ''),
        card: {
          status: 'running',
          startedAt: now - 18_000,
          parallel: true,
          progress: {
            activeLabel: '已基于 origin/main 创建隔离 worktree 正在初始化依赖并准备派单落地全清单',
            steps: [],
            narrative: [],
            toolCount: 0,
            updatedAt: now,
          },
        },
      } as any,
      {
        ...message('progress-layout', 3, ''),
        card: {
          status: 'running',
          startedAt: now - 12_000,
          parallel: true,
          progress: {
            activeLabel: 'SuperLongUnbreakableActiveLabelWithoutAnySpaces1',
            steps: [],
            narrative: [],
            toolCount: 0,
            updatedAt: now,
          },
        },
      } as any,
      {
        ...message('progress-layout', 4, '已完成部分排查，详见终端。'),
        botmuxSessionId: 'sess-layout-1',
        card: {
          status: 'timeout',
          startedAt: now - 120_000,
          finishedAt: now,
          progress: {
            steps: [
              {
                id: 'step-1',
                kind: 'shell',
                label: 'pnpm --filter @bubai/web build && bun test tests/e2e/very-long-command-without-spaces-or-breaks.e2e.test.ts',
                detail: 'pnpm --filter @bubai/web build && bun test tests/e2e/very-long-command-without-spaces-or-breaks.e2e.test.ts --timeout 60000',
                status: 'failed',
              },
            ],
            narrative: [
              {
                id: 'sub:t1',
                kind: 'phase',
                actor: 'bubai-team-test',
                text: '真 Chrome 验收超时',
                currentAction: '正在核验 evidence-sanitization.mjs 与 visual-stabilizer.mjs 回归用例',
                status: 'running',
                startedAt: now - 100_000,
                finishedAt: now,
                resultSummary: 'Timeout waiting for https://example.com/very/long/unbreakable/url/path/segment/for/overflow/testing/1234567890',
              },
            ],
            toolCount: 1,
            updatedAt: now,
          },
        },
      } as any,
    ]);
    browser = await openBrowser(api.origin, { locale: 'zh-CN' });
  }, 30000);

  afterAll(async () => {
    await browser?.close();
    api.close();
  });

  it('keeps progress bubbles strictly contained without text escape, mid-glyph meta clipping, or silent narrative truncation across desktop, split, and mobile viewports', async () => {
    const { page } = browser;
    await page.send('Page.navigate', { url: `${browser.url}channel/progress-layout` });
    await until(
      'All 4 progress cards mounted',
      () => page.eval<boolean>(`document.querySelectorAll('[data-testid="agent-progress-card"]').length === 4`),
      15000,
    );
    await setColorMode(page, 'light');

    // Expand all nested sections on the timeout card to verify step detail & delegation wrapping too.
    await page.eval(`(() => {
      document.querySelectorAll('[data-testid="agent-progress-expand-all"]').forEach((b) => b.click());
    })()`);
    await Bun.sleep(100);
    await page.eval(`(() => {
      document.querySelectorAll('[data-testid="agent-progress-step-toggle"]').forEach((b) => b.click());
    })()`);
    await Bun.sleep(100);

    // Assert distilled visual structure: no vertical guide rails or L-bracket pseudo-connector.
    const railAudit = await page.eval<{
      narrativeBorderLeft: string[];
      drawerBorderLeft: string[];
      traceBorderLeft: string[];
      actionBeforeContent: string[];
    }>(`(() => ({
      narrativeBorderLeft: Array.from(document.querySelectorAll('[data-testid="agent-progress-narrative"]')).map((el) => getComputedStyle(el).borderLeftWidth),
      drawerBorderLeft: Array.from(document.querySelectorAll('[data-testid="agent-progress-delegation-children"]')).map((el) => getComputedStyle(el).borderLeftWidth),
      traceBorderLeft: Array.from(document.querySelectorAll('[data-testid="agent-progress-trace"]')).map((el) => getComputedStyle(el).borderLeftWidth),
      actionBeforeContent: Array.from(document.querySelectorAll('[data-testid="agent-progress-delegation-action"]')).map((el) => getComputedStyle(el, '::before').content),
    }))()`);
    assert.ok(railAudit.narrativeBorderLeft.length >= 2);
    assert.ok(railAudit.drawerBorderLeft.length >= 1);
    assert.ok(railAudit.traceBorderLeft.length >= 1);
    assert.ok(railAudit.actionBeforeContent.length >= 1);
    for (const w of [...railAudit.narrativeBorderLeft, ...railAudit.drawerBorderLeft, ...railAudit.traceBorderLeft]) {
      assert.equal(w, '0px', 'progress lists/drawers should not render redundant left rail borders');
    }
    for (const c of railAudit.actionBeforeContent) {
      assert.equal(c, 'none', 'delegation running action should not render redundant L-bracket ::before connector');
    }

    for (const vp of [
      { label: 'desktop-1440', w: 1440, h: 900 },
      { label: 'narrow-700', w: 700, h: 900 },
      { label: 'mobile-390', w: 390, h: 844 },
      { label: 'compact-320', w: 320, h: 740 },
    ]) {
      await setViewport(page, vp.w, vp.h);
      await Bun.sleep(180);
      const result = await auditProgressCards(page);
      assert.equal(result.pageOverflowX, 0, `${vp.label}: unexpected page horizontal overflow`);
      for (const card of result.cards) {
        assert.deepEqual(
          card.overflowIssues,
          [],
          `${vp.label} / ${card.id}: overflow or mid-glyph clip detected`,
        );
        assert.equal(
          card.staticNarrativeClipped,
          false,
          `${vp.label} / ${card.id}: non-expandable static narrative silently clipped`,
        );
      }

      // On 390px mobile, timer-only running cards (2 & 3) stay on one tidy row, while action-bearing timeout card (4) wraps actions cleanly to row 2.
      if (vp.label === 'mobile-390') {
        const card2 = result.cards.find((c) => c.id === 'progress-layout-2');
        const card3 = result.cards.find((c) => c.id === 'progress-layout-3');
        const card4 = result.cards.find((c) => c.id === 'progress-layout-4');
        assert.equal(card2?.headerRows, 1, 'mobile-390 card 2 timer should remain inline on 1 row');
        assert.equal(card3?.headerRows, 1, 'mobile-390 card 3 timer should remain inline on 1 row');
        assert.equal(card4?.headerRows, 2, 'mobile-390 card 4 action controls should wrap cleanly to row 2');
      }
    }

    // Light + Dark WCAG 2.1 AA verification on mobile 390 and desktop 1440
    await setViewport(page, 1440, 900);
    await Bun.sleep(120);
    const lightAudit = await runAxeAudit(page, { include: ['main'], tags: WCAG_TAGS });
    assertNoSeriousAxeViolations(lightAudit, 'AgentProgressCard layout Light 1440');

    await setColorMode(page, 'dark');
    await setViewport(page, 390, 844);
    await Bun.sleep(150);
    const darkMobileResult = await auditProgressCards(page);
    assert.equal(darkMobileResult.pageOverflowX, 0, 'dark mobile-390 horizontal overflow');
    for (const card of darkMobileResult.cards) {
      assert.deepEqual(card.overflowIssues, [], `dark mobile-390 / ${card.id} overflow`);
    }
    const darkAudit = await runAxeAudit(page, { include: ['main'], tags: WCAG_TAGS });
    assertNoSeriousAxeViolations(darkAudit, 'AgentProgressCard layout Dark 390');
  }, 45000);
});
