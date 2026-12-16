import assert from 'node:assert/strict';
import { afterAll, beforeAll, describe, it } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  assertNoSeriousAxeViolations,
  captureScreenshot,
  runAxeAudit,
  setColorMode,
  setViewport,
} from './a11y-audit';
import { channelApi, message, openBrowser, until } from './channel-history-fixture';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];

function buildLongReportMarkdown(title: string, sections = 6): string {
  const lines = [
    `${title}`,
    '',
    '### 执行概览',
    '- **目标提交**：`origin/main @ e4b013b`（活动感知排空与跨进程保活修复）',
    '- **耗时统计**：总耗时 `786s`（13m06s，09:00:26 – 09:13:32 CST）',
    '- **预览入口**：https://bubai.app/preview/e2e-report-42',
    '',
    '### 明细检查项',
  ];
  for (let i = 1; i <= sections; i += 1) {
    lines.push(
      `${i}. **回归用例模块 #${i}**（\`tests/e2e/suite-module-${i}.e2e.test.ts\`）：完整覆盖主链路渲染、深浅双色对比度、窄屏换行收口、虚拟列表卸载重挂以及边界异常降级行为验证。`,
    );
    lines.push(
      `   - 断言结果：全部关键节点在 1440px / 700px / 390px 三档视口均保持零水平溢出与正确焦点顺序。`,
    );
  }
  lines.push('', '### 尾注', '以上为自动生成的完整验收详报，可点击下方链接或展开全文核对逐项明细。');
  return lines.join('\n');
}

interface RowCollapseAudit {
  id: string;
  exists: boolean;
  collapsedAttr: string | null;
  collapsibleAttr: string | null;
  textClientH: number;
  textScrollH: number;
  hasMask: boolean;
  hasToggle: boolean;
  toggleText: string;
  toggleExpanded: string | null;
  hasProgressCard: boolean;
  deliverablesVisible: boolean;
  reactionsVisible: boolean;
  overflowX: number;
}

async function inspectRow(
  page: Awaited<ReturnType<typeof openBrowser>>['page'],
  selector: string,
): Promise<RowCollapseAudit> {
  return page.eval<RowCollapseAudit>(`(() => {
    const row = document.querySelector(${JSON.stringify(selector)});
    if (!row) {
      return {
        id: ${JSON.stringify(selector)},
        exists: false,
        collapsedAttr: null,
        collapsibleAttr: null,
        textClientH: 0,
        textScrollH: 0,
        hasMask: false,
        hasToggle: false,
        toggleText: '',
        toggleExpanded: null,
        hasProgressCard: false,
        deliverablesVisible: false,
        reactionsVisible: false,
        overflowX: 0,
      };
    }
    const bubble = row.querySelector('[data-message-action-anchor]');
    const textEl =
      bubble?.querySelector('[data-message-body-collapsible]') ||
      bubble?.querySelector('[data-message-body-collapsed]') ||
      Array.from(bubble?.children || []).find((el) =>
        el.matches('div') && !el.hasAttribute('data-testid') && !el.querySelector('[data-testid="agent-progress-card"]'),
      );
    const toggle = row.querySelector('[data-testid="message-body-collapse-toggle"]');
    const progressCard = row.querySelector('[data-testid="agent-progress-card"]');
    const deliverables = row.querySelector('[data-testid="message-deliverables-bar"]');
    const reactions = row.querySelector('[data-populated]');
    const cs = textEl ? getComputedStyle(textEl) : null;
    const mask = cs ? (cs.maskImage || cs.webkitMaskImage || 'none') : 'none';
    const dRect = deliverables ? deliverables.getBoundingClientRect() : null;
    const rRect = reactions ? reactions.getBoundingClientRect() : null;
    return {
      id: row.getAttribute('data-message-id') || '',
      exists: true,
      collapsedAttr: textEl?.getAttribute('data-message-body-collapsed') ?? null,
      collapsibleAttr: textEl?.getAttribute('data-message-body-collapsible') ?? null,
      textClientH: textEl ? Math.round(textEl.getBoundingClientRect().height) : 0,
      textScrollH: textEl ? Math.round(textEl.scrollHeight) : 0,
      hasMask: Boolean(mask && mask !== 'none'),
      hasToggle: Boolean(toggle),
      toggleText: toggle ? (toggle.textContent || '').trim() : '',
      toggleExpanded: toggle ? toggle.getAttribute('aria-expanded') : null,
      hasProgressCard: Boolean(progressCard),
      deliverablesVisible: Boolean(dRect && dRect.height > 0 && dRect.width > 0),
      reactionsVisible: Boolean(rRect && rRect.height > 0 && rRect.width > 0),
      overflowX: bubble ? Math.max(0, Math.round(bubble.scrollWidth - bubble.clientWidth)) : 0,
    };
  })()`);
}

