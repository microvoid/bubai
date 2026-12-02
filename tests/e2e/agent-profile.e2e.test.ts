import assert from 'node:assert/strict';
import { afterAll, beforeAll, describe, it } from 'bun:test';
import { channelApi, openBrowser, until } from './channel-history-fixture';

function svgAvatar(bg1: string, bg2: string, emoji: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${bg1}"/><stop offset="100%" stop-color="${bg2}"/></linearGradient></defs>
    <rect width="256" height="256" rx="64" fill="url(#g)"/>
    <text x="128" y="152" font-size="104" text-anchor="middle" font-family="Apple Color Emoji, sans-serif">${emoji}</text>
  </svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
}

describe('Web AgentsPage and AgentProfilePanel Buzz parity', () => {
  const agentsState = [
    {
      id: 'agent-claude',
      name: 'Claude Architect',
      botName: 'claude-architect',
      role: 'agent',
      cliId: 'claude-code',
      status: 'online' as const,
      workingDir: '/Users/dev/workspace/bubai',
      description: 'Architecture reviewer',
      systemPrompt: 'Review architecture changes carefully.',
      avatarUrl: svgAvatar('#F59E0B', '#D97706', '🦊'),
      archived: false,
    },
    {
      id: 'agent-codex',
      name: 'Codex Builder',
      botName: 'codex-builder',
      role: 'agent',
      cliId: 'codex',
      status: 'online' as const,
      workingDir: '/Users/dev/workspace/bubai',
      description: 'Fast implementation helper',
      systemPrompt: 'Implement cleanly.',
      avatarUrl: svgAvatar('#3B82F6', '#6366F1', '⚡'),
      archived: false,
    },
    {
      id: 'agent-archived',
      name: 'Legacy Pi',
      botName: 'legacy-pi',
      role: 'agent',
      cliId: 'pi',
      status: 'offline' as const,
      workingDir: '/Users/dev/workspace/archive',
      description: 'Archived bot',
      systemPrompt: '',
      avatarUrl: '',
      archived: true,
    },
  ];

  const channelsState = [
    {
      id: 'ch-web',
      name: 'bubai-web',
      kind: 'channel',
      topic: 'Web frontend',
      unreadCount: 0,
      lastReadAt: Date.now(),
      createdAt: 1,
    },
  ];

  const api = channelApi(false, async (req, headers) => {
    const { pathname } = new URL(req.url);
    const corsHeaders = {
      ...headers,
      'Access-Control-Allow-Methods': 'OPTIONS,GET,POST,PATCH,DELETE',
    };
    const json = (v: unknown, status = 200) =>
      Response.json(v, { headers: corsHeaders, status });

    if (pathname === '/api/bootstrap') {
      return json({
        channels: channelsState,
        participants: [
          { id: 'u-owner', name: 'Reader', role: 'human', status: 'online' },
          ...agentsState.map((a) => ({
            id: a.id,
            name: a.name,
            role: 'agent',
            status: a.status,
            cliId: a.cliId,
            description: a.description,
            avatarUrl: a.avatarUrl || undefined,
            archived: a.archived,
          })),
        ],
        sessions: [
          {
            sessionId: 'sess-claude-01',
            larkAppId: 'agent-claude',
            botName: 'claude-architect',
            cliId: 'claude-code',
            state: 'running',
            title: 'bubai-web session',
            workingDir: '/Users/dev/workspace/bubai',
            channelId: 'ch-web',
            channelName: 'bubai-web',
            lastActivityAt: Date.now() - 60_000,
          },
        ],
        asks: [],
      });
    }

    if (pathname === '/api/uploads' && req.method === 'POST') {
      return json({
        attachment: {
          id: 'att-avatar-1',
          url: '/api/uploads/att-avatar-1.png',
          mimeType: 'image/png',
        },
      });
    }

    const agentMatch = pathname.match(/^\/api\/agents\/([^/]+)$/);
    if (agentMatch) {
      const id = decodeURIComponent(agentMatch[1]);
      const agent = agentsState.find((a) => a.id === id);
      if (!agent) return json({ error: 'Not found' }, 404);

      if (req.method === 'PATCH') {
        const body = (await req.json()) as Record<string, unknown>;
        if (typeof body.displayName === 'string') agent.name = body.displayName;
        if (typeof body.description === 'string') agent.description = body.description;
        if (typeof body.systemPrompt === 'string') agent.systemPrompt = body.systemPrompt;
        if (typeof body.avatarUrl === 'string' || body.avatarUrl === null) {
          agent.avatarUrl = body.avatarUrl ?? '';
        }
        if (typeof body.archived === 'boolean') agent.archived = body.archived;
      }

      return json({
        agent: {
          ...agent,
          updatedAt: Date.now(),
          channels:
            id === 'agent-claude'
              ? [
                  {
                    channelId: 'ch-web',
                    name: 'bubai-web',
                    topic: 'Web frontend',
                    kind: 'channel',
                    autoReply: true,
                    sessionId: 'sess-claude-01',
                  },
                ]
              : [],
          sessions:
            id === 'agent-claude'
              ? [
                  {
                    sessionId: 'sess-claude-01',
                    larkAppId: id,
                    botName: agent.botName,
                    cliId: agent.cliId,
                    state: 'running',
                    title: 'bubai-web session',
                    workingDir: agent.workingDir,
                    channelId: 'ch-web',
                    channelName: 'bubai-web',
                    lastActivityAt: Date.now() - 60_000,
                  },
                ]
              : [],
          pendingAsks: [],
          recentMessages: [],
        },
      });
    }

    return undefined;
  });

  // Thin proxy to allow CORS preflight for PATCH/DELETE in tests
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
      deviceScaleFactor: 1,
      mobile: false,
    });
    await browser.page.send('Page.navigate', { url: browser.url });
    await until('Agents dock button', () =>
      browser.page.eval(`(() => {
        const btn = document.querySelector('button[data-app="agents"]');
        if (btn) { btn.click(); return true; }
        return false;
      })()`),
    );
    await until('Agent cards rendered', () =>
      browser.page.eval(
        `document.querySelectorAll('[role="option"][data-agent]').length === 2`,
      ),
    );
  }, 30000);

  afterAll(async () => {
    try {
      await browser?.close();
    } finally {
      proxy.stop(true);
      api.close();
    }
  });

  it('supports roving tabIndex, URL hash routing with back/forward, and focus restoration on close', async () => {
    const { page } = browser;

    const rovingOk = await page.eval(`(() => {
      const cards = [...document.querySelectorAll('[role="option"][data-agent]')];
      return cards.filter(c => c.tabIndex === 0).length === 1 &&
        cards.filter(c => c.tabIndex === -1).length === 1;
    })()`);
    assert.ok(rovingOk, 'Expected roving tabIndex on Agents grid');

    // Open Claude Architect -> hash includes agent=agent-claude
    await page.eval(
      `document.querySelector('[role="option"][data-agent="agent-claude"]')?.click()`,
    );
    await until('Claude detail panel open', () =>
      page.eval(
        `location.hash.includes('agent=agent-claude') && document.querySelector('aside[aria-label="Agent details"] h2')?.textContent === 'Claude Architect'`,
      ),
    );

    // Switch to Codex Builder -> hash includes agent=agent-codex
    await page.eval(
      `document.querySelector('[role="option"][data-agent="agent-codex"]')?.click()`,
    );
    await until('Codex detail panel open', () =>
      page.eval(
        `location.hash.includes('agent=agent-codex') && document.querySelector('aside[aria-label="Agent details"] h2')?.textContent === 'Codex Builder'`,
      ),
    );

    // Browser Back returns to Claude Architect
    await page.eval(`history.back()`);
    await until('Back restored Claude Architect', () =>
      page.eval(
        `location.hash.includes('agent=agent-claude') && document.querySelector('aside[aria-label="Agent details"] h2')?.textContent === 'Claude Architect'`,
      ),
    );

    // Focus close button inside panel and click -> focus returns to Claude card
    await page.eval(`(() => {
      const btn = document.querySelector('aside[aria-label="Agent details"] button[aria-label="Close agent profile"]');
      btn?.focus();
      btn?.click();
    })()`);
    await until('Panel closed and focus restored to agent card', () =>
      page.eval(
        `!document.querySelector('aside[aria-label="Agent details"]') && document.activeElement?.getAttribute('data-agent') === 'agent-claude'`,
      ),
    );
  }, 20000);

  it('supports split-handle resize, inline Instructions with unsaved guard, inline rename sync, avatar dialog, and card toggle', async () => {
    const { page } = browser;

    await page.eval(
      `document.querySelector('[role="option"][data-agent="agent-claude"]')?.click()`,
    );
    await until('Detail panel ready', () =>
      page.eval(`Boolean(document.querySelector('aside[aria-label="Agent details"] textarea'))`),
    );

    // Resize handle via keyboard ArrowLeft (+24px from 448 -> 472)
    await page.eval(`document.querySelector('[role="separator"][data-panel-resize]')?.focus()`);
    await page.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'ArrowLeft',
      code: 'ArrowLeft',
      windowsVirtualKeyCode: 37,
    });
    await page.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'ArrowLeft',
      code: 'ArrowLeft',
      windowsVirtualKeyCode: 37,
    });
    const widthAfter = await page.eval(
      `Number(document.querySelector('[role="separator"][data-panel-resize]')?.getAttribute('aria-valuenow'))`,
    );
    assert.equal(widthAfter, 472);

    // Edit Instructions -> sticky Save changes bar -> unsaved tab-switch guard
    await page.eval(`(() => {
      const ta = document.querySelector('aside[aria-label="Agent details"] textarea');
      ta?.focus();
      ta?.setSelectionRange(ta.value.length, ta.value.length);
    })()`);
    await page.send('Input.insertText', { text: ' Always run tests.' });
    await until('Sticky save bar visible', () =>
      page.eval(
        `[...document.querySelectorAll('aside[aria-label="Agent details"] button')].some(b => b.textContent?.trim() === 'Save changes')`,
      ),
    );

    // Attempt to switch tab -> AlertDialog intercepts
    await page.eval(`(() => {
      const tab = [...document.querySelectorAll('aside[aria-label="Agent details"] [role="tab"]')].find(el => el.textContent?.trim() === 'Settings');
      tab?.click();
    })()`);
    await until('Unsaved changes alert visible', () =>
      page.eval(`document.body.textContent?.includes('Discard unsaved changes?')`),
    );
    await page.eval(`(() => {
      const btn = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Keep editing');
      btn?.click();
    })()`);
    await page.eval(`(() => {
      const btn = [...document.querySelectorAll('aside[aria-label="Agent details"] button')].find(b => b.textContent?.trim() === 'Save changes');
      btn?.click();
    })()`);
    await until('Sticky save bar dismissed after save', () =>
      page.eval(
        `![...document.querySelectorAll('aside[aria-label="Agent details"] button')].some(b => b.textContent?.trim() === 'Save changes')`,
      ),
    );

    // Inline rename syncs back to AgentsPage card
    await page.eval(
      `document.querySelector('aside[aria-label="Agent details"] button[aria-label="Agent profile actions"]')?.click()`,
    );
    await until('Change name menu item', () =>
      page.eval(`(() => {
        const item = [...document.querySelectorAll('[role="menuitem"]')].find(el => el.textContent?.includes('Change name'));
        if (item) { item.click(); return true; }
        return false;
      })()`),
    );
    await until('Inline name input', () =>
      page.eval(`Boolean(document.querySelector('input[aria-label="Agent name"]'))`),
    );
    await page.eval(`(() => {
      const input = document.querySelector('input[aria-label="Agent name"]');
      input?.focus();
      input?.select();
    })()`);
    await page.send('Input.insertText', { text: 'Claude Prime' });
    await page.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
    });
    await page.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
    });
    await until('Renamed synced to card', () =>
      page.eval(
        `document.querySelector('[role="option"][data-agent="agent-claude"]')?.getAttribute('aria-label') === 'Claude Prime'`,
      ),
    );

    // Open Change avatar dialog -> Emoji tab -> close
    await page.eval(
      `document.querySelector('aside[aria-label="Agent details"] button[aria-label="Agent profile actions"]')?.click()`,
    );
    await until('Change avatar menu item', () =>
      page.eval(`(() => {
        const item = [...document.querySelectorAll('[role="menuitem"]')].find(el => el.textContent?.includes('Change avatar'));
        if (item) { item.click(); return true; }
        return false;
      })()`),
    );
    await until('Avatar dialog open', () =>
      page.eval(`document.body.textContent?.includes('Change avatar')`),
    );
    await page.eval(`(() => {
      const tab = [...document.querySelectorAll('[role="dialog"] [role="tab"]')].find(el => el.textContent?.includes('Emoji'));
      tab?.click();
    })()`);
    await until('Emoji palette visible', () =>
      page.eval(`Boolean(document.querySelector('[role="group"][aria-label="Choose emoji"]'))`),
    );
    await page.eval(`(() => {
      const btn = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Cancel');
      btn?.click();
    })()`);
    await until('Avatar dialog closed', () =>
      page.eval(`!document.querySelector('[role="group"][aria-label="Choose emoji"]')`),
    );

    // Toggle-close by clicking the selected card again
    await page.eval(
      `document.querySelector('[role="option"][data-agent="agent-claude"]')?.click()`,
    );
    await until('Toggled closed', () =>
      page.eval(`!document.querySelector('aside[aria-label="Agent details"]')`),
    );

    assert.equal(
      page.consoleErrors.length,
      0,
      `Unexpected console errors: ${page.consoleErrors.join('; ')}`,
    );
  }, 25000);
});
