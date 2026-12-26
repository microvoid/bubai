import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, it } from 'bun:test';
import type { AgentSchedule, AgentScheduleRun } from '../../packages/chat-client/src/types';
import { channelApi, openBrowser, until } from './channel-history-fixture';

const SCREENSHOT_DIR =
  process.env.SCHEDULE_E2E_SCREENSHOT_DIR ||
  path.resolve(import.meta.dir, 'artifacts/schedules-ui');

async function saveScreenshot(
  page: Awaited<ReturnType<typeof openBrowser>>['page'],
  filename: string,
): Promise<string> {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  // DOM assertions can pass while dialogs and tab indicators are still animating.
  // Capture the settled UI, including animations started by the next paint.
  await page.eval(`(async () => {
    await document.fonts.ready;
    const nextPaint = () => new Promise(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await nextPaint();
    await Promise.all(document.getAnimations()
      .filter(animation => animation.playState === 'running' &&
        Number.isFinite(animation.effect?.getComputedTiming().endTime))
      .map(animation => animation.finished.catch(() => {})));
    await nextPaint();
  })()`);
  const { data } = (await page.send('Page.captureScreenshot', { format: 'png' })) as { data: string };
  const outPath = path.join(SCREENSHOT_DIR, filename);
  fs.writeFileSync(outPath, Buffer.from(data, 'base64'));
  return outPath;
}