async function scrollTimelineToTop(page: Awaited<ReturnType<typeof openBrowser>>['page']) {
  await page.eval(`(() => {
    const scroller = document.querySelector('[data-message-scroller]');
    if (!scroller) return;
    scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -240, bubbles: true, cancelable: true }));
    scroller.scrollTop = 0;
  })()`);
  await Bun.sleep(220);
}

describe('Non-last message height collapse E2E', () => {
  const api = channelApi(false);
  let browser!: Awaited<ReturnType<typeof openBrowser>>;

  beforeAll(async () => {
    const now = Date.now();
    const rootReport = {
      ...message('fold-e2e', 1, buildLongReportMarkdown('每日 `origin/main` 全量 E2E 执行完成，详见以下明细：', 7)),
      senderId: 'bot-e2e',
      senderRole: 'agent' as const,
      replyCount: 2,
      reactions: [{ emoji: '👍', userIds: [api.viewerId] }],
      card: {
        status: 'completed',
        startedAt: now - 854_000,
        finishedAt: now - 10_000,
        progress: {
          steps: [{ id: 's1', kind: 'shell', label: 'pnpm test:e2e', status: 'done' }],
          toolCount: 1,
          updatedAt: now - 10_000,
        },
      },
    } as any;

    const shortMiddle = {
      ...message('fold-e2e', 2, '收到，已核对本轮 E2E 汇总，无需重复触发。'),
      senderId: 'bot-e2e',
      senderRole: 'agent' as const,
    };

    const longOwnMessage = {
      ...message('fold-e2e', 3, buildLongReportMarkdown('我本地整理的需求改动与核验清单如下：', 6)),
      senderId: api.viewerId,
      senderRole: 'human' as const,
      reactions: [{ emoji: '✅', userIds: ['bot-e2e', 'u2'] }],
    };

    const longLastMessage = {
      ...message('fold-e2e', 4, buildLongReportMarkdown('最新一条全量验收报告（作为最后一条消息不应折叠）：', 7)),
      senderId: 'bot-e2e',
      senderRole: 'agent' as const,
    };

    const threadReply1 = {
      ...message('fold-e2e', 11, buildLongReportMarkdown('话题内较早的一条长回复（非末条应折叠）：', 6)),
      id: 'fold-e2e-r1',
      threadId: 'fold-e2e-1',
      senderId: 'bot-e2e',
      senderRole: 'agent' as const,
    };
    const threadReply2 = {
      ...message('fold-e2e', 12, buildLongReportMarkdown('话题内最新一条长回复（末条不应折叠）：', 6)),
      id: 'fold-e2e-r2',
      threadId: 'fold-e2e-1',
      senderId: 'bot-e2e',
      senderRole: 'agent' as const,
    };

    api.data.set('fold-e2e', [
      rootReport,
      shortMiddle,
      longOwnMessage,
      longLastMessage,
      threadReply1,
      threadReply2,
    ]);

    browser = await openBrowser(api.origin, { locale: 'zh-CN' });
  }, 30000);

  afterAll(async () => {
    await browser?.close();
    api.close();
  });

  it('folds tall non-last messages while keeping deliverables/reactions visible, leaves short & last messages unfolded, adapts on live append & thread view, and passes WCAG 2.1 AA', async () => {
    const { page } = browser;
    const shotDir = process.env.BUBAI_FOLD_SHOT_DIR;
    if (shotDir) mkdirSync(shotDir, { recursive: true });

    await setViewport(page, 1440, 900);
    await setColorMode(page, 'light');
    await page.send('Page.navigate', { url: `${browser.url}channel/fold-e2e` });

    await until(
      'Foldable messages mounted and measured',
      async () => {
        const m1 = await inspectRow(page, '[data-message-id="fold-e2e-1"]');
        const m4 = await inspectRow(page, '[data-message-id="fold-e2e-4"]');
        return m1.exists && m1.hasToggle && m4.exists && m4.textClientH > 450;
      },
      15000,
    );

    // 1. Long non-last agent report: folded to <= 322px with mask, toggle, visible progress card, deliverables bar, and reactions.
    const m1Collapsed = await inspectRow(page, '[data-message-id="fold-e2e-1"]');
    assert.equal(m1Collapsed.collapsedAttr, 'true');
    assert.equal(m1Collapsed.collapsibleAttr, 'true');
    assert.ok(m1Collapsed.textClientH <= 322, `expected <=322px collapsed height, got ${m1Collapsed.textClientH}`);
    assert.ok(m1Collapsed.textScrollH > 500, `expected full scrollHeight >500px, got ${m1Collapsed.textScrollH}`);
    assert.equal(m1Collapsed.hasMask, true, 'collapsed non-last body should render alpha fade mask');
    assert.equal(m1Collapsed.hasToggle, true);
    assert.equal(m1Collapsed.toggleText, '展开全文');
    assert.equal(m1Collapsed.toggleExpanded, 'false');
    assert.equal(m1Collapsed.hasProgressCard, true);
    assert.equal(m1Collapsed.deliverablesVisible, true, 'deliverables bar must stay visible when body is collapsed');
    assert.equal(m1Collapsed.reactionsVisible, true, 'reactions must stay visible when body is collapsed');
    assert.equal(m1Collapsed.overflowX, 0);

    // 2. Short non-last message: never folds and renders no toggle.
    const m2 = await inspectRow(page, '[data-message-id="fold-e2e-2"]');
    assert.equal(m2.exists, true);
    assert.equal(m2.collapsedAttr, null);
    assert.equal(m2.hasToggle, false);

    // 3. Long non-last viewer's own bubble: folds cleanly with mask and toggle,
    // including under high color-level (where legacy --text-message-own is white).
    await page.eval(`document.documentElement.dataset.colorLevel = 'high'`);
    await Bun.sleep(100);
    const m3 = await inspectRow(page, '[data-message-id="fold-e2e-3"]');
    assert.equal(m3.collapsedAttr, 'true');
    assert.ok(m3.textClientH <= 322, `own bubble collapsed height should be <=322px, got ${m3.textClientH}`);
    assert.equal(m3.hasMask, true);
    assert.equal(m3.hasToggle, true);
    assert.equal(m3.toggleText, '展开全文');
    const ownHighLightColors = await page.eval<{ toggleColor: string; toggleLuma: number; reactionColor: string; reactionLuma: number }>(`(() => {
      const parseLuma = (cssColor) => {
        const m = cssColor.match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)/);
        if (!m) return -1;
        return (Number(m[1]) * 0.299 + Number(m[2]) * 0.587 + Number(m[3]) * 0.114);
      };
      const row = document.querySelector('[data-message-id="fold-e2e-3"]');
      const toggle = row?.querySelector('[data-testid="message-body-collapse-toggle"]');
      const reactionCount = row?.querySelector('[data-populated] button');
      const tc = toggle ? getComputedStyle(toggle).color : '';
      const rc = reactionCount ? getComputedStyle(reactionCount).color : '';
      return { toggleColor: tc, toggleLuma: parseLuma(tc), reactionColor: rc, reactionLuma: parseLuma(rc) };
    })()`);
    assert.ok(
      ownHighLightColors.toggleLuma >= 0 && ownHighLightColors.toggleLuma < 150,
      `own bubble fold toggle in high-color light mode must stay dark ink, got ${ownHighLightColors.toggleColor} (luma=${ownHighLightColors.toggleLuma})`,
    );
    assert.ok(
      ownHighLightColors.reactionLuma >= 0 && ownHighLightColors.reactionLuma < 150,
      `own bubble reaction ink in high-color light mode must stay dark ink, got ${ownHighLightColors.reactionColor} (luma=${ownHighLightColors.reactionLuma})`,
    );

    // 4. Long LAST message: never folds while it is the last message.
    const m4Last = await inspectRow(page, '[data-message-id="fold-e2e-4"]');
    assert.equal(m4Last.collapsedAttr, null);
    assert.equal(m4Last.hasToggle, false);
    assert.equal(m4Last.hasMask, false);
    assert.ok(m4Last.textClientH > 500, `last tall message must remain unfolded, got ${m4Last.textClientH}`);

    if (shotDir) {
      await page.eval(`(() => {
        const scroller = document.querySelector('[data-message-scroller]');
        if (scroller) scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -240, bubbles: true, cancelable: true }));
        document.querySelector('[data-message-id="fold-e2e-3"]')?.scrollIntoView({ block: 'center' });
      })()`);
      await Bun.sleep(220);
      await captureScreenshot(page, join(shotDir, '01-own-bubble-fold-high-light-1440.png'));
    }

    // 5. Light WCAG 2.1 AA audit on main timeline (collapsed state, incl. high-color-level own bubble).
    const lightAudit = await runAxeAudit(page, { include: ['main'], tags: WCAG_TAGS });
    assertNoSeriousAxeViolations(lightAudit, 'Message height collapse Light 1440 (colorLevel=high)');

    // 6. Expand -> full height, no mask, toggle says 收起; collapse -> back to <=322px.
    await page.eval(`document.querySelector('[data-message-id="fold-e2e-1"] [data-testid="message-body-collapse-toggle"]')?.click()`);
    await until(
      'm1 expanded',
      async () => (await inspectRow(page, '[data-message-id="fold-e2e-1"]')).toggleExpanded === 'true',
      5000,
    );
    const m1Expanded = await inspectRow(page, '[data-message-id="fold-e2e-1"]');
    assert.equal(m1Expanded.collapsedAttr, null);
    assert.equal(m1Expanded.hasMask, false);
    assert.equal(m1Expanded.toggleText, '收起');
    assert.ok(m1Expanded.textClientH > 500, `expanded height should be >500px, got ${m1Expanded.textClientH}`);

    await page.eval(`document.querySelector('[data-message-id="fold-e2e-1"] [data-testid="message-body-collapse-toggle"]')?.click()`);
    await until(
      'm1 re-collapsed',
      async () => (await inspectRow(page, '[data-message-id="fold-e2e-1"]')).collapsedAttr === 'true',
      5000,
    );

    // 7. Live message arrival: pushing fold-e2e-5 turns fold-e2e-4 from last -> non-last, folding it automatically.
    const newTail = {
      ...message('fold-e2e', 5, '最新跟进：已确认所有检查项。'),
      senderId: 'bot-e2e',
      senderRole: 'agent' as const,
    };
    api.data.get('fold-e2e')!.push(newTail);
    api.push('message.created', newTail);

    await until(
      'm4 auto-folds once m5 arrives below it',
      async () => {
        const m4Now = await inspectRow(page, '[data-message-id="fold-e2e-4"]');
        return m4Now.collapsedAttr === 'true' && m4Now.hasToggle;
      },
      10000,
    );
    const m4AfterAppend = await inspectRow(page, '[data-message-id="fold-e2e-4"]');
    assert.ok(m4AfterAppend.textClientH <= 322);
    const m5Tail = await inspectRow(page, '[data-message-id="fold-e2e-5"]');
    assert.equal(m5Tail.hasToggle, false);

    // 8. Thread panel parity: root & earlier long reply fold; last long reply stays unfolded.
    await scrollTimelineToTop(page);
    await until(
      'm1 thread summary visible',
      () => page.eval<boolean>(`Boolean(document.querySelector('[data-message-id="fold-e2e-1"] [data-thread-summary]'))`),
      5000,
    );
    await page.clickElement('[data-message-id="fold-e2e-1"] [data-thread-summary]');
    await until(
      'Thread replies mounted',
      async () => {
        const r1 = await inspectRow(page, '[data-thread-rows] [data-message-id="fold-e2e-r1"]');
        const r2 = await inspectRow(page, '[data-thread-rows] [data-message-id="fold-e2e-r2"]');
        return r1.exists && r2.exists && r2.textClientH > 450;
      },
      10000,
    );
    const threadRoot = await inspectRow(page, '[data-thread-root] [data-message-id="fold-e2e-1"]');
    const threadR1 = await inspectRow(page, '[data-thread-rows] [data-message-id="fold-e2e-r1"]');
    const threadR2 = await inspectRow(page, '[data-thread-rows] [data-message-id="fold-e2e-r2"]');
    assert.equal(threadRoot.collapsedAttr, 'true', 'thread root with replies should collapse');
    assert.equal(threadR1.collapsedAttr, 'true', 'non-last long thread reply should collapse');
    assert.equal(threadR2.collapsedAttr, null, 'last thread reply must stay unfolded');
    assert.equal(threadR2.hasToggle, false);

    // 9. Dark mode (still under colorLevel=high) + Mobile 390px layout & WCAG 2.1 AA verification.
    await setColorMode(page, 'dark');
    if (shotDir) {
      await setViewport(page, 1440, 900);
      await Bun.sleep(200);
      await page.eval(`document.querySelector('[data-message-id="fold-e2e-3"]')?.scrollIntoView({ block: 'center' })`);
      await Bun.sleep(180);
      await captureScreenshot(page, join(shotDir, '02-own-bubble-fold-high-dark-1440.png'));
    }

    // Close thread panel and verify Dark 390px mobile viewport
    await page.eval(`document.querySelector('[aria-label="关闭话题"], [aria-label="Close thread"]')?.click()`);
    await setViewport(page, 390, 844);
    await Bun.sleep(200);

    const mobilePageOverflow = await page.eval<number>(
      `document.documentElement.scrollWidth - document.documentElement.clientWidth`,
    );
    assert.equal(mobilePageOverflow, 0, 'dark mobile-390 should have 0 horizontal overflow');

    if (shotDir) {
      await scrollTimelineToTop(page);
      await captureScreenshot(page, join(shotDir, '03-message-fold-dark-mobile-390.png'));
    }

    const darkAudit = await runAxeAudit(page, { include: ['main'], tags: WCAG_TAGS });
    assertNoSeriousAxeViolations(darkAudit, 'Message height collapse Dark 390');
  }, 60000);
});
