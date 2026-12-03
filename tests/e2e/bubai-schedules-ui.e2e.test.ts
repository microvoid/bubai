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
    browser = await openBrowser(`http://127.0.0.1:${proxy.port}`);
    await browser.page.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await browser.page.send('Page.navigate', { url: browser.url });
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

    // 2. Click 新建 -> ScheduleEditorDialog opens
    await page.eval(`(() => {
      const btn = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === '新建');
      btn?.click();
    })()`);
    await until('ScheduleEditorDialog open', () =>
      page.eval(`document.body.textContent?.includes('新建定时任务')`),
    );

    // Fill title and prompt (default frequency: daily 09:00) via real CDP typing
    await page.eval(`document.querySelector('input[placeholder*="每日项目进度播报"]')?.focus()`);
    await page.send('Input.insertText', { text: '每日早报汇总' });
    await page.eval(`document.querySelector('textarea[placeholder*="总结最近项目进展"]')?.focus()`);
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

    await page.eval(`(() => {
      const selects = [...document.querySelectorAll('form select')];
      const freqSelect = selects.find(s => [...s.options].some(o => o.value === 'custom_cron'));
      if (freqSelect) {
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
        setter?.call(freqSelect, 'custom_cron');
        freqSelect.dispatchEvent(new Event('change', { bubbles: true }));
      }
    })()`);

    await until('CronExpressionInput visible (5-box + preview)', () =>
      page.eval(`Boolean(document.querySelector('input[aria-label="Cron 分钟"]')) && document.body.textContent?.includes('未来 3 次触发')`),
    );
    await page.eval(`(() => {
      const values = ['30', '10', '*', '*', '1-5'];
      const labels = ['Cron 分钟', 'Cron 小时', 'Cron 日期', 'Cron 月份', 'Cron 星期'];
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
      const btn = [...document.querySelectorAll('button[type="submit"]')].find(b => b.textContent?.includes('保存修改'));
      btn?.click();
    })()`);
    await until('Updated cron expression rendered with timezone', () =>
      page.eval(`document.body.textContent?.includes('Cron 30 10 * * 1-5')`),
    );

    // 4. Trigger 立即运行 -> open 运行记录 -> verify completed run
    await openCardMenuAndClick('立即运行');
    await until('Run count incremented to 1', () =>
      page.eval(`document.body.textContent?.includes('已执行 1 次')`),
    );

    await openCardMenuAndClick('运行记录');
    await until('ScheduleRunsList displays completed run', () =>
      page.eval(`document.body.textContent?.includes('收起记录') && document.body.textContent?.includes('成功')`),
    );
    await saveScreenshot(page, '03-schedule-runs-list.png');

    // 5. Pause and resume via Switch
    await page.eval(`document.querySelector('[role="switch"][aria-label="暂停定时任务"]')?.click()`);
    await until('Status changed to 已暂停', () =>
      page.eval(`document.body.textContent?.includes('已暂停')`),
    );
    await page.eval(`document.querySelector('[role="switch"][aria-label="恢复定时任务"]')?.click()`);
    await until('Status restored to 运行中', () =>
      page.eval(`document.body.textContent?.includes('运行中')`),
    );

    // 6. Switch to Agents dock -> open Claude Architect -> switch to Schedules tab
    await page.eval(`document.querySelector('button[data-app="agents"]')?.click()`);
    await until('Agent card visible', () =>
      page.eval(`Boolean(document.querySelector('[role="option"][data-agent="agent-claude"]'))`),
    );
    await page.eval(`document.querySelector('[role="option"][data-agent="agent-claude"]')?.click()`);
    await until('Schedules tab visible and clicked', () =>
      page.eval(`(() => {
        const tab = [...document.querySelectorAll('aside[aria-label="Agent details"] [role="tab"]')].find(el => el.textContent?.trim() === 'Schedules');
        if (tab) { tab.click(); return true; }
        return false;
      })()`),
    );
    await until('AgentSchedulesTab shows created schedule', () =>
      page.eval(
        `document.querySelector('aside[aria-label="Agent details"]')?.textContent?.includes('每日早报汇总')`,
      ),
    );
    await saveScreenshot(page, '04-agent-schedules-tab.png');

    // 7. Delete schedule via AlertDialog
    await openCardMenuAndClick('删除', 'aside[aria-label="Agent details"]');
    await until('Delete AlertDialog visible', () =>
      page.eval(`document.body.textContent?.includes('删除定时任务？')`),
    );
    await page.eval(`(() => {
      const btn = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === '确认删除');
      btn?.click();
    })()`);
    await until('Schedule deleted and empty state shown', () =>
      page.eval(
        `document.querySelector('aside[aria-label="Agent details"]')?.textContent?.includes('还没有定时任务')`,
      ),
    );

    assert.equal(schedulesState.length, 0, 'Expected schedule to be deleted from server state');
    assert.equal(
      page.consoleErrors.length,
      0,
      `Unexpected console errors: ${page.consoleErrors.join('; ')}`,
    );
  }, 30_000);
});