describe('Web Schedules UI E2E (ChannelSchedulesPanel + ScheduleEditorDialog + AgentSchedulesTab)', () => {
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
      avatarUrl: '',
      archived: false,
    },
  ];

  const channelsState = [
    {
      id: 'ch-web',
      name: 'bubai-web',
      kind: 'channel',
      topic: 'Web frontend schedules E2E',
      unreadCount: 0,
      lastReadAt: Date.now(),
      createdAt: 1,
    },
  ];

  let seq = 1;
  const schedulesState: AgentSchedule[] = [];
  const runsByScheduleId = new Map<string, AgentScheduleRun[]>();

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

    // Channel schedules: GET / POST
    const chSchedMatch = pathname.match(/^\/api\/channels\/([^/]+)\/schedules$/);
    if (chSchedMatch) {
      const channelId = decodeURIComponent(chSchedMatch[1]);
      if (req.method === 'GET') {
        return json({ schedules: schedulesState.filter((s) => s.channelId === channelId) });
      }
      if (req.method === 'POST') {
        const body = (await req.json()) as Record<string, unknown>;
        const now = new Date().toISOString();
        const nextRunAt = new Date(Date.now() + 3_600_000).toISOString();
        const created: AgentSchedule = {
          id: `sched-${seq++}`,
          botId: String(body.botId || 'agent-claude'),
          channelId,
          threadRootId: null,
          title: typeof body.title === 'string' ? body.title : null,
          prompt: String(body.prompt || ''),
          scheduleKind: (body.scheduleKind as AgentSchedule['scheduleKind']) || 'cron',
          intervalSec: typeof body.intervalSec === 'number' ? body.intervalSec : 3600,
          cronExpr: typeof body.cronExpr === 'string' ? body.cronExpr : null,
          timezone: typeof body.timezone === 'string' ? body.timezone : 'Asia/Shanghai',
          runAt: null,
          expiresAt: null,
          enabled: true,
          silent: Boolean(body.silent),
          maxRuns: typeof body.maxRuns === 'number' ? body.maxRuns : null,
          runCount: 0,
          consecutiveFailures: 0,
          lastError: null,
          lastRunAt: null,
          nextRunAt,
          createdByUserId: 'u-owner',
          createdAt: now,
          updatedAt: now,
        };
        schedulesState.unshift(created);
        runsByScheduleId.set(created.id, []);
        return json({ schedule: created }, 201);
      }
    }

    // Agent schedules: GET
    const agentSchedMatch = pathname.match(/^\/api\/agents\/([^/]+)\/schedules$/);
    if (agentSchedMatch && req.method === 'GET') {
      const agentId = decodeURIComponent(agentSchedMatch[1]);
      return json({ schedules: schedulesState.filter((s) => s.botId === agentId) });
    }

    // Schedule runs: GET
    const runsMatch = pathname.match(/^\/api\/schedules\/([^/]+)\/runs$/);
    if (runsMatch && req.method === 'GET') {
      const id = decodeURIComponent(runsMatch[1]);
      return json({ runs: runsByScheduleId.get(id) ?? [] });
    }

    // Schedule run now: POST
    const runNowMatch = pathname.match(/^\/api\/schedules\/([^/]+)\/run$/);
    if (runNowMatch && req.method === 'POST') {
      const id = decodeURIComponent(runNowMatch[1]);
      const target = schedulesState.find((s) => s.id === id);
      if (!target) return json({ error: 'Not found' }, 404);
      const now = new Date().toISOString();
      target.runCount += 1;
      target.lastRunAt = now;
      target.updatedAt = now;
      const run: AgentScheduleRun = {
        id: `run-${Date.now()}`,
        scheduleId: id,
        turnId: `turn-${Date.now()}`,
        messageId: `msg-${Date.now()}`,
        status: 'completed',
        error: null,
        startedAt: now,
        finishedAt: now,
      };
      runsByScheduleId.set(id, [run, ...(runsByScheduleId.get(id) ?? [])]);
      return json({ ok: true, run });
    }

    // Schedule PATCH / DELETE
    const schedMatch = pathname.match(/^\/api\/schedules\/([^/]+)$/);
    if (schedMatch) {
      const id = decodeURIComponent(schedMatch[1]);
      const idx = schedulesState.findIndex((s) => s.id === id);
      if (idx === -1) return json({ error: 'Not found' }, 404);
      if (req.method === 'PATCH') {
        const body = (await req.json()) as Record<string, unknown>;
        const cur = schedulesState[idx];
        const updated: AgentSchedule = {
          ...cur,
          title: body.title !== undefined ? (body.title as string | null) : cur.title,
          prompt: typeof body.prompt === 'string' ? body.prompt : cur.prompt,
          scheduleKind:
            (body.scheduleKind as AgentSchedule['scheduleKind']) ?? cur.scheduleKind,
          intervalSec: typeof body.intervalSec === 'number' ? body.intervalSec : cur.intervalSec,
          cronExpr: body.cronExpr !== undefined ? (body.cronExpr as string | null) : cur.cronExpr,
          timezone: typeof body.timezone === 'string' ? body.timezone : cur.timezone,
          enabled: typeof body.enabled === 'boolean' ? body.enabled : cur.enabled,
          silent: typeof body.silent === 'boolean' ? body.silent : cur.silent,
          maxRuns: body.maxRuns !== undefined ? (body.maxRuns as number | null) : cur.maxRuns,
          updatedAt: new Date().toISOString(),
        };
        schedulesState[idx] = updated;
        return json({ schedule: updated });
      }
      if (req.method === 'DELETE') {
        schedulesState.splice(idx, 1);
        runsByScheduleId.delete(id);
        return json({ deleted: true });
      }
    }

    // Agent detail
    const agentMatch = pathname.match(/^\/api\/agents\/([^/]+)$/);
    if (agentMatch) {
      const id = decodeURIComponent(agentMatch[1]);
      const agent = agentsState.find((a) => a.id === id);
      if (!agent) return json({ error: 'Not found' }, 404);
      return json({
        agent: {
          ...agent,
          updatedAt: Date.now(),
          channels: [
            {
              channelId: 'ch-web',
              name: 'bubai-web',
              topic: 'Web frontend schedules E2E',
              kind: 'channel',
              autoReply: true,
              sessionId: 'sess-claude-01',
            },
          ],
          sessions: [],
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
    browser = await openBrowser(`http://127.0.0.1:${proxy.port}`, { locale: 'zh-CN' });
    await browser.page.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await browser.page.send('Page.navigate', { url: browser.url + 'app' });
    try {
      await until('Channel menu button visible', () =>
        browser.page.eval(`(() => {
          if (document.querySelector('button[aria-label="Channel menu"]')) return true;
          const ch = [...document.querySelectorAll('button, a')].find(el => el.textContent?.includes('bubai-web'));
          if (ch) { ch.click(); return false; }
          return false;
        })()`),
        25_000,
      );
    } catch (err) {
      const diag = await browser.page.eval(`({
        hash: location.hash,
        text: document.body.innerText.slice(0, 600),
        buttons: [...document.querySelectorAll('button')].map(b => b.getAttribute('aria-label') || b.textContent?.trim()).slice(0, 20),
      })`);
      console.error('UI DIAG:', JSON.stringify(diag), 'CONSOLE ERRORS:', browser.page.consoleErrors);
      throw err;
    }
  }, 30_000);

  afterAll(async () => {
    try {
      await browser?.close();
    } finally {
      proxy.stop(true);
      api.close();
    }
  });

  it('creates, edits (custom cron), runs, inspects runs, pauses/resumes, views in AgentProfilePanel, and deletes via AlertDialog', async () => {
    const { page } = browser;

    // 1. Verify schedule entry is tucked into the "..." Channel menu (not a standalone header button)
    const standaloneBtn = await page.eval(`Boolean(document.querySelector('button[aria-label="频道定时任务"]'))`);
    assert.equal(standaloneBtn, false, 'Expected schedule button to be moved into Channel menu');

    await page.eval(`document.querySelector('button[aria-label="Channel menu"]')?.click()`);
    await until('Schedules menu item visible in Channel menu', () =>
      page.eval(`Boolean([...document.querySelectorAll('[role="menuitem"]')].find(el => el.textContent?.includes('定时任务')))`),
    );
    await page.eval(`(() => {
      const item = [...document.querySelectorAll('[role="menuitem"]')].find(el => el.textContent?.includes('定时任务'));
      item?.click();
    })()`);
    try {
      await until('ChannelSchedulesPanel open', () =>
        page.eval(`Boolean(document.querySelector('button[aria-label="关闭定时任务面板"]'))`),
      );
    } catch (err) {
      const diag = await page.eval(`({
        text: document.body.innerText.slice(0, 800),
        headers: [...document.querySelectorAll('h1,h2,h3')].map(h => h.textContent?.trim()),
      })`);
      console.error('PANEL DIAG:', JSON.stringify(diag), 'CONSOLE ERRORS:', page.consoleErrors);
      throw err;
    }

    // 2. Click 新建定时任务 -> ScheduleEditorDialog opens
    await page.eval(`(() => {
      const btn = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === '新建定时任务');
      btn?.click();
    })()`);
    await until('ScheduleEditorDialog open', () =>
      page.eval(`document.body.textContent?.includes('新建定时任务')`),
    );

    // Fill title and prompt (default frequency: daily 09:00) via real CDP typing
    await page.eval(`document.querySelector('input[placeholder*="每日项目播报"]')?.focus()`);
    await page.send('Input.insertText', { text: '每日早报汇总' });
    await page.eval(`document.querySelector('textarea[placeholder*="汇总近期项目进展"]')?.focus()`);
    await page.send('Input.insertText', { text: '每天 9 点总结项目进展与阻塞项' });

    await page.eval(`(() => {
      const btn = [...document.querySelectorAll('button[type="submit"]')].find(b => b.textContent?.includes('创建定时任务'));
      btn?.click();
    })()`);

    await until('Created schedule visible in ChannelSchedulesPanel', () =>
      page.eval(
        `document.body.textContent?.includes('每日早报汇总') && document.body.textContent?.includes('每天 09:00')`,
      ),
    );
    await saveScreenshot(page, '01-channel-schedules-drawer.png');

    const openCardMenuAndClick = async (label: string, scopeSelector = '') => {
      await page.eval(`document.querySelector('${scopeSelector ? `${scopeSelector} ` : ''}button[aria-label="定时任务操作"]')?.click()`);
      await until(`Schedule menu item "${label}" visible`, () =>
        page.eval(`Boolean([...document.querySelectorAll('[role="menuitem"]')].find(el => el.textContent?.trim() === ${JSON.stringify(label)}))`),
      );
      await page.eval(`(() => {
        const item = [...document.querySelectorAll('[role="menuitem"]')].find(el => el.textContent?.trim() === ${JSON.stringify(label)});
        item?.click();
      })()`);
    };

    // 3. Edit schedule -> switch to custom_cron ("30 10 * * 1-5")
    await openCardMenuAndClick('编辑');
    await until('Edit dialog open', () =>
      page.eval(`document.body.textContent?.includes('编辑定时任务')`),
    );

    await page.clickElement('[data-schedule-field="frequency"]');
    await until('Custom cron frequency option visible', () =>
      page.eval(`Boolean(document.querySelector('[data-option-value="custom_cron"]'))`),
    );
    await page.clickElement('[data-option-value="custom_cron"]');

    await until('CronExpressionInput visible (5-box + preview)', () =>
      page.eval(`Boolean(document.querySelector('input[aria-label="Cron 分"]')) && document.body.textContent?.includes('接下来 3 次执行')`),
    );
    await page.eval(`(() => {
      const values = ['30', '10', '*', '*', '1-5'];
      const labels = ['Cron 分', 'Cron 时', 'Cron 日', 'Cron 月', 'Cron 星期'];
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      labels.forEach((label, idx) => {
        const el = document.querySelector(\`input[aria-label="\${label}"]\`);
        if (el) {
          setter?.call(el, values[idx]);
          el.dispatchEvent(new Event('input', { bubbles: true }));
        }
      });
    })()`);
    await saveScreenshot(page, '02-schedule-editor-cron.png');

    await page.eval(`(() => {
      const btn = [...document.querySelectorAll('button[type="submit"]')].find(b => b.textContent?.includes('保存更改'));
      btn?.click();
    })()`);
    await until('Updated cron expression rendered with timezone', () =>
      page.eval(`document.body.textContent?.includes('Cron 30 10 * * 1-5')`),
    );

    // 4. Trigger 立即执行 -> auto-expands runs -> verify completed run
    await openCardMenuAndClick('立即执行');
    await until('Run count incremented to 1 and runs list expanded', () =>
      page.eval(`document.body.textContent?.includes('已执行 1 次') && document.body.textContent?.includes('收起记录') && document.body.textContent?.includes('成功')`),
    );
    await saveScreenshot(page, '03-schedule-runs-list.png');

    // 5. Pause and resume via Switch
    await page.eval(`document.querySelector('[role="switch"][aria-label="暂停定时任务"]')?.click()`);
    await until('Status changed to 已暂停', () =>
      page.eval(`document.body.textContent?.includes('已暂停')`),
    );
    await page.eval(`document.querySelector('[role="switch"][aria-label="恢复定时任务"]')?.click()`);
    await until('Status restored to active', () =>
      page.eval(`Boolean(document.querySelector('[role="switch"][aria-label="暂停定时任务"]')) && !document.body.textContent?.includes('已暂停')`),
    );

    // 6. Switch to Agents dock -> open Claude Architect -> switch to Schedules tab
    await page.eval(`document.querySelector('button[data-app="agents"]')?.click()`);
    await until('Agent card visible', () =>
      page.eval(`Boolean(document.querySelector('button[data-agent="agent-claude"]'))`),
    );
    await page.eval(`document.querySelector('button[data-agent="agent-claude"]')?.click()`);
    await until('Schedules tab visible and clicked', () =>
      page.eval(`(() => {
        const tab = document.querySelector('aside[data-agent-profile-panel] [role="tab"][data-tab-value="schedules"]');
        if (tab) { tab.click(); return true; }
        return false;
      })()`),
    );
    await until('AgentSchedulesTab shows created schedule', () =>
      page.eval(
        `document.querySelector('aside[data-agent-profile-panel]')?.textContent?.includes('每日早报汇总')`,
      ),
    );
    await saveScreenshot(page, '04-agent-schedules-tab.png');

    // 7. Delete schedule via AlertDialog
    await openCardMenuAndClick('删除', 'aside[data-agent-profile-panel]');
    await until('Delete AlertDialog visible', () =>
      page.eval(`document.body.textContent?.includes('删除定时任务？')`),
    );
    await page.eval(`(() => {
      const btn = [...document.querySelectorAll('[role="alertdialog"] button')].find(b => b.textContent?.trim() === '删除');
      btn?.click();
    })()`);
    await until('Schedule deleted and empty state shown', () =>
      page.eval(
        `document.querySelector('aside[data-agent-profile-panel]')?.textContent?.includes('暂无定时任务')`,
      ),
    );

    assert.equal(schedulesState.length, 0, 'Expected schedule to be deleted from server state');

    // 8. One-shot silent running schedule visibility (header trigger + top of Active list + live progress + Light/Dark visual capture)
    const nowIso = new Date().toISOString();
    const runningOnce: AgentSchedule = {
      id: 'sched-once-running',
      botId: 'agent-claude',
      channelId: 'ch-web',
      threadId: null,
      createdByUserId: 'u-owner',
      title: 'HUNT-3D-MAP-P1 浪浪山真3D地图生成',
      prompt: 'Launch 3D map generation silently',
      scheduleKind: 'once',
      intervalSec: 0,
      cronExpr: null,
      timezone: 'Asia/Shanghai',
      runAt: nowIso,
      expiresAt: null,
      silent: true,
      enabled: false,
      nextRunAt: null,
      lastRunAt: nowIso,
      lastRunStatus: 'running',
      lastTurnId: 'turn-once-running-1',
      runningProgress: {
        activeLabel: '调用 dreamina-canvas 生成 3D 地图资产',
        toolCount: 2,
        narrative: [
          {
            id: 'sub:dreamina-1',
            kind: 'phase',
            actor: 'bubai-dreamina-bot',
            text: '调用 dreamina-canvas 生成 3D 地图资产',
            status: 'running',
          },
        ],
        steps: [
          { id: 's1', kind: 'phase', label: '调用 dreamina-canvas 生成 3D 地图资产', status: 'running' },
        ],
      },
      consecutiveFailures: 0,
      runCount: 1,
      maxRuns: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    const armedInterval: AgentSchedule = {
      id: 'sched-interval-armed',
      botId: 'agent-claude',
      channelId: 'ch-web',
      threadId: null,
      createdByUserId: 'u-owner',
      title: '10 分钟巡检接力',
      prompt: 'Check pipeline lock',
      scheduleKind: 'interval',
      intervalSec: 600,
      cronExpr: null,
      timezone: 'Asia/Shanghai',
      runAt: null,
      expiresAt: null,
      silent: true,
      enabled: true,
      nextRunAt: new Date(Date.now() + 600_000).toISOString(),
      lastRunAt: null,
      lastRunStatus: null,
      lastTurnId: null,
      runningProgress: null,
      consecutiveFailures: 0,
      runCount: 0,
      maxRuns: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    schedulesState.push(armedInterval, runningOnce);
    runsByScheduleId.set(runningOnce.id, [
      {
        id: 'run-once-1',
        scheduleId: runningOnce.id,
        turnId: 'turn-once-running-1',
        messageId: null,
        status: 'running',
        error: null,
        startedAt: nowIso,
        finishedAt: null,
      },
    ]);

    // Switch back to Messages dock so the channel refreshes schedules
    await page.eval(`document.querySelector('button[data-app="messages"]')?.click()`);
    await until('Channel header shows running schedule trigger', () =>
      page.eval(`document.querySelector('[data-testid="channel-running-schedules-trigger"]')?.textContent?.includes('1 个定时任务执行中')`),
    );

    // Clicking the header trigger directly opens ChannelSchedulesPanel
    await page.eval(`document.querySelector('[data-testid="channel-running-schedules-trigger"]')?.click()`);
    await until('Running one-shot schedule pinned at top of Active list with live progress', () =>
      page.eval(`(() => {
        const rows = [...document.querySelectorAll('[data-testid="schedule-row"]')];
        if (rows.length < 2) return false;
        const first = rows[0];
        return first.getAttribute('data-schedule-id') === 'sched-once-running'
          && first.getAttribute('data-schedule-status') === 'running'
          && first.textContent?.includes('执行中')
          && !first.querySelector('[role="switch"]')
          && first.querySelector('[data-testid="schedule-live-progress"]')?.textContent?.includes('调用 dreamina-canvas 生成 3D 地图资产');
      })()`),
    );
    await saveScreenshot(page, '05-running-once-schedule-light.png');

    // Verify Dark mode parity visually
    await page.eval(`(() => {
      document.documentElement.classList.add('dark');
      document.documentElement.style.colorScheme = 'dark';
    })()`);
    await saveScreenshot(page, '06-running-once-schedule-dark.png');
    await page.eval(`(() => {
      document.documentElement.classList.remove('dark');
      document.documentElement.style.colorScheme = 'light';
    })()`);

    // Counterexample: once completed, header trigger disappears and schedule is no longer running
    runningOnce.lastRunStatus = 'completed';
    runningOnce.runningProgress = null;
    await page.eval(`document.querySelector('button[data-app="agents"]')?.click()`);
    await until('Agents page active before returning', () =>
      page.eval(`Boolean(document.querySelector('button[data-agent="agent-claude"]'))`),
    );
    await page.eval(`document.querySelector('button[data-app="messages"]')?.click()`);
    await until('Running trigger disappears after settlement', () =>
      page.eval(`!document.querySelector('[data-testid="channel-running-schedules-trigger"]')`),
    );
    schedulesState.length = 0;

    assert.equal(
      page.consoleErrors.length,
      0,
      `Unexpected console errors: ${page.consoleErrors.join('; ')}`,
    );
  }, 30_000);
});
