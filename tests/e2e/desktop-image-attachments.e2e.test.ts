import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, it } from 'bun:test';
import type { CdpSession } from './browser-cdp';
import { channelApi, message, openBrowser, until } from './channel-history-fixture';

const imagePath = fileURLToPath(new URL('../../apps/desktop/src-tauri/icons/32x32.png', import.meta.url));
const png = readFileSync(imagePath);
const token = 'desktop-image-test-session';
const cookie = 'attachment_session=web-test';
const upload = '/api/uploads/private-image.png';
const deniedUpload = '/api/uploads/denied-image.png';
const offscreenUpload = '/api/uploads/older-image.png';
const preview = '[aria-label="View image private.png"]';

function attachment(name: string, url: string) {
  return { id: name, name, mimeType: 'image/png', size: png.byteLength, url };
}

function waitForPixels(page: CdpSession, selector: string) {
  return until('decoded 32×32 image in ' + selector, () => page.eval(`(() => {
    const img = document.querySelector(${JSON.stringify(selector)});
    return img?.complete && img.naturalWidth === 32 && img.naturalHeight === 32;
  })()`));
}

// Exercise the web app's production Tauri transport, substituting only the OS-side
// Keychain and HTTP IPC. There is deliberately no browser cookie in desktop mode.
async function installDesktopBridge(page: CdpSession) {
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.__TAURI_INTERNALS__ = { async invoke(command, args) {
      if (command === 'auth_load_token') return ${JSON.stringify(token)};
      if (command !== 'http_fetch') return null;
      const { url, method, headers, bodyBase64 } = args.req;
      const body = bodyBase64 ? Uint8Array.from(atob(bodyBase64), c => c.charCodeAt(0)) : undefined;
      const response = await fetch(url, { method, headers, body, credentials: 'omit' });
      return {
        status: response.status,
        headers: Array.from(response.headers.entries()),
        bodyBase64: btoa(String.fromCharCode(...new Uint8Array(await response.arrayBuffer()))),
      };
    } };
  ` });
}

describe('Message image attachments', () => {
  const attempts: Array<{ path: string; bearer: string | null; cookie: string | null }> = [];
  const api = channelApi(true, (request, cors) => {
    const path = new URL(request.url).pathname;
    if (path === '/api/uploads' && request.method === 'POST') {
      if (request.headers.get('authorization') !== 'Bearer ' + token) return new Response(null, { headers: cors, status: 401 });
      return Response.json({ attachment: attachment('draft.png', upload) }, { headers: cors });
    }
    if (path !== upload && path !== deniedUpload && path !== offscreenUpload) return;
    const bearer = request.headers.get('authorization');
    const sessionCookie = request.headers.get('cookie');
    attempts.push({ path, bearer, cookie: sessionCookie });
    const authenticated = bearer === 'Bearer ' + token || sessionCookie === cookie;
    const headers = { ...cors, 'Content-Type': 'image/png', 'Cache-Control': 'no-store' };
    if (!authenticated || path === deniedUpload) return new Response(null, { headers, status: authenticated ? 403 : 401 });
    return new Response(png, { headers });
  });
  const externalRequests: Array<string | null> = [];
  const external = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(req) {
      externalRequests.push(req.headers.get('authorization'));
      return new Response(png, { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' } });
    },
  });
  let browser: Awaited<ReturnType<typeof openBrowser>>;

  beforeAll(async () => {
    api.data.set('images', [{
      ...message('images', 1, 'Image attachments'),
      attachments: [
        attachment('private.png', upload),
        attachment('external.png', external.url.origin + upload),
        attachment('denied.png', deniedUpload),
      ],
    }]);
    api.data.set('markdown', [message('markdown', 1, '![embedded preview](' + upload + ')')]);
    api.data.set('history', [message('history', 1,
      Array.from({ length: 150 }, (_, index) => 'Detail ' + index).join('\n\n'),
    )]);
    browser = await openBrowser(api.origin);
  }, 30000);
  afterAll(async () => {
    try { await browser?.close(); } finally { api.close(); external.stop(true); }
  });

  it('decodes protected thumbnails and their full-size viewer in a bearer-only desktop session', async () => {
    const { tab, close } = await browser.newTab();
    try {
      await installDesktopBridge(tab);
      await tab.send('Page.navigate', { url: browser.url + '#channel=images' });
      await until('desktop requested the protected thumbnail', () => attempts.some(r => r.path === upload));
      assert.ok(attempts.some(r => r.path === upload && r.bearer === 'Bearer ' + token && !r.cookie),
        'Protected thumbnail must use the desktop session bearer');
      await waitForPixels(tab, preview + ' img');
      await waitForPixels(tab, '[aria-label="View image external.png"] img');
      assert.ok(externalRequests.length > 0);
      assert.ok(externalRequests.every(value => value === null), 'External image must never receive the server bearer');
      await until('server denied the protected image', () => attempts.some(r => r.path === deniedUpload && r.bearer === 'Bearer ' + token));
      await until('an unavailable image is explained in its message', () => tab.eval(
        `document.querySelector('[aria-label="View image denied.png"]')?.textContent.includes('Image unavailable')`,
      ));
      await tab.clickElement(preview);
      await waitForPixels(tab, '[role="dialog"] img[data-review-media]');
    } finally { await close(); }
  }, 30000);

  it('decodes a protected Markdown image and composer attachment before sending on desktop', async () => {
    const { tab, close } = await browser.newTab();
    try {
      await installDesktopBridge(tab);
      await tab.send('Page.navigate', { url: browser.url + '#channel=markdown' });
      await waitForPixels(tab, 'img[alt="embedded preview"]');
      const { root } = await tab.send('DOM.getDocument');
      const { nodeId } = await tab.send('DOM.querySelector', {
        nodeId: root.nodeId, selector: '[data-composer-dock] input[type="file"]',
      });
      assert.ok(nodeId, 'The composer file picker must be mounted');
      await tab.send('DOM.setFileInputFiles', { nodeId, files: [imagePath] });
      await waitForPixels(tab, '[data-composer-dock] img[alt="draft.png"]');
    } finally { await close(); }
  }, 30000);

  it('waits until an off-screen thumbnail approaches the viewport to fetch its pixels', async () => {
    const { tab, close } = await browser.newTab();
    try {
      await installDesktopBridge(tab);
      await tab.send('Page.navigate', { url: browser.url + '#channel=history' });
      await until('timeline positioned at the end of the long message', () => tab.eval(`
        document.querySelector('[data-message-scroller]')?.scrollTop > 1800
      `));
      await tab.eval(`
        const history = document.querySelector('[data-message-scroller]');
        history.dispatchEvent(new WheelEvent('wheel', { deltaY: -500, bubbles: true }));
        history.scrollTop = 0;
      `);
      await until('reading the top of the long message', () => tab.eval(`
        document.querySelector('[data-message-scroller]')?.scrollTop === 0
      `));
      await until('desktop connected to live messages', () => api.connected);
      const first = api.data.get('history')![0];
      api.push('message.updated', {
        ...first, attachments: [attachment('older.png', offscreenUpload)], updatedAt: Date.now(),
      });
      const older = '[aria-label="View image older.png"] img';
      await until('the off-screen attachment is mounted', () => tab.eval(`
        document.querySelector('${older}')?.getBoundingClientRect().top > innerHeight + 1000
      `));
      // Give layout and intersection notifications a chance to reach the mounted row.
      await tab.eval('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))');
      assert.ok(!attempts.some(r => r.path === offscreenUpload), 'The off-screen thumbnail consumed network bandwidth');
      await tab.eval(`
        const scroller = document.querySelector('[data-message-scroller]');
        scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: 500, bubbles: true }));
        document.querySelector('${older}').scrollIntoView({ block: 'center' });
      `);
      await waitForPixels(tab, older);
      assert.ok(attempts.some(r => r.path === offscreenUpload && r.bearer === 'Bearer ' + token));
    } finally { await close(); }
  }, 30000);

  it('still decodes the thumbnail and opens the full-size image with a browser session cookie', async () => {
    const page = browser.page;
    await page.send('Network.setCookie', { name: 'attachment_session', value: 'web-test', url: api.origin + upload, path: '/api/uploads' });
    await page.send('Page.navigate', { url: browser.url + '#channel=images' });
    await waitForPixels(page, preview + ' img');
    assert.ok(attempts.some(r => r.path === upload && r.cookie === cookie && !r.bearer));
    await page.clickElement(preview);
    await waitForPixels(page, '[role="dialog"] img[data-review-media]');
  }, 30000);
});
