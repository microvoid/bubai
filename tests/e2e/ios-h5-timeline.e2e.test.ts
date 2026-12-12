import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it } from 'bun:test';
import { setColorMode, setViewport } from './a11y-audit';
import { channelApi, message, openBrowser, until } from './channel-history-fixture';

const IOS_SAFARI_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1';
const SCREENSHOT_DIR = process.env.E2E_SCREENSHOT_DIR?.trim() || '';

function makeTallSvg(label: string, width = 800, height = 640): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
    <rect width="100%" height="100%" fill="#1e1f24"/>
    <rect x="24" y="24" width="${width - 48}" height="${height - 48}" rx="16" fill="#2b2d35" stroke="#444754" stroke-width="2"/>
    <text x="${width / 2}" y="${height / 2}" fill="#e6e7ec" font-family="system-ui,sans-serif" font-size="36" text-anchor="middle">${label}</text>
  </svg>`;
}

function makeRichChannelMessages(channel: string, count: number) {
  const rows = [];
  for (let i = 1; i <= count; i++) {
    const isTall = i % 3 === 0 || i > count - 12;
    const text = isTall
      ? [
          `Message #${i} in ${channel} — detailed multi-paragraph status report:`,
          `- Verified build, typecheck, and i18n checks across all 10 locales.`,
          `- Rendered screenshots for Desktop 1440×900, Tablet, and Mobile 390×844 viewports.`,
          `- Additional context line to expand mobile wrapped bubble height realistically on 390px screens.`,
          `- Final note for item ${i}: checking virtualized height transitions on iOS Safari H5.`,
        ].join('\n\n')
      : `Short message #${i} in ${channel}`;
    const msg: any = {
      ...message(channel, i, text),
      senderRole: i % 2 === 0 ? 'agent' : 'human',
      senderId: i % 2 === 0 ? 'agent' : 'u-owner',
    };
    if (i % 4 === 0 || i === count - 1 || i === count - 3) {
      msg.attachments = [
        {
          id: `${channel}-img-${i}-1`,
          name: `${channel}-shot-${i}-a.svg`,
          mimeType: 'image/svg+xml',
          size: 2048,
          url: `/api/uploads/${channel}-shot-${i}-a.svg`,
        },
        {
          id: `${channel}-img-${i}-2`,
          name: `${channel}-shot-${i}-b.svg`,
          mimeType: 'image/svg+xml',
          size: 2048,
          url: `/api/uploads/${channel}-shot-${i}-b.svg`,
        },
      ];
    }
    rows.push(msg);
  }
  return rows;
}

async function saveShot(page: Awaited<ReturnType<typeof openBrowser>>['page'], name: string) {
  if (!SCREENSHOT_DIR) return;
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const shot = await page.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(SCREENSHOT_DIR, name), Buffer.from(shot.data, 'base64'));
}

