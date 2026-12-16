import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it } from 'bun:test';
import { BUILTIN_WORKSHOP_PLUGINS } from '../../packages/bot-adapters/src/workshop/index';
import {
  assertNoSeriousAxeViolations,
  runAxeAudit,
  setColorMode,
  setViewport,
} from './a11y-audit';
import { channelApi, openBrowser, until } from './channel-history-fixture';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];

describe('Workshop Feishu Config Distill E2E (Layout, Conditional Visibility & A11y)', () => {
  let lastPatchBody: Record<string, unknown> | null = null;
  let deleteRequests = 0;
  let installation = {
    id: 'inst-feishu-1',
    pluginId: 'bub.feishu-bridge',
    version: '1.0.0',
    kind: 'remote-bot',
    name: '短的 Bot',
    enabled: true,
    config: {
      displayName: '短的 Bot',
      botId: 'agent-novel-leader',
      connectionMode: 'long_connection',
      domain: 'feishu',
      appId: 'cli_test_demo_app',
      targetChannelId: '',
      allowNewChatsByDefault: true,
      groupTrigger: 'mention',
      replyMode: 'interactive_card',
      replyTarget: 'thread',
      contextHistoryLimit: 15,
      threadIsolation: 'auto',
      ownerOpenId: 'ou_test_demo_owner',
      reactionsEnabled: true,
      workingReactionEmoji: 'OnIt',
      doneReactionEmoji: 'DONE',
    } as Record<string, unknown>,
    botId: 'agent-novel-leader',
    endpointUrl: null as string | null,
    transportMode: 'feishu_ws',
    status: 'active',
    consecutiveFailures: 0,
    lastError: null as string | null,
    lastTestedAt: '2026-12-16T07:00:00.000Z',
    runtimeConnection: {
      mode: 'long_connection' as const,
      state: 'connected' as const,
      connectedAt: '2026-12-16T06:00:00.000Z',
      lastEventAt: '2026-12-16T08:00:00.000Z',
      lastError: null,
      reconnectCount: 0,
    },
    createdAt: '2026-12-14T06:00:00.000Z',
    updatedAt: '2026-12-16T07:00:00.000Z',
    secrets: [
      {
        key: 'appSecret',
        maskedValue: '****demo',
        keyVersion: 1,
        rotatedAt: null,
        updatedAt: '2026-12-14T06:00:00.000Z',
      },
    ],
  };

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
            id: 'ch-general',
            name: 'general',
            kind: 'channel',
            topic: 'Workspace channel',
            unreadCount: 0,
            lastReadAt: Date.now(),
            createdAt: 1,
          },
        ],
        participants: [
          { id: 'u-owner', name: 'whistleryz', role: 'human', status: 'online' },
          {
            id: 'agent-novel-leader',
            name: '[LOCAL_XX] Novel Leader',
            botName: 'novel-leader',
            role: 'agent',
            cliId: 'antigravity',
            status: 'online',
          },
          {
            id: 'agent-dev',
            name: 'bubai-team-dev',
            botName: 'bubai-team-dev',
            role: 'agent',
            cliId: 'codex-app',
            status: 'online',
          },
        ],
        currentUserId: 'u-owner',
      });
    }

    if (pathname === '/api/workshop/catalog' && req.method === 'GET') {
      return json({ plugins: [...BUILTIN_WORKSHOP_PLUGINS] });
    }

    if (pathname === '/api/workshop/installations' && req.method === 'GET') {
      return json({ installations: [installation] });
    }

    if (pathname === `/api/workshop/installations/${installation.id}` && req.method === 'DELETE') {
      deleteRequests += 1;
      return json({ ok: true });
    }

    if (pathname === `/api/workshop/installations/${installation.id}` && req.method === 'PATCH') {
      const body = (await req.json()) as {
        name?: string;
        config?: Record<string, unknown>;
        secrets?: Record<string, string>;
      };
      lastPatchBody = body;
      installation = {
        ...installation,
        name: body.name ?? installation.name,
        config: body.config ? { ...installation.config, ...body.config } : installation.config,
        updatedAt: new Date().toISOString(),
      };
      return json({ installation });
    }

    if (pathname === `/api/workshop/installations/${installation.id}/bindings` && req.method === 'GET') {
      return json({
        bindings: [
          {
            id: 'bind-1',
            installationId: installation.id,
            organizationId: 'org-1',
            platform: 'feishu',
            externalChatId: 'oc_demo_1',
            externalChatName: '产品研发群',
            chatType: 'group',
            externalThreadId: null,
            bubChannelId: 'ch-bridge-1',
            botId: null,
            effectiveBotId: 'agent-novel-leader',
            syncMode: 'isolated_bridge',
            enabled: true,
            policy: {},
            resolvedPolicy: {
              triggerMode: 'mention',
              replyMode: 'interactive_card',
              replyTarget: 'thread',
              threadIsolation: 'auto',
              reactionsEnabled: true,
              contextHistoryLimit: 15,
              systemPromptAppend: '',
            },
            lastActivityAt: '2026-12-16T08:00:00.000Z',
            messageCount: 12,
            lastMessagePreview: '已同步最新进展',
            isIsolated: true,
            createdAt: '2026-12-14T06:00:00.000Z',
            updatedAt: '2026-12-16T08:00:00.000Z',
          },
        ],
      });
    }

    if (pathname === `/api/workshop/installations/${installation.id}/deliveries` && req.method === 'GET') {
      return json({ deliveries: [] });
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

  let browser!: Awaited<ReturnType<typeof openBrowser>>;

  beforeAll(async () => {
    browser = await openBrowser(`http://127.0.0.1:${proxy.port}`);
    await setViewport(browser.page, 1440, 900);
    await browser.page.send('Page.navigate', { url: `${browser.url}app` });
    await until('app shell ready', async () => {
      return browser.page.eval<boolean>(
        `Boolean(document.querySelector('button[data-app="messages"]'))`,
      );
    }, 15_000);
    // Enable Workshop + Chinese locale to match real production screenshot scenario
    await browser.page.eval(`(() => {
      window.localStorage.setItem('bubai:workshop', '1');
      window.localStorage.setItem('bubai-locale.v1', 'zh-CN');
    })()`);
    await browser.page.send('Page.navigate', {
      url: `${browser.url}workshop?installation=${installation.id}&plugin=bub.feishu-bridge`,
    });
    await until('bridge workspace tabs ready', async () => {
      return browser.page.eval<boolean>(
        `Boolean(document.querySelector('[data-testid="bridge-workspace-tabs"]'))`,
      );
    }, 15_000);
  }, 40_000);

  afterAll(async () => {
    await browser?.close();
    proxy.stop(true);
    api.close();
  });

  async function saveShot(filename: string) {
    const dir = process.env.WORKSHOP_CONFIG_SCREENSHOT_DIR;
    if (!dir) return;
    mkdirSync(dir, { recursive: true });
    const shot = (await browser.page.send('Page.captureScreenshot', {
      format: 'png',
    })) as { data: string };
    writeFileSync(join(dir, filename), Buffer.from(shot.data, 'base64'));
  }

  async function selectOption(triggerId: string, optionValue: string) {
    await browser.page.eval(`document.getElementById(${JSON.stringify(triggerId)})?.click()`);
    await until(`select option ${optionValue}`, async () => {
      return browser.page.eval<boolean>(
        `Boolean(document.querySelector('[data-option-value=${JSON.stringify(optionValue)}]'))`,
      );
    }, 5_000);
    await browser.page.eval(
      `document.querySelector('[data-option-value=${JSON.stringify(optionValue)}]')?.click()`,
    );
    await new Promise((r) => setTimeout(r, 80));
  }

  async function setInputValue(inputId: string, value: string) {
    await browser.page.eval(`(() => {
      const input = document.getElementById(${JSON.stringify(inputId)});
      if (!input) throw new Error('Missing input ' + ${JSON.stringify(inputId)});
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, ${JSON.stringify(value)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await new Promise((r) => setTimeout(r, 80));
  }

  it('fits default Feishu config into one calm viewport, enforces conditional visibility, sticky dirty save bar, and passes 4-viewport + Light/Dark WCAG 2.1 AA', async () => {
    const { page } = browser;

    // Click the "默认配置" (Config) tab
    await page.eval(`(() => {
      const tabs = Array.from(document.querySelectorAll('[data-testid="bridge-workspace-tabs"] [role="tab"]'));
      const configTab = tabs[1];
      configTab?.click();
    })()`);

    await until('embedded config sections visible', async () => {
      return page.eval<boolean>(
        `Boolean(document.querySelector('[data-testid="workshop-config-basic"]')) &&
         Boolean(document.querySelector('[data-testid="workshop-config-defaults"]')) &&
         Boolean(document.querySelector('[data-testid="workshop-config-advanced"]')) &&
         Boolean(document.querySelector('[data-testid="workshop-config-danger"]'))`,
      );
    }, 10_000);

    await setColorMode(page, 'light');
    await setViewport(page, 1440, 900);
    await new Promise((r) => setTimeout(r, 250));

    // 1. Default collapsed state assertions (SettingsGroup unified rows + collapsed credentials + live advanced summary)
    const initialState = await page.eval<{
      embeddedHeight: number;
      advancedOpen: boolean;
      credentialsOpen: boolean;
      hasSaveBar: boolean;
      hasVerificationToken: boolean;
      hasEncryptKey: boolean;
      hasThreadIsolation: boolean;
      hasRotateSecret: boolean;
      bodyText: string;
    }>(`(() => {
      const body = document.querySelector('[data-workshop-embedded-tab="config"]');
      const advanced = document.querySelector('[data-testid="workshop-config-advanced"]');
      const danger = document.querySelector('[data-testid="workshop-config-danger"]');
      return {
        embeddedHeight: Math.round(body ? body.getBoundingClientRect().height : 0),
        advancedOpen: Boolean(advanced && advanced.hasAttribute('open')),
        credentialsOpen: Boolean(document.querySelector('[data-testid="workshop-config-credentials"]')),
        hasSaveBar: Boolean(document.querySelector('[data-testid="workshop-config-save-bar"]')),
        hasVerificationToken: Boolean(document.querySelector('[data-testid="workshop-field-verificationToken"]')),
        hasEncryptKey: Boolean(document.querySelector('[data-testid="workshop-field-encryptKey"]')),
        hasThreadIsolation: Boolean(document.querySelector('[data-testid="workshop-field-threadIsolation"]')),
        hasRotateSecret: Boolean(danger && /轮换密钥|Rotate secret/.test(danger.textContent || '')),
        bodyText: body ? body.innerText : '',
      };
    })()`);

    assert.ok(
      initialState.embeddedHeight > 300 && initialState.embeddedHeight <= 740,
      `Default collapsed Feishu config should fit effortlessly within 740px, got ${initialState.embeddedHeight}px`,
    );
    assert.equal(initialState.advancedOpen, false, 'Advanced settings must be collapsed by default');
    assert.equal(initialState.credentialsOpen, false, 'Configured credentials must collapse into a 1-line summary by default');
    assert.equal(initialState.hasSaveBar, false, 'Sticky save bar must stay hidden while clean');
    assert.equal(initialState.hasVerificationToken, false, 'Verification Token must be hidden in WebSocket mode');
    assert.equal(initialState.hasEncryptKey, false, 'Encrypt Key must be hidden in WebSocket mode');
    assert.equal(initialState.hasThreadIsolation, false, 'Thread isolation must be hidden when targetChannelId is empty');
    assert.equal(initialState.hasRotateSecret, false, 'Feishu bridge must hide webhook signing-secret rotation');
    assert.ok(
      !initialState.bodyText.includes('Saved:') && !initialState.bodyText.includes('Leave blank'),
      'Chinese UI must not leak hardcoded English secret strings',
    );
    assert.ok(
      !initialState.bodyText.includes('（推荐）'),
      'Closed policy rows must not repeat （推荐） pills across every option',
    );
    assert.ok(
      initialState.bodyText.includes('cli_test_demo_app') &&
        initialState.bodyText.includes('****demo') &&
        initialState.bodyText.includes('飞书（中国大陆）'),
      `Collapsed credentials row must summarize App ID, masked secret, and environment, got: ${initialState.bodyText}`,
    );
    assert.ok(
      initialState.bodyText.includes('上下文补拉 15 条') &&
        initialState.bodyText.includes('表态反馈 开') &&
        initialState.bodyText.includes('Owner 已设') &&
        initialState.bodyText.includes('已自定义 1 项'),
      `Collapsed advanced row must show live current values & customized count, got: ${initialState.bodyText}`,
    );

    // Visual proof #1: Light mode collapsed 1440×900 (serene single-screen SettingsGroup layout!)
    await saveShot('01-feishu-config-light.png');

    // WCAG 2.1 AA audit in Light mode
    const lightAxe = await runAxeAudit(page, WCAG_TAGS);
    assertNoSeriousAxeViolations(lightAxe, 'Feishu config Light 1440x900');

    // 2. Expand inline credentials -> verify localized secret badge/placeholder + Webhook conditional fields
    await page.eval(`document.querySelector('[data-testid="workshop-config-credentials-toggle"]')?.click()`);
    await until('inline credentials panel opened', async () => {
      return page.eval<boolean>(
        `Boolean(document.querySelector('[data-testid="workshop-config-credentials"]'))`,
      );
    }, 5_000);

    const credPanelState = await page.eval<{
      secretPlaceholder: string;
      panelText: string;
      rowAlignDelta: number;
    }>(`(() => {
      const panel = document.querySelector('[data-testid="workshop-config-credentials"]');
      const secretInput = document.getElementById('ws-secret-appSecret');
      const appIdInput = document.getElementById('ws-field-appId');
      return {
        secretPlaceholder: secretInput ? secretInput.getAttribute('placeholder') || '' : '',
        panelText: panel ? panel.innerText : '',
        rowAlignDelta:
          appIdInput && secretInput
            ? Math.round(Math.abs(appIdInput.getBoundingClientRect().top - secretInput.getBoundingClientRect().top))
            : -1,
      };
    })()`);
    assert.equal(credPanelState.secretPlaceholder, '留空保持现有密钥');
    assert.ok(credPanelState.panelText.includes('已保存 ****demo'));
    assert.ok(credPanelState.rowAlignDelta <= 2, `2-col credential row alignment delta=${credPanelState.rowAlignDelta}px`);

    // Counterexample: switch to Webhook mode -> Verification Token & Encrypt Key appear inside credentials panel
    await selectOption('ws-field-connectionMode', 'webhook');
    const webhookState = await page.eval<{
      hasVerTokenInCreds: boolean;
      hasEncryptKeyInCreds: boolean;
      hasSaveBar: boolean;
    }>(`(() => {
      const creds = document.querySelector('[data-testid="workshop-config-credentials"]');
      return {
        hasVerTokenInCreds: Boolean(creds?.querySelector('[data-testid="workshop-field-verificationToken"]')),
        hasEncryptKeyInCreds: Boolean(creds?.querySelector('[data-testid="workshop-field-encryptKey"]')),
        hasSaveBar: Boolean(document.querySelector('[data-testid="workshop-config-save-bar"]')),
      };
    })()`);
    assert.equal(webhookState.hasVerTokenInCreds, true, 'Verification Token must appear inside credentials panel in Webhook mode');
    assert.equal(webhookState.hasEncryptKeyInCreds, true, 'Encrypt Key must appear inside credentials panel in Webhook mode');
    assert.equal(webhookState.hasSaveBar, true, 'Sticky save bar must appear when dirty');

    // Discard restores clean long_connection state and hides save bar + webhook fields
    await page.eval(`(() => {
      const bar = document.querySelector('[data-testid="workshop-config-save-bar"]');
      const discardBtn = Array.from(bar?.querySelectorAll('button') || []).find(b => /放弃|Discard/.test(b.textContent || ''));
      discardBtn?.click();
    })()`);
    await until('discard cleared dirty bar and webhook fields', async () => {
      return page.eval<boolean>(
        `!document.querySelector('[data-testid="workshop-config-save-bar"]') &&
         !document.querySelector('[data-testid="workshop-field-encryptKey"]')`,
      );
    }, 5_000);

    // Collapse credentials back cleanly before Dark expanded shot
    await page.eval(`document.querySelector('[data-testid="workshop-config-credentials-toggle"]')?.click()`);
    await until('credentials panel collapsed again', async () => {
      return page.eval<boolean>(
        `!document.querySelector('[data-testid="workshop-config-credentials"]')`,
      );
    }, 5_000);

    // 3. Expand Advanced settings -> test conditional threadIsolation & reaction emojis + Dark mode visual proof
    await page.eval(`document.querySelector('[data-testid="workshop-config-advanced"] > summary')?.click()`);
    await until('advanced disclosure opened', async () => {
      return page.eval<boolean>(
        `Boolean(document.querySelector('[data-testid="workshop-config-advanced"]')?.hasAttribute('open'))`,
      );
    }, 5_000);

    await setInputValue('ws-field-targetChannelId', 'ch_ops_bridge');
    await until('threadIsolation revealed when targetChannelId is non-empty', async () => {
      return page.eval<boolean>(
        `Boolean(document.querySelector('[data-testid="workshop-field-threadIsolation"]'))`,
      );
    }, 5_000);

    await setColorMode(page, 'dark');
    await page.eval(`(() => {
      const adv = document.querySelector('[data-testid="workshop-config-advanced"]');
      adv?.scrollIntoView({ block: 'center', behavior: 'instant' });
    })()`);
    await new Promise((r) => setTimeout(r, 250));
    await saveShot('02-feishu-config-dark-expanded.png');

    // WCAG 2.1 AA audit in Dark mode with expanded Advanced + sticky save bar
    const darkAxe = await runAxeAudit(page, WCAG_TAGS);
    assertNoSeriousAxeViolations(darkAxe, 'Feishu config Dark expanded 1440x900');

    // Clear targetChannelId -> threadIsolation vanishes
    await setInputValue('ws-field-targetChannelId', '');
    await until('threadIsolation hidden again when targetChannelId cleared', async () => {
      return page.eval<boolean>(
        `!document.querySelector('[data-testid="workshop-field-threadIsolation"]')`,
      );
    }, 5_000);

    // Toggle reactionsEnabled OFF -> workingReactionEmoji & doneReactionEmoji vanish
    await page.eval(`document.getElementById('ws-field-reactionsEnabled')?.click()`);
    await until('reaction emoji inputs hidden when reactions disabled', async () => {
      return page.eval<boolean>(
        `!document.querySelector('[data-testid="workshop-field-workingReactionEmoji"]') &&
         !document.querySelector('[data-testid="workshop-field-doneReactionEmoji"]')`,
      );
    }, 5_000);

    // Save changes via Cmd+S shortcut -> verify PATCH sends reactionsEnabled=false without overwriting secrets
    await page.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true, cancelable: true }))`);
    await until('saved confirmation rendered via Cmd+S', async () => {
      return page.eval<boolean>(
        `Boolean(document.querySelector('[data-testid="workshop-config-save-bar"]')?.textContent?.includes('配置已保存'))`,
      );
    }, 5_000);
    assert.ok(lastPatchBody, 'Expected PATCH /api/workshop/installations/:id');
    assert.equal(lastPatchBody.secrets, undefined, 'Blank existing secret must not send secrets payload');
    assert.equal(
      (lastPatchBody.config as Record<string, unknown>)?.reactionsEnabled,
      false,
      'Saved config must persist reactionsEnabled=false',
    );

    // 4. Counterexample: Uninstall requires AlertDialog confirmation and Cancel fires zero DELETE calls
    await page.eval(`document.querySelector('[data-testid="workshop-config-uninstall-btn"]')?.click()`);
    await until('uninstall confirmation dialog shown', async () => {
      return page.eval<boolean>(
        `Boolean(document.querySelector('[data-testid="workshop-config-uninstall-confirm"]'))`,
      );
    }, 5_000);
    assert.equal(deleteRequests, 0, 'Opening uninstall confirmation must not trigger DELETE immediately');
    await page.eval(`(() => {
      const dialog = document.querySelector('[role="alertdialog"]');
      const cancelBtn = Array.from(dialog?.querySelectorAll('button') || []).find(b => /取消|Cancel/.test(b.textContent || ''));
      cancelBtn?.click();
    })()`);
    await until('uninstall dialog closed on cancel', async () => {
      return page.eval<boolean>(
        `!document.querySelector('[data-testid="workshop-config-uninstall-confirm"]')`,
      );
    }, 5_000);
    assert.equal(deleteRequests, 0, 'Canceling uninstall dialog must fire 0 DELETE requests');

    // 4. Multi-viewport 0 horizontal overflow checks (Light & Dark)
    await setColorMode(page, 'light');
    for (const [width, height] of [
      [1440, 900],
      [768, 900],
      [390, 844],
      [320, 700],
    ] as const) {
      await setViewport(page, width, height);
      await new Promise((r) => setTimeout(r, 120));
      const overflow = await page.eval<{ doc: number; pane: number }>(`(() => {
        const doc = document.documentElement.scrollWidth - document.documentElement.clientWidth;
        const pane = document.querySelector('[data-workshop-embedded-tab="config"]');
        const paneDelta = pane ? pane.scrollWidth - pane.clientWidth : 0;
        return { doc, pane: paneDelta };
      })()`);
      assert.ok(
        overflow.doc <= 1 && overflow.pane <= 1,
        `Expected 0 horizontal overflow at ${width}x${height}, got doc=${overflow.doc}, pane=${overflow.pane}`,
      );
    }

    assert.equal(
      page.consoleErrors.length,
      0,
      `Expected 0 console errors, got: ${page.consoleErrors.join('; ')}`,
    );
  }, 60_000);
});
