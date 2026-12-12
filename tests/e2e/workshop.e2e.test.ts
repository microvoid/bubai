import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it } from 'bun:test';
import {
  BUILTIN_WORKSHOP_PLUGINS,
  validateWorkshopManifest,
  type WorkshopPluginManifest,
} from '../../packages/bot-adapters/src/workshop/index';
import { channelApi, openBrowser, until } from './channel-history-fixture';

describe('Web Workshop E2E', () => {
  const customPlugins: WorkshopPluginManifest[] = [];
  let workshopApiRequests = 0;
  const installations: Array<{
    id: string;
    pluginId: string;
    version: string;
    kind: string;
    name: string;
    enabled: boolean;
    config: Record<string, unknown>;
    botId: string | null;
    endpointUrl: string | null;
    transportMode: string | null;
    status: string;
    consecutiveFailures: number;
    lastError: string | null;
    lastTestedAt: string | null;
    createdAt: string;
    updatedAt: string;
    secrets: Array<{
      key: string;
      maskedValue: string;
      keyVersion: number;
      rotatedAt: string | null;
      updatedAt: string;
    }>;
  }> = [];

  const deliveriesByInst = new Map<
    string,
    Array<{
      id: string;
      installationId: string;
      direction: string;
      eventType: string;
      deliveryId: string | null;
      turnId: string | null;
      httpStatus: number | null;
      latencyMs: number | null;
      attempt: number;
      ok: boolean;
      error: string | null;
      requestPreview: string | null;
      createdAt: string;
    }>
  >();

  const api = channelApi(false, async (req, headers) => {
    const { pathname } = new URL(req.url);
    const corsHeaders = {
      ...headers,
      'Access-Control-Allow-Methods': 'OPTIONS,GET,POST,PATCH,DELETE',
    };
    const json = (body: unknown, status = 200) =>
      Response.json(body, { headers: corsHeaders, status });

    if (pathname === '/api/bootstrap') {
      return json({
        channels: [
          {
            id: 'ch-web',
            name: 'bubai-web',
            kind: 'channel',
            topic: 'Web frontend & UX',
            unreadCount: 0,
            lastReadAt: Date.now(),
            createdAt: 1,
          },
        ],
        participants: [
          { id: 'u-owner', name: 'whistleryz', role: 'human', status: 'online' },
          {
            id: 'agent-claude',
            name: 'Claude Architect',
            botName: 'claude-architect',
            role: 'agent',
            cliId: 'claude-code',
            status: 'online',
          },
        ],
        currentUserId: 'u-owner',
      });
    }

    if (pathname.startsWith('/api/workshop/')) {
      workshopApiRequests += 1;
    }

    if (pathname === '/api/workshop/catalog' && req.method === 'GET') {
      return json({ plugins: [...BUILTIN_WORKSHOP_PLUGINS, ...customPlugins] });
    }

    if (pathname === '/api/workshop/catalog/import' && req.method === 'POST') {
      const body = (await req.json()) as { manifest?: unknown; sourceUrl?: string };
      const checked = validateWorkshopManifest(body.manifest);
      if (!checked.ok) return json({ message: checked.error }, 400);
      customPlugins.push(checked.manifest);
      return json({ ok: true, plugin: checked.manifest });
    }

    if (pathname === '/api/workshop/installations' && req.method === 'GET') {
      return json({ installations });
    }

    if (pathname === '/api/workshop/installations' && req.method === 'POST') {
      const body = (await req.json()) as {
        pluginId: string;
        name?: string;
        config?: Record<string, unknown>;
        secrets?: Record<string, string>;
        botId?: string;
        endpointUrl?: string;
        transportMode?: string;
      };
      const allPlugins = [...BUILTIN_WORKSHOP_PLUGINS, ...customPlugins];
      const plugin = allPlugins.find((p) => p.id === body.pluginId);
      if (!plugin) return json({ message: 'Plugin not found' }, 404);
      const now = new Date().toISOString();
      const id = `inst-${installations.length + 1}`;
      const signingSecret = `whsec_e2e_demo_${Math.random().toString(16).slice(2, 14)}`;
      const record = {
        id,
        pluginId: plugin.id,
        version: plugin.version,
        kind: plugin.kind,
        name: body.name || plugin.name,
        enabled: true,
        config: body.config ?? {},
        botId: body.botId ?? null,
        endpointUrl:
          body.endpointUrl ??
          (typeof body.config?.endpointUrl === 'string' ? body.config.endpointUrl : null),
        transportMode: body.transportMode ?? (plugin.kind === 'bot-template' ? 'cli' : 'webhook'),
        status: 'active',
        consecutiveFailures: 0,
        lastError: null,
        lastTestedAt: null,
        createdAt: now,
        updatedAt: now,
        secrets: Object.entries(body.secrets ?? {}).map(([key, val]) => ({
          key,
          maskedValue: val.length > 6 ? `****${val.slice(-4)}` : '****',
          keyVersion: 1,
          rotatedAt: null,
          updatedAt: now,
        })),
      };
      installations.unshift(record);
      deliveriesByInst.set(id, []);
      return json({
        installation: record,
        issuedCredentials:
          plugin.kind === 'remote-bot'
            ? {
                signingSecret,
                inboundWebhookPath: `/api/workshop/webhooks/${id}`,
              }
            : undefined,
      });
    }

    const testMatch = pathname.match(/^\/api\/workshop\/installations\/([^/]+)\/test$/);
    if (testMatch && req.method === 'POST') {
      const id = decodeURIComponent(testMatch[1]);
      const inst = installations.find((i) => i.id === id);
      if (!inst) return json({ message: 'Not found' }, 404);
      const now = new Date().toISOString();
      const delivery = {
        id: `del-${Date.now()}`,
        installationId: id,
        direction: 'outbound',
        eventType: 'workshop.ping',
        deliveryId: `ping-${Date.now()}`,
        turnId: null,
        httpStatus: 200,
        latencyMs: 38,
        attempt: 1,
        ok: true,
        error: null,
        requestPreview: '{"type":"workshop.ping"}',
        createdAt: now,
      };
      deliveriesByInst.set(id, [delivery, ...(deliveriesByInst.get(id) ?? [])]);
      return json({
        ok: true,
        kind: inst.kind,
        delivery: {
          ok: true,
          deliveryId: delivery.deliveryId,
          httpStatus: 200,
          latencyMs: 38,
          attempts: 1,
          error: null,
          responsePreview: '{"ok":true,"pong":true}',
        },
      });
    }

    const delMatch = pathname.match(/^\/api\/workshop\/installations\/([^/]+)\/deliveries$/);
    if (delMatch && req.method === 'GET') {
      const id = decodeURIComponent(delMatch[1]);
      return json({ deliveries: deliveriesByInst.get(id) ?? [] });
    }

    return undefined;
  });

  const proxy = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 45,
    async fetch(req) {
      if (req.method === 'OPTIONS') {
        return new Response(null, {
          headers: {
            'Access-Control-Allow-Origin': req.headers.get('origin') ?? '*',
            'Access-Control-Allow-Credentials': 'true',
            'Access-Control-Allow-Headers':
              req.headers.get('access-control-request-headers') ?? 'Content-Type',
            'Access-Control-Allow-Methods': 'OPTIONS,GET,POST,PATCH,DELETE',
          },
        });
      }
      const target = new URL(req.url);
      return fetch(`${api.origin}${target.pathname}${target.search}`, {
        method: req.method,
        headers: req.headers,
        body:
          req.method === 'GET' || req.method === 'HEAD'
            ? undefined
            : await req.arrayBuffer(),
      });
    },
  });

  let browser: Awaited<ReturnType<typeof openBrowser>>;

  beforeAll(async () => {
    browser = await openBrowser(`http://127.0.0.1:${proxy.port}`);
    await browser.page.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await browser.page.send('Page.navigate', { url: browser.url + 'app' });
  }, 30_000);

  afterAll(async () => {
    await browser?.close();
    proxy.stop(true);
    api.close();
  });

  async function saveShot(filename: string) {
    const dir = process.env.WORKSHOP_SCREENSHOT_DIR;
    if (!dir) return;
    mkdirSync(dir, { recursive: true });
    const shot = (await browser.page.send('Page.captureScreenshot', {
      format: 'png',
    })) as { data: string };
    writeFileSync(join(dir, filename), Buffer.from(shot.data, 'base64'));
  }

  it('hides Workshop by default and redirects direct /workshop visits until bubai:workshop localStorage flag is enabled', async () => {
    const { page } = browser;
    await until('primary nav ready without workshop tab', async () => {
      return page.eval<boolean>(
        `Boolean(document.querySelector('button[data-app="messages"]')) && Boolean(document.querySelector('button[data-app="agents"]'))`,
      );
    }, 15_000);

    // 1. Default OFF: no Workshop tab in top nav
    const hasWorkshopTabByDefault = await page.eval<boolean>(
      `Boolean(document.querySelector('button[data-app="workshop"]'))`,
    );
    assert.equal(hasWorkshopTabByDefault, false, 'Workshop tab should be hidden by default');

    // 2. Direct /workshop navigation redirects back to workspace without calling /api/workshop/*
    await browser.page.send('Page.navigate', {
      url: `${browser.url}workshop?plugin=bub.remote-cf-worker`,
    });
    await until('direct /workshop redirected away', async () => {
      return page.eval<boolean>(
        `window.location.pathname !== '/workshop' && Boolean(document.querySelector('button[data-app="messages"]'))`,
      );
    }, 15_000);
    const leakedWorkshopCards = await page.eval<number>(
      `document.querySelectorAll('[data-workshop-plugin]').length`,
    );
    assert.equal(leakedWorkshopCards, 0, 'Workshop page should not mount when disabled');
    assert.equal(
      workshopApiRequests,
      0,
      `Expected 0 /api/workshop/* requests while disabled, got ${workshopApiRequests}`,
    );

    // 3. Invalid/falsy localStorage value still keeps Workshop disabled
    await page.eval(`window.localStorage.setItem('bubai:workshop', 'false')`);
    await browser.page.send('Page.navigate', { url: browser.url + 'app' });
    await until('workspace ready with falsy flag', async () => {
      return page.eval<boolean>(`Boolean(document.querySelector('button[data-app="agents"]'))`);
    }, 15_000);
    const hasTabWithFalsyFlag = await page.eval<boolean>(
      `Boolean(document.querySelector('button[data-app="workshop"]'))`,
    );
    assert.equal(hasTabWithFalsyFlag, false, 'Falsy bubai:workshop flag must keep Workshop hidden');

    // 4. Enable localStorage flag and reload -> full Workshop flow works
    await page.eval(`window.localStorage.setItem('bubai:workshop', '1')`);
    await browser.page.send('Page.navigate', { url: browser.url + 'app' });
    await until('dock workshop button', async () => {
      const ok = await page.eval<boolean>(
        `Boolean(document.querySelector('button[data-app="workshop"]'))`,
      );
      return ok;
    }, 15_000);

    // 0. Capture Channel view first (low-line sidebar & header)
    await new Promise((r) => setTimeout(r, 250));
    await saveShot('00-channel-low-line.png');

    // 0b. Capture Agents view (borderless tonal agent list)
    await page.eval(`document.querySelector('button[data-app="agents"]')?.click()`);
    await until('agent row rendered', async () => {
      return page.eval<boolean>(`Boolean(document.querySelector('button[data-agent]'))`);
    }, 10_000);
    await new Promise((r) => setTimeout(r, 250));
    await saveShot('00b-agents-low-line.png');

    // 1. Navigate to Workshop via Dock button
    await page.eval(`document.querySelector('button[data-app="workshop"]')?.click()`);
    const primaryPluginCount = BUILTIN_WORKSHOP_PLUGINS.filter((p) => p.supportTier !== 'community').length;
    const hasCommunityPlugins = primaryPluginCount < BUILTIN_WORKSHOP_PLUGINS.length;
    await until('workshop primary catalog cards', async () => {
      const count = await page.eval<number>(
        `document.querySelectorAll('[data-workshop-plugin]').length`,
      );
      return count === primaryPluginCount;
    }, 10_000);
    if (hasCommunityPlugins) {
      await until('community tier collapsed by default', async () => {
        return page.eval<boolean>(
          `document.querySelectorAll('[data-workshop-community-tier] button[aria-expanded="false"]').length > 0`,
        );
      }, 5_000);
      await page.eval(`(() => {
        for (const btn of document.querySelectorAll('[data-workshop-community-tier] button[aria-expanded="false"]')) {
          btn.click();
        }
      })()`);
      await until('all workshop catalog cards expanded', async () => {
        const count = await page.eval<number>(
          `document.querySelectorAll('[data-workshop-plugin]').length`,
        );
        return count === BUILTIN_WORKSHOP_PLUGINS.length;
      }, 10_000);
    }

    await new Promise((r) => setTimeout(r, 250));
    await saveShot('01-workshop-discover.png');

    // 2. Click Cloudflare Worker Bot card to open inspector drawer (Step 1 of install wizard)
    await page.eval(
      `document.querySelector('[data-workshop-plugin="bub.remote-cf-worker"]')?.click()`,
    );
    await until('config drawer open', async () => {
      return page.eval<boolean>(
        `Boolean(document.querySelector('aside[aria-label*="inspector"]'))`,
      );
    }, 5_000);

    // Fill endpointUrl & click Save & continue (separate ticks so React flushes controlled input state before click)
    await page.eval(`(() => {
      const input = document.getElementById('ws-field-endpointUrl') || document.getElementById('ws-field-endpoint');
      if (input) {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(input, 'https://bub-demo.workers.dev/webhook');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
    })()`);
    await new Promise((r) => setTimeout(r, 50));
    await page.eval(`(() => {
      const installBtn = Array.from(document.querySelectorAll('aside button')).find(b => b.textContent?.includes('Save & continue'));
      installBtn?.click();
    })()`);

    await until('one-time signing secret displayed', async () => {
      return page.eval<boolean>(
        `document.body.innerText.includes('One-time Signing Secret')`,
      );
    }, 5_000);

    // 3. Click Send test ping and verify ping succeeded
    await page.eval(`(() => {
      const pingBtn = Array.from(document.querySelectorAll('aside button')).find(b => /send test ping/i.test(b.textContent ?? ''));
      pingBtn?.click();
    })()`);

    await until('ping succeeded', async () => {
      return page.eval<boolean>(
        `document.body.innerText.includes('Ping succeeded')`,
      );
    }, 5_000);

    // Exit activation wizard into 3-tab inspector and verify Delivery Log in Diagnostics tab
    await page.eval(`(() => {
      const finishBtn = Array.from(document.querySelectorAll('aside button')).find(b => b.textContent?.includes('Finish later'));
      finishBtn?.click();
    })()`);
    await until('inspector tabs visible', async () => {
      return page.eval<boolean>(
        `Boolean(Array.from(document.querySelectorAll('aside [role="tab"]')).find(t => t.textContent?.includes('Diagnostics')))`,
      );
    }, 5_000);
    await page.eval(`(() => {
      const diagTab = Array.from(document.querySelectorAll('aside [role="tab"]')).find(t => t.textContent?.includes('Diagnostics'));
      diagTab?.click();
    })()`);
    await until('delivery log shown', async () => {
      return page.eval<boolean>(
        `document.body.innerText.includes('workshop.ping')`,
      );
    }, 5_000);

    await new Promise((r) => setTimeout(r, 250));
    await saveShot('02-workshop-diagnostics-light.png');

    // Switch to dark mode to verify Light/Dark parity
    await page.eval(`document.documentElement.dataset.theme = 'dark'; document.documentElement.classList.add('dark');`);
    await new Promise((r) => setTimeout(r, 250));
    await saveShot('03-workshop-diagnostics-dark.png');
    await page.eval(`document.documentElement.dataset.theme = 'light'; document.documentElement.classList.remove('dark');`);

    // 4. Switch to Installed tab and verify card appears
    await page.eval(`(() => {
      const installedTab = Array.from(document.querySelectorAll('[role="tab"]')).find(t => t.textContent?.includes('Installed'));
      installedTab?.click();
    })()`);
    await until('installed tab card visible', async () => {
      const count = await page.eval<number>(
        `document.querySelectorAll('[data-workshop-installation]').length`,
      );
      return count === 1;
    }, 5_000);

    // 5. Open Import JSON dialog
    await page.eval(`(() => {
      const importBtn =
        document.querySelector('button[aria-label="Import JSON"]') ||
        Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('Import JSON'));
      importBtn?.click();
    })()`);
    await until('import json dialog visible', async () => {
      return page.eval<boolean>(
        `Boolean(document.getElementById('workshop-import-manifest'))`,
      );
    }, 5_000);

    // 6. Clearing localStorage flag immediately hides Workshop and exits /workshop
    await page.eval(`(() => {
      window.localStorage.removeItem('bubai:workshop');
      window.dispatchEvent(new StorageEvent('storage', { key: 'bubai:workshop', newValue: null }));
    })()`);
    await until('workshop hidden and exited after flag removed', async () => {
      return page.eval<boolean>(
        `window.location.pathname !== '/workshop' && !document.querySelector('button[data-app="workshop"]')`,
      );
    }, 5_000);

    assert.equal(page.consoleErrors.length, 0, `Expected 0 console errors, got: ${page.consoleErrors.join('; ')}`);
  }, 60_000);
});