describe('iOS H5 Virtualized Timeline stability (blank channel switch & scroll jitter)', () => {
  const api = channelApi(false, (request, cors) => {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith('/api/uploads/') && pathname.endsWith('.svg')) {
      const label = pathname.split('/').pop() ?? 'shot';
      return new Response(makeTallSvg(label), {
        headers: { ...cors, 'Content-Type': 'image/svg+xml; charset=utf-8' },
      });
    }
    return undefined;
  });

  let browser!: Awaited<ReturnType<typeof openBrowser>>;

  beforeAll(async () => {
    api.data.set('ch-alpha', makeRichChannelMessages('ch-alpha', 50));
    api.data.set('ch-beta', makeRichChannelMessages('ch-beta', 50));
    api.data.set('ch-gamma', makeRichChannelMessages('ch-gamma', 50));
    browser = await openBrowser(api.origin, { locale: 'zh-CN' });
  }, 30000);

  afterAll(async () => {
    await browser?.close();
    api.close();
  });

  async function inspectVisibleViewport(page: Awaited<ReturnType<typeof openBrowser>>['page']) {
    return await page.eval<{
      scrollTop: number;
      scrollHeight: number;
      clientHeight: number;
      mountedCount: number;
      visibleInViewportCount: number;
      hiddenVisibilityCount: number;
      visibleIds: string[];
      bottomCoverageGapPx: number;
      jumpVisible: boolean;
    }>(`(() => {
      const scroller = document.querySelector('[data-message-scroller]');
      if (!scroller) return { scrollTop: 0, scrollHeight: 0, clientHeight: 0, mountedCount: 0, visibleInViewportCount: 0, hiddenVisibilityCount: 0, visibleIds: [], bottomCoverageGapPx: 9999, jumpVisible: false };
      const sRect = scroller.getBoundingClientRect();
      const rows = Array.from(scroller.querySelectorAll('[data-message-id]'));
      let visibleInViewportCount = 0;
      let hiddenVisibilityCount = 0;
      const visibleIds = [];
      let maxVisibleBottom = sRect.top;
      for (const row of rows) {
        const li = row.closest('li') || row;
        const style = getComputedStyle(li);
        const r = row.getBoundingClientRect();
        const intersects = r.bottom > sRect.top + 1 && r.top < sRect.bottom - 1 && r.height > 0;
        if (intersects) {
          if (style.visibility === 'hidden') {
            hiddenVisibilityCount++;
          } else {
            visibleInViewportCount++;
            visibleIds.push(row.getAttribute('data-message-id') || '');
            if (r.bottom > maxVisibleBottom) maxVisibleBottom = r.bottom;
          }
        }
      }
      const bottomCoverageGapPx = Math.max(0, Math.round(sRect.bottom - maxVisibleBottom));
      return {
        scrollTop: Math.round(scroller.scrollTop),
        scrollHeight: Math.round(scroller.scrollHeight),
        clientHeight: Math.round(scroller.clientHeight),
        mountedCount: rows.length,
        visibleInViewportCount,
        hiddenVisibilityCount,
        visibleIds,
        bottomCoverageGapPx,
        jumpVisible: scroller.hasAttribute('data-jump-visible'),
      };
    })()`);
  }

  it('never renders a blank timeline when switching channels on iOS Safari H5 without manual scrolling', async () => {
    const { page } = browser;
    await page.send('Emulation.setUserAgentOverride', {
      userAgent: IOS_SAFARI_UA,
      platform: 'iPhone',
    });
    await setViewport(page, 390, 844);
    await setColorMode(page, 'dark');
    await page.send('Page.navigate', { url: `${browser.url}channel/ch-alpha` });

    await until(
      'ch-alpha initial messages rendered',
      async () => (await inspectVisibleViewport(page)).visibleInViewportCount >= 1,
      15000,
    );
    await Bun.sleep(500);
    const alphaMetrics = await inspectVisibleViewport(page);
    assert.ok(
      alphaMetrics.visibleInViewportCount >= 1,
      `ch-alpha initial viewport must render visible rows, got ${JSON.stringify(alphaMetrics)}`,
    );

    // Switch to ch-beta via mobile sidebar drawer (exact H5 flow from user video)
    for (const target of ['ch-beta', 'ch-gamma', 'ch-beta']) {
      await page.eval<void>(`(() => {
        const navBtn = document.querySelector('button[aria-label*="Toggle"], button[aria-label*="切换"], button[aria-label*="navigation"], button[aria-label*="侧边栏"], header button');
        if (navBtn) navBtn.click();
      })()`);
      await until(`Channel link for ${target} visible`, () =>
        page.eval<boolean>(`Boolean(document.querySelector('a[href*="/channel/${target}"], button[data-channel-id="${target}"]'))`),
        5000,
      ).catch(async () => {
        // Fallback: click matching channel text in sidebar
        await page.eval<void>(`(() => {
          const items = Array.from(document.querySelectorAll('aside a, aside button, nav a, nav button'));
          const hit = items.find((el) => (el.textContent || '').includes('${target}'));
          if (hit) hit.click();
        })()`);
      });
      await page.eval<void>(`(() => {
        const el = document.querySelector('a[href*="/channel/${target}"], button[data-channel-id="${target}"]')
          || Array.from(document.querySelectorAll('aside a, aside button, nav a, nav button')).find((n) => (n.textContent || '').includes('${target}'));
        if (!el) throw new Error('Sidebar item not found for ${target}');
        el.click();
      })()`);

      await until(`Switched URL to ${target}`, () =>
        page.eval<boolean>(`location.pathname.includes('/channel/${target}')`),
        8000,
      );

      // Wait for Virtua + async image layout + scroll-end idle (150ms+) WITHOUT manually scrolling!
      await Bun.sleep(700);
      const metrics = await inspectVisibleViewport(page);
      if (target === 'ch-beta') {
        await saveShot(page, '01-ios-h5-channel-switch-beta.png');
      }
      assert.ok(
        metrics.visibleInViewportCount >= 1,
        `Switching to ${target} on iOS H5 rendered BLANK without scroll! metrics=${JSON.stringify(metrics)}`,
      );
      assert.equal(
        metrics.hiddenVisibilityCount,
        0,
        `Switching to ${target} left hidden unmeasured rows in viewport! metrics=${JSON.stringify(metrics)}`,
      );
    }
  }, 45000);

  it('prevents message jitter and empty voids during iOS touch scrolling and revisiting a mid-scroll channel', async () => {
    const { page } = browser;
    await page.send('Emulation.setUserAgentOverride', {
      userAgent: IOS_SAFARI_UA,
      platform: 'iPhone',
    });
    await setViewport(page, 390, 844);
    await setColorMode(page, 'dark');
    await page.send('Page.navigate', { url: `${browser.url}channel/ch-beta` });
    await until(
      'ch-beta loaded',
      async () => (await inspectVisibleViewport(page)).visibleInViewportCount >= 1,
      15000,
    );
    await Bun.sleep(450);

    // Simulate iOS touch-scrolling upward through tall image messages in 4 steps
    const jitterLog: Array<{ step: number; topBefore: number; topAfter: number; delta: number; visible: number; gap: number }> = [];
    for (let step = 0; step < 5; step++) {
      await page.eval<void>(`(() => {
        const scroller = document.querySelector('[data-message-scroller]');
        if (!scroller) return;
        const touch = (type, y) => {
          const ev = new Event(type, { bubbles: true, cancelable: true });
          Object.defineProperty(ev, 'touches', { value: type === 'touchend' ? [] : [{ clientX: 195, clientY: y }] });
          scroller.dispatchEvent(ev);
        };
        touch('touchstart', 400);
        touch('touchmove', 520);
        scroller.scrollTop = Math.max(0, scroller.scrollTop - 420);
        touch('touchend', 520);
      })()`);
      await Bun.sleep(60);
      const before = await inspectVisibleViewport(page);
      // Sample an anchor row's Y right after scroll settles and again 350ms later (past Virtua's 150ms iOS idle flush!)
      const anchorId = before.visibleIds[0];
      const topBefore = anchorId
        ? await page.eval<number>(`(() => {
            const el = document.querySelector('[data-message-id="${anchorId}"]');
            return el ? Math.round(el.getBoundingClientRect().top) : -9999;
          })()`)
        : -9999;

      await Bun.sleep(380);
      const after = await inspectVisibleViewport(page);
      const topAfter = anchorId
        ? await page.eval<number>(`(() => {
            const el = document.querySelector('[data-message-id="${anchorId}"]');
            return el ? Math.round(el.getBoundingClientRect().top) : -9999;
          })()`)
        : -9999;

      jitterLog.push({
        step,
        topBefore,
        topAfter,
        delta: Math.abs(topAfter - topBefore),
        visible: after.visibleInViewportCount,
        gap: after.bottomCoverageGapPx,
      });

      assert.ok(
        after.visibleInViewportCount >= 1,
        `Step ${step} after iOS scroll idle left empty viewport: ${JSON.stringify(after)}`,
      );
      // After user stops scrolling, the visible anchor should NOT jump wildly (>120px) or create a huge void!
      assert.ok(
        Math.abs(topAfter - topBefore) <= 120,
        `Step ${step} suffered post-scroll jitter (${topBefore} -> ${topAfter}, delta=${Math.abs(topAfter - topBefore)}px): ${JSON.stringify(jitterLog)}`,
      );
    }

    await saveShot(page, '02-ios-h5-midscroll-stable.png');

    // Now switch away to ch-alpha and back to ch-beta (testing saved mid-scroll anchor restoration!)
    await page.eval<void>(`(() => {
      const navBtn = document.querySelector('header button');
      if (navBtn) navBtn.click();
    })()`);
    await Bun.sleep(150);
    await page.eval<void>(`(() => {
      const el = Array.from(document.querySelectorAll('aside a, aside button, nav a, nav button')).find((n) => (n.textContent || '').includes('ch-alpha'));
      if (el) el.click();
    })()`);
    await until('Switched to ch-alpha', () => page.eval<boolean>(`location.pathname.includes('/channel/ch-alpha')`), 8000);
    await Bun.sleep(450);

    await page.eval<void>(`(() => {
      const navBtn = document.querySelector('header button');
      if (navBtn) navBtn.click();
    })()`);
    await Bun.sleep(150);
    await page.eval<void>(`(() => {
      const el = Array.from(document.querySelectorAll('aside a, aside button, nav a, nav button')).find((n) => (n.textContent || '').includes('ch-beta'));
      if (el) el.click();
    })()`);
    await until('Returned to ch-beta', () => page.eval<boolean>(`location.pathname.includes('/channel/ch-beta')`), 8000);

    // Wait WITHOUT manual scrolling — saved mid-scroll anchor must render immediately with zero blank screen and zero oscillation!
    await Bun.sleep(700);
    const revisited = await inspectVisibleViewport(page);
    assert.ok(
      revisited.visibleInViewportCount >= 1,
      `Returning to mid-scroll ch-beta on iOS H5 rendered BLANK without manual scroll! metrics=${JSON.stringify(revisited)}`,
    );
    assert.equal(
      revisited.hiddenVisibilityCount,
      0,
      `Returning to ch-beta left hidden rows in viewport! metrics=${JSON.stringify(revisited)}`,
    );

    // Verify user touch gesture after revisit is NOT fought back by sticky layoutAnchor!
    const startScrollTop = revisited.scrollTop;
    await page.eval<void>(`(() => {
      const scroller = document.querySelector('[data-message-scroller]');
      const touch = (type, y) => {
        const ev = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'touches', { value: type === 'touchend' ? [] : [{ clientX: 195, clientY: y }] });
        scroller.dispatchEvent(ev);
      };
      touch('touchstart', 500);
      touch('touchmove', 340); // Drag upward (scrolling DOWN toward newer messages)
      scroller.scrollTop += 260;
      touch('touchend', 340);
    })()`);
    await Bun.sleep(400);
    const afterDownSwipe = await inspectVisibleViewport(page);
    assert.ok(
      afterDownSwipe.scrollTop >= startScrollTop + 100,
      `Upward drag (scroll down) after revisit was yanked back by sticky anchor! start=${startScrollTop}, after=${afterDownSwipe.scrollTop}`,
    );
  }, 45000);
});
