/**
 * Self-contained Impeccable HTML report renderer for the 7-Day Channel Replay &
 * BubAI vs PiBot (L1–L4 + P0–P2) Periodic Audit.
 *
 * Adheres strictly to `.impeccable.md` ("Crafted Studio Precision", Obsidian Neutral
 * Light/Dark parity) and `.agents/skills/impeccable/reference/{craft-floor,operate}.md`:
 * - Hairline architectural tables, zero nested card-in-card clutter
 * - Zero eyebrow/kicker headings, zero purple AI gradients, zero decorative emojis
 * - Crisp tabular-nums metrics, interactive filters, expandable thread drill-down
 */
import type { Audit7dReport } from './audit-7d-pibot-replay.js';

export function render7dPiBotAuditHtml(report: Audit7dReport): string {
  const safeJson = JSON.stringify(report).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
  const generatedLabel = report.generatedAt.replace('T', ' ').slice(0, 16) + ' UTC';
  const windowLabel = `${report.windowStartIso.slice(0, 10)} → ${report.windowEndIso.slice(0, 10)} (${report.windowDays}d)`;

  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="light">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>BubAI vs PiBot · 最近 ${report.windowDays} 天全频道回放与 L1–L4 纵向巡检报告</title>
<style>
  :root {
    --surface-canvas: #FAFAFB;
    --surface-panel: #FFFFFF;
    --surface-subtle: #F4F4F6;
    --surface-inset: #ECECEF;
    --border-standard: #E4E4E8;
    --border-strong: #D0D0D8;
    --text-standard: #18181B;
    --text-secondary: #52525B;
    --text-subtle: #666670;
    --accent-primary: #18181B;
    --accent-primary-ink: #FAFAFB;
    --accent-focus: #2563EB;

    --sem-danger-ink: #B91C1C;
    --sem-danger-bg: #FEF2F2;
    --sem-danger-border: #FECACA;
    --sem-warn-ink: #B45309;
    --sem-warn-bg: #FFFBEB;
    --sem-warn-border: #FDE68A;
    --sem-ok-ink: #047857;
    --sem-ok-bg: #ECFDF5;
    --sem-ok-border: #A7F3D0;
    --sem-info-ink: #1D4ED8;
    --sem-info-bg: #EFF6FF;
    --sem-info-border: #BFDBFE;

    --font-sans: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", system-ui, sans-serif;
    --font-mono: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Monaco, Consolas, monospace;
    --radius-sm: 6px;
    --radius-md: 10px;
    --radius-lg: 12px;
  }

  [data-theme="dark"] {
    --surface-canvas: #0C0C0E;
    --surface-panel: #141417;
    --surface-subtle: #1C1C20;
    --surface-inset: #242429;
    --border-standard: #282830;
    --border-strong: #3A3A46;
    --text-standard: #F4F4F5;
    --text-secondary: #B4B4BE;
    --text-subtle: #8E8E9A;
    --accent-primary: #F4F4F5;
    --accent-primary-ink: #0C0C0E;
    --accent-focus: #60A5FA;

    --sem-danger-ink: #FCA5A5;
    --sem-danger-bg: #2A1215;
    --sem-danger-border: #5C2228;
    --sem-warn-ink: #FCD34D;
    --sem-warn-bg: #2B1F0B;
    --sem-warn-border: #5C4315;
    --sem-ok-ink: #6EE7B7;
    --sem-ok-bg: #0E261E;
    --sem-ok-border: #1F5140;
    --sem-info-ink: #93C5FD;
    --sem-info-bg: #11203A;
    --sem-info-border: #1E3A6E;
  }

  *, *::before, *::after { box-sizing: border-box; }
  html {
    background: var(--surface-canvas);
    color: var(--text-standard);
    font-family: var(--font-sans);
    font-size: 14px;
    line-height: 1.55;
    -webkit-font-smoothing: antialiased;
  }
  body { margin: 0; min-height: 100vh; background: var(--surface-canvas); color: var(--text-standard); }
  ::selection { background: var(--accent-primary); color: var(--accent-primary-ink); }
  :focus-visible { outline: 2px solid var(--accent-focus); outline-offset: 2px; }
  .tabular { font-variant-numeric: tabular-nums; }
  .mono { font-family: var(--font-mono); font-size: 12px; }

  .topbar {
    position: sticky;
    top: 0;
    z-index: 30;
    background: var(--surface-panel);
    border-bottom: 1px solid var(--border-standard);
  }
  .topbar-inner {
    max-width: 1360px;
    margin: 0 auto;
    padding: 14px 24px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    flex-wrap: wrap;
  }
  .title-wrap h1 {
    margin: 0;
    font-size: 1.2rem;
    font-weight: 650;
    letter-spacing: -0.02em;
  }
  .title-sub {
    margin: 2px 0 0;
    color: var(--text-secondary);
    font-size: 12.5px;
  }
  .topbar-actions { display: flex; align-items: center; gap: 10px; }

  .btn {
    appearance: none;
    border: 1px solid var(--border-standard);
    background: var(--surface-panel);
    color: var(--text-standard);
    height: 32px;
    padding: 0 12px;
    border-radius: var(--radius-sm);
    font: inherit;
    font-size: 12.5px;
    font-weight: 500;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    transition: background-color 150ms ease, border-color 150ms ease;
  }
  .btn:hover { background: var(--surface-subtle); border-color: var(--border-strong); }
  .btn-active {
    background: var(--accent-primary);
    color: var(--accent-primary-ink);
    border-color: var(--accent-primary);
  }
  .btn-active:hover { background: var(--accent-primary); opacity: 0.92; }

  .container {
    max-width: 1360px;
    margin: 0 auto;
    padding: 24px 24px 56px;
  }

  /* Summary Metric Strip (hairline architectural grid, no nested cards) */
  .summary-strip {
    display: grid;
    grid-template-columns: repeat(6, minmax(0, 1fr));
    border: 1px solid var(--border-standard);
    border-radius: var(--radius-lg);
    background: var(--surface-panel);
    overflow: hidden;
  }
  @media (max-width: 1024px) { .summary-strip { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
  @media (max-width: 640px) { .summary-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
  .metric-cell {
    padding: 16px 18px;
    border-right: 1px solid var(--border-standard);
    border-bottom: 1px solid var(--border-standard);
  }
  .metric-cell:nth-child(6n) { border-right: none; }
  .metric-label { font-size: 12px; color: var(--text-secondary); margin-bottom: 6px; }
  .metric-value { font-size: 1.55rem; font-weight: 650; letter-spacing: -0.02em; line-height: 1.15; }
  .metric-note { margin-top: 5px; font-size: 11.5px; color: var(--text-subtle); }

  /* Tabs */
  .tabs-bar {
    margin-top: 24px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    border-bottom: 1px solid var(--border-standard);
    padding-bottom: 10px;
  }
  .tabs-group { display: flex; gap: 6px; flex-wrap: wrap; }
  .filter-controls { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }

  .input, .select {
    height: 32px;
    padding: 0 10px;
    border: 1px solid var(--border-standard);
    border-radius: var(--radius-sm);
    background: var(--surface-panel);
    color: var(--text-standard);
    font: inherit;
    font-size: 12.5px;
  }
  .input { min-width: 220px; }

  .panel { margin-top: 20px; }
  [hidden] { display: none !important; }

  .section-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
    margin: 24px 0 10px;
  }
  .section-head h2 { margin: 0; font-size: 1rem; font-weight: 620; letter-spacing: -0.015em; }
  .section-meta { font-size: 12px; color: var(--text-subtle); }

  .table-wrap {
    border: 1px solid var(--border-standard);
    border-radius: var(--radius-lg);
    background: var(--surface-panel);
    overflow-x: auto;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    text-align: left;
    font-size: 13px;
  }
  th {
    background: var(--surface-subtle);
    color: var(--text-secondary);
    font-weight: 600;
    font-size: 12px;
    padding: 10px 14px;
    border-bottom: 1px solid var(--border-standard);
    white-space: nowrap;
  }
  td {
    padding: 12px 14px;
    border-bottom: 1px solid var(--border-standard);
    vertical-align: top;
  }
  tr:last-child td { border-bottom: none; }
  tbody tr:hover td { background: var(--surface-subtle); }

  .badge {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11.5px;
    font-weight: 550;
    border: 1px solid transparent;
    white-space: nowrap;
  }
  .badge-danger { color: var(--sem-danger-ink); background: var(--sem-danger-bg); border-color: var(--sem-danger-border); }
  .badge-warn { color: var(--sem-warn-ink); background: var(--sem-warn-bg); border-color: var(--sem-warn-border); }
  .badge-ok { color: var(--sem-ok-ink); background: var(--sem-ok-bg); border-color: var(--sem-ok-border); }
  .badge-info { color: var(--sem-info-ink); background: var(--sem-info-bg); border-color: var(--sem-info-border); }
  .badge-neutral { color: var(--text-secondary); background: var(--surface-subtle); border-color: var(--border-standard); }

  .evidence-code {
    display: block;
    margin-top: 6px;
    padding: 6px 8px;
    border-radius: var(--radius-sm);
    background: var(--surface-subtle);
    border: 1px solid var(--border-standard);
    color: var(--text-secondary);
    font-family: var(--font-mono);
    font-size: 11.5px;
    line-height: 1.45;
    word-break: break-word;
  }

  .channel-expand-btn {
    appearance: none;
    background: transparent;
    border: 1px solid var(--border-standard);
    border-radius: var(--radius-sm);
    color: var(--text-secondary);
    font-size: 11.5px;
    padding: 3px 8px;
    cursor: pointer;
  }
  .channel-expand-btn:hover { background: var(--surface-inset); color: var(--text-standard); }

  .drill-row td {
    background: var(--surface-subtle) !important;
    padding: 14px 18px;
  }
  .drill-list {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .drill-item {
    display: grid;
    grid-template-columns: 74px 1.4fr 1.2fr 1.2fr;
    gap: 12px;
    padding: 8px 10px;
    background: var(--surface-panel);
    border: 1px solid var(--border-standard);
    border-radius: var(--radius-sm);
    font-size: 12px;
  }
  @media (max-width: 900px) { .drill-item { grid-template-columns: 1fr; } }

  .empty-state {
    padding: 28px;
    text-align: center;
    color: var(--text-secondary);
  }
  .footer-note {
    margin-top: 28px;
    padding-top: 14px;
    border-top: 1px solid var(--border-standard);
    color: var(--text-subtle);
    font-size: 12px;
    display: flex;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
  }
</style>
</head>
<body>
<header class="topbar">
  <div class="topbar-inner">
    <div class="title-wrap">
      <h1>BubAI vs PiBot · 最近 ${report.windowDays} 天全频道回放与 L1–L4 纵向巡检</h1>
      <p class="title-sub tabular">窗口 ${windowLabel} · 数据源 ${report.serverOrigin} (${report.dataSource === 'live_api' ? '实时 API 实采' : '离线代码探针'}) · 生成于 ${generatedLabel}</p>
    </div>
    <div class="topbar-actions">
      <button type="button" class="btn" id="themeToggle" aria-label="切换浅色或深色主题">深色模式</button>
    </div>
  </div>
</header>

<main class="container">
  <section class="summary-strip" aria-label="核心巡检指标">
    <div class="metric-cell">
      <div class="metric-label">7d 活跃频道 / 扫描总数</div>
      <div class="metric-value tabular" id="mChannels"></div>
      <div class="metric-note tabular" id="mMsgs"></div>
    </div>
    <div class="metric-cell">
      <div class="metric-label">7d Bot 回合 / 话题数</div>
      <div class="metric-value tabular" id="mTurns"></div>
      <div class="metric-note tabular" id="mCollisions"></div>
    </div>
    <div class="metric-cell">
      <div class="metric-label">L1–L4 实码探针状态</div>
      <div class="metric-value tabular" id="mProbes"></div>
      <div class="metric-note">含 L1 多模态 / L2 越界读 / L3 缓存 / L4 工具</div>
    </div>
    <div class="metric-cell">
      <div class="metric-label">L1 视觉缺口影响面</div>
      <div class="metric-value tabular" id="mImages"></div>
      <div class="metric-note">近 7 天频道内真实图片附件</div>
    </div>
    <div class="metric-cell">
      <div class="metric-label">L3 失忆与缓存击穿</div>
      <div class="metric-value tabular" id="mL3"></div>
      <div class="metric-note">PiHistory 30m 淘汰 / >256KB 头部剪枝</div>
    </div>
    <div class="metric-cell">
      <div class="metric-label">P0–P2 上下文覆盖增益</div>
      <div class="metric-value tabular" id="mP0P2"></div>
      <div class="metric-note">P2 话题结论回流 / 超 24KB 可检索域</div>
    </div>
  </section>

  <nav class="tabs-bar" aria-label="巡检视图切换">
    <div class="tabs-group" role="tablist">
      <button type="button" class="btn btn-active" role="tab" aria-selected="true" data-tab="probes">L1–L4 + P0–P2 实码探针</button>
      <button type="button" class="btn" role="tab" aria-selected="false" data-tab="channels">7 天全频道回放对比</button>
      <button type="button" class="btn" role="tab" aria-selected="false" data-tab="matrix">BubAI vs PiBot 能力对照</button>
    </div>
    <div class="filter-controls" id="probeFilters">
      <select class="select" id="layerFilter" aria-label="按层级筛选">
        <option value="all">全部层级 (L1–L4 + P0–P2)</option>
        <option value="L1">L1 · 模型协议层</option>
        <option value="L2">L2 · 运行时钩子层</option>
        <option value="L3">L3 · 会话持久化与压缩</option>
        <option value="L4">L4 · 基础工具层</option>
        <option value="P0-P2">P0–P2 · 频道共享上下文</option>
      </select>
      <select class="select" id="statusFilter" aria-label="按状态筛选">
        <option value="all">全部状态</option>
        <option value="gap_open">仅看未修复缺口</option>
        <option value="resolved">仅看已落地修复</option>
      </select>
    </div>
    <div class="filter-controls" id="channelFilters" hidden>
      <input type="search" class="input" id="channelSearch" placeholder="按频道名或 Bot 名过滤…" aria-label="按频道名或 Bot 名过滤" />
      <select class="select" id="channelSort" aria-label="频道排序方式">
        <option value="turns">按 Bot 回合数降序</option>
        <option value="l3">按 L3 空闲淘汰/缓存击穿降序</option>
        <option value="images">按 L1 图片附件数降序</option>
        <option value="p2">按 P2 话题数降序</option>
      </select>
    </div>
  </nav>

  <section class="panel" id="panel-probes">
    <div class="section-head">
      <h2>纵向实码探针矩阵（真实执行验证 + 近 7 天业务影响面）</h2>
      <span class="section-meta tabular" id="probeCountLabel"></span>
    </div>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th style="width:92px">编号 / 层级</th>
            <th style="width:120px">状态 / 级别</th>
            <th style="width:24%">检测项与代码锚点</th>
            <th style="width:30%">BubAI 实测表现与真实探针证据</th>
            <th style="width:24%">PiBot 参考实现</th>
            <th style="width:130px">近 7 天影响面</th>
          </tr>
        </thead>
        <tbody id="probesBody"></tbody>
      </table>
    </div>
  </section>

  <section class="panel" id="panel-channels" hidden>
    <div class="section-head">
      <h2>最近 ${report.windowDays} 天全频道真实数据回放（展开可看话题级对比）</h2>
      <span class="section-meta tabular" id="channelCountLabel"></span>
    </div>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>频道 / 共享上下文 (P0)</th>
            <th>7d 消息 / 话题 / Bot 回合</th>
            <th>L1 图片 / L2 慢回合</th>
            <th>L3 PiHistory 失忆与缓存击穿</th>
            <th>P0 超 24KB 窗口 / P2 回流摘要</th>
            <th>参与 Bot</th>
            <th style="width:82px">钻取</th>
          </tr>
        </thead>
        <tbody id="channelsBody"></tbody>
      </table>
    </div>
  </section>

  <section class="panel" id="panel-matrix" hidden>
    <div class="section-head">
      <h2>BubAI vs PiBot 综合工作结果与架构定位对照</h2>
      <span class="section-meta">客观区分「应向 Pi 补课」与「BubAI 已领先」边界</span>
    </div>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th style="width:20%">维度</th>
            <th style="width:28%">BubAI 当前实测状态</th>
            <th style="width:28%">PiBot 生态参考</th>
            <th style="width:90px">当前领先</th>
            <th style="width:24%">落地建议</th>
          </tr>
        </thead>
        <tbody id="matrixBody"></tbody>
      </table>
    </div>
  </section>

  <footer class="footer-note">
    <span>BubAI 定期巡检产出 · 由 packages/bub-agent/scripts/audit-7d-pibot-replay.ts 真实探测生成（零凭证嵌入）</span>
    <span class="mono">schema=v${report.schemaVersion} · generated=${report.generatedAt}</span>
  </footer>
</main>

<script id="audit-data" type="application/json">${safeJson}</script>
<script>
(function () {
  const report = JSON.parse(document.getElementById('audit-data').textContent);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // Theme toggle
  const htmlEl = document.documentElement;
  const themeBtn = document.getElementById('themeToggle');
  themeBtn.addEventListener('click', () => {
    const next = htmlEl.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    htmlEl.setAttribute('data-theme', next);
    themeBtn.textContent = next === 'dark' ? '浅色模式' : '深色模式';
  });

  // KPI strip
  const t = report.totals;
  document.getElementById('mChannels').textContent = t.activeChannels7d + ' / ' + t.channelsScanned;
  document.getElementById('mMsgs').textContent = t.totalMessages7d.toLocaleString() + ' 条消息 · ' + t.channelsWithCanvasOrPins + ' 频道有 Canvas/Pins';
  document.getElementById('mTurns').textContent = t.totalBotTurns7d.toLocaleString() + ' / ' + t.totalThreads7d;
  document.getElementById('mCollisions').textContent = '同 Bot 碰撞 ' + t.sameBotCollisions7d + ' · 跨 Bot 并发 ' + t.crossBotConcurrent7d;
  document.getElementById('mProbes').textContent = t.probesOpen + ' 待修 / ' + t.probesResolved + ' 已闭环';
  document.getElementById('mImages').textContent = t.totalImageAttachments7d + ' 张图';
  document.getElementById('mL3').textContent = t.piHistoryIdleEvictions30m + ' / ' + t.piHistoryCacheBustScopes;
  document.getElementById('mP0P2').textContent = t.p2SummarizedThreads + ' 话题 / ' + t.windowTruncatedScopes24Kb + ' 域';

  // Tab switching
  const tabs = document.querySelectorAll('[data-tab]');
  const panels = {
    probes: document.getElementById('panel-probes'),
    channels: document.getElementById('panel-channels'),
    matrix: document.getElementById('panel-matrix'),
  };
  const probeFilters = document.getElementById('probeFilters');
  const channelFilters = document.getElementById('channelFilters');

  tabs.forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.getAttribute('data-tab');
      tabs.forEach((b) => {
        const active = b === btn;
        b.classList.toggle('btn-active', active);
        b.setAttribute('aria-selected', String(active));
      });
      Object.entries(panels).forEach(([k, el]) => { el.hidden = k !== target; });
      probeFilters.hidden = target !== 'probes';
      channelFilters.hidden = target !== 'channels';
    });
  });

  // Render Probes
  const layerFilter = document.getElementById('layerFilter');
  const statusFilter = document.getElementById('statusFilter');
  const probesBody = document.getElementById('probesBody');
  const probeCountLabel = document.getElementById('probeCountLabel');

  const sevBadge = (sev) => {
    if (sev === 'critical') return '<span class="badge badge-danger">Critical</span>';
    if (sev === 'high') return '<span class="badge badge-warn">High</span>';
    if (sev === 'medium') return '<span class="badge badge-neutral">Medium</span>';
    return '<span class="badge badge-info">Info</span>';
  };
  const stBadge = (st) => {
    if (st === 'resolved') return '<span class="badge badge-ok">已闭环</span>';
    if (st === 'partial') return '<span class="badge badge-warn">部分完成</span>';
    return '<span class="badge badge-danger">待修复</span>';
  };

  function renderProbes() {
    const lf = layerFilter.value;
    const sf = statusFilter.value;
    const list = report.probes.filter((p) => (lf === 'all' || p.layer === lf) && (sf === 'all' || p.status === sf));
    probeCountLabel.textContent = '显示 ' + list.length + ' / ' + report.probes.length + ' 项';
    if (list.length === 0) {
      probesBody.innerHTML = '<tr><td colspan="6" class="empty-state">当前筛选条件下无匹配探针，可切换回“全部层级 / 全部状态”。</td></tr>';
      return;
    }
    probesBody.innerHTML = list.map((p) => \`
      <tr>
        <td><div class="mono" style="font-weight:600">\${esc(p.id)}</div><div style="font-size:11.5px;color:var(--text-subtle)">\${esc(p.layer)}</div></td>
        <td><div style="display:flex;flex-direction:column;gap:5px;align-items:flex-start">\${stBadge(p.status)}\${sevBadge(p.severity)}</div></td>
        <td><div style="font-weight:600">\${esc(p.title)}</div><div class="mono" style="margin-top:4px;color:var(--text-subtle)">\${esc(p.codeRef)}</div></td>
        <td><div>\${esc(p.bubaiObserved)}</div><code class="evidence-code">\${esc(p.liveProbeEvidence)}</code></td>
        <td style="color:var(--text-secondary)">\${esc(p.pibotReference)}</td>
        <td class="tabular"><div style="font-weight:650;font-size:15px">\${esc(p.impact7dCount)}</div><div style="font-size:11.5px;color:var(--text-subtle)">\${esc(p.impact7dLabel)}</div></td>
      </tr>
    \`).join('');
  }
  layerFilter.addEventListener('change', renderProbes);
  statusFilter.addEventListener('change', renderProbes);
  renderProbes();

  // Render Channels
  const channelSearch = document.getElementById('channelSearch');
  const channelSort = document.getElementById('channelSort');
  const channelsBody = document.getElementById('channelsBody');
  const channelCountLabel = document.getElementById('channelCountLabel');
  const expandedIds = new Set();

  function renderChannels() {
    const q = channelSearch.value.trim().toLowerCase();
    const sortBy = channelSort.value;
    let list = report.channels.filter((c) => {
      if (!q) return true;
      return c.name.toLowerCase().includes(q) || c.botNames.some((b) => b.toLowerCase().includes(q));
    });
    list = [...list].sort((a, b) => {
      if (sortBy === 'l3') return (b.piHistoryIdleEvictions30m + b.piHistoryCacheBustScopes * 5) - (a.piHistoryIdleEvictions30m + a.piHistoryCacheBustScopes * 5);
      if (sortBy === 'images') return b.imageAttachments7d - a.imageAttachments7d;
      if (sortBy === 'p2') return b.p2SummarizedThreads - a.p2SummarizedThreads;
      return b.botTurns7d - a.botTurns7d || b.messages7d - a.messages7d;
    });
    channelCountLabel.textContent = '活跃 ' + list.length + ' / 扫描 ' + report.totals.channelsScanned + ' 频道';
    if (list.length === 0) {
      channelsBody.innerHTML = '<tr><td colspan="7" class="empty-state">无匹配频道记录。</td></tr>';
      return;
    }
    channelsBody.innerHTML = list.map((c) => {
      const open = expandedIds.has(c.id);
      const sharedTags = [
        c.hasCanvas ? '<span class="badge badge-info">Canvas r' + c.canvasRevision + ' (' + c.canvasChars + 'c)</span>' : '',
        c.pinsCount > 0 ? '<span class="badge badge-ok">Pins ' + c.pinsCount + '</span>' : '',
      ].filter(Boolean).join(' ');
      const mainRow = \`
        <tr>
          <td>
            <div style="font-weight:600">#\${esc(c.name)}</div>
            <div style="margin-top:4px;display:flex;gap:5px;flex-wrap:wrap;align-items:center">
              <span class="mono" style="color:var(--text-subtle)">\${esc(c.kind)} · \${esc(c.replyMode)}</span>
              \${sharedTags}
            </div>
          </td>
          <td class="tabular">
            <div><strong>\${c.messages7d}</strong> 消息 · <strong>\${c.threads7d}</strong> 话题</div>
            <div style="font-size:12px;color:var(--text-subtle)">Bot \${c.botTurns7d} · 人类 \${c.humanMsgs7d}</div>
          </td>
          <td class="tabular">
            <div>图片 <strong>\${c.imageAttachments7d}</strong> / 附件 \${c.totalAttachments7d}</div>
            <div style="font-size:12px;color:var(--text-subtle)">>=30s 慢回合 \${c.slowTurns30s7d}</div>
          </td>
          <td class="tabular">
            <div>>30m 淘汰 <strong>\${c.piHistoryIdleEvictions30m}</strong> 次</div>
            <div style="font-size:12px;color:\${c.piHistoryCacheBustScopes > 0 ? 'var(--sem-danger-ink)' : 'var(--text-subtle)'}">缓存击穿域 \${c.piHistoryCacheBustScopes} · 同Bot撞 \${c.sameBotCollisions7d}</div>
          </td>
          <td class="tabular">
            <div>超24KB域 <strong>\${c.windowTruncatedScopes24Kb}</strong> · >20条 \${c.threadsOver20Msgs}</div>
            <div style="font-size:12px;color:var(--sem-ok-ink)">P2 回流摘要 \${c.p2SummarizedThreads} 话题</div>
          </td>
          <td style="font-size:12px;color:var(--text-secondary)">\${c.botNames.length ? esc(c.botNames.slice(0, 4).join(', ')) + (c.botNames.length > 4 ? ' +' + (c.botNames.length - 4) : '') : '—'}</td>
          <td>
            \${c.topThreads.length ? '<button type="button" class="channel-expand-btn" data-toggle-ch="' + esc(c.id) + '">' + (open ? '收起' : '展开 ' + c.topThreads.length) + '</button>' : '<span style="color:var(--text-subtle);font-size:12px">无话题</span>'}
          </td>
        </tr>
      \`;
      if (!open || c.topThreads.length === 0) return mainRow;
      const drillHtml = \`
        <tr class="drill-row">
          <td colspan="7">
            <ul class="drill-list">
              \${c.topThreads.map((th) => \`
                <li class="drill-item">
                  <div class="mono" style="color:var(--text-subtle)">#\${esc(th.threadId)}</div>
                  <div>
                    <div style="font-weight:550">\${esc(th.rootPreview)}</div>
                    <div class="tabular" style="font-size:11.5px;color:var(--text-subtle);margin-top:3px">\${th.replyCount} 回复 · \${th.botTurnCount} Bot回合 · \${Math.round(th.totalBytes / 1024)}KB · 图 \${th.imageCount}</div>
                  </div>
                  <div class="tabular" style="color:var(--text-secondary)">
                    <div>L3 淘汰 \${th.idleEvictions30m} · 缓存击穿=\${th.exceedsPiHistoryLimits ? '是' : '否'}</div>
                    <div style="font-size:11.5px;color:var(--text-subtle)">超24KB=\${th.exceeds24KbWindow ? '是' : '否'} · 同Bot撞=\${th.sameBotCollisions}</div>
                  </div>
                  <div style="color:var(--text-secondary)">
                    <span style="font-size:11px;color:var(--text-subtle)">P2 回流摘要：</span>
                    \${th.branchSummaryPreview ? esc(th.branchSummaryPreview) : '（无有效结论）'}
                  </div>
                </li>
              \`).join('')}
            </ul>
          </td>
        </tr>
      \`;
      return mainRow + drillHtml;
    }).join('');

    channelsBody.querySelectorAll('[data-toggle-ch]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-toggle-ch');
        if (expandedIds.has(id)) expandedIds.delete(id);
        else expandedIds.add(id);
        renderChannels();
      });
    });
  }
  channelSearch.addEventListener('input', renderChannels);
  channelSort.addEventListener('change', renderChannels);
  renderChannels();

  // Render Comparison Matrix
  const matrixBody = document.getElementById('matrixBody');
  const winBadge = (w) => {
    if (w === 'bubai') return '<span class="badge badge-ok">BubAI 领先</span>';
    if (w === 'pibot') return '<span class="badge badge-warn">PiBot 领先</span>';
    return '<span class="badge badge-info">已对齐</span>';
  };
  matrixBody.innerHTML = report.capabilityComparison.map((row) => \`
    <tr>
      <td style="font-weight:600">\${esc(row.dimension)}</td>
      <td style="color:var(--text-secondary)">\${esc(row.bubaiCurrent)}</td>
      <td style="color:var(--text-secondary)">\${esc(row.pibotReference)}</td>
      <td>\${winBadge(row.winner)}</td>
      <td>\${esc(row.recommendation)}</td>
    </tr>
  \`).join('');
})();
</script>
</body>
</html>`;
}
