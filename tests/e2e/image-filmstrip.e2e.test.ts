import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, it } from 'bun:test';
import {
  assertNoSeriousAxeViolations,
  runAxeAudit,
  setColorMode,
  setViewport,
} from './a11y-audit';
import { channelApi, message, openBrowser, until } from './channel-history-fixture';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(data.length, 0);
  header.write(type, 4, 4, 'ascii');
  const payload = Buffer.concat([header.subarray(4), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(payload), 0);
  return Buffer.concat([header, data, crc]);
}

function makePngBody(width: number, height: number, bgHex: string, fgHex: string): Buffer {
  // Scale down raw pixel dimensions while preserving exact aspect ratio so PNG generation is instant.
  const maxDim = 256;
  const scale = Math.min(1, maxDim / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const parseHex = (hex: string): [number, number, number] => {
    const clean = hex.replace('#', '');
    return [
      parseInt(clean.slice(0, 2), 16),
      parseInt(clean.slice(2, 4), 16),
      parseInt(clean.slice(4, 6), 16),
    ];
  };
  const [br, bg, bb] = parseHex(bgHex);
  const [fr, fg, fb] = parseHex(fgHex);
  const bandH = Math.max(4, Math.round(h * 0.14));
  const stride = 1 + w * 3;
  const raw = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const rowOff = y * stride;
    raw[rowOff] = 0; // filter: None
    const isBand = y < bandH;
    const r = isBand ? Math.round(br * 0.9 + fr * 0.1) : br;
    const g = isBand ? Math.round(bg * 0.9 + fg * 0.1) : bg;
    const b = isBand ? Math.round(bb * 0.9 + fb * 0.1) : bb;
    for (let x = 0; x < w; x++) {
      const px = rowOff + 1 + x * 3;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

describe('Horizontal Filmstrip multi-image gallery E2E', () => {
  const gallerySpecs = [
    { id: 'img-1', name: '01-desktop-home.png', width: 1440, height: 900, bg: '#ffffff', fg: '#141417', label: 'Desktop 1440×900' },
    { id: 'img-2', name: '02-mobile-narrow.png', width: 390, height: 844, bg: '#111113', fg: '#f4f4f6', label: 'Mobile 390×844' },
    { id: 'img-3', name: '03-desktop-docs.png', width: 1600, height: 900, bg: '#f4f4f6', fg: '#18181b', label: 'Docs 1600×900' },
    { id: 'img-4', name: '04-mobile-de.png', width: 375, height: 812, bg: '#ffffff', fg: '#141417', label: 'DE 375×812' },
    { id: 'img-5', name: '05-square-card.png', width: 800, height: 800, bg: '#1c1c20', fg: '#e4e4e8', label: 'Square 800×800' },
    { id: 'img-6', name: '06-ultrawide.png', width: 2560, height: 900, bg: '#fafafa', fg: '#141417', label: 'Ultrawide 2560×900' },
    { id: 'img-7', name: '07-tablet.png', width: 820, height: 1180, bg: '#18181b', fg: '#f4f4f6', label: 'Tablet 820×1180' },
    { id: 'img-8', name: '08-final-audit.png', width: 1440, height: 900, bg: '#ffffff', fg: '#141417', label: 'Final 1440×900' },
  ];
  const singleSpec = { id: 'single-1', name: 'single-hero.png', width: 1200, height: 750, bg: '#ffffff', fg: '#141417', label: 'Single 1200×750' };
  const pngByPath = new Map<string, Buffer>(
    [...gallerySpecs, singleSpec].map((s) => [`/api/uploads/${s.name}`, makePngBody(s.width, s.height, s.bg, s.fg)]),
  );

  const api = channelApi(false, (request, cors) => {
    const pathname = new URL(request.url).pathname;
    const png = pngByPath.get(pathname);
    if (!png) return undefined;
    return new Response(new Uint8Array(png), { headers: { ...cors, 'Content-Type': 'image/png' } });
  });
  let browser!: Awaited<ReturnType<typeof openBrowser>>;

  beforeAll(async () => {
    const multiMsg = {
      ...message('filmstrip', 1, 'Preview verification complete — 8 mixed desktop & mobile screenshots attached:'),
      attachments: gallerySpecs.map((spec) => ({
        id: spec.id,
        name: spec.name,
        mimeType: 'image/png',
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
          mimeType: 'image/png',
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
      'Filmstrip mounted and initial viewport images ready',
      () =>
        page.eval<boolean>(`(() => {
          const strip = document.querySelector('[data-image-filmstrip]');
          const tiles = strip ? Array.from(strip.querySelectorAll('[data-media-preview]')) : [];
          if (tiles.length !== 8) return false;
          if (!strip?.querySelector('[data-filmstrip-nav="next"]')) return false;
          const visibleImgs = [
            tiles[0]?.querySelector('img'),
            tiles[1]?.querySelector('img'),
            document.querySelector('[aria-label="View image single-hero.png"] img'),
          ];
          return visibleImgs.every((img) => Boolean(img && img.complete && img.naturalWidth > 0));
        })()`),
      15000,
    );
    await page.eval<boolean>(`document.fonts?.ready.then(() => true) ?? true`);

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
      const singleBtn = document.querySelector('[aria-label="View image single-hero.png"]');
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
    ).catch(async (err) => {
      const diag = await page.eval(`(() => {
        const strip = document.querySelector('[data-image-filmstrip]');
        const track = strip?.querySelector('[class*="filmstripTrack"]');
        const nextBtn = strip?.querySelector('[data-filmstrip-nav="next"]');
        return {
          scrollLeft: track?.scrollLeft ?? -1,
          scrollWidth: track?.scrollWidth ?? -1,
          clientWidth: track?.clientWidth ?? -1,
          hasPrev: Boolean(strip?.querySelector('[data-filmstrip-nav="prev"]')),
          hasNext: Boolean(nextBtn),
          nextRect: nextBtn?.getBoundingClientRect() ?? null,
        };
      })()`);
      throw new Error(`${err instanceof Error ? err.message : String(err)} | diag=${JSON.stringify(diag)}`);
    });

    // 5. Clicking a tile opens BuzzMediaViewer at that exact image, and full-page expand toggle works via button + 'f' shortcut
    await setViewport(page, 1440, 1000, false);
    await page.clickElement('[aria-label="View image 05-square-card.png"]');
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
    await page.clickElement('[aria-label="View image single-hero.png"]');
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
