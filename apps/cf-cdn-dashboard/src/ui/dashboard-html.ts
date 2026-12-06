export function renderDashboardHtml(params: { domain: string; requiresToken: boolean }): string {
  const safeDomain = params.domain.replace(/[<>&"']/g, '');
  const requiresTokenLiteral = params.requiresToken ? 'true' : 'false';

  return `<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>BubAI Edge CDN · ${safeDomain}</title>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet" />
  <style>
    :root,
    [data-theme="dark"] {
      color-scheme: dark;
      --bg: #080a0f;
      --bg-elevated: #0e1219;
      --bg-surface: #121722;
      --bg-hover: #19202e;
      --bg-inset: #0a0d13;
      --border: rgba(255, 255, 255, 0.08);
      --border-strong: rgba(255, 255, 255, 0.15);
      --fg: #f1f5f9;
      --fg-secondary: #94a3b8;
      --fg-muted: #64748b;
      --cn: #3b82f6;
      --cn-soft: rgba(59, 130, 246, 0.16);
      --cf: #10b981;
      --cf-soft: rgba(16, 185, 129, 0.16);
      --origin: #f59e0b;
      --origin-soft: rgba(245, 158, 11, 0.15);
      --ok: #22c55e;
      --ok-soft: rgba(34, 197, 94, 0.14);
      --warn: #f59e0b;
      --warn-soft: rgba(245, 158, 11, 0.14);
      --err: #f43f5e;
      --err-soft: rgba(244, 63, 94, 0.14);
      --accent: #f8fafc;
      --accent-fg: #090b10;
      --accent-hover: #e2e8f0;
      --focus: 0 0 0 2px var(--bg), 0 0 0 4px var(--cn);
      --radius: 12px;
      --radius-sm: 8px;
      --font-sans: "Inter", -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", sans-serif;
      --font-mono: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
    }

    [data-theme="light"] {
      color-scheme: light;
      --bg: #f6f5f2;
      --bg-elevated: #ffffff;
      --bg-surface: #ffffff;
      --bg-hover: #f0eee9;
      --bg-inset: #f4f2ed;
      --border: rgba(15, 23, 42, 0.09);
      --border-strong: rgba(15, 23, 42, 0.18);
      --fg: #0f172a;
      --fg-secondary: #475569;
      --fg-muted: #64748b;
      --cn: #2563eb;
      --cn-soft: rgba(37, 99, 235, 0.11);
      --cf: #059669;
      --cf-soft: rgba(5, 150, 105, 0.11);
      --origin: #d97706;
      --origin-soft: rgba(217, 119, 6, 0.12);
      --ok: #15803d;
      --ok-soft: rgba(21, 128, 61, 0.1);
      --warn: #b45309;
      --warn-soft: rgba(180, 83, 9, 0.1);
      --err: #be123c;
      --err-soft: rgba(190, 18, 60, 0.1);
      --accent: #0f172a;
      --accent-fg: #ffffff;
      --accent-hover: #1e293b;
    }

    * { box-sizing: border-box; }
    ::selection { background: var(--cn-soft); color: var(--fg); }

    body {
      margin: 0;
      background: var(--bg);
      color: var(--fg);
      font-family: var(--font-sans);
      font-size: 13.5px;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
      text-rendering: optimizeLegibility;
    }

    .num { font-variant-numeric: tabular-nums; }
    .mono { font-family: var(--font-mono); font-size: 12px; }

    /* Top bar */
    .header-bar {
      position: sticky;
      top: 0;
      z-index: 30;
      background: color-mix(in srgb, var(--bg) 86%, transparent);
      backdrop-filter: blur(12px);
      border-bottom: 1px solid var(--border);
    }

    .header-inner {
      max-width: 1280px;
      margin: 0 auto;
      padding: 14px 24px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 12px;
      min-width: 0;
    }

    .brand-mark {
      width: 30px;
      height: 30px;
      border-radius: 8px;
      background: var(--bg-surface);
      border: 1px solid var(--border-strong);
      display: grid;
      place-items: center;
      color: var(--fg);
      flex: none;
    }

    .brand-title-row {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }

    h1 {
      margin: 0;
      font-size: 15.5px;
      font-weight: 600;
      letter-spacing: -0.02em;
      line-height: 1.2;
    }

    .domain-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 2px 8px;
      border-radius: 999px;
      background: var(--bg-surface);
      border: 1px solid var(--border);
      font-family: var(--font-mono);
      font-size: 11.5px;
      color: var(--fg-secondary);
    }

    .live-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--ok);
      box-shadow: 0 0 0 3px var(--ok-soft);
    }
    .live-dot[data-state="warn"] { background: var(--warn); box-shadow: 0 0 0 3px var(--warn-soft); }
    .live-dot[data-state="err"] { background: var(--err); box-shadow: 0 0 0 3px var(--err-soft); }

    .subtitle {
      margin-top: 2px;
      font-size: 12px;
      color: var(--fg-muted);
    }

    .toolbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }

    .segmented {
      display: inline-flex;
      padding: 2px;
      border-radius: var(--radius-sm);
      background: var(--bg-inset);
      border: 1px solid var(--border);
    }

    .segmented button {
      border: 0;
      background: transparent;
      color: var(--fg-muted);
      font: inherit;
      font-size: 12px;
      font-weight: 500;
      padding: 5px 10px;
      border-radius: 6px;
      cursor: pointer;
      transition: background 150ms ease, color 150ms ease;
    }

    .segmented button:hover { color: var(--fg); }
    .segmented button[aria-pressed="true"] {
      background: var(--bg-surface);
      color: var(--fg);
      border: 1px solid var(--border);
      padding: 4px 9px;
    }

    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      height: 32px;
      padding: 0 12px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border);
      background: var(--bg-surface);
      color: var(--fg);
      font: inherit;
      font-size: 12.5px;
      font-weight: 500;
      cursor: pointer;
      transition: background 150ms ease, border-color 150ms ease, opacity 150ms ease;
      white-space: nowrap;
    }

    .btn:hover:not(:disabled) { background: var(--bg-hover); border-color: var(--border-strong); }
    .btn:disabled { opacity: 0.5; cursor: not-allowed; }
    .btn-icon { width: 32px; padding: 0; }

    .btn-primary {
      background: var(--accent);
      border-color: var(--accent);
      color: var(--accent-fg);
    }
    .btn-primary:hover:not(:disabled) {
      background: var(--accent-hover);
      border-color: var(--accent-hover);
    }

    .btn-active {
      border-color: var(--cn);
      background: var(--cn-soft);
      color: var(--cn);
    }

    button:focus-visible, input:focus-visible { outline: none; box-shadow: var(--focus); }

    .icon {
      width: 14px;
      height: 14px;
      stroke: currentColor;
      fill: none;
      stroke-width: 1.65;
      stroke-linecap: round;
      stroke-linejoin: round;
      flex: none;
    }

    /* Main canvas */
    .shell {
      max-width: 1280px;
      margin: 0 auto;
      padding: 20px 24px 56px;
      display: grid;
      gap: 18px;
    }

    .banner {
      padding: 10px 14px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border);
      background: var(--bg-surface);
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      font-size: 12.5px;
    }
    .banner[data-tone="err"] { border-color: var(--err); background: var(--err-soft); color: var(--err); }
    .banner[data-tone="ok"] { border-color: var(--ok); background: var(--ok-soft); color: var(--ok); }
    .banner[data-tone="info"] { border-color: var(--cn); background: var(--cn-soft); color: var(--fg); }
    .banner[hidden] { display: none; }

    .token-form { display: flex; align-items: center; gap: 8px; width: 100%; }
    .token-form input {
      flex: 1;
      max-width: 300px;
      height: 32px;
      padding: 0 10px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border-strong);
      background: var(--bg-inset);
      color: var(--fg);
      font: inherit;
    }

    /* Dual-CDN Route Topology Strip */
    .topology-panel {
      background: var(--bg-elevated);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 16px 20px;
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto minmax(0, 1.35fr) auto minmax(0, 1fr);
      align-items: center;
      gap: 12px;
    }

    .topo-node {
      background: var(--bg-inset);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 11px 14px;
      min-width: 0;
    }

    .topo-node-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 12.5px;
      font-weight: 600;
    }

    .topo-node-meta {
      margin-top: 4px;
      font-size: 11.5px;
      color: var(--fg-muted);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .topo-lanes {
      display: grid;
      gap: 8px;
    }

    .topo-lane {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 9px 12px;
      border-radius: 9px;
      background: var(--bg-inset);
      border: 1px solid var(--border);
      font-size: 12px;
    }

    .topo-lane-left {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }

    .lane-dot {
      width: 8px;
      height: 8px;
      border-radius: 2px;
      flex: none;
    }

    .topo-arrow {
      color: var(--fg-muted);
      display: flex;
      align-items: center;
    }

    /* Unified 4-metric telemetry strip */
    .kpi-strip {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      background: var(--bg-elevated);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      overflow: hidden;
    }

    .kpi-cell {
      padding: 18px 20px;
      border-right: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      gap: 10px;
    }
    .kpi-cell:last-child { border-right: 0; }

    .kpi-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 12px;
      font-weight: 500;
      color: var(--fg-secondary);
    }

    .kpi-val {
      font-size: 28px;
      font-weight: 600;
      letter-spacing: -0.03em;
      line-height: 1.1;
      color: var(--fg);
    }

    .mini-bar {
      height: 4px;
      border-radius: 2px;
      background: var(--bg-hover);
      overflow: hidden;
      display: flex;
    }
    .mini-bar > span { height: 100%; transition: width 260ms ease; }

    .kpi-foot {
      font-size: 11.5px;
      color: var(--fg-muted);
      display: flex;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }

    /* Asymmetric primary row */
    .split-grid {
      display: grid;
      grid-template-columns: minmax(0, 1.7fr) minmax(0, 1fr);
      gap: 18px;
    }

    .panel {
      background: var(--bg-elevated);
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
      margin-bottom: 16px;
    }

    h2 {
      margin: 0;
      font-size: 14.5px;
      font-weight: 600;
      letter-spacing: -0.015em;
    }

    .legend {
      display: flex;
      align-items: center;
      gap: 14px;
      font-size: 11.5px;
      color: var(--fg-secondary);
    }
    .legend-item { display: inline-flex; align-items: center; gap: 6px; }
    .swatch { width: 8px; height: 8px; border-radius: 2px; }

    .chart-shell {
      position: relative;
      height: 224px;
      width: 100%;
    }
    .chart-svg { width: 100%; height: 100%; display: block; }
    .chart-tooltip {
      position: absolute;
      pointer-events: none;
      background: var(--bg-surface);
      border: 1px solid var(--border-strong);
      border-radius: 8px;
      padding: 8px 10px;
      font-size: 11.5px;
      color: var(--fg);
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
      z-index: 10;
      min-width: 156px;
      display: none;
    }

    /* Breakdown list */
    .metric-rows {
      display: grid;
      gap: 12px;
    }

    .metric-row {
      display: grid;
      gap: 5px;
    }

    .metric-row-head {
      display: flex;
      justify-content: space-between;
      font-size: 12.5px;
      color: var(--fg-secondary);
    }
    .metric-row-head strong { color: var(--fg); font-weight: 600; }

    .divider {
      height: 1px;
      background: var(--border);
      margin: 14px 0;
    }

    .kv-compact {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 10px;
    }
    .kv-box {
      padding: 10px 12px;
      border-radius: 8px;
      background: var(--bg-inset);
      border: 1px solid var(--border);
    }
    .kv-box-label { font-size: 11.5px; color: var(--fg-muted); }
    .kv-box-val { margin-top: 3px; font-size: 16px; font-weight: 600; letter-spacing: -0.02em; }

    /* Table */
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
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--fg-muted);
      padding: 8px 10px 10px;
      border-bottom: 1px solid var(--border);
      white-space: nowrap;
    }

    td {
      padding: 11px 10px;
      border-bottom: 1px solid var(--border);
      white-space: nowrap;
      vertical-align: middle;
    }

    tbody tr:last-child td { border-bottom: 0; }
    tbody tr:hover td { background: var(--bg-hover); }

    .latency-cell {
      display: flex;
      align-items: center;
      gap: 10px;
      min-width: 140px;
    }
    .latency-track {
      flex: 1;
      height: 5px;
      border-radius: 3px;
      background: var(--bg-hover);
      overflow: hidden;
      max-width: 96px;
    }
    .latency-fill { height: 100%; border-radius: 3px; }

    .pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 500;
    }
    .pill-good { background: var(--ok-soft); color: var(--ok); }
    .pill-fair { background: var(--warn-soft); color: var(--warn); }
    .pill-poor, .pill-down { background: var(--err-soft); color: var(--err); }
    .pill-cn { background: var(--cn-soft); color: var(--cn); }
    .pill-cf { background: var(--cf-soft); color: var(--cf); }
    .pill-muted { background: var(--bg-hover); color: var(--fg-secondary); }

    .avg-bar {
      margin-top: 14px;
      padding-top: 14px;
      border-top: 1px solid var(--border);
      display: flex;
      flex-wrap: wrap;
      gap: 20px;
      font-size: 12px;
      color: var(--fg-secondary);
    }
    .avg-bar strong { color: var(--fg); margin-left: 4px; font-weight: 600; }

    /* Verify grid */
    .verify-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 10px;
    }

    .verify-item {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 10px;
      padding: 12px 14px;
      border-radius: 9px;
      background: var(--bg-inset);
      border: 1px solid var(--border);
    }

    .verify-left { display: flex; align-items: flex-start; gap: 9px; min-width: 0; }
    .verify-item[data-ok="true"] .verify-ic { color: var(--ok); }
    .verify-item[data-ok="false"] .verify-ic { color: var(--err); }
    .verify-title { font-size: 12.5px; font-weight: 600; }
    .verify-detail { font-size: 11.5px; color: var(--fg-muted); margin-top: 2px; word-break: break-word; }

    .code-chip {
      font-family: var(--font-mono);
      font-size: 11px;
      padding: 2px 6px;
      border-radius: 5px;
      background: var(--bg-hover);
      color: var(--fg-secondary);
      flex: none;
    }

    .empty-box {
      height: 100%;
      min-height: 140px;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 8px;
      text-align: center;
      color: var(--fg-muted);
      font-size: 12.5px;
      padding: 20px;
    }

    .footer {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      padding-top: 8px;
      font-size: 12px;
      color: var(--fg-muted);
    }
    .footer a { color: var(--fg-secondary); text-decoration: none; }
    .footer a:hover { color: var(--fg); text-decoration: underline; text-underline-offset: 3px; }

    @media (max-width: 1024px) {
      .topology-panel { grid-template-columns: 1fr; }
      .topo-arrow { display: none; }
      .kpi-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .kpi-cell:nth-child(2) { border-right: 0; }
      .kpi-cell:nth-child(1), .kpi-cell:nth-child(2) { border-bottom: 1px solid var(--border); }
      .split-grid { grid-template-columns: 1fr; }
      .verify-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }

    @media (max-width: 640px) {
      .header-inner, .shell { padding-left: 14px; padding-right: 14px; }
      .kpi-strip { grid-template-columns: 1fr; }
      .kpi-cell { border-right: 0; border-bottom: 1px solid var(--border); }
      .kpi-cell:last-child { border-bottom: 0; }
      .verify-grid { grid-template-columns: 1fr; }
    }
  </style>
</head>
<body>
  <header class="header-bar">
    <div class="header-inner">
      <div class="brand">
        <div class="brand-mark" aria-hidden="true">
          <svg class="icon" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>
        </div>
        <div>
          <div class="brand-title-row">
            <h1>BubAI Edge CDN</h1>
            <span class="domain-chip">
              <span class="live-dot" id="globalDot" data-state="ok"></span>
              <span>${safeDomain}</span>
            </span>
          </div>
          <div class="subtitle num" id="statusMeta">正在同步边缘遥测…</div>
        </div>
      </div>

      <div class="toolbar">
        <div class="segmented" role="group" aria-label="时间范围">
          <button type="button" data-range="24h" aria-pressed="true">24h</button>
          <button type="button" data-range="7d" aria-pressed="false">7d</button>
          <button type="button" data-range="30d" aria-pressed="false">30d</button>
        </div>
        <button type="button" class="btn" id="demoBtn" title="切换真实数据与演示视图">演示视图</button>
        <button type="button" class="btn btn-icon" id="themeBtn" aria-label="切换深浅主题" title="切换深浅主题">
          <svg class="icon" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>
        </button>
        <button type="button" class="btn btn-icon" id="refreshBtn" aria-label="刷新数据" title="刷新数据">
          <svg class="icon" viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>
        </button>
        <button type="button" class="btn btn-primary" id="verifyBtn">
          <svg class="icon" viewBox="0 0 24 24"><path d="M12 3l7 4v5c0 5-3.5 8-7 9-3.5-1-7-4-7-9V7l7-4z"/><path d="M9 12l2 2 4-4"/></svg>
          一键体检 Verify
        </button>
      </div>
    </div>
  </header>

  <main class="shell">
    <div class="banner" id="tokenBanner" hidden>
      <form class="token-form" id="tokenForm">
        <span>此面板已启用访问保护，请输入 DASHBOARD_TOKEN：</span>
        <input type="password" id="tokenInput" placeholder="输入访问令牌" autocomplete="off" />
        <button type="submit" class="btn btn-primary">解锁</button>
      </form>
    </div>

    <div class="banner" id="noticeBanner" hidden></div>

    <!-- Live Dual-CDN Route Topology -->
    <section class="topology-panel" aria-label="双 CDN 分流拓扑">
      <div class="topo-node">
        <div class="topo-node-head">
          <span>GeoDNS 分线路解析</span>
          <span class="pill pill-muted mono">Type D</span>
        </div>
        <div class="topo-node-meta mono">${safeDomain} · 5m 时间桶</div>
      </div>

      <div class="topo-arrow" aria-hidden="true">
        <svg class="icon" viewBox="0 0 24 24"><path d="M5 12h14M13 6l6 6-6 6"/></svg>
      </div>

      <div class="topo-lanes">
        <div class="topo-lane">
          <div class="topo-lane-left">
            <span class="lane-dot" style="background:var(--cn)"></span>
            <strong>中国内地 · 腾讯云 CDN</strong>
          </div>
          <span class="pill pill-muted num" id="topoCnBadge">待接入</span>
        </div>
        <div class="topo-lane">
          <div class="topo-lane-left">
            <span class="lane-dot" style="background:var(--cf)"></span>
            <strong>海外全球 · Cloudflare Edge</strong>
          </div>
          <span class="pill pill-cf num" id="topoCfBadge">在线</span>
        </div>
      </div>

      <div class="topo-arrow" aria-hidden="true">
        <svg class="icon" viewBox="0 0 24 24"><path d="M5 12h14M13 6l6 6-6 6"/></svg>
      </div>

      <div class="topo-node">
        <div class="topo-node-head">
          <span>Private R2 Bucket</span>
          <span class="pill pill-good">私有零出口费</span>
        </div>
        <div class="topo-node-meta mono" id="topoOriginMeta">Worker Binding · $0 Egress</div>
      </div>
    </section>

    <!-- 4-column unified telemetry strip -->
    <section class="kpi-strip" aria-label="核心指标">
      <div class="kpi-cell">
        <div class="kpi-top">
          <span>周期总流量</span>
          <span class="mono" style="color:var(--fg-muted)" id="kpiRangeTag">24h</span>
        </div>
        <div class="kpi-val num" id="kpiTotalFlux">—</div>
        <div>
          <div class="mini-bar">
            <span id="kpiFluxCnBar" style="background:var(--cn);width:0%"></span>
            <span id="kpiFluxCfBar" style="background:var(--cf);width:0%"></span>
          </div>
          <div class="kpi-foot num" style="margin-top:6px">
            <span id="kpiFluxCnText">境内 —</span>
            <span id="kpiFluxCfText">境外 —</span>
          </div>
        </div>
      </div>

      <div class="kpi-cell">
        <div class="kpi-top">
          <span>综合缓存命中率</span>
          <span class="mono" style="color:var(--fg-muted)">Edge Hit</span>
        </div>
        <div class="kpi-val num" id="kpiHitRate">—</div>
        <div>
          <div class="mini-bar">
            <span id="kpiHitBar" style="background:var(--ok);width:0%"></span>
          </div>
          <div class="kpi-foot num" style="margin-top:6px">
            <span id="kpiHitCnText">境内 —</span>
            <span id="kpiHitCfText">境外 —</span>
          </div>
        </div>
      </div>

      <div class="kpi-cell">
        <div class="kpi-top">
          <span>403 盗链拦截</span>
          <span class="mono" style="color:var(--fg-muted)">WAF / Sign</span>
        </div>
        <div class="kpi-val num" id="kpiDenied">—</div>
        <div>
          <div class="mini-bar">
            <span id="kpiDenyBar" style="background:var(--err);width:0%"></span>
          </div>
          <div class="kpi-foot num" style="margin-top:6px">
            <span id="kpiDeniedRate">拦截占比 —</span>
            <span id="kpiDeniedTop">正常</span>
          </div>
        </div>
      </div>

      <div class="kpi-cell">
        <div class="kpi-top">
          <span>本月预估费用</span>
          <span class="mono" style="color:var(--fg-muted)">CNY</span>
        </div>
        <div class="kpi-val num" id="kpiCost">—</div>
        <div>
          <div class="mini-bar">
            <span id="kpiQuotaBar" style="background:var(--origin);width:0%"></span>
          </div>
          <div class="kpi-foot num" style="margin-top:6px">
            <span>R2 $0 · CF $0</span>
            <span id="kpiQuotaText">警戒线 100 GB</span>
          </div>
        </div>
      </div>
    </section>

    <!-- Traffic chart + Origin/Security panel -->
    <section class="split-grid">
      <div class="panel">
        <div class="panel-head">
          <h2>流量与回源趋势</h2>
          <div class="legend">
            <span class="legend-item"><span class="swatch" style="background:var(--cn)"></span>腾讯云边缘</span>
            <span class="legend-item"><span class="swatch" style="background:var(--cf)"></span>CF 边缘</span>
            <span class="legend-item"><span class="swatch" style="background:var(--origin)"></span>回源 MISS</span>
          </div>
        </div>
        <div class="chart-shell" id="trafficChart">
          <div class="empty-box">正在加载流量趋势…</div>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head">
          <h2>回源效率与安全构成</h2>
          <button type="button" class="btn" id="syncTcBtn" style="height:28px;font-size:12px">同步腾讯云</button>
        </div>

        <div class="kv-compact num">
          <div class="kv-box">
            <div class="kv-box-label">腾讯云回源率</div>
            <div class="kv-box-val" id="originRateVal">—</div>
          </div>
          <div class="kv-box">
            <div class="kv-box-label">平均回源耗时</div>
            <div class="kv-box-val" id="originLatVal">—</div>
          </div>
        </div>

        <div class="divider"></div>

        <div class="metric-rows num" id="denyBreakdown">
          <div class="metric-row">
            <div class="metric-row-head"><span>缺少签名 (missing_sign)</span><strong>0</strong></div>
            <div class="mini-bar"><span style="background:var(--err);width:0%"></span></div>
          </div>
          <div class="metric-row">
            <div class="metric-row-head"><span>签名过期 (expired)</span><strong>0</strong></div>
            <div class="mini-bar"><span style="background:var(--warn);width:0%"></span></div>
          </div>
          <div class="metric-row">
            <div class="metric-row-head"><span>签名篡改 / 非法路径</span><strong>0</strong></div>
            <div class="mini-bar"><span style="background:var(--cn);width:0%"></span></div>
          </div>
        </div>
      </div>
    </section>

    <!-- Global & CN ISP Latency Matrix -->
    <section class="panel">
      <div class="panel-head">
        <h2>全球与国内分运营商访问速度</h2>
        <div class="toolbar">
          <div class="segmented" role="group" aria-label="拨测区域筛选">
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
              <th>节点 / 区域</th>
              <th>运营商 / 探针</th>
              <th>分流校验</th>
              <th>TTFB 延迟</th>
              <th>总耗时</th>
              <th>等级</th>
              <th>采集时间</th>
            </tr>
          </thead>
          <tbody id="probeTbody">
            <tr><td colspan="7"><div class="empty-box">正在加载拨测节点…</div></td></tr>
          </tbody>
        </table>
      </div>
      <div class="avg-bar num" id="avgStrip"></div>
    </section>

    <!-- 6-point Protocol Verification -->
    <section class="panel">
      <div class="panel-head">
        <h2>协议与安全体检 (Verify)</h2>
        <span class="subtitle num" id="verifyTime">尚未运行</span>
      </div>
      <div class="verify-grid" id="verifyGrid">
        <div class="empty-box" style="grid-column:1/-1;min-height:92px">
          <span>点击右上角「一键体检 Verify」立即校验未签名拦截、篡改/过期拦截、Range 206 与 CORS 响应头。</span>
        </div>
      </div>
    </section>

    <footer class="footer">
      <span>BubAI Dual-CDN Telemetry · Private R2 + Tencent CDN + Cloudflare Edge</span>
      <span>
        <a href="/api/docs" target="_blank" rel="noreferrer">OpenAPI Docs</a>
        &nbsp;·&nbsp;
        <a href="/api/openapi.json" target="_blank" rel="noreferrer">openapi.json</a>
        &nbsp;·&nbsp;
        <a href="/api/healthz" target="_blank" rel="noreferrer">healthz</a>
      </span>
    </footer>
  </main>

  <script>
    const REQUIRES_TOKEN = ${requiresTokenLiteral};
    const state = {
      range: '24h',
      scope: 'all',
      demo: false,
      token: localStorage.getItem('cdn_dash_token') || '',
      theme: localStorage.getItem('cdn_dash_theme') || (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'),
    };
    document.documentElement.dataset.theme = state.theme;

    const $ = (id) => document.getElementById(id);

    function fmtBytes(bytes) {
      if (!bytes || bytes <= 0) return '0 B';
      const units = ['B', 'KB', 'MB', 'GB', 'TB'];
      let i = 0, v = bytes;
      while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
      return v.toFixed(v >= 100 || i === 0 ? 0 : 2) + ' ' + units[i];
    }

    function fmtRelative(ms) {
      if (!ms) return '暂无';
      const d = Math.max(0, Math.floor((Date.now() - ms) / 1000));
      if (d < 60) return d + 's 前';
      if (d < 3600) return Math.floor(d / 60) + ' 分钟前';
      if (d < 86400) return Math.floor(d / 3600) + ' 小时前';
      return new Date(ms).toLocaleString();
    }

    function showNotice(msg, tone = 'ok') {
      const el = $('noticeBanner');
      el.hidden = !msg;
      el.dataset.tone = tone;
      el.textContent = msg || '';
    }

    function buildDemoData() {
      const nowSec = Math.floor(Date.now() / 1000);
      const baseHour = Math.floor(nowSec / 3600) * 3600;
      const hourly = [];
      for (let i = 23; i >= 0; i--) {
        const wave = 0.55 + 0.45 * Math.sin((24 - i) / 3.2);
        const cn = Math.round((420 + wave * 580) * 1024 * 1024);
        const cf = Math.round((240 + (1 - wave * 0.4) * 360) * 1024 * 1024);
        hourly.push({ hourTs: baseHour - i * 3600, cnBytes: cn, cfBytes: cf, originPullBytes: Math.round(cn * 0.022) });
      }
      const cnTotal = hourly.reduce((a, b) => a + b.cnBytes, 0);
      const cfTotal = hourly.reduce((a, b) => a + b.cfBytes, 0);
      const nowMs = Date.now();
      return {
        overview: {
          range: state.range,
          domain: '${safeDomain}',
          originDomain: 'r2-cdn.microvoid.io',
          integrations: { cfAnalytics: true, tencentCdn: true, tencentCat: true, cdnSigning: true },
          kpis: {
            totalFluxBytes: cnTotal + cfTotal,
            cnFluxBytes: cnTotal,
            overseasFluxBytes: cfTotal,
            overallHitRate: 97.1,
            cnHitRate: 98.3,
            overseasHitRate: 95.2,
            deniedTotal: 142,
            deniedRate: 0.08,
            estimatedMonthlyCostCny: 12.6,
            monthlyCnFluxLimitGb: 100,
            originPullRate: 1.9,
            avgOriginLatencyMs: 142,
          },
          deniedByReason: { missing_sign: 118, expired: 19, invalid_sign: 5 },
          hourly,
          lastVerify: {
            ok: true,
            targetDomain: '${safeDomain}',
            checkedAt: nowMs - 180000,
            checks: [
              { id: 'unsigned_403', label: '未签名直访拦截 (403)', ok: true, statusCode: 403, detail: '已拦截未签名请求' },
              { id: 'tampered_403', label: '签名篡改拦截 (403)', ok: true, statusCode: 403, detail: '已拒绝篡改签名' },
              { id: 'expired_403', label: '过期签名拦截 (403)', ok: true, statusCode: 403, detail: '已拒绝过期签名' },
              { id: 'signed_200', label: '合法签名命中 (200)', ok: true, statusCode: 200, detail: '200 OK (Cache Hit)' },
              { id: 'range_206', label: 'Range 拖动 (206)', ok: true, statusCode: 206, detail: '206 (bytes 0-255/10240)' },
              { id: 'cors_headers', label: 'CORS 跨域头完整', ok: true, statusCode: 200, detail: 'ACA-Origin: *' },
            ],
          },
          lastProbeAt: nowMs - 180000,
        },
        probes: {
          range: '24h',
          scope: state.scope,
          latestByNode: [
            { region: 'CN-East', city: '上海', isp: '中国电信', provider: 'tencent-cat', isChina: true, statusCode: 200, ttfbMs: 24, totalMs: 38, routingLabel: '腾讯云边缘', grade: 'good', checkedAt: nowMs - 180000 },
            { region: 'CN-North', city: '北京', isp: '中国联通', provider: 'tencent-cat', isChina: true, statusCode: 200, ttfbMs: 31, totalMs: 49, routingLabel: '腾讯云边缘', grade: 'good', checkedAt: nowMs - 180000 },
            { region: 'CN-South', city: '广州', isp: '中国移动', provider: 'tencent-cat', isChina: true, statusCode: 200, ttfbMs: 28, totalMs: 44, routingLabel: '腾讯云边缘', grade: 'good', checkedAt: nowMs - 180000 },
            { region: 'HK', city: 'Hong Kong', isp: 'Cloudflare', provider: 'globalping', isChina: false, statusCode: 200, ttfbMs: 35, totalMs: 52, routingLabel: 'CF Edge (HIT)', grade: 'good', checkedAt: nowMs - 180000 },
            { region: 'SG', city: 'Singapore', isp: 'Cloudflare', provider: 'globalping', isChina: false, statusCode: 200, ttfbMs: 42, totalMs: 66, routingLabel: 'CF Edge (HIT)', grade: 'good', checkedAt: nowMs - 180000 },
            { region: 'JP', city: 'Tokyo', isp: 'Cloudflare', provider: 'globalping', isChina: false, statusCode: 200, ttfbMs: 48, totalMs: 71, routingLabel: 'CF Edge (HIT)', grade: 'good', checkedAt: nowMs - 180000 },
            { region: 'US-West', city: 'Los Angeles', isp: 'Cloudflare', provider: 'globalping', isChina: false, statusCode: 200, ttfbMs: 39, totalMs: 61, routingLabel: 'CF Edge (HIT)', grade: 'good', checkedAt: nowMs - 180000 },
            { region: 'EU-Central', city: 'Frankfurt', isp: 'Cloudflare', provider: 'globalping', isChina: false, statusCode: 200, ttfbMs: 44, totalMs: 68, routingLabel: 'CF Edge (HIT)', grade: 'good', checkedAt: nowMs - 180000 },
          ].filter((n) => state.scope === 'all' || (state.scope === 'cn' ? n.isChina : !n.isChina)),
          regionAverages: [
            { group: '中国内地', avgTtfbMs: 28, avgTotalMs: 44, sampleCount: 36 },
            { group: '亚太', avgTtfbMs: 42, avgTotalMs: 63, sampleCount: 36 },
            { group: '欧美', avgTtfbMs: 42, avgTotalMs: 65, sampleCount: 24 },
          ],
        },
      };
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
        wrap.innerHTML =
          '<div class="empty-box">' +
            '<span>当前周期暂无实时流量数据</span>' +
            '<span style="max-width:440px">绑定 CF Analytics Engine 或配置 TENCENT_SECRET_ID 后自动汇聚；也可点击顶部「演示视图」预览完整图表效果。</span>' +
          '</div>';
        return;
      }

      const maxVal = Math.max(1, ...hourly.map((h) => h.cnBytes + h.cfBytes));
      const W = 720, H = 216, padL = 52, padR = 12, padT = 14, padB = 26;
      const plotW = W - padL - padR, plotH = H - padT - padB;
      const step = plotW / hourly.length;
      const barW = Math.max(5, Math.min(22, step * 0.62));

      const grid = [0, 0.5, 1].map((r) => {
        const y = padT + plotH * (1 - r);
        return '<line x1="' + padL + '" y1="' + y.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + y.toFixed(1) + '" stroke="var(--border)" stroke-dasharray="2,4" />' +
          '<text x="' + (padL - 8) + '" y="' + (y + 3.5).toFixed(1) + '" text-anchor="end" font-size="10.5" font-family="var(--font-mono)" fill="var(--fg-muted)">' + fmtBytes(maxVal * r) + '</text>';
      }).join('');

      let bars = '';
      let labels = '';
      const labelStep = Math.max(1, Math.ceil(hourly.length / 6));
      for (let i = 0; i < hourly.length; i++) {
        const pt = hourly[i];
        const x = padL + i * step + (step - barW) / 2;
        const cnH = (pt.cnBytes / maxVal) * plotH;
        const cfH = (pt.cfBytes / maxVal) * plotH;
        const yCn = padT + plotH - cnH;
        const yCf = yCn - cfH;
        const tLabel = new Date(pt.hourTs * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        bars += '<g class="bar-col" data-idx="' + i + '" style="cursor:crosshair">' +
          '<rect x="' + (padL + i * step).toFixed(1) + '" y="' + padT + '" width="' + step.toFixed(1) + '" height="' + plotH + '" fill="transparent" />' +
          (cnH > 0 ? '<rect x="' + x.toFixed(1) + '" y="' + yCn.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + cnH.toFixed(1) + '" rx="2" fill="var(--cn)" />' : '') +
          (cfH > 0 ? '<rect x="' + x.toFixed(1) + '" y="' + yCf.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + cfH.toFixed(1) + '" rx="2" fill="var(--cf)" />' : '') +
        '</g>';
        if (i % labelStep === 0 || i === hourly.length - 1) {
          labels += '<text x="' + (x + barW / 2).toFixed(1) + '" y="' + (H - 6) + '" text-anchor="middle" font-size="10.5" font-family="var(--font-mono)" fill="var(--fg-muted)">' + tLabel + '</text>';
        }
      }

      wrap.innerHTML =
        '<svg class="chart-svg" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="境内外合并流量柱状图">' + grid + bars + labels + '</svg>' +
        '<div class="chart-tooltip num" id="chartTip"></div>';

      const tip = $('chartTip');
      wrap.querySelectorAll('.bar-col').forEach((g) => {
        g.addEventListener('mouseenter', () => {
          const pt = hourly[Number(g.dataset.idx)];
          const t = new Date(pt.hourTs * 1000).toLocaleString([], { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
          tip.innerHTML =
            '<div class="mono" style="color:var(--fg-muted);margin-bottom:4px">' + t + '</div>' +
            '<div style="display:flex;justify-content:space-between;gap:12px"><span style="color:var(--cn)">腾讯云边缘</span><strong>' + fmtBytes(pt.cnBytes) + '</strong></div>' +
            '<div style="display:flex;justify-content:space-between;gap:12px"><span style="color:var(--cf)">CF 边缘</span><strong>' + fmtBytes(pt.cfBytes) + '</strong></div>' +
            '<div style="display:flex;justify-content:space-between;gap:12px"><span style="color:var(--origin)">回源 MISS</span><strong>' + fmtBytes(pt.originPullBytes) + '</strong></div>';
          tip.style.display = 'block';
        });
        g.addEventListener('mousemove', (e) => {
          const rect = wrap.getBoundingClientRect();
          const left = Math.min(rect.width - 170, Math.max(8, e.clientX - rect.left + 12));
          const top = Math.max(8, e.clientY - rect.top - 78);
          tip.style.left = left + 'px';
          tip.style.top = top + 'px';
        });
        g.addEventListener('mouseleave', () => { tip.style.display = 'none'; });
      });
    }

    function renderVerify(v) {
      const grid = $('verifyGrid');
      if (!v) return;
      $('verifyTime').textContent = '上次运行：' + fmtRelative(v.checkedAt);
      const okSvg = '<svg class="icon verify-ic" viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg>';
      const errSvg = '<svg class="icon verify-ic" viewBox="0 0 24 24"><path d="M18 6L6 18M6 6l12 12"/></svg>';
      grid.innerHTML = v.checks.map((c) => (
        '<div class="verify-item" data-ok="' + c.ok + '">' +
          '<div class="verify-left">' +
            (c.ok ? okSvg : errSvg) +
            '<div><div class="verify-title">' + c.label + '</div><div class="verify-detail">' + c.detail + '</div></div>' +
          '</div>' +
          (c.statusCode ? '<span class="code-chip">' + c.statusCode + '</span>' : '') +
        '</div>'
      )).join('');
    }

    function renderProbes(data) {
      const tbody = $('probeTbody');
      const avg = $('avgStrip');
      if (!data.latestByNode.length) {
        tbody.innerHTML =
          '<tr><td colspan="7"><div class="empty-box">' +
            '<span>暂无拨测节点样本</span>' +
            '<span>点击右上角「立即拨测」运行免费 Globalping 全球节点测速，或点击顶部「演示视图」预览效果。</span>' +
          '</div></td></tr>';
        avg.innerHTML = '';
        return;
      }

      const maxTtfb = Math.max(120, ...data.latestByNode.map((n) => n.ttfbMs));
      const gradeText = { good: '优', fair: '良', poor: '慢', down: '异常' };
      const barColor = { good: 'var(--ok)', fair: 'var(--warn)', poor: 'var(--err)', down: 'var(--err)' };

      tbody.innerHTML = data.latestByNode.map((n) => {
        const pct = Math.min(100, Math.max(6, Math.round((n.ttfbMs / maxTtfb) * 100)));
        const routeClass = n.isChina && n.routingLabel.includes('腾讯') ? 'pill-cn' : 'pill-cf';
        return '<tr>' +
          '<td><strong>' + n.city + '</strong> <span class="mono" style="color:var(--fg-muted);margin-left:4px">' + n.region + '</span></td>' +
          '<td>' + n.isp + ' <span class="mono" style="color:var(--fg-muted)">· ' + n.provider + '</span></td>' +
          '<td><span class="pill ' + routeClass + '">' + n.routingLabel + '</span></td>' +
          '<td class="num"><div class="latency-cell"><strong style="min-width:52px">' + n.ttfbMs + ' ms</strong><div class="latency-track"><div class="latency-fill" style="width:' + pct + '%;background:' + barColor[n.grade] + '"></div></div></div></td>' +
          '<td class="num" style="color:var(--fg-secondary)">' + n.totalMs + ' ms</td>' +
          '<td><span class="pill pill-' + n.grade + '">' + gradeText[n.grade] + '</span></td>' +
          '<td class="num" style="color:var(--fg-muted)">' + fmtRelative(n.checkedAt) + '</td>' +
        '</tr>';
      }).join('');

      avg.innerHTML = data.regionAverages.map((g) => (
        '<span>' + g.group + ' 均值 TTFB <strong>' + g.avgTtfbMs + ' ms</strong> · 总耗时 <strong>' + g.avgTotalMs + ' ms</strong> (' + g.sampleCount + ' 样本)</span>'
      )).join('');
    }

    function applyData(ov, pr) {
      const k = ov.kpis;
      $('kpiRangeTag').textContent = state.range;
      $('kpiTotalFlux').textContent = fmtBytes(k.totalFluxBytes);
      const cnPct = k.totalFluxBytes > 0 ? Math.round((k.cnFluxBytes / k.totalFluxBytes) * 100) : 0;
      const cfPct = k.totalFluxBytes > 0 ? 100 - cnPct : 0;
      $('kpiFluxCnBar').style.width = cnPct + '%';
      $('kpiFluxCfBar').style.width = cfPct + '%';
      $('kpiFluxCnText').textContent = '境内 ' + fmtBytes(k.cnFluxBytes);
      $('kpiFluxCfText').textContent = '境外 ' + fmtBytes(k.overseasFluxBytes);

      $('kpiHitRate').textContent = k.overallHitRate.toFixed(1) + '%';
      $('kpiHitBar').style.width = Math.min(100, k.overallHitRate) + '%';
      $('kpiHitCnText').textContent = '境内 ' + k.cnHitRate.toFixed(1) + '%';
      $('kpiHitCfText').textContent = '境外 ' + k.overseasHitRate.toFixed(1) + '%';

      $('kpiDenied').textContent = String(k.deniedTotal);
      $('kpiDenyBar').style.width = Math.min(100, k.deniedRate * 10) + '%';
      $('kpiDeniedRate').textContent = '占比 ' + k.deniedRate.toFixed(2) + '%';
      $('kpiDeniedTop').textContent = k.deniedRate > 5 ? '偏高' : '正常';

      $('kpiCost').textContent = '¥' + k.estimatedMonthlyCostCny.toFixed(2);
      const cnGb = k.cnFluxBytes / (1024 ** 3);
      $('kpiQuotaBar').style.width = Math.min(100, Math.round((cnGb / Math.max(1, k.monthlyCnFluxLimitGb)) * 100)) + '%';
      $('kpiQuotaText').textContent = '警戒线 ' + k.monthlyCnFluxLimitGb + ' GB';

      $('originRateVal').textContent = k.originPullRate + '%';
      $('originLatVal').textContent = k.avgOriginLatencyMs + ' ms';

      const d = ov.deniedByReason || {};
      const mSign = d.missing_sign || 0;
      const exp = d.expired || 0;
      const bad = (d.invalid_sign || 0) + (d.bad_prefix || 0) + (d.bad_format || 0);
      const dMax = Math.max(1, mSign + exp + bad);
      $('denyBreakdown').innerHTML =
        '<div class="metric-row"><div class="metric-row-head"><span>缺少签名 (missing_sign)</span><strong>' + mSign + '</strong></div><div class="mini-bar"><span style="background:var(--err);width:' + Math.round((mSign / dMax) * 100) + '%"></span></div></div>' +
        '<div class="metric-row"><div class="metric-row-head"><span>签名过期 (expired)</span><strong>' + exp + '</strong></div><div class="mini-bar"><span style="background:var(--warn);width:' + Math.round((exp / dMax) * 100) + '%"></span></div></div>' +
        '<div class="metric-row"><div class="metric-row-head"><span>签名篡改 / 非法路径</span><strong>' + bad + '</strong></div><div class="mini-bar"><span style="background:var(--cn);width:' + Math.round((bad / dMax) * 100) + '%"></span></div></div>';

      const cnBadge = $('topoCnBadge');
      if (ov.integrations.tencentCdn) {
        cnBadge.className = 'pill pill-cn num';
        cnBadge.textContent = fmtBytes(k.cnFluxBytes) + ' · 命中 ' + k.cnHitRate.toFixed(1) + '%';
      } else {
        cnBadge.className = 'pill pill-muted';
        cnBadge.textContent = '未配置 AK/SK';
      }

      const cfBadge = $('topoCfBadge');
      cfBadge.textContent = ov.integrations.cfAnalytics
        ? fmtBytes(k.overseasFluxBytes) + ' · 命中 ' + k.overseasHitRate.toFixed(1) + '%'
        : '在线 · 待绑 Analytics';

      if (ov.originDomain) {
        $('topoOriginMeta').textContent = ov.originDomain + ' · $0 Egress';
      }

      $('statusMeta').textContent =
        (state.demo ? '演示视图（合成数据）' : '实时遥测') +
        ' · 最近拨测: ' + fmtRelative(ov.lastProbeAt);
      $('globalDot').dataset.state = ov.lastVerify && !ov.lastVerify.ok ? 'warn' : 'ok';

      renderChart(ov.hourly);
      if (ov.lastVerify) renderVerify(ov.lastVerify);
      renderProbes(pr);
    }

    async function loadAll() {
      if (state.demo) {
        const d = buildDemoData();
        applyData(d.overview, d.probes);
        showNotice('当前处于「演示视图」（合成样本），点击顶部「演示视图」按钮切回真实线上数据。', 'info');
        return;
      }
      try {
        const [ov, pr] = await Promise.all([
          api('/api/overview?range=' + state.range),
          api('/api/probes?range=' + (state.range === '30d' ? '7d' : state.range) + '&scope=' + state.scope),
        ]);
        $('tokenBanner').hidden = true;
        applyData(ov, pr);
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

    $('demoBtn').addEventListener('click', () => {
      state.demo = !state.demo;
      $('demoBtn').classList.toggle('btn-active', state.demo);
      if (!state.demo) showNotice('');
      loadAll();
    });

    $('themeBtn').addEventListener('click', () => {
      state.theme = state.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = state.theme;
      localStorage.setItem('cdn_dash_theme', state.theme);
    });

    $('refreshBtn').addEventListener('click', () => { showNotice(''); loadAll(); });

    $('verifyBtn').addEventListener('click', async () => {
      const btn = $('verifyBtn');
      btn.disabled = true;
      state.demo = false;
      $('demoBtn').classList.remove('btn-active');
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
      state.demo = false;
      $('demoBtn').classList.remove('btn-active');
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
