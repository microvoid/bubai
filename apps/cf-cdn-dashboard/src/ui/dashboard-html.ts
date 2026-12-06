export function renderDashboardHtml(params: { domain: string; requiresToken: boolean }): string {
  const safeDomain = params.domain.replace(/[<>&"']/g, '');
  const requiresTokenLiteral = params.requiresToken ? 'true' : 'false';

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Edge CDN Telemetry · ${safeDomain}</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f6f7f9;
      --surface: #ffffff;
      --surface-muted: #f0f2f5;
      --border: #e2e6ec;
      --border-strong: #cbd2dc;
      --fg: #111827;
      --fg-secondary: #4b5563;
      --fg-muted: #6b7280;
      --accent: #0f62fe;
      --accent-hover: #0353e9;
      --accent-tint: rgba(15, 98, 254, 0.08);
      --cn-series: #0f62fe;
      --cf-series: #0d9488;
      --origin-series: #d97706;
      --ok: #15803d;
      --ok-tint: rgba(21, 128, 61, 0.1);
      --warn: #b45309;
      --warn-tint: rgba(180, 83, 9, 0.1);
      --err: #be123c;
      --err-tint: rgba(190, 18, 60, 0.1);
      --focus: 0 0 0 2px var(--surface), 0 0 0 4px var(--accent);
      --radius: 10px;
      --font-sans: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", "PingFang SC", "Noto Sans SC", sans-serif;
      --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }

    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0c0e12;
        --surface: #13171e;
        --surface-muted: #1a202a;
        --border: #252c38;
        --border-strong: #343e4f;
        --fg: #f3f5f8;
        --fg-secondary: #b4becb;
        --fg-muted: #8491a3;
        --accent: #4589ff;
        --accent-hover: #6ea6ff;
        --accent-tint: rgba(69, 137, 255, 0.14);
        --cn-series: #4589ff;
        --cf-series: #2dd4bf;
        --origin-series: #f59e0b;
        --ok: #4ade80;
        --ok-tint: rgba(74, 222, 128, 0.14);
        --warn: #fbbf24;
        --warn-tint: rgba(251, 191, 36, 0.14);
        --err: #fb7185;
        --err-tint: rgba(251, 113, 133, 0.14);
      }
    }

    * { box-sizing: border-box; }
    ::selection { background: var(--accent-tint); color: var(--fg); }

    body {
      margin: 0;
      background: var(--bg);
      color: var(--fg);
      font-family: var(--font-sans);
      font-size: 14px;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }

    .num { font-variant-numeric: tabular-nums; }
    .mono { font-family: var(--font-mono); font-size: 12.5px; }

    .shell {
      max-width: 1220px;
      margin: 0 auto;
      padding: 20px 24px 48px;
    }

    .topbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding-bottom: 18px;
      border-bottom: 1px solid var(--border);
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 12px;
      min-width: 0;
    }

    .status-dot {
      width: 9px;
      height: 9px;
      border-radius: 50%;
      background: var(--ok);
      flex: none;
    }
    .status-dot[data-state="warn"] { background: var(--warn); }
    .status-dot[data-state="err"] { background: var(--err); }

    h1 {
      margin: 0;
      font-size: 18px;
      font-weight: 600;
      letter-spacing: -0.02em;
      line-height: 1.25;
    }

    .domain-tag {
      color: var(--fg-secondary);
      font-family: var(--font-mono);
      font-size: 12.5px;
      padding: 2px 8px;
      border-radius: 6px;
      background: var(--surface-muted);
      border: 1px solid var(--border);
    }

    .meta-line {
      font-size: 12.5px;
      color: var(--fg-muted);
      margin-top: 2px;
    }

    .controls {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }

    .segmented {
      display: inline-flex;
      background: var(--surface-muted);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 2px;
    }

    .segmented button {
      border: 0;
      background: transparent;
      color: var(--fg-secondary);
      font: inherit;
      font-size: 12.5px;
      font-weight: 500;
      padding: 5px 10px;
      border-radius: 6px;
      cursor: pointer;
      transition: background 150ms ease, color 150ms ease;
    }

    .segmented button[aria-pressed="true"] {
      background: var(--surface);
      color: var(--fg);
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.06);
    }

    .segmented button:focus-visible,
    .btn:focus-visible,
    input:focus-visible {
      outline: none;
      box-shadow: var(--focus);
    }

    .btn {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      height: 32px;
      padding: 0 12px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--fg);
      font: inherit;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      transition: background 150ms ease, border-color 150ms ease, opacity 150ms ease;
    }

    .btn:hover:not(:disabled) { background: var(--surface-muted); border-color: var(--border-strong); }
    .btn:disabled { opacity: 0.55; cursor: not-allowed; }

    .btn-primary {
      background: var(--accent);
      border-color: var(--accent);
      color: #ffffff;
    }
    .btn-primary:hover:not(:disabled) { background: var(--accent-hover); border-color: var(--accent-hover); }

    .icon { width: 15px; height: 15px; stroke: currentColor; fill: none; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; flex: none; }

    .banner {
      margin-top: 16px;
      padding: 10px 14px;
      border-radius: var(--radius);
      border: 1px solid var(--border);
      background: var(--surface);
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      font-size: 13px;
    }
    .banner[data-tone="err"] { border-color: var(--err); background: var(--err-tint); color: var(--err); }
    .banner[data-tone="ok"] { border-color: var(--ok); background: var(--ok-tint); color: var(--ok); }
    .banner[hidden] { display: none; }

    .token-form {
      display: flex;
      align-items: center;
      gap: 8px;
      width: 100%;
    }
    .token-form input {
      flex: 1;
      max-width: 320px;
      height: 32px;
      padding: 0 10px;
      border-radius: 7px;
      border: 1px solid var(--border-strong);
      background: var(--surface);
      color: var(--fg);
      font: inherit;
    }

    /* Hairline-divided KPI strip (no repetitive floating cards) */
    .kpi-strip {
      margin-top: 20px;
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      overflow: hidden;
    }

    .kpi-cell {
      padding: 16px 18px;
      border-right: 1px solid var(--border);
    }
    .kpi-cell:last-child { border-right: 0; }

    .kpi-label {
      font-size: 12.5px;
      color: var(--fg-secondary);
      font-weight: 500;
    }

    .kpi-value {
      margin-top: 6px;
      font-size: 24px;
      font-weight: 600;
      letter-spacing: -0.02em;
      line-height: 1.15;
    }

    .kpi-sub {
      margin-top: 6px;
      font-size: 12px;
      color: var(--fg-muted);
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }

    /* Asymmetric primary telemetry row */
    .split-grid {
      margin-top: 20px;
      display: grid;
      grid-template-columns: minmax(0, 1.75fr) minmax(0, 1fr);
      gap: 16px;
    }

    .panel {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 18px 20px;
    }

    .panel-head {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-bottom: 14px;
    }

    h2 {
      margin: 0;
      font-size: 15px;
      font-weight: 600;
      letter-spacing: -0.015em;
    }

    .legend {
      display: flex;
      align-items: center;
      gap: 14px;
      font-size: 12px;
      color: var(--fg-secondary);
    }
    .legend-item { display: inline-flex; align-items: center; gap: 6px; }
    .swatch { width: 9px; height: 9px; border-radius: 2px; }

    .chart-wrap {
      width: 100%;
      height: 196px;
      display: flex;
      align-items: center;
      justify-content: center;
    }

    .chart-svg { width: 100%; height: 100%; overflow: visible; }

    .ratio-bar {
      height: 8px;
      border-radius: 4px;
      background: var(--surface-muted);
      overflow: hidden;
      display: flex;
      margin: 8px 0 6px;
    }
    .ratio-cn { background: var(--cn-series); height: 100%; }
    .ratio-cf { background: var(--cf-series); height: 100%; }

    .kv-list {
      margin: 14px 0 0;
      padding: 0;
      list-style: none;
      display: grid;
      gap: 8px;
    }
    .kv-list li {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 13px;
      color: var(--fg-secondary);
      padding-top: 8px;
      border-top: 1px solid var(--border);
    }
    .kv-list li strong { color: var(--fg); font-weight: 600; }

    .section-block { margin-top: 20px; }

    .table-wrap {
      overflow-x: auto;
      margin: 0 -20px;
      padding: 0 20px;
    }

    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 13px;
    }

    th {
      text-align: left;
      font-size: 12px;
      font-weight: 500;
      color: var(--fg-muted);
      padding: 8px 10px;
      border-bottom: 1px solid var(--border);
      white-space: nowrap;
    }

    td {
      padding: 10px;
      border-bottom: 1px solid var(--border);
      vertical-align: middle;
      white-space: nowrap;
    }

    tbody tr:last-child td { border-bottom: 0; }
    tbody tr:hover td { background: var(--surface-muted); }

    .pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 500;
    }
    .pill-good { background: var(--ok-tint); color: var(--ok); }
    .pill-fair { background: var(--warn-tint); color: var(--warn); }
    .pill-poor, .pill-down { background: var(--err-tint); color: var(--err); }

    .avg-strip {
      margin-top: 14px;
      padding-top: 12px;
      border-top: 1px solid var(--border);
      display: flex;
      flex-wrap: wrap;
      gap: 18px;
      font-size: 12.5px;
      color: var(--fg-secondary);
    }
    .avg-strip strong { color: var(--fg); margin-left: 4px; }

    .verify-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 10px;
    }

    .verify-item {
      display: flex;
      align-items: flex-start;
      gap: 9px;
      padding: 11px 12px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--surface-muted);
    }
    .verify-item[data-ok="true"] .verify-icon { color: var(--ok); }
    .verify-item[data-ok="false"] .verify-icon { color: var(--err); }
    .verify-title { font-size: 13px; font-weight: 500; }
    .verify-detail { font-size: 12px; color: var(--fg-muted); margin-top: 2px; word-break: break-word; }

    .empty-state {
      padding: 28px 16px;
      text-align: center;
      color: var(--fg-muted);
      font-size: 13px;
    }

    .skeleton {
      display: inline-block;
      height: 1em;
      width: 72px;
      border-radius: 4px;
      background: var(--surface-muted);
    }

    .footer-links {
      margin-top: 22px;
      display: flex;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 10px;
      font-size: 12px;
      color: var(--fg-muted);
    }
    .footer-links a { color: var(--fg-secondary); text-decoration: none; }
    .footer-links a:hover { color: var(--fg); text-decoration: underline; text-underline-offset: 3px; }

    @media (max-width: 960px) {
      .kpi-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .kpi-cell:nth-child(2) { border-right: 0; }
      .kpi-cell:nth-child(1), .kpi-cell:nth-child(2) { border-bottom: 1px solid var(--border); }
      .split-grid { grid-template-columns: 1fr; }
      .verify-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }

    @media (max-width: 600px) {
      .shell { padding: 14px 14px 36px; }
      .kpi-strip { grid-template-columns: 1fr; }
      .kpi-cell { border-right: 0; border-bottom: 1px solid var(--border); }
      .kpi-cell:last-child { border-bottom: 0; }
      .verify-grid { grid-template-columns: 1fr; }
    }
  </style>
