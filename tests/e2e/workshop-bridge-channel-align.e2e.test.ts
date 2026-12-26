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

// Valid 1x1 PNG pixel for attachment lightbox verification
const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

describe('Workshop IM Bridge Channel Alignment, Sidebar Loading & Unified Title Serialization E2E', () => {
  const installation = {
    id: 'inst-feishu-align',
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
      appId: 'cli_test_align_app',
      allowNewChatsByDefault: true,
      groupTrigger: 'mention',
      replyMode: 'interactive_card',
      replyTarget: 'thread',
      contextHistoryLimit: 15,
      threadIsolation: 'auto',
      reactionsEnabled: true,
    } as Record<string, unknown>,
    botId: 'agent-novel-leader',
    endpointUrl: null as string | null,
    transportMode: 'feishu_ws',
    status: 'active',
    consecutiveFailures: 0,
    lastError: null as string | null,
    lastTestedAt: '2026-12-22T08:00:00.000Z',
    runtimeConnection: {
      mode: 'long_connection' as const,
      state: 'connected' as const,
      connectedAt: '2026-12-22T06:00:00.000Z',
      lastEventAt: '2026-12-22T08:10:00.000Z',
      lastError: null,
      reconnectCount: 0,
    },
    createdAt: '2026-12-14T06:00:00.000Z',
    updatedAt: '2026-12-22T08:00:00.000Z',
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

  const now = Date.now();
  const forwardedXml = [
    '<forwarded_context>',
    '<forwarded_messages>',
    '  <participants>',
    '    <p id="A" open_id="ou_liu" type="user" name="刘汪洋" />',
    '    <p id="B" open_id="ou_xu" type="user" name="许星" />',
    '  </participants>',
    '  <msg from="A">看看这个，为什么空画布有技能推荐，切到剧本就没了</msg>',
    '  <msg from="B">读到空画布事实后命中 CONVERSATION_SKILL_RECOMMENDATIONS.scriptStart</msg>',
    '</forwarded_messages>',
    '</forwarded_context>',
    '',
    '<user_request>',
    '帮我核对一下 **空画布** 和剧本页的技能推荐逻辑',
    '</user_request>',
  ].join('\n');

  const bindings = [
    {
      id: 'bind-dm-forwarded',
      installationId: installation.id,
      organizationId: 'org-1',
      platform: 'feishu',
      externalChatId: 'oc_569b91dccd3a4b4bfa0601234',
      externalChatName: null,
      chatType: 'dm',
      externalThreadId: null,
      bubChannelId: 'ch-bridge-dm',
      botId: null,
      effectiveBotId: 'agent-novel-leader',
      effectiveBotName: '[LOCAL_XX] Novel Leader',
      effectiveBotStatus: 'online',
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
      lastActivityAt: '2026-12-22T08:10:00.000Z',
      messageCount: 3,
      activeTurnCount: 1,
      lastMessagePreview: '<forwarded_context> <forwarded_messa',
      participantNames: [],
      fallbackTopic: forwardedXml,
      isIsolated: true,
      createdAt: '2026-12-22T08:00:00.000Z',
      updatedAt: '2026-12-22T08:10:00.000Z',
    },
    {
      id: 'bind-group-aligned',
      installationId: installation.id,
      organizationId: 'org-1',
      platform: 'feishu',
      externalChatId: 'oc_group_skills',
      externalChatName: '许星, 王智勇, 刘汪洋',
      chatType: 'group',
      externalThreadId: null,
      bubChannelId: 'ch-bridge-group',
      botId: null,
      effectiveBotId: 'agent-novel-leader',
      effectiveBotName: '[LOCAL_XX] Novel Leader',
      effectiveBotStatus: 'online',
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
      lastActivityAt: '2026-12-22T08:02:00.000Z',
      messageCount: 6,
      activeTurnCount: 0,
      lastMessagePreview: '**结论**：已对照 `origin/master` 命中 CONVERSATION_SKILL_RECOMMENDATIONS.scriptStart',
      participantNames: ['刘汪洋', '许星'],
      fallbackTopic: '看看这个，为什么空画布有技能推荐',
      isIsolated: true,
      createdAt: '2026-12-20T06:00:00.000Z',
      updatedAt: '2026-12-22T08:02:00.000Z',
    },
    {
      id: 'bind-dm-peer',
      installationId: installation.id,
      organizationId: 'org-1',
      platform: 'feishu',
      externalChatId: 'oc_dm_peer_abc12345',
      externalChatName: null,
      chatType: 'dm',
      externalThreadId: null,
      bubChannelId: 'ch-bridge-peer',
      botId: null,
      effectiveBotId: 'agent-novel-leader',
      effectiveBotName: '[LOCAL_XX] Novel Leader',
      effectiveBotStatus: 'online',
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
      lastActivityAt: '2026-12-21T10:00:00.000Z',
      messageCount: 1,
      activeTurnCount: 0,
      lastMessagePreview: '收到，稍后我看一下',
      participantNames: ['许星'],
      fallbackTopic: '收到，稍后我看一下',
      isIsolated: true,
      createdAt: '2026-12-21T09:00:00.000Z',
      updatedAt: '2026-12-21T10:00:00.000Z',
    },
    {
      id: 'bind-unnamed-empty',
      installationId: installation.id,
      organizationId: 'org-1',
      platform: 'feishu',
      externalChatId: 'oc_9988776655443322',
      externalChatName: 'oc_9988776655443322',
      chatType: 'group',
      externalThreadId: null,
      bubChannelId: 'ch-bridge-empty',
      botId: null,
      effectiveBotId: 'agent-novel-leader',
      effectiveBotName: '[LOCAL_XX] Novel Leader',
      effectiveBotStatus: 'online',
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
      lastActivityAt: null,
      messageCount: 0,
      activeTurnCount: 0,
      lastMessagePreview: null,
      participantNames: [],
      fallbackTopic: null,
      isIsolated: true,
      createdAt: '2026-12-19T06:00:00.000Z',
      updatedAt: '2026-12-19T06:00:00.000Z',
    },
  ];

  const dmMessages = [
    {
      id: 'msg-dm-1',
      channelId: 'ch-bridge-dm',
      senderId: 'u-owner',
      senderRole: 'human',
      content: forwardedXml,
      attachments: [
        {
          id: 'att-img-1',
          name: 'canvas-screenshot.png',
          mimeType: 'image/png',
          size: 4096,
          url: '/api/uploads/sample.png',
          width: 800,
          height: 500,
        },
      ],
      adapterMeta: { bridge: { senderExternalId: 'ou_xu', senderName: '许星' } },
      replyCount: 0,
      threadReplyCount: 0,
      reactions: [{ emoji: '👀', userIds: ['agent-novel-leader'] }],
      createdAt: now - 60_000,
    },
    {
      id: 'msg-dm-2',
      channelId: 'ch-bridge-dm',
      senderId: 'agent-novel-leader',
      senderRole: 'agent',
      content: '',
      card: {
        title: '[LOCAL_XX] Novel Leader',
        status: 'running',
        phase: 'thinking',
        startedAt: now - 15_000,
        progress: {
          activeLabel: 'Reading ProjectScriptV4Page.tsx',
          toolCount: 3,
          steps: [],
          updatedAt: now - 2_000,
        },
      },
      replyCount: 0,
      threadReplyCount: 0,
      reactions: [],
      createdAt: now - 15_000,
    },
  ];

  const groupOlderMessages = [
    {
      id: 'msg-grp-0',
      channelId: 'ch-bridge-group',
      senderId: 'u-owner',
      senderRole: 'human',
      content: '[王智勇] 历史最早的一条需求记录',
      adapterMeta: { bridge: { senderExternalId: 'ou_wang', senderName: '王智勇' } },
      replyCount: 0,
      threadReplyCount: 0,
      reactions: [],
      createdAt: now - 86_400_000,
    },
  ];

  const groupMessages = [
    {
      id: 'msg-grp-1',
      channelId: 'ch-bridge-group',
      senderId: 'u-owner',
      senderRole: 'human',
      content: '[刘汪洋] 请看下面问题',
      adapterMeta: { bridge: { senderExternalId: 'ou_liu', senderName: '刘汪洋' } },
      replyCount: 0,
      threadReplyCount: 0,
      reactions: [],
      createdAt: now - 600_000,
    },
    {
      id: 'msg-grp-2',
      channelId: 'ch-bridge-group',
      senderId: 'u-owner',
      senderRole: 'human',
      content: '看看这个，为什么空画布有技能推荐，切到剧本就没了',
      adapterMeta: { bridge: { senderExternalId: 'ou_ext_1' } },
      replyCount: 3,
      threadReplyCount: 3,
      replyPreviews: [
        {
          id: 'msg-grp-r1',
          channelId: 'ch-bridge-group',
          threadId: 'msg-grp-2',
          senderId: 'u-owner',
          senderRole: 'human',
          content: '[许星] 读到空画布事实后命中 `CONVERSATION_SKILL_RECOMMENDATIONS.scriptStart`',
          createdAt: now - 400_000,
        },
        {
          id: 'msg-grp-r2',
          channelId: 'ch-bridge-group',
          threadId: 'msg-grp-2',
          senderId: 'agent-novel-leader',
          senderRole: 'agent',
          content: '**结论**：空画布和空资产页目前确实命中 `scriptStart`',
          card: { title: '[LOCAL_XX] Novel Leader', status: 'completed' },
          createdAt: now - 300_000,
        },
      ],
      reactions: [{ emoji: '✅', userIds: ['u-owner'] }],
      createdAt: now - 540_000,
    },
  ];

  const groupThreadReplies = [
    {
      id: 'msg-grp-r1',
      channelId: 'ch-bridge-group',
      threadId: 'msg-grp-2',
      senderId: 'u-owner',
      senderRole: 'human',
      content: '[许星] 看看这个，为什么空画布有技能推荐，切到剧本就没了',
      adapterMeta: { bridge: { senderExternalId: 'ou_xu', senderName: '许星' } },
      reactions: [],
      createdAt: now - 420_000,
    },
    {
      id: 'msg-grp-r2',
      channelId: 'ch-bridge-group',
      threadId: 'msg-grp-2',
      senderId: 'u-owner',
      senderRole: 'human',
      content: '读到空画布事实后命中 CONVERSATION_SKILL_RECOMMENDATIONS.scriptStart（拉片反解剧本、小说改编）；这里不对吧？',
      adapterMeta: { bridge: { senderExternalId: 'ou_ext_2' } },
      reactions: [{ emoji: '✅', userIds: ['u-owner'] }],
      createdAt: now - 360_000,
    },
    {
      id: 'msg-grp-r3',
      channelId: 'ch-bridge-group',
      threadId: 'msg-grp-2',
      senderId: 'agent-novel-leader',
      senderRole: 'agent',
      content:
        '结论：刚对照 `origin/master` 与二期 PRD 复核了一遍——空画布和空资产页目前确实都会命中 `scriptStart`。\n\n- 方案 A：去掉空画布/空资产的 `scriptStart`\n- 方案 B：补齐空剧本页数据源\n\nPR：https://github.com/microvoid/bubai/pull/3981',
      card: {
        title: '[LOCAL_XX] Novel Leader',
        status: 'completed',
        startedAt: now - 340_000,
        completedAt: now - 280_000,
        progress: {
          toolCount: 4,
          steps: [
            { id: 's1', label: 'Read conversation-skill-recommendations.ts', status: 'done' },
          ],
          updatedAt: now - 280_000,
        },
      },
      reactions: [],
      createdAt: now - 280_000,
    },
  ];

  const api = channelApi(false, async (req, headers) => {
    const url = new URL(req.url);
    const { pathname, searchParams } = url;
    const corsHeaders = {
      ...headers,
      'Access-Control-Allow-Methods': 'OPTIONS,GET,POST,PATCH,DELETE',
    };
    const json = (body: unknown, status = 200) =>
      Response.json(body, { headers: corsHeaders, status });

    if (pathname === '/api/uploads/sample.png') {
      return new Response(Buffer.from(SAMPLE_PNG_BASE64, 'base64'), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'image/png' },
      });
    }

    if (pathname === '/api/bootstrap') {
      return json({
        channels: [
          {
            id: 'ch-general',
            name: 'general',
            kind: 'channel',
            topic: 'Workspace channel',
            unreadCount: 0,
            lastReadAt: now,
            createdAt: 1,
          },
        ],
        participants: [
          { id: 'u-owner', name: 'whistleryz', role: 'human', status: 'online' },
          {
            id: 'agent-novel-leader',
            name: '[LOCAL_XX] Novel Leader',
            role: 'agent',
            status: 'online',
            cliId: 'antigravity',
          },
        ],
        sessions: [],
        asks: [],
        activeWorkingTurns: [],
        botmuxStatus: { connected: true, authenticated: true },
        sidebarGroups: [],
        auth: { required: false, authenticated: true, userId: 'u-owner', organizationId: 'org-1' },
      });
    }

    if (pathname === '/api/workshop/catalog') {
      return json({ plugins: BUILTIN_WORKSHOP_PLUGINS });
    }
    if (pathname === '/api/workshop/installations') {
      return json({ installations: [installation] });
    }
    if (pathname === `/api/workshop/installations/${installation.id}/bindings`) {
      return json({ bindings });
    }
    if (pathname === `/api/workshop/installations/${installation.id}/bindings/bind-dm-forwarded/messages`) {
      return json({ channelId: 'ch-bridge-dm', messages: dmMessages, hasMore: false });
    }
    if (pathname === `/api/workshop/installations/${installation.id}/bindings/bind-group-aligned/messages`) {
      const threadId = searchParams.get('threadId');
      const before = searchParams.get('before');
      if (threadId === 'msg-grp-2') {
        return json({
          channelId: 'ch-bridge-group',
          threadId,
          messages: groupThreadReplies,
          hasMore: false,
        });
      }
      if (before === 'msg-grp-1') {
        return json({
          channelId: 'ch-bridge-group',
          messages: groupOlderMessages,
          hasMore: false,
        });
      }
      return json({
        channelId: 'ch-bridge-group',
        messages: groupMessages,
        hasMore: true,
      });
    }
    if (pathname.endsWith('/messages')) {
      return json({ channelId: 'ch-bridge-other', messages: [], hasMore: false });
    }
    if (pathname === `/api/workshop/installations/${installation.id}/deliveries`) {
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
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.arrayBuffer(),
      });
    },
  });

  let browser!: Awaited<ReturnType<typeof openBrowser>>;

  beforeAll(async () => {
    browser = await openBrowser(`http://127.0.0.1:${proxy.port}`);
    await setViewport(browser.page, 1440, 900);
    await browser.page.send('Page.navigate', { url: `${browser.url}app` });
    await until(
      'app shell ready',
      async () =>
        browser.page.eval<boolean>(`Boolean(document.querySelector('button[data-app="messages"]'))`),
      15_000,
    );
    await browser.page.eval(`(() => {
      window.localStorage.setItem('bubai:workshop', '1');
      window.localStorage.setItem('bubai-locale.v1', 'zh-CN');
    })()`);
    await browser.page.send('Page.navigate', {
      url: `${browser.url}workshop?installation=${installation.id}&plugin=bub.feishu-bridge`,
    });
    await until(
      'bridge chat items ready',
      async () =>
        browser.page.eval<boolean>(
          `document.querySelectorAll('[data-testid="bridge-chat-item"]').length === 4`,
        ),
      15_000,
    );
  }, 40_000);

  afterAll(async () => {
    await browser?.close();
    proxy.stop(true);
    api.close();
  });

  async function saveShot(filename: string) {
    const dir = process.env.BRIDGE_ALIGN_SCREENSHOT_DIR;
    if (!dir) return;
    mkdirSync(dir, { recursive: true });
    const shot = (await browser.page.send('Page.captureScreenshot', {
      format: 'png',
    })) as { data: string };
    writeFileSync(join(dir, filename), Buffer.from(shot.data, 'base64'));
  }

  it('aligns Bridge messages/threads with Channel page, shows sidebar loading indicator, serializes forwarded titles/previews cleanly, and passes Light/Dark WCAG 2.1 AA', async () => {
    const { page } = browser;
    await setColorMode(page, 'light');
    await setViewport(page, 1440, 900);
    await new Promise((r) => setTimeout(r, 250));

    // 1. Verify left sidebar unified serialized titles, previews, and loading spinner
    const sidebarState = await page.eval<
      Array<{ title: string; preview: string; working: boolean }>
    >(`(() => {
      return Array.from(document.querySelectorAll('[data-testid="bridge-chat-item"]')).map((row) => ({
        title: (row.querySelector('[class*="chatRowName"]')?.textContent || '').trim(),
        preview: (row.querySelector('[class*="chatRowPreview"], [class*="chatRowEmpty"]')?.textContent || '').trim(),
        working: Boolean(row.querySelector('[data-testid="bridge-chat-working"]')),
      }));
    })()`);

    assert.equal(sidebarState.length, 4);
    // Row 0: unnamed DM with forwarded message & activeTurnCount=1
    assert.ok(
      sidebarState[0]!.title.startsWith('私聊 ·') && !sidebarState[0]!.title.includes('oc_569b'),
      `Row 0 title must serialize cleanly without raw oc_ ID, got: ${sidebarState[0]!.title}`,
    );
    assert.ok(
      !sidebarState[0]!.preview.includes('<forwarded_context>') &&
        !sidebarState[0]!.preview.includes('<forwarded_messa'),
      `Row 0 preview must not leak forwarded XML, got: ${sidebarState[0]!.preview}`,
    );
    assert.equal(sidebarState[0]!.working, true, 'Running chat row must show left sidebar spinner');

    // Row 1: group chat strips markdown while preserving SNAKE_CASE identifier
    assert.equal(sidebarState[1]!.title, '许星, 王智勇, 刘汪洋');
    assert.ok(
      !sidebarState[1]!.preview.includes('**') &&
        !sidebarState[1]!.preview.includes('`') &&
        sidebarState[1]!.preview.includes('CONVERSATION_SKILL_RECOMMENDATIONS.scriptStart'),
      `Row 1 preview must strip markdown & keep identifier, got: ${sidebarState[1]!.preview}`,
    );
    assert.equal(sidebarState[1]!.working, false, 'Idle chat row must not show spinner');

    // Row 2: unnamed DM with resolved participant name
    assert.equal(sidebarState[2]!.title, '私聊 · 许星');

    // Row 3: unnamed empty group with raw oc_ ID stored in externalChatName
    assert.equal(sidebarState[3]!.title, '群聊 · 998877');

    // 2. Verify forwarded XML message renders as structured [data-forwarded-block="true"] with ZERO raw XML tags
    const dmStreamState = await page.eval<{
      hasForwardedBlock: boolean;
      feedText: string;
      hasRunningCard: boolean;
      hasReactions: boolean;
      hasImage: boolean;
    }>(`(() => {
      const feed = document.querySelector('[data-testid="bridge-chat-messages"]');
      return {
        hasForwardedBlock: Boolean(feed?.querySelector('[data-forwarded-block="true"]')),
        feedText: feed?.textContent || '',
        hasRunningCard: Boolean(feed?.querySelector('[data-progress-card="true"]')),
        hasReactions: Boolean(feed?.querySelector('[data-message-reactions]')),
        hasImage: Boolean(feed?.querySelector('[data-message-attachments] img')),
      };
    })()`);

    assert.equal(dmStreamState.hasForwardedBlock, true, 'Forwarded message must render structured ForwardedMessagesBlock');
    assert.ok(!dmStreamState.feedText.includes('<forwarded_context>'), 'Feed must never leak <forwarded_context>');
    assert.ok(!dmStreamState.feedText.includes('<participants>'), 'Feed must never leak <participants>');
    assert.ok(!dmStreamState.feedText.includes('open_id='), 'Feed must never leak open_id XML attributes');
    assert.ok(dmStreamState.feedText.includes('帮我核对一下 空画布 和剧本页的技能推荐逻辑'));
    assert.equal(dmStreamState.hasRunningCard, true, 'Running AgentProgressCard must render in Bridge feed');
    assert.equal(dmStreamState.hasReactions, true, 'Channel-aligned MessageReactions must render in Bridge feed');
    assert.equal(dmStreamState.hasImage, true, 'Channel-aligned image attachment must render in Bridge feed');

    await saveShot('01-bridge-dm-forwarded-running-light.png');

    // 3. Verify clicking image attachment opens BuzzMediaViewer lightbox and Escape closes ONLY the viewer
    await page.eval(`document.querySelector('[data-testid="bridge-chat-messages"] [data-message-attachments] button')?.click()`);
    await until(
      'BuzzMediaViewer opened',
      async () =>
        page.eval<boolean>(`Boolean(document.querySelector('[role="dialog"][aria-modal="true"]'))`),
      5_000,
    );
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
    await until(
      'BuzzMediaViewer closed while staying in Bridge Workspace',
      async () =>
        page.eval<boolean>(
          `!document.querySelector('[role="dialog"][aria-modal="true"]') && Boolean(document.querySelector('[data-bridge-workspace="true"]'))`,
        ),
      5_000,
    );

    // 4. Switch to Group chat, verify Channel-aligned thread previews, Load Older pagination, and right Thread Panel
    await page.eval(`document.querySelectorAll('[data-testid="bridge-chat-item"]')[1]?.click()`);
    await until(
      'group messages & thread summary ready',
      async () =>
        page.eval<boolean>(
          `Boolean(document.querySelector('[data-testid="bridge-chat-messages"] [data-thread-summary]'))`,
        ),
      5_000,
    );

    // Verify Load older messages button works via `before` cursor
    const hasLoadOlder = await page.eval<boolean>(
      `Boolean(document.querySelector('[data-testid="bridge-load-older-btn"]'))`,
    );
    assert.equal(hasLoadOlder, true, 'Load older messages button must appear when hasMore=true');
    await page.eval(`document.querySelector('[data-testid="bridge-load-older-btn"]')?.click()`);
    await until(
      'older message prepended',
      async () =>
        page.eval<boolean>(
          `(document.querySelector('[data-testid="bridge-chat-messages"]')?.textContent || '').includes('历史最早的一条需求记录')`,
        ),
      5_000,
    );

    // Click Channel-style thread summary button -> opens right-side Bridge Thread Panel
    await page.eval(`document.querySelector('[data-testid="bridge-chat-messages"] [data-thread-summary]')?.click()`);
    await until(
      'bridge thread panel opened with replies',
      async () =>
        page.eval<boolean>(
          `Boolean(document.querySelector('[data-testid="bridge-thread-panel"]')) &&
           (document.querySelector('[data-testid="bridge-thread-panel"]')?.textContent || '').includes('补齐空剧本页数据源')`,
        ),
      5_000,
    );

    // Verify Thread Panel uses Channel BuzzMessageRow (engine badge, deliverables bar, Channel reactions)
    const threadState = await page.eval<{
      replyRowCount: number;
      hasDeliverables: boolean;
      hasChannelReactions: boolean;
      policyOpen: boolean;
    }>(`(() => {
      const panel = document.querySelector('[data-testid="bridge-thread-panel"]');
      return {
        replyRowCount: panel ? panel.querySelectorAll('[data-message-id]').length : 0,
        hasDeliverables: Boolean(panel?.querySelector('[data-testid="message-deliverables-bar"]')),
        hasChannelReactions: Boolean(panel?.querySelector('[data-message-reactions]')),
        policyOpen: Boolean(document.querySelector('[data-testid="bridge-chat-policy-panel"]')),
      };
    })()`);
    assert.equal(threadState.replyRowCount, 4, 'Thread panel must render 1 root + 3 replies via BuzzMessageRow');
    assert.equal(threadState.hasDeliverables, true, 'Agent reply in thread panel must render MessageDeliverablesBar');
    assert.equal(threadState.hasChannelReactions, true, 'Thread panel must render Channel-aligned MessageReactions');
    assert.equal(threadState.policyOpen, false, 'Opening thread panel must keep policy inspector closed');

    // Wait for the 180ms fade-in animation on the Bridge Thread Panel to finish before capturing / running axe
    await until(
      'bridge thread panel fade-in settled',
      async () =>
        page.eval<boolean>(
          `(() => {
            const panel = document.querySelector('[data-testid="bridge-thread-panel"]');
            return Boolean(panel && parseFloat(getComputedStyle(panel).opacity) >= 0.99);
          })()`,
        ),
      5_000,
    );

    await saveShot('02-bridge-group-thread-light.png');

    // WCAG 2.1 AA audit in Light mode (with Thread panel open)
    const lightAxe = await runAxeAudit(page, { tags: WCAG_TAGS });
    assertNoSeriousAxeViolations(lightAxe, 'Bridge Workspace Channel-aligned Light 1440x900');

    // Dark mode visual proof + WCAG 2.1 AA audit
    await setColorMode(page, 'dark');
    await new Promise((r) => setTimeout(r, 250));
    await saveShot('03-bridge-group-thread-dark.png');
    const darkAxe = await runAxeAudit(page, { tags: WCAG_TAGS });
    assertNoSeriousAxeViolations(darkAxe, 'Bridge Workspace Channel-aligned Dark 1440x900');

    // Counterexample: Mutual exclusion — opening Policy Inspector closes Thread Panel; Escape closes Policy without leaving Workshop
    await page.eval(`document.querySelector('[data-testid="bridge-chat-policy-toggle"]')?.click()`);
    await until(
      'policy opened and thread closed',
      async () =>
        page.eval<boolean>(
          `Boolean(document.querySelector('[data-testid="bridge-chat-policy-panel"]')) && !document.querySelector('[data-testid="bridge-thread-panel"]')`,
        ),
      5_000,
    );
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
    await until(
      'policy closed via Escape while staying in Bridge Workspace',
      async () =>
        page.eval<boolean>(
          `!document.querySelector('[data-testid="bridge-chat-policy-panel"]') && Boolean(document.querySelector('[data-bridge-workspace="true"]'))`,
        ),
      5_000,
    );
  }, 60_000);
});
