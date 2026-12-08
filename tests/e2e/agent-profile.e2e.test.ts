import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
      topic: 'Web frontend & UX',
      unreadCount: 0,
      lastReadAt: Date.now(),
      createdAt: 1,
    },
    {
      id: 'ch-arch',
      name: 'architecture',
      kind: 'channel',
      topic: 'RFCs and system design reviews',
      unreadCount: 0,
      lastReadAt: Date.now(),
      createdAt: 2,
    },
    {
      id: 'ch-random',
      name: 'watercooler',
      kind: 'channel',
      topic: 'Casual team chat',
      unreadCount: 0,
      lastReadAt: Date.now(),
      createdAt: 3,
    },
  ];

  const replyPolicyState: {
    defaults: {
      defaultTriggerMode: 'mention' | 'always' | 'smart';
      defaultSmartGuide: string | null;
      defaultAcceptUsers: { mode: 'all' | 'owner_only' | 'allowlist'; allowedUserIds?: string[] } | null;
    };
    channelOverrides: Record<
      string,
      {
        triggerMode: 'mention' | 'always' | 'smart' | null;
        smartGuide: string | null;
        acceptUsers: { mode: 'all' | 'owner_only' | 'allowlist'; allowedUserIds?: string[] } | null;
        autoReply: boolean;
      }
    >;
  } = {
    defaults: {
      defaultTriggerMode: 'mention',
      defaultSmartGuide: '只参与架构评审、代码排障和性能分析；日常闲聊直接跳过。',
      defaultAcceptUsers: { mode: 'all' },
    },
    channelOverrides: {
      'ch-web': {
        triggerMode: 'smart',
        smartGuide: '仅在讨论前端组件设计、状态管理或线上报错时主动介入。',
        acceptUsers: null,
        autoReply: false,
      },
      'ch-arch': {
        triggerMode: null,
        smartGuide: null,
        acceptUsers: null,
        autoReply: false,
      },
    },
  };

  function buildReplyPoliciesPayload(agentId: string) {
    const joinedIds = agentId === 'agent-claude' ? ['ch-web', 'ch-arch'] : [];
    const channels = joinedIds.map((chId) => {
      const ch = channelsState.find((c) => c.id === chId)!;
      const ov = replyPolicyState.channelOverrides[chId] ?? {
        triggerMode: null,
        smartGuide: null,
        acceptUsers: null,
        autoReply: false,
      };
      const effMode = ov.triggerMode ?? (ov.autoReply ? 'always' : replyPolicyState.defaults.defaultTriggerMode);
      const effSource = ov.triggerMode
        ? 'channel'
        : ov.autoReply
          ? 'legacy_auto_reply'
          : 'agent_default';
      return {
        channelId: ch.id,
        channelName: ch.name,
        channelKind: ch.kind,
        override: ov,
        effective: {
          triggerMode: effMode,
          smartGuide: ov.smartGuide ?? replyPolicyState.defaults.defaultSmartGuide,
          acceptUsers: ov.acceptUsers ?? replyPolicyState.defaults.defaultAcceptUsers ?? { mode: 'all' },
          source: {
            triggerMode: effSource,
            smartGuide: ov.smartGuide
              ? 'channel'
              : replyPolicyState.defaults.defaultSmartGuide
                ? 'agent_default'
                : 'none',
            acceptUsers: ov.acceptUsers
              ? 'channel'
              : replyPolicyState.defaults.defaultAcceptUsers
                ? 'agent_default'
                : 'default',
          },
        },
      };
    });
    return {
      agentId,
      ownerUserId: null,
      defaults: replyPolicyState.defaults,
      channels,
      recentGateDecisions:
        agentId === 'agent-claude'
          ? [
              {
                agentId,
                action: 'reply',
                confidence: 0.92,
                reason: '检测到前端组件状态同步报错，与介入准则高度匹配。',
                latencyMs: 280,
                timestamp: new Date(Date.now() - 180_000).toISOString(),
                channelId: 'ch-web',
                messageId: 'msg-gate-1',
              },
              {
                agentId,
                action: 'skip',
                confidence: 0.18,
                reason: '午饭闲聊消息，无需架构评审介入。',
                latencyMs: 145,
                timestamp: new Date(Date.now() - 600_000).toISOString(),
                channelId: 'ch-web',
                messageId: 'msg-gate-2',
              },
              {
                agentId,
                action: 'react',
                confidence: 0.64,
                emoji: '👍',
                reason: '团队确认方案已落地，轻量化表情回应即可。',
                latencyMs: 210,
                timestamp: new Date(Date.now() - 1200_000).toISOString(),
                channelId: 'ch-arch',
                messageId: 'msg-gate-3',
              },
            ]
          : [],
    };
  }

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

    const replyPoliciesMatch = pathname.match(/^\/api\/agents\/([^/]+)\/reply-policies$/);
    if (replyPoliciesMatch) {
      const id = decodeURIComponent(replyPoliciesMatch[1]);
      if (req.method === 'PATCH') {
        const body = (await req.json()) as Record<string, unknown>;
        if (body.defaultTriggerMode === 'mention' || body.defaultTriggerMode === 'always' || body.defaultTriggerMode === 'smart') {
          replyPolicyState.defaults.defaultTriggerMode = body.defaultTriggerMode;
        }
        if (typeof body.defaultSmartGuide === 'string' || body.defaultSmartGuide === null) {
          replyPolicyState.defaults.defaultSmartGuide = body.defaultSmartGuide;
        }
        if (body.defaultAcceptUsers !== undefined) {
          replyPolicyState.defaults.defaultAcceptUsers = body.defaultAcceptUsers as typeof replyPolicyState.defaults.defaultAcceptUsers;
        }
      }
      return json(buildReplyPoliciesPayload(id));
    }

    const channelPolicyMatch = pathname.match(/^\/api\/agents\/([^/]+)\/channels\/([^/]+)\/reply-policy$/);
    if (channelPolicyMatch && req.method === 'PATCH') {
      const id = decodeURIComponent(channelPolicyMatch[1]);
      const chId = decodeURIComponent(channelPolicyMatch[2]);
      const body = (await req.json()) as Record<string, unknown>;
      const prev = replyPolicyState.channelOverrides[chId] ?? {
        triggerMode: null,
        smartGuide: null,
        acceptUsers: null,
        autoReply: false,
      };
      replyPolicyState.channelOverrides[chId] = {
        triggerMode:
          body.triggerMode === undefined
            ? prev.triggerMode
            : (body.triggerMode as 'mention' | 'always' | 'smart' | null),
        smartGuide:
          body.smartGuide === undefined
            ? prev.smartGuide
            : (body.smartGuide as string | null),
        acceptUsers:
          body.acceptUsers === undefined
            ? prev.acceptUsers
            : (body.acceptUsers as typeof prev.acceptUsers),
        autoReply: body.triggerMode === 'always',
      };
      return json({
        channelId: chId,
        ...buildReplyPoliciesPayload(id),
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
                    topic: 'Web frontend & UX',
                    kind: 'channel',
                    autoReply: false,
                    sessionId: 'sess-claude-01',
                  },
                  {
                    channelId: 'ch-arch',
                    name: 'architecture',
                    topic: 'RFCs and system design reviews',
                    kind: 'channel',
                    autoReply: false,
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
          pendingAsks:
            id === 'agent-claude'
              ? [
                  {
                    askId: 'ask-01',
                    sessionId: 'sess-claude-01',
                    larkAppId: id,
                    title: 'Confirm database migration',
                    prompt: 'Apply Prisma migration to local dev database?',
                  },
                ]
              : [],
          recentMessages:
            id === 'agent-claude'
              ? [
                  {
                    id: 'msg-recent-1',
                    channelId: 'ch-web',
                    channelName: 'bubai-web',
                    channelKind: 'channel',
                    content: '已完成 Agent 详情页 4-Tab 重构与 Channels & Policy 手风琴交互设计。',
                    createdAt: Date.now() - 120_000,
                  },
                  {
                    id: 'msg-recent-2',
                    channelId: 'ch-arch',
                    channelName: 'architecture',
                    channelKind: 'channel',
                    content: 'Smart Gate 判定已接入审计日志，支持按 Agent 查看最近 20 条决策依据。',
                    createdAt: Date.now() - 900_000,
                  },
                ]
              : [],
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
    await browser.page.send('Page.navigate', { url: browser.url + 'app' });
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
        `location.pathname === '/agents/agent-claude' && document.querySelector('aside[aria-label="Agent details"] h2')?.textContent === 'Claude Architect'`,
      ),
    );

    // Switch to Codex Builder -> hash includes agent=agent-codex
    await page.eval(
      `document.querySelector('[role="option"][data-agent="agent-codex"]')?.click()`,
    );
    await until('Codex detail panel open', () =>
      page.eval(
        `location.pathname === '/agents/agent-codex' && document.querySelector('aside[aria-label="Agent details"] h2')?.textContent === 'Codex Builder'`,
      ),
    );

    // Browser Back returns to Claude Architect
    await page.eval(`history.back()`);
    await until('Back restored Claude Architect', () =>
      page.eval(
        `location.pathname === '/agents/agent-claude' && document.querySelector('aside[aria-label="Agent details"] h2')?.textContent === 'Claude Architect'`,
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
      const tab = [...document.querySelectorAll('aside[aria-label="Agent details"] [role="tab"]')].find(el => el.textContent?.includes('Activity'));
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

  it('supports redesigned 4-tab UX, Channels & Policy editor, Smart Gate decisions, Activity tab, and captures screenshots', async () => {
    const { page } = browser;
    const screenshotDir = process.env.E2E_SCREENSHOT_DIR;
    const snap = async (filename: string) => {
      if (!screenshotDir) return;
      mkdirSync(screenshotDir, { recursive: true });
      const res = (await page.send('Page.captureScreenshot', {
        format: 'png',
      })) as { data: string };
      writeFileSync(join(screenshotDir, filename), Buffer.from(res.data, 'base64'));
    };

    // Open Claude Prime detail panel
    await page.eval(
      `document.querySelector('[role="option"][data-agent="agent-claude"]')?.click()`,
    );
    await until('Overview tab ready', () =>
      page.eval(`Boolean(document.querySelector('aside[aria-label="Agent details"] textarea'))`),
    );

    // Verify 4 tabs: Overview, Channels, Schedules, Activity
    const tabLabels = await page.eval<string[]>(
      `[...document.querySelectorAll('aside[aria-label="Agent details"] [role="tab"]')].map(el => el.textContent?.trim() || '')`,
    );
    assert.equal(tabLabels.length, 4);
    assert.ok(tabLabels[0].startsWith('Overview'));
    assert.ok(tabLabels[1].startsWith('Channels'));
    assert.ok(tabLabels[2].startsWith('Schedules'));
    assert.ok(tabLabels[3].startsWith('Activity'));

    // Screenshot 1: Overview tab
    await snap('01-overview.png');

    // Switch to Channels tab
    await page.eval(`(() => {
      const tab = [...document.querySelectorAll('aside[aria-label="Agent details"] [role="tab"]')].find(el => el.textContent?.startsWith('Channels'));
      tab?.click();
    })()`);
    await until('Channels tab loaded', () =>
      page.eval(`Boolean(document.querySelector('[data-testid="agent-channels-policy-tab"]'))`),
    );

    // Screenshot 2: Channels tab (Joined channels + iOS Default policy + Recent Smart decisions)
    await new Promise((r) => setTimeout(r, 220));
    await snap('02-channels.png');

    // Drill down into #bubai-web channel policy sub-view
    await page.eval(
      `document.querySelector('button[data-channel-policy-row="ch-web"]')?.click()`,
    );
    await until('Channel policy sub-view open', () =>
      page.eval(`Boolean(document.querySelector('[data-testid="channel-policy-subview-ch-web"]'))`),
    );

    // Screenshot 3: Channel policy sub-view (← #bubai-web)
    await snap('03-channel-subview.png');

    // Navigate back to summary -> open Smart decisions sub-view
    await page.eval(
      `document.querySelector('aside[aria-label="Agent details"] button[aria-label="Back"]')?.click()`,
    );
    await until('Back to Channels tab', () =>
      page.eval(`Boolean(document.querySelector('[data-testid="smart-decisions-nav"]'))`),
    );
    await page.eval(
      `document.querySelector('[data-testid="smart-decisions-nav"]')?.click()`,
    );
    await until('Smart decisions sub-view open', () =>
      page.eval(
        `Boolean(document.querySelector('[data-testid="smart-decisions-subview"]')) && document.querySelector('[data-testid="smart-decisions-subview"]')?.textContent?.includes('检测到前端组件状态同步报错')`,
      ),
    );

    // Screenshot 4: Smart decisions sub-view (← Smart decisions)
    await snap('04-smart-decisions.png');

    // Navigate back to summary -> switch to Activity tab
    await page.eval(
      `document.querySelector('aside[aria-label="Agent details"] button[aria-label="Back"]')?.click()`,
    );
    await until('Back to summary', () =>
      page.eval(`Boolean(document.querySelector('aside[aria-label="Agent details"] [role="tab"]'))`),
    );
    await page.eval(`(() => {
      const tab = [...document.querySelectorAll('aside[aria-label="Agent details"] [role="tab"]')].find(el => el.textContent?.includes('Activity'));
      tab?.click();
    })()`);
    await until('Activity tab loaded', () =>
      page.eval(
        `document.querySelector('aside[aria-label="Agent details"]')?.textContent?.includes('Confirm database migration') && document.querySelector('aside[aria-label="Agent details"]')?.textContent?.includes('已完成 Agent 详情页 4-Tab 重构')`,
      ),
    );

    // Screenshot 5: Activity tab
    await new Promise((r) => setTimeout(r, 220));
    await snap('05-activity.png');

    assert.equal(
      page.consoleErrors.length,
      0,
      `Unexpected console errors: ${page.consoleErrors.join('; ')}`,
    );
  }, 30000);
});
