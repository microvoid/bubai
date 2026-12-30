import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
  hasCard: boolean;
  contentW: number;
  bubbleW: number;
  bubbleH: number;
  cardW: number;
  cardH: number;
  bubbleBorderWidth: string;
  bubblePaddingBottom: string;
  standalone: boolean;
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
      const content = row.querySelector('[data-bubble]');
      const bubble = row.querySelector('[data-message-action-anchor]');
      const card = row.querySelector('[data-testid="agent-progress-card"]');
      const contentW = content ? Math.round(content.getBoundingClientRect().width) : 0;
      if (!bubble) {
        return {
          id,
          hasCard: false,
          contentW,
          bubbleW: 0,
          bubbleH: 0,
          cardW: 0,
          cardH: 0,
          bubbleBorderWidth: '0px',
          bubblePaddingBottom: '0px',
          standalone: false,
          headerRows: 0,
          overflowIssues: [{ kind: 'missing-bubble', text: '', delta: 0 }],
          staticNarrativeClipped: false,
        };
      }
      const br = bubble.getBoundingClientRect();
      const bcs = getComputedStyle(bubble);
      if (!card) {
        return {
          id,
          hasCard: false,
          contentW,
          bubbleW: Math.round(br.width),
          bubbleH: Math.round(br.height),
          cardW: 0,
          cardH: 0,
          bubbleBorderWidth: bcs.borderTopWidth,
          bubblePaddingBottom: bcs.paddingBottom,
          standalone: false,
          headerRows: 0,
          overflowIssues: [],
          staticNarrativeClipped: false,
        };
      }
      const cr = card.getBoundingClientRect();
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
        hasCard: true,
        contentW,
        bubbleW: Math.round(br.width),
        bubbleH: Math.round(br.height),
        cardW: Math.round(cr.width),
        cardH: Math.round(cr.height),
        bubbleBorderWidth: bcs.borderTopWidth,
        bubblePaddingBottom: bcs.paddingBottom,
        standalone: bubble.hasAttribute('data-progress-standalone'),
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
      {
        ...message('progress-layout', 5, ''),
        card: {
          status: 'running',
          startedAt: now - 46_000,
          progress: {
            steps: [
              { id: 's1', kind: 'shell', label: 'pnpm typecheck', detail: 'pnpm --filter @bubai/web typecheck', status: 'done' },
              { id: 's2', kind: 'read', label: 'AgentProgressCard.tsx', status: 'done' },
              { id: 's3', kind: 'read', label: 'Messages.module.css', status: 'running' },
            ],
            narrative: [
              { id: 'n1', kind: 'action', text: '检查类型与构建', status: 'done' },
              { id: 'n2', kind: 'action', text: '查阅相关代码与文件 (2)', status: 'running' },
            ],
            toolCount: 3,
            updatedAt: now,
          },
        },
      } as any,
      {
        ...message('progress-layout', 6, ''),
        card: {
          status: 'failed',
          startedAt: now - 30_000,
          finishedAt: now,
          progress: {
            steps: [{ id: 'f1', kind: 'shell', label: 'git push', status: 'failed' }],
            narrative: [{ id: 'fn1', kind: 'action', text: '推送分支失败', status: 'failed' }],
            toolCount: 1,
            updatedAt: now,
          },
        },
      } as any,
      {
        ...message('progress-layout', 7, '收到，马上处理。'),
        card: {
          status: 'completed',
          startedAt: now - 5_000,
          finishedAt: now,
        },
      } as any,
      {
        ...message('progress-layout', 8, 'CP 到今天的 release 分支'),
        senderRole: 'human',
        senderId: api.viewerId,
      } as any,
      {
        ...message('progress-layout', 9, ''),
        card: {
          status: 'running',
          startedAt: now - 28_000,
          progress: {
            steps: [
              { id: 'u-short', kind: 'shell', label: 'git status --short', status: 'done' },
              {
                id: 'u-medium',
                kind: 'shell',
                label: 'git fetch origin --quiet && git status --short && git log -n 8 --oneline',
                status: 'done',
              },
              {
                id: 'u-long-acp',
                kind: 'shell',
                label: 'git log -n 10 --oneline -- packages/bot-adapters/src/runtimes/cli/adapters/antigravity-acp.ts packages/bot-adapters/src/core/progress/narrative.ts',
                status: 'done',
              },
              {
                id: 'u-long-same-detail',
                kind: 'shell',
                label: 'node -e \'const fs = require("fs"); const lines = fs.readFileSync("/Users/demo/.bubai/turn-send-ledger.jsonl", "utf8").trim().split("\\n"); console.log(lines.length)\'',
                detail: 'node -e \'const fs = require("fs"); const lines = fs.readFileSync("/Users/demo/.bubai/turn-send-ledger.jsonl", "utf8").trim().split("\\n"); console.log(lines.length)\'',
                status: 'done',
              },
            ],
            narrative: [
              {
                id: 'u-thought-medium',
                kind: 'thought',
                text: 'User questions why a previously functional configuration suddenly failed after upgrading the local CLI daemon.',
                status: 'done',
              },
              {
                id: 'u-thought-long',
                kind: 'thought',
                text: 'Initial evaluation suggested standard auxiliary chat posts succeeded, but further inspection of the turn send ledger revealed that CLI stdin parsing dropped the full payload before transmission',
                fullText: 'Initial evaluation suggested standard auxiliary chat posts succeeded, but further inspection of the turn send ledger revealed that CLI stdin parsing dropped the full payload before transmission. Next we will verify execute.ts and add regression coverage across desktop and mobile viewports.',
                status: 'running',
              },
            ],
            toolCount: 4,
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
      'All 7 progress cards mounted',
      () => page.eval<boolean>(`document.querySelectorAll('[data-testid="agent-progress-card"]').length === 7`),
      15000,
    );
    await setColorMode(page, 'light');

    // Verify short running card (5) fills 100% width with single outer surface (no card-in-card)
    // and stays rock-steady in width before & after expanding execution details.
    await setViewport(page, 1440, 900);
    await Bun.sleep(150);
    const beforeDetailsAudit = await auditProgressCards(page);
    const shortRunningBefore = beforeDetailsAudit.cards.find((c) => c.id === 'progress-layout-5');
    assert.ok(shortRunningBefore && shortRunningBefore.contentW >= 600, 'desktop content column should be wide');
    assert.ok(
      Math.abs(shortRunningBefore.bubbleW - shortRunningBefore.contentW) <= 1,
      `short running card should fill full column width (${shortRunningBefore.bubbleW} vs ${shortRunningBefore.contentW})`,
    );
    assert.equal(shortRunningBefore.standalone, true, 'running progress-only bubble should use standalone surface');
    assert.equal(shortRunningBefore.bubbleBorderWidth, '0px', 'standalone progress bubble must not draw outer border (no card-in-card)');
    assert.equal(shortRunningBefore.bubblePaddingBottom, '0px', 'standalone progress bubble must not add outer padding');
    assert.ok(
      Math.abs(shortRunningBefore.cardW - shortRunningBefore.bubbleW) <= 1 &&
        Math.abs(shortRunningBefore.cardH - shortRunningBefore.bubbleH) <= 1,
      `standalone progress card should match bubble box 1:1 (card ${shortRunningBefore.cardW}x${shortRunningBefore.cardH} vs bubble ${shortRunningBefore.bubbleW}x${shortRunningBefore.bubbleH})`,
    );

    const standaloneFailed = beforeDetailsAudit.cards.find((c) => c.id === 'progress-layout-6');
    assert.ok(standaloneFailed && standaloneFailed.standalone, 'standalone failed card should use standalone surface');
    assert.ok(
      Math.abs(standaloneFailed.bubbleW - standaloneFailed.contentW) <= 1,
      `standalone failed card should fill full column width (${standaloneFailed.bubbleW} vs ${standaloneFailed.contentW})`,
    );
    assert.equal(standaloneFailed.bubbleBorderWidth, '0px', 'standalone failed bubble must not draw outer border');

    // Negative cases: short plain agent reply (7) & short human message (8) MUST still hug content.
    const shortPlainAgent = beforeDetailsAudit.cards.find((c) => c.id === 'progress-layout-7');
    const shortHuman = beforeDetailsAudit.cards.find((c) => c.id === 'progress-layout-8');
    assert.ok(
      shortPlainAgent && !shortPlainAgent.hasCard && shortPlainAgent.bubbleW < shortPlainAgent.contentW * 0.5,
      `plain short agent reply should still hug text (${shortPlainAgent?.bubbleW} vs ${shortPlainAgent?.contentW})`,
    );
    assert.ok(
      shortHuman && !shortHuman.hasCard && shortHuman.bubbleW < shortRunningBefore.contentW * 0.5,
      `short human message should still hug text (${shortHuman?.bubbleW} vs ${shortRunningBefore.contentW})`,
    );

    // Toggle execution details on the short running card and verify zero horizontal width jump.
    await page.eval(`document.querySelector('[data-message-id="progress-layout-5"] [data-testid="agent-progress-details-toggle"]')?.click()`);
    await Bun.sleep(100);
    const afterDetailsAudit = await auditProgressCards(page);
    const shortRunningAfter = afterDetailsAudit.cards.find((c) => c.id === 'progress-layout-5');
    assert.equal(
      shortRunningAfter?.bubbleW,
      shortRunningBefore.bubbleW,
      'expanding execution details must not change card width',
    );
    // Collapse back so screenshots show the default calm collapsed state on card 5.
    await page.eval(`document.querySelector('[data-message-id="progress-layout-5"] [data-testid="agent-progress-details-toggle"]')?.click()`);
    await Bun.sleep(80);

    const shotDir = process.env.CAPTURE_PROGRESS_CARD_DIR;
    if (shotDir) {
      mkdirSync(shotDir, { recursive: true });
      await page.eval(`document.querySelector('[data-message-id="progress-layout-8"]')?.scrollIntoView({ block: 'end' })`);
      await Bun.sleep(120);
      const lightDesktopShot = await page.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
      writeFileSync(join(shotDir, 'progress-card-desktop-light.png'), Buffer.from(lightDesktopShot.data, 'base64'));

      await setColorMode(page, 'dark');
      await Bun.sleep(120);
      const darkDesktopShot = await page.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
      writeFileSync(join(shotDir, 'progress-card-desktop-dark.png'), Buffer.from(darkDesktopShot.data, 'base64'));

      await setColorMode(page, 'light');
      await setViewport(page, 390, 844);
      await Bun.sleep(150);
      await page.eval(`document.querySelector('[data-message-id="progress-layout-8"]')?.scrollIntoView({ block: 'end' })`);
      await Bun.sleep(120);
      const lightMobileShot = await page.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
      writeFileSync(join(shotDir, 'progress-card-mobile-light.png'), Buffer.from(lightMobileShot.data, 'base64'));

      await setViewport(page, 1440, 900);
      await Bun.sleep(120);
    }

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
        if (card.hasCard) {
          assert.ok(
            Math.abs(card.bubbleW - card.contentW) <= 1,
            `${vp.label} / ${card.id}: progress card should fill column width (${card.bubbleW} vs ${card.contentW})`,
          );
        }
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

  it('lets CSS clamp untruncated thoughts and commands by actual viewport width and exposes overflow expansion only when clipped', async () => {
    const { page } = browser;
    await page.send('Page.navigate', { url: `${browser.url}channel/progress-layout` });
    await until(
      'Card 9 mounted',
      () => page.eval<boolean>(`Boolean(document.querySelector('[data-message-id="progress-layout-9"] [data-testid="agent-progress-card"]'))`),
      15000,
    );
    await setColorMode(page, 'light');
    await setViewport(page, 1440, 900);
    await Bun.sleep(150);

    // Expand execution details on card 9 (reproducing the screenshot scenario)
    await page.eval(`document.querySelector('[data-message-id="progress-layout-9"] [data-testid="agent-progress-details-toggle"]')?.click()`);
    await Bun.sleep(150);

    const desktopState = await page.eval<{
      narrativeItems: Array<{ text: string; hasToggle: boolean; scrollW: number; clientW: number }>;
      steps: Array<{
        text: string;
        hasToggle: boolean;
        primaryW: number;
        primaryScrollW: number;
        hasInlinePreview: boolean;
      }>;
    }>(`(() => {
      const card = document.querySelector('[data-message-id="progress-layout-9"] [data-testid="agent-progress-card"]');
      const narrativeItems = Array.from(card.querySelectorAll('[data-testid="agent-progress-narrative-item"]')).map((li) => {
        const span = li.querySelector('span');
        return {
          text: (li.textContent || '').trim(),
          hasToggle: Boolean(li.querySelector('[data-testid="agent-progress-narrative-toggle"]')),
          scrollW: span ? span.scrollWidth : 0,
          clientW: span ? span.clientWidth : 0,
        };
      });
      const steps = Array.from(card.querySelectorAll('[data-testid="agent-progress-trace"] > li')).map((li) => {
        const toggle = li.querySelector('[data-testid="agent-progress-step-toggle"]');
        const spans = Array.from(li.querySelectorAll('span'));
        const primary = spans.find((s) => getComputedStyle(s).textOverflow === 'ellipsis' && s.textContent && s.textContent.trim().length > 5);
        const primaryRect = primary ? primary.getBoundingClientRect() : { width: 0 };
        const inlinePreviews = spans.filter((s) => getComputedStyle(s).fontFamily.includes('mono'));
        return {
          text: primary ? primary.textContent.trim() : '',
          hasToggle: Boolean(toggle),
          primaryW: Math.round(primaryRect.width),
          primaryScrollW: primary ? Math.round(primary.scrollWidth) : 0,
          hasInlinePreview: inlinePreviews.length > 0,
        };
      });
      return { narrativeItems, steps };
    })()`);

    // 1) Medium 110-char thought without fullText fits cleanly in <=2 lines on 1440px desktop -> NO useless toggle!
    assert.equal(desktopState.narrativeItems.length, 2);
    assert.equal(desktopState.narrativeItems[0].hasToggle, false, 'medium thought fitting on desktop must not show redundant chevron');
    assert.equal(desktopState.narrativeItems[1].hasToggle, true, 'long thought with distinct fullText must show expand toggle');
    assert.ok(
      desktopState.narrativeItems[1].text.includes('dropped the full payload before transmission'),
      'long thought must NOT be prematurely cut at 96 chars before reaching browser',
    );

    // 2) Step rows on 1440px desktop:
    // - short & medium commands fit completely -> NO redundant toggle!
    // - long ACP & long same-detail commands fill full desktop row width (>420px, NOT cut at 64 chars!) AND expose expand toggle!
    assert.equal(desktopState.steps.length, 4);
    assert.equal(desktopState.steps[0].hasToggle, false, 'short step must stay static on desktop');
    assert.equal(desktopState.steps[1].hasToggle, false, '72-char command fitting desktop width must stay static without premature truncation');
    assert.equal(desktopState.steps[2].hasToggle, true, 'overflowing label-only ACP command must expose expand toggle on desktop');
    assert.equal(desktopState.steps[3].hasToggle, true, 'overflowing identical label/detail command must expose expand toggle on desktop');
    assert.equal(desktopState.steps[3].hasInlinePreview, false, 'identical detail===label must not duplicate command inline');
    assert.ok(
      desktopState.steps[2].primaryW > 420,
      `long command must fill available desktop width instead of stopping early at 64 chars (got ${desktopState.steps[2].primaryW}px)`,
    );
    assert.ok(
      desktopState.steps[2].primaryScrollW > desktopState.steps[2].primaryW,
      'long command should overflow via CSS ellipsis rather than pre-truncated string',
    );

    // 3) Clicking the overflowing label-only ACP step opens StepDetailBlock with full untruncated command + Copy button
    await page.eval(`(() => {
      const card = document.querySelector('[data-message-id="progress-layout-9"] [data-testid="agent-progress-card"]');
      const toggles = card.querySelectorAll('[data-testid="agent-progress-step-toggle"]');
      toggles[0]?.click();
    })()`);
    await Bun.sleep(100);
    const expandedDetail = await page.eval<{ detailText: string; hasCopyBtn: boolean }>(`(() => {
      const card = document.querySelector('[data-message-id="progress-layout-9"] [data-testid="agent-progress-card"]');
      const detail = card.querySelector('[data-testid="agent-progress-step-detail"] pre');
      const copyBtn = card.querySelector('[data-testid="agent-progress-step-copy"]');
      return {
        detailText: detail ? detail.textContent.trim() : '',
        hasCopyBtn: Boolean(copyBtn),
      };
    })()`);
    assert.ok(
      expandedDetail.detailText.endsWith('packages/bot-adapters/src/core/progress/narrative.ts'),
      `expanded detail should contain full untruncated command (got: ${expandedDetail.detailText})`,
    );
    assert.equal(expandedDetail.hasCopyBtn, true, 'expanded label-only step must provide Copy button');

    const shotDir = process.env.CAPTURE_PROGRESS_CARD_DIR;
    if (shotDir) {
      mkdirSync(shotDir, { recursive: true });
      await page.eval(`document.querySelector('[data-message-id="progress-layout-9"]')?.scrollIntoView({ block: 'center' })`);
      await Bun.sleep(120);
      const desktopShot = await page.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
      writeFileSync(join(shotDir, 'progress-ui-truncation-desktop-light.png'), Buffer.from(desktopShot.data, 'base64'));

      await setColorMode(page, 'dark');
      await Bun.sleep(120);
      const darkShot = await page.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
      writeFileSync(join(shotDir, 'progress-ui-truncation-desktop-dark.png'), Buffer.from(darkShot.data, 'base64'));
      await setColorMode(page, 'light');
    }

    // 4) Resize down to 390px mobile: the 72-char command (u-medium) & 110-char thought now overflow
    // and MUST dynamically switch to expandable via ResizeObserver without oscillation!
    await setViewport(page, 390, 844);
    await Bun.sleep(200);
    const mobileState = await page.eval<{
      mediumThoughtHasToggle: boolean;
      shortStepHasToggle: boolean;
      mediumStepHasToggle: boolean;
    }>(`(() => {
      const card = document.querySelector('[data-message-id="progress-layout-9"] [data-testid="agent-progress-card"]');
      const narrs = card.querySelectorAll('[data-testid="agent-progress-narrative-item"]');
      const steps = card.querySelectorAll('[data-testid="agent-progress-trace"] > li');
      return {
        mediumThoughtHasToggle: Boolean(narrs[0]?.querySelector('[data-testid="agent-progress-narrative-toggle"]')),
        shortStepHasToggle: Boolean(steps[0]?.querySelector('[data-testid="agent-progress-step-toggle"]')),
        mediumStepHasToggle: Boolean(steps[1]?.querySelector('[data-testid="agent-progress-step-toggle"]')),
      };
    })()`);
    assert.equal(mobileState.shortStepHasToggle, false, 'short 18-char step stays static even on 390px mobile');
    assert.equal(mobileState.mediumStepHasToggle, true, '72-char command overflowing 390px mobile must dynamically expose expand toggle');
    assert.equal(mobileState.mediumThoughtHasToggle, true, '110-char thought wrapping >2 lines on 390px mobile must dynamically expose expand toggle');

    if (shotDir) {
      await page.eval(`document.querySelector('[data-message-id="progress-layout-9"]')?.scrollIntoView({ block: 'center' })`);
      await Bun.sleep(120);
      const mobileShot = await page.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
      writeFileSync(join(shotDir, 'progress-ui-truncation-mobile-light.png'), Buffer.from(mobileShot.data, 'base64'));
    }

    // 5) Resize back up to 1440px desktop: hysteresis cleanly removes toggles that fit again!
    await setViewport(page, 1440, 900);
    await Bun.sleep(200);
    const widenedState = await page.eval<{
      mediumThoughtHasToggle: boolean;
      mediumStepHasToggle: boolean;
    }>(`(() => {
      const card = document.querySelector('[data-message-id="progress-layout-9"] [data-testid="agent-progress-card"]');
      const narrs = card.querySelectorAll('[data-testid="agent-progress-narrative-item"]');
      const steps = card.querySelectorAll('[data-testid="agent-progress-trace"] > li');
      return {
        mediumThoughtHasToggle: Boolean(narrs[0]?.querySelector('[data-testid="agent-progress-narrative-toggle"]')),
        mediumStepHasToggle: Boolean(steps[1]?.querySelector('[data-testid="agent-progress-step-toggle"]')),
      };
    })()`);
    assert.equal(widenedState.mediumStepHasToggle, false, 'widening back to 1440px must cleanly hide toggle when command fits');
    assert.equal(widenedState.mediumThoughtHasToggle, false, 'widening back to 1440px must cleanly hide toggle when thought fits <=2 lines');

    const audit = await auditProgressCards(page);
    assert.equal(audit.pageOverflowX, 0, 'card 9 must never cause horizontal page overflow');
    const card9Audit = audit.cards.find((c) => c.id === 'progress-layout-9');
    assert.deepEqual(card9Audit?.overflowIssues, [], 'card 9 must have zero text escape or flex clip issues');
  }, 45000);
});