</head>
<body>
  <div class="shell">
    <header class="topbar">
      <div class="brand">
        <span class="status-dot" id="globalDot" data-state="ok" aria-hidden="true"></span>
        <div>
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
            <h1>BubAI Edge CDN</h1>
            <span class="domain-tag">${safeDomain}</span>
          </div>
          <div class="meta-line num" id="statusMeta">正在加载实时遥测状态…</div>
        </div>
      </div>

      <div class="controls">
        <div class="segmented" role="group" aria-label="统计时间范围">
          <button type="button" data-range="24h" aria-pressed="true">24h</button>
          <button type="button" data-range="7d" aria-pressed="false">7d</button>
          <button type="button" data-range="30d" aria-pressed="false">30d</button>
        </div>
        <button type="button" class="btn" id="refreshBtn">
          <svg class="icon" viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>
          刷新
        </button>
        <button type="button" class="btn btn-primary" id="verifyBtn">
          <svg class="icon" viewBox="0 0 24 24"><path d="M12 3l7 4v5c0 5-3.5 8-7 9-3.5-1-7-4-7-9V7l7-4z"/><path d="M9 12l2 2 4-4"/></svg>
          一键体检 Verify
        </button>
      </div>
    </header>

    <div class="banner" id="tokenBanner" hidden>
      <form class="token-form" id="tokenForm">
        <span>此面板已开启访问保护，请输入 DASHBOARD_TOKEN：</span>
        <input type="password" id="tokenInput" placeholder="输入访问令牌" autocomplete="off" />
        <button type="submit" class="btn btn-primary">解锁</button>
      </form>
    </div>

    <div class="banner" id="noticeBanner" hidden></div>

    <section class="kpi-strip" aria-label="核心指标">
      <div class="kpi-cell">
        <div class="kpi-label">周期总流量</div>
        <div class="kpi-value num" id="kpiTotalFlux"><span class="skeleton"></span></div>
        <div class="kpi-sub num" id="kpiFluxSplit">境内 — · 境外 —</div>
      </div>
      <div class="kpi-cell">
        <div class="kpi-label">综合缓存命中率</div>
        <div class="kpi-value num" id="kpiHitRate"><span class="skeleton"></span></div>
        <div class="kpi-sub num" id="kpiHitSplit">境内 — · 境外 —</div>
      </div>
      <div class="kpi-cell">
        <div class="kpi-label">403 盗链拦截</div>
        <div class="kpi-value num" id="kpiDenied"><span class="skeleton"></span></div>
        <div class="kpi-sub num" id="kpiDeniedRate">拦截占比 —</div>
      </div>
      <div class="kpi-cell">
        <div class="kpi-label">本月预估费用</div>
        <div class="kpi-value num" id="kpiCost"><span class="skeleton"></span></div>
        <div class="kpi-sub num" id="kpiCostSub">R2 $0 · CF $0</div>
      </div>
    </section>

    <section class="split-grid">
      <div class="panel">
        <div class="panel-head">
          <h2>流量与回源趋势</h2>
          <div class="legend">
            <span class="legend-item"><span class="swatch" style="background:var(--cn-series)"></span>腾讯云边缘</span>
            <span class="legend-item"><span class="swatch" style="background:var(--cf-series)"></span>CF 边缘</span>
            <span class="legend-item"><span class="swatch" style="background:var(--origin-series)"></span>回源 MISS</span>
          </div>
        </div>
        <div class="chart-wrap" id="trafficChart">
          <div class="empty-state">加载流量趋势中…</div>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head">
          <h2>线路与安全摘要</h2>
          <button type="button" class="btn" id="syncTcBtn" style="height:28px;font-size:12px">同步腾讯云</button>
        </div>
        <div>
          <div style="display:flex;justify-content:space-between;font-size:12.5px;color:var(--fg-secondary)">
            <span>境内外流量占比</span>
            <span class="num" id="ratioText">—</span>
          </div>
          <div class="ratio-bar">
            <div class="ratio-cn" id="ratioCn" style="width:0%"></div>
            <div class="ratio-cf" id="ratioCf" style="width:0%"></div>
          </div>
        </div>
        <ul class="kv-list num" id="summaryList">
          <li><span>回源率 (腾讯 → R2)</span><strong>—</strong></li>
          <li><span>平均回源耗时</span><strong>—</strong></li>
          <li><span>403 缺少签名</span><strong>—</strong></li>
          <li><span>403 过期 / 篡改</span><strong>—</strong></li>
        </ul>
      </div>
    </section>

    <section class="panel section-block">
      <div class="panel-head">
        <h2>全球与国内分运营商访问速度</h2>
        <div class="controls">
          <div class="segmented" role="group" aria-label="拨测范围">
            <button type="button" data-scope="all" aria-pressed="true">全部</button>
            <button type="button" data-scope="cn" aria-pressed="false">仅国内</button>
            <button type="button" data-scope="overseas" aria-pressed="false">仅海外</button>
          </div>
          <button type="button" class="btn" id="probeBtn">
            <svg class="icon" viewBox="0 0 24 24"><path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/></svg>
            立即拨测
          </button>
        </div>
      </div>

      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>区域 / 节点</th>
              <th>运营商 / 来源</th>
              <th>分流校验</th>
              <th>TTFB</th>
              <th>总耗时</th>
              <th>状态</th>
              <th>采集时间</th>
            </tr>
          </thead>
          <tbody id="probeTbody">
            <tr><td colspan="7" class="empty-state">加载拨测样本中…</td></tr>
          </tbody>
        </table>
      </div>
      <div class="avg-strip num" id="avgStrip"></div>
    </section>

    <section class="panel section-block">
      <div class="panel-head">
        <h2>协议与安全体检 (Verify)</h2>
        <span class="meta-line num" id="verifyTime">尚未运行</span>
      </div>
      <div class="verify-grid" id="verifyGrid">
        <div class="empty-state" style="grid-column:1/-1">点击右上角「一键体检 Verify」立即校验未签名拦截、篡改/过期拦截、Range 206 与 CORS 响应头。</div>
      </div>
    </section>

    <footer class="footer-links">
      <span>BubAI Dual-CDN Self-Hosted Telemetry · NestJS + Prisma/D1</span>
      <span>
        <a href="/api/docs" target="_blank" rel="noreferrer">OpenAPI Swagger</a>
        &nbsp;·&nbsp;
        <a href="/api/openapi.json" target="_blank" rel="noreferrer">openapi.json</a>
        &nbsp;·&nbsp;
        <a href="/api/healthz" target="_blank" rel="noreferrer">healthz</a>
      </span>
    </footer>
  </div>

  <script>
    const REQUIRES_TOKEN = ${requiresTokenLiteral};
    const state = { range: '24h', scope: 'all', token: localStorage.getItem('cdn_dash_token') || '' };

    const $ = (id) => document.getElementById(id);

    function fmtBytes(bytes) {
      if (!bytes || bytes <= 0) return '0 B';
      const units = ['B', 'KB', 'MB', 'GB', 'TB'];
      let idx = 0;
      let val = bytes;
      while (val >= 1024 && idx < units.length - 1) { val /= 1024; idx++; }
      return val.toFixed(val >= 100 || idx === 0 ? 0 : 2) + ' ' + units[idx];
    }

    function fmtRelative(ms) {
      if (!ms) return '暂无记录';
      const diff = Math.max(0, Math.floor((Date.now() - ms) / 1000));
      if (diff < 60) return diff + ' 秒前';
      if (diff < 3600) return Math.floor(diff / 60) + ' 分钟前';
      if (diff < 86400) return Math.floor(diff / 3600) + ' 小时前';
      return new Date(ms).toLocaleString();
    }

    function showNotice(msg, tone = 'ok') {
      const el = $('noticeBanner');
      el.hidden = !msg;
      el.dataset.tone = tone;
      el.textContent = msg || '';
    }

    async function api(path, options = {}) {
      const headers = { ...(options.headers || {}) };
      if (state.token) headers['Authorization'] = 'Bearer ' + state.token;
      const res = await fetch(path, { ...options, headers });
      if (res.status === 401) {
        $('tokenBanner').hidden = false;
        throw new Error('需要有效的 DASHBOARD_TOKEN');
      }
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }

    function renderChart(hourly) {
      const wrap = $('trafficChart');
      if (!hourly || !hourly.length) {
        wrap.innerHTML = '<div class="empty-state">当前周期暂无流量数据。配置 CF_API_TOKEN 或 TENCENT_SECRET_ID 后自动汇聚境内外流量。</div>';
        return;
      }
      const maxVal = Math.max(1, ...hourly.map((h) => h.cnBytes + h.cfBytes));
      const w = 640;
      const h = 180;
      const padL = 44;
      const padB = 22;
      const plotW = w - padL - 8;
      const plotH = h - padB - 10;
      const barW = Math.max(4, Math.min(20, (plotW / hourly.length) * 0.68));
      const step = plotW / hourly.length;

      let bars = '';
      for (let i = 0; i < hourly.length; i++) {
        const pt = hourly[i];
        const x = padL + i * step + (step - barW) / 2;
        const cnH = (pt.cnBytes / maxVal) * plotH;
        const cfH = (pt.cfBytes / maxVal) * plotH;
        const yCn = 10 + plotH - cnH;
        const yCf = yCn - cfH;
        const timeStr = new Date(pt.hourTs * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        bars += '<g><title>' + timeStr + ' | 境内 ' + fmtBytes(pt.cnBytes) + ' | 境外 ' + fmtBytes(pt.cfBytes) + ' | 回源 ' + fmtBytes(pt.originPullBytes) + '</title>';
        if (cnH > 0) bars += '<rect x="' + x.toFixed(1) + '" y="' + yCn.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + cnH.toFixed(1) + '" rx="2" fill="var(--cn-series)" />';
        if (cfH > 0) bars += '<rect x="' + x.toFixed(1) + '" y="' + yCf.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + cfH.toFixed(1) + '" rx="2" fill="var(--cf-series)" />';
        bars += '</g>';
      }

      const gridLines = [0, 0.5, 1].map((r) => {
        const y = 10 + plotH * (1 - r);
        const label = fmtBytes(maxVal * r);
        return '<line x1="' + padL + '" y1="' + y.toFixed(1) + '" x2="' + (w - 8) + '" y2="' + y.toFixed(1) + '" stroke="var(--border)" stroke-dasharray="2,3" />' +
          '<text x="' + (padL - 6) + '" y="' + (y + 4).toFixed(1) + '" text-anchor="end" font-size="10.5" fill="var(--fg-muted)">' + label + '</text>';
      }).join('');

      wrap.innerHTML = '<svg class="chart-svg" viewBox="0 0 ' + w + ' ' + h + '" role="img" aria-label="境内外流量柱状图">' + gridLines + bars + '</svg>';
    }

    function renderVerify(v) {
      const grid = $('verifyGrid');
      if (!v) return;
      $('verifyTime').textContent = '上次运行：' + fmtRelative(v.checkedAt);
      const checkSvg = '<svg class="icon verify-icon" viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg>';
      const failSvg = '<svg class="icon verify-icon" viewBox="0 0 24 24"><path d="M18 6L6 18M6 6l12 12"/></svg>';
      grid.innerHTML = v.checks.map((c) => (
        '<div class="verify-item" data-ok="' + c.ok + '">' +
          (c.ok ? checkSvg : failSvg) +
          '<div><div class="verify-title">' + c.label + '</div><div class="verify-detail">' + c.detail + '</div></div>' +
        '</div>'
      )).join('');
    }

    function renderProbes(data) {
      const tbody = $('probeTbody');
      const avg = $('avgStrip');
      if (!data.latestByNode.length) {
        tbody.innerHTML = '<tr><td colspan="7" class="empty-state">暂无拨测记录。点击右上角「立即拨测」运行免费 Globalping 全球测速，或配置腾讯云 CAT 任务 ID。</td></tr>';
        avg.innerHTML = '';
        return;
      }
      const gradeLabel = { good: '优', fair: '良', poor: '慢', down: '异常' };
      tbody.innerHTML = data.latestByNode.map((n) => (
        '<tr>' +
          '<td><strong>' + n.city + '</strong> <span style="color:var(--fg-muted)">' + n.region + '</span></td>' +
          '<td>' + n.isp + ' <span class="mono" style="color:var(--fg-muted)">(' + n.provider + ')</span></td>' +
          '<td>' + n.routingLabel + '</td>' +
          '<td class="num"><strong>' + n.ttfbMs + ' ms</strong></td>' +
          '<td class="num">' + n.totalMs + ' ms</td>' +
          '<td><span class="pill pill-' + n.grade + '">' + gradeLabel[n.grade] + '</span></td>' +
          '<td class="num" style="color:var(--fg-muted)">' + fmtRelative(n.checkedAt) + '</td>' +
        '</tr>'
      )).join('');

      avg.innerHTML = data.regionAverages.map((g) => (
        '<span>' + g.group + ' 均值 TTFB <strong>' + g.avgTtfbMs + ' ms</strong> (样本 ' + g.sampleCount + ')</span>'
      )).join('');
    }

    async function loadAll() {
      try {
        const [ov, pr] = await Promise.all([
          api('/api/overview?range=' + state.range),
          api('/api/probes?range=' + (state.range === '30d' ? '7d' : state.range) + '&scope=' + state.scope),
        ]);
        $('tokenBanner').hidden = true;
        const k = ov.kpis;
        $('kpiTotalFlux').textContent = fmtBytes(k.totalFluxBytes);
        $('kpiFluxSplit').textContent = '境内 ' + fmtBytes(k.cnFluxBytes) + ' · 境外 ' + fmtBytes(k.overseasFluxBytes);
        $('kpiHitRate').textContent = k.overallHitRate.toFixed(1) + ' %';
        $('kpiHitSplit').textContent = '境内 ' + k.cnHitRate.toFixed(1) + '% · 境外 ' + k.overseasHitRate.toFixed(1) + '%';
        $('kpiDenied').textContent = String(k.deniedTotal);
        $('kpiDeniedRate').textContent = '拦截占比 ' + k.deniedRate.toFixed(2) + '%';
        $('kpiCost').textContent = '¥ ' + k.estimatedMonthlyCostCny.toFixed(2);
        $('kpiCostSub').textContent = 'R2 $0 · CF $0 · 境内警戒 ' + k.monthlyCnFluxLimitGb + ' GB';

        const cnPct = k.totalFluxBytes > 0 ? Math.round((k.cnFluxBytes / k.totalFluxBytes) * 100) : 0;
        const cfPct = k.totalFluxBytes > 0 ? 100 - cnPct : 0;
        $('ratioText').textContent = '境内 ' + cnPct + '% · 海外 ' + cfPct + '%';
        $('ratioCn').style.width = cnPct + '%';
        $('ratioCf').style.width = cfPct + '%';

        const d = ov.deniedByReason || {};
        $('summaryList').innerHTML =
          '<li><span>回源率 (腾讯 → R2)</span><strong>' + k.originPullRate + '%</strong></li>' +
          '<li><span>平均回源耗时</span><strong>' + k.avgOriginLatencyMs + ' ms</strong></li>' +
          '<li><span>403 缺少签名</span><strong>' + (d.missing_sign || 0) + '</strong></li>' +
          '<li><span>403 过期 / 篡改</span><strong>' + ((d.expired || 0) + (d.invalid_sign || 0)) + '</strong></li>';

        const integrations = [
          ov.integrations.cfAnalytics ? 'CF Analytics 已接入' : 'CF Analytics 未配置',
          ov.integrations.tencentCdn ? '腾讯云 CDN 已接入' : '腾讯云 CDN 未配置',
          ov.integrations.tencentCat ? '腾讯云 CAT 已接入' : 'Globalping 免费探针',
        ].join(' · ');
        $('statusMeta').textContent = integrations + ' · 最近拨测: ' + fmtRelative(ov.lastProbeAt);
        $('globalDot').dataset.state = ov.lastVerify && !ov.lastVerify.ok ? 'warn' : 'ok';

        renderChart(ov.hourly);
        if (ov.lastVerify) renderVerify(ov.lastVerify);
        renderProbes(pr);
      } catch (err) {
        showNotice(err.message || '加载失败', 'err');
      }
    }

    document.querySelectorAll('[data-range]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.range = btn.dataset.range;
        document.querySelectorAll('[data-range]').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
        loadAll();
      });
    });

    document.querySelectorAll('[data-scope]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.scope = btn.dataset.scope;
        document.querySelectorAll('[data-scope]').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
        loadAll();
      });
    });

    $('refreshBtn').addEventListener('click', () => { showNotice(''); loadAll(); });

    $('verifyBtn').addEventListener('click', async () => {
      const btn = $('verifyBtn');
      btn.disabled = true;
      showNotice('');
      try {
        const res = await api('/api/verify', { method: 'POST' });
        renderVerify(res);
        showNotice(res.ok ? '协议体检全部通过 (6/6)' : '部分体检项未通过，请查看下方明细', res.ok ? 'ok' : 'err');
      } catch (err) {
        showNotice('体检失败: ' + err.message, 'err');
      } finally {
        btn.disabled = false;
      }
    });

    $('probeBtn').addEventListener('click', async () => {
      const btn = $('probeBtn');
      btn.disabled = true;
      showNotice('');
      try {
        const res = await api('/api/probe-now', { method: 'POST' });
        showNotice(res.detail, res.ok ? 'ok' : 'err');
        await loadAll();
      } catch (err) {
        showNotice('拨测失败: ' + err.message, 'err');
      } finally {
        btn.disabled = false;
      }
    });

    $('syncTcBtn').addEventListener('click', async () => {
      const btn = $('syncTcBtn');
      btn.disabled = true;
      try {
        const res = await api('/api/sync-tencent', { method: 'POST' });
        showNotice(res.detail, res.ok ? 'ok' : 'err');
        if (res.ok) await loadAll();
      } catch (err) {
        showNotice('同步失败: ' + err.message, 'err');
      } finally {
        btn.disabled = false;
      }
    });

    $('tokenForm').addEventListener('submit', (e) => {
      e.preventDefault();
      state.token = $('tokenInput').value.trim();
      localStorage.setItem('cdn_dash_token', state.token);
      showNotice('');
      loadAll();
    });

    if (REQUIRES_TOKEN && !state.token) {
      $('tokenBanner').hidden = false;
    }
    loadAll();
  </script>
</body>
</html>`;
}
