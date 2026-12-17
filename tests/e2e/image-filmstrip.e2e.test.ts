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

function makeSvgBody(width: number, height: number, title: string, bg: string, fg: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
    <rect width="100%" height="100%" fill="${bg}"/>
    <rect x="0" y="0" width="${width}" height="${Math.max(40, Math.round(height * 0.14))}" fill="${fg}" fill-opacity="0.1"/>
    <text x="${Math.round(width / 2)}" y="${Math.round(height / 2)}" dominant-baseline="middle" text-anchor="middle" fill="${fg}" font-family="system-ui, sans-serif" font-size="${Math.max(20, Math.round(Math.min(width, height) * 0.08))}" font-weight="600">${title}</text>
  </svg>`;
}

describe('Horizontal Filmstrip multi-image gallery E2E', () => {
  const gallerySpecs = [
    { id: 'img-1', name: '01-desktop-home.svg', width: 1440, height: 900, bg: '#ffffff', fg: '#141417', label: 'Desktop 1440×900' },
    { id: 'img-2', name: '02-mobile-narrow.svg', width: 390, height: 844, bg: '#111113', fg: '#f4f4f6', label: 'Mobile 390×844' },
    { id: 'img-3', name: '03-desktop-docs.svg', width: 1600, height: 900, bg: '#f4f4f6', fg: '#18181b', label: 'Docs 1600×900' },
    { id: 'img-4', name: '04-mobile-de.svg', width: 375, height: 812, bg: '#ffffff', fg: '#141417', label: 'DE 375×812' },
    { id: 'img-5', name: '05-square-card.svg', width: 800, height: 800, bg: '#1c1c20', fg: '#e4e4e8', label: 'Square 800×800' },
    { id: 'img-6', name: '06-ultrawide.svg', width: 2560, height: 900, bg: '#fafafa', fg: '#141417', label: 'Ultrawide 2560×900' },
    { id: 'img-7', name: '07-tablet.svg', width: 820, height: 1180, bg: '#18181b', fg: '#f4f4f6', label: 'Tablet 820×1180' },
    { id: 'img-8', name: '08-final-audit.svg', width: 1440, height: 900, bg: '#ffffff', fg: '#141417', label: 'Final 1440×900' },
  ];
  const singleSpec = { id: 'single-1', name: 'single-hero.svg', width: 1200, height: 750, bg: '#ffffff', fg: '#141417', label: 'Single 1200×750' };
  const svgByPath = new Map<string, string>(
    [...gallerySpecs, singleSpec].map((s) => [`/api/uploads/${s.name}`, makeSvgBody(s.width, s.height, s.label, s.bg, s.fg)]),
  );

  const api = channelApi(false, (request, cors) => {
    const pathname = new URL(request.url).pathname;
    const svg = svgByPath.get(pathname);
    if (!svg) return undefined;
    return new Response(svg, { headers: { ...cors, 'Content-Type': 'image/svg+xml; charset=utf-8' } });
  });
  let browser!: Awaited<ReturnType<typeof openBrowser>>;

  beforeAll(async () => {
    const multiMsg = {
      ...message('filmstrip', 1, 'Preview verification complete — 8 mixed desktop & mobile screenshots attached:'),
      attachments: gallerySpecs.map((spec) => ({
        id: spec.id,
        name: spec.name,
        mimeType: 'image/svg+xml',
        size: 1024,
        url: `/api/uploads/${spec.name}`,
        width: spec.width,
        height: spec.height,
      })),
    };
    const singleMsg = {
      ...message('filmstrip', 2, 'Single screenshot stays in standard single-image layout:'),
      attachments: [
        {
          id: singleSpec.id,
          name: singleSpec.name,
          mimeType: 'image/svg+xml',
          size: 512,
          url: `/api/uploads/${singleSpec.name}`,
          width: singleSpec.width,
          height: singleSpec.height,
        },
      ],
    };
    api.data.set('filmstrip', [multiMsg as any, singleMsg as any]);
    browser = await openBrowser(api.origin, { locale: 'en' });
  }, 30000);

  afterAll(async () => {
    await browser?.close();
    api.close();
  });

  it('renders 8 mixed-ratio screenshots in a locked single-row horizontal filmstrip with adaptive widths, nav buttons, lightbox, and WCAG 2.1 AA parity', async () => {
    const { page } = browser;
    await page.send('Page.navigate', { url: `${browser.url}channel/filmstrip` });
    await until(
      'Filmstrip mounted',
      () => page.eval<boolean>(`document.querySelectorAll('[data-image-filmstrip] [data-media-preview]').length === 8`),
      15000,
    );

    const geometry = await page.eval<{
      filmstripHeight: number;
      desktopTileWidth: number;
      mobileTileWidth: number;
      desktopTileHeight: number;
      mobileTileHeight: number;
      scrollWidth: number;
      clientWidth: number;
      hasNextBtn: boolean;
      hasPrevBtn: boolean;
      metaText: string;
      singleIsFilmstrip: boolean;
      pageOverflowX: number;
    }>(`(() => {
      const strip = document.querySelector('[data-image-filmstrip]');
      const track = strip.querySelector('[class*="filmstripTrack"]');
      const tiles = Array.from(strip.querySelectorAll('[data-media-preview]'));
      const r0 = tiles[0].getBoundingClientRect();
      const r1 = tiles[1].getBoundingClientRect();
      const singleBtn = document.querySelector('[aria-label="View image single-hero.svg"]');
      return {
        filmstripHeight: Math.round(strip.getBoundingClientRect().height),
        desktopTileWidth: Math.round(r0.width),
        mobileTileWidth: Math.round(r1.width),
        desktopTileHeight: Math.round(r0.height),
        mobileTileHeight: Math.round(r1.height),
        scrollWidth: Math.round(track.scrollWidth),
        clientWidth: Math.round(track.clientWidth),
        hasNextBtn: Boolean(strip.querySelector('[data-filmstrip-nav="next"]')),
        hasPrevBtn: Boolean(strip.querySelector('[data-filmstrip-nav="prev"]')),
        metaText: (strip.querySelector('[data-filmstrip-meta]')?.textContent || '').trim(),
        singleIsFilmstrip: Boolean(singleBtn?.closest('[data-image-filmstrip]')),
        pageOverflowX: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
      };
    })()`);

    // 1. Locked single-row height (~180px tile + ~20px meta)
    assert.ok(geometry.filmstripHeight <= 230, `Filmstrip should stay single-row compact (got ${geometry.filmstripHeight}px)`);
    assert.equal(geometry.desktopTileHeight, geometry.mobileTileHeight, 'All filmstrip tiles must share uniform row height');
    // 2. Adaptive aspect ratio (wide 1440x900 tile is clearly wider than portrait 390x844 tile)
    assert.ok(
      geometry.desktopTileWidth > geometry.mobileTileWidth * 2,
      `Expected wide desktop tile (${geometry.desktopTileWidth}px) to be >2x portrait mobile tile (${geometry.mobileTileWidth}px)`,
    );
    // 3. Horizontal scrollability with zero page overflow
    assert.ok(geometry.scrollWidth > geometry.clientWidth, '8-image filmstrip should scroll horizontally');
    assert.equal(geometry.pageOverflowX, 0, 'Filmstrip must never overflow the viewport horizontally');
    assert.equal(geometry.hasNextBtn, true, 'Next chevron button should appear when overflowing right');
    assert.equal(geometry.hasPrevBtn, false, 'Prev chevron button should stay hidden at scrollLeft=0');
    assert.match(geometry.metaText, /8\s+images/i);
    assert.equal(geometry.singleIsFilmstrip, false, 'Single image attachment must not use filmstrip layout');

    // 4. Clicking next button scrolls track right and reveals prev button
    await page.clickElement('[data-filmstrip-nav="next"]');
    await until('Filmstrip scrolled right and revealed prev button', () =>
      page.eval<boolean>(`(() => {
        const strip = document.querySelector('[data-image-filmstrip]');
        const track = strip?.querySelector('[class*="filmstripTrack"]');
        return Boolean(track && track.scrollLeft > 50 && strip.querySelector('[data-filmstrip-nav="prev"]'));
      })()`),
    );

    // 5. Clicking a tile opens BuzzMediaViewer at that exact image, and full-page expand toggle works via button + 'f' shortcut
    await setViewport(page, 1440, 1000, false);
    await page.clickElement('[aria-label="View image 05-square-card.svg"]');
    await until('Media viewer opened at image 5 of 8', () =>
      page.eval<boolean>(`Boolean(document.querySelector('[role="dialog"] img[data-review-media]')) && document.body.innerText.includes('5 / 8')`),
    );
    const boxedRect = await page.eval<{ width: number; height: number; pressed: string | null; vw: number; vh: number }>(`(() => {
      const dlg = document.querySelector('[role="dialog"]');
      const btn = document.querySelector('[data-media-viewer-expand]');
      const r = dlg.getBoundingClientRect();
      return {
        width: Math.round(r.width),
        height: Math.round(r.height),
        pressed: btn?.getAttribute('aria-pressed') ?? null,
        vw: window.innerWidth,
        vh: window.innerHeight,
      };
    })()`);
    assert.equal(boxedRect.pressed, 'false', 'Expand button should start unpressed');
    assert.ok(boxedRect.height < boxedRect.vh, `Default boxed viewer height (${boxedRect.height}) should be inset below viewport (${boxedRect.vh})`);

    await page.clickElement('[data-media-viewer-expand]');
    await until('Media viewer expanded to full viewport', () =>
      page.eval<boolean>(`(() => {
        const dlg = document.querySelector('[role="dialog"]');
        const r = dlg?.getBoundingClientRect();
        return Boolean(
          r &&
          Math.round(r.width) === window.innerWidth &&
          Math.round(r.height) === window.innerHeight &&
          parseFloat(getComputedStyle(dlg).borderRadius) === 0,
        );
      })()`),
    );
    const expandedState = await page.eval<{ pressed: string | null; label: string | null; borderRadius: string; keepsIndex: boolean }>(`(() => {
      const dlg = document.querySelector('[role="dialog"]');
      const btn = document.querySelector('[data-media-viewer-expand]');
      return {
        pressed: btn?.getAttribute('aria-pressed') ?? null,
        label: btn?.getAttribute('aria-label') ?? null,
        borderRadius: dlg ? getComputedStyle(dlg).borderRadius : '',
        keepsIndex: document.body.innerText.includes('5 / 8'),
      };
    })()`);
    assert.equal(expandedState.pressed, 'true', 'Expand button should report aria-pressed="true" when expanded');
    assert.equal(expandedState.label, 'Exit full page', 'Expanded toggle label should switch to Exit full page');
    assert.equal(expandedState.borderRadius, '0px', 'Expanded viewer should be flush edge-to-edge with 0px border-radius');
    assert.equal(expandedState.keepsIndex, true, 'Expanding must preserve active gallery index (5 / 8)');

    const expandedAxe = await runAxeAudit(page, { tags: WCAG_TAGS });
    assertNoSeriousAxeViolations(expandedAxe, 'MediaViewer Expanded Full-Page');

    // Keyboard shortcut 'f' restores boxed layout and toggles back to full page
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'f', code: 'KeyF', windowsVirtualKeyCode: 70 });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'f', code: 'KeyF', windowsVirtualKeyCode: 70 });
    await until('Pressing f restores boxed layout', () =>
      page.eval<boolean>(`(() => {
        const dlg = document.querySelector('[role="dialog"]');
        const btn = document.querySelector('[data-media-viewer-expand]');
        return btn?.getAttribute('aria-pressed') === 'false' && Boolean(dlg && Math.round(dlg.getBoundingClientRect().height) < window.innerHeight);
      })()`),
    );
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'f', code: 'KeyF', windowsVirtualKeyCode: 70 });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'f', code: 'KeyF', windowsVirtualKeyCode: 70 });
    await until('Pressing f again re-expands to full viewport', () =>
      page.eval<boolean>(`document.querySelector('[data-media-viewer-expand]')?.getAttribute('aria-pressed') === 'true'`),
    );

    // Counter-example: Escape closes directly even while expanded
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await until('Media viewer closed from expanded state on Escape', () => page.eval<boolean>(`!document.querySelector('[role="dialog"]')`));

    // Counter-example: 390px mobile viewport hides redundant full-page toggle (viewer is already full-bleed)
    await setViewport(page, 390, 844, true);
    await page.clickElement('[aria-label="View image single-hero.svg"]');
    await until('Mobile media viewer opened', () =>
      page.eval<boolean>(`Boolean(document.querySelector('[role="dialog"] img[data-review-media]'))`),
    );
    const mobileExpandHidden = await page.eval<boolean>(`(() => {
      const btn = document.querySelector('[data-media-viewer-expand]');
      return !btn || btn.getClientRects().length === 0;
    })()`);
    assert.equal(mobileExpandHidden, true, 'Mobile 390px viewer is already edge-to-edge and must hide redundant expand button');
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await until('Mobile media viewer closed', () => page.eval<boolean>(`!document.querySelector('[role="dialog"]')`));
    await setViewport(page, 1440, 900, false);

    // 6. WCAG 2.1 AA in both Dark and Light modes
    for (const mode of ['dark', 'light'] as const) {
      await setColorMode(page, mode);
      const res = await runAxeAudit(page, { tags: WCAG_TAGS });
      assertNoSeriousAxeViolations(res, `Filmstrip Desktop [${mode}]`);
    }

    // 7. Narrow 390px mobile viewport shrinks row height and keeps zero horizontal page overflow
    await setViewport(page, 390, 844, true);
    await Bun.sleep(150);
    const mobileMetrics = await page.eval<{ tileHeight: number; overflowX: number }>(`(() => {
      const tile = document.querySelector('[data-image-filmstrip] [data-media-preview]');
      return {
        tileHeight: Math.round(tile?.getBoundingClientRect().height || 0),
        overflowX: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
      };
    })()`);
    assert.ok(mobileMetrics.tileHeight <= 150, `Mobile filmstrip tile height should tighten to ~140px (got ${mobileMetrics.tileHeight}px)`);
    assert.ok(mobileMetrics.overflowX <= 1, `Mobile 390px viewport must not overflow horizontally (got ${mobileMetrics.overflowX}px)`);
    await setViewport(page, 1440, 900, false);
  }, 45000);
});
