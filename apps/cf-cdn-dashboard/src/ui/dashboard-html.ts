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
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600&display=swap" rel="stylesheet" />
  <style>
    :root,
    [data-theme="dark"] {
      color-scheme: dark;
      --bg: #0a0b0d;
      --rail: #0f1115;
      --surface: #14171d;
      --surface-2: #1a1e26;
      --hover: #202530;
      --border: rgba(255, 255, 255, 0.075);
      --border-strong: rgba(255, 255, 255, 0.14);
      --fg: #f4f5f7;
      --fg-2: #9ba3b0;
      --fg-3: #636b78;
      --brand: #d7f037;
      --brand-fg: #0b0c0e;
      --brand-soft: rgba(215, 240, 55, 0.12);
      --cn: #38bdf8;
      --cn-soft: rgba(56, 189, 248, 0.14);
      --cf: #34d399;
      --cf-soft: rgba(52, 211, 153, 0.14);
      --origin: #fbbf24;
      --origin-soft: rgba(251, 191, 36, 0.14);
      --err: #fb7185;
      --err-soft: rgba(251, 113, 133, 0.14);
      --ok: #34d399;
      --ok-soft: rgba(52, 211, 153, 0.14);
      --map-land: rgba(255, 255, 255, 0.08);
      --map-grid: rgba(255, 255, 255, 0.035);
      --focus: 0 0 0 2px var(--bg), 0 0 0 4px var(--brand);
      --radius: 12px;
      --radius-sm: 8px;
      --font-sans: "Inter", -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", sans-serif;
      --font-mono: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
    }

    [data-theme="light"] {
      color-scheme: light;
      --bg: #f7f6f2;
      --rail: #f0eee8;
      --surface: #ffffff;
      --surface-2: #f4f3ee;
      --hover: #eae8e1;
      --border: rgba(15, 23, 42, 0.085);
      --border-strong: rgba(15, 23, 42, 0.16);
      --fg: #111318;
      --fg-2: #4b5563;
      --fg-3: #6b7280;
      --brand: #111318;
      --brand-fg: #ffffff;
      --brand-soft: rgba(17, 19, 24, 0.08);
      --cn: #0284c7;
      --cn-soft: rgba(2, 132, 199, 0.11);
      --cf: #059669;
      --cf-soft: rgba(5, 150, 105, 0.11);
      --origin: #d97706;
      --origin-soft: rgba(217, 119, 6, 0.12);
      --err: #e11d48;
      --err-soft: rgba(225, 29, 72, 0.11);
      --ok: #059669;
      --ok-soft: rgba(5, 150, 105, 0.11);
      --map-land: rgba(15, 23, 42, 0.09);
      --map-grid: rgba(15, 23, 42, 0.045);
      --focus: 0 0 0 2px var(--bg), 0 0 0 4px var(--cn);
    }

    * { box-sizing: border-box; }
    ::selection { background: var(--brand-soft); color: var(--fg); }

    html, body {
      height: 100%;
      margin: 0;
      background: var(--bg);
      color: var(--fg);
      font-family: var(--font-sans);
      font-size: 13.5px;
      line-height: 1.48;
      -webkit-font-smoothing: antialiased;
    }

    .num { font-variant-numeric: tabular-nums; }
    .mono { font-family: var(--font-mono); font-size: 12px; }
    .icon {
      width: 15px;
      height: 15px;
      stroke: currentColor;
      fill: none;
      stroke-width: 1.65;
      stroke-linecap: round;
      stroke-linejoin: round;
      flex: none;
    }

    /* App Workspace Shell: Fixed Left Rail + Scrollable Focused Canvas */
    .workspace {
      display: grid;
      grid-template-columns: 236px minmax(0, 1fr);
      min-height: 100vh;
    }

    .rail {
      position: sticky;
      top: 0;
      height: 100vh;
      background: var(--rail);
      border-right: 1px solid var(--border);
      padding: 18px 14px;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      gap: 16px;
      overflow-y: auto;
    }

    .rail-brand {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 4px 6px 14px;
      border-bottom: 1px solid var(--border);
    }

    .brand-badge {
      width: 28px;
      height: 28px;
      border-radius: 7px;
      background: var(--brand);
      color: var(--brand-fg);
      display: grid;
      place-items: center;
      font-weight: 700;
      font-size: 13px;
      letter-spacing: -0.04em;
      flex: none;
    }

    .brand-name { font-size: 14px; font-weight: 600; letter-spacing: -0.02em; }
    .brand-domain { font-family: var(--font-mono); font-size: 11px; color: var(--fg-3); margin-top: 1px; }

    .nav-list {
      margin-top: 12px;
      display: grid;
      gap: 4px;
    }

    .nav-btn {
      width: 100%;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 9px 10px;
      border: 1px solid transparent;
      border-radius: var(--radius-sm);
      background: transparent;
      color: var(--fg-2);
      font: inherit;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      transition: background 140ms ease, color 140ms ease, border-color 140ms ease;
      text-align: left;
    }

    .nav-btn:hover { background: var(--hover); color: var(--fg); }
    .nav-btn[aria-current="page"] {
      background: var(--surface);
      color: var(--fg);
      border-color: var(--border-strong);
    }

    .nav-btn-left { display: flex; align-items: center; gap: 9px; }
    .kbd {
      font-family: var(--font-mono);
      font-size: 10.5px;
      color: var(--fg-3);
      padding: 1px 5px;
      border-radius: 4px;
      border: 1px solid var(--border);
    }

    .rail-section {
      margin-top: 18px;
      padding-top: 14px;
      border-top: 1px solid var(--border);
    }

    .rail-status {
      display: grid;
      gap: 8px;
      padding: 10px;
      border-radius: var(--radius-sm);
      background: var(--surface);
      border: 1px solid var(--border);
      font-size: 12px;
    }

    .status-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      color: var(--fg-2);
    }

    .dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      display: inline-block;
      margin-right: 6px;
    }
    .dot-ok { background: var(--ok); }
    .dot-warn { background: var(--origin); }
    .dot-muted { background: var(--fg-3); }

    .rail-footer {
      display: grid;
      gap: 8px;
      padding-top: 12px;
      border-top: 1px solid var(--border);
    }

    .mode-switch {
      display: grid;
      grid-template-columns: 1fr 1fr;
      padding: 2px;
      border-radius: var(--radius-sm);
      background: var(--bg);
      border: 1px solid var(--border);
    }
    .mode-switch button {
      border: 0;
      background: transparent;
      color: var(--fg-3);
      font: inherit;
      font-size: 11.5px;
      font-weight: 500;
      padding: 5px 6px;
      border-radius: 6px;
      cursor: pointer;
    }
    .mode-switch button[aria-pressed="true"] {
      background: var(--surface-2);
      color: var(--fg);
    }

    .rail-links {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 2px;
      font-size: 11.5px;
      color: var(--fg-3);
    }
    .rail-links a { color: var(--fg-2); text-decoration: none; }
    .rail-links a:hover { color: var(--fg); text-decoration: underline; text-underline-offset: 3px; }

    /* Main Content Area */
    .main {
      display: flex;
      flex-direction: column;
      min-width: 0;
    }

    .topbar {
      position: sticky;
      top: 0;
      z-index: 20;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 14px 28px;
      background: color-mix(in srgb, var(--bg) 88%, transparent);
      backdrop-filter: blur(12px);
      border-bottom: 1px solid var(--border);
    }

    .topbar-left {
      display: flex;
      align-items: center;
      gap: 12px;
    }

    h1 {
      margin: 0;
      font-size: 17px;
      font-weight: 600;
      letter-spacing: -0.025em;
    }

    .live-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 9px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 500;
      background: var(--ok-soft);
      color: var(--ok);
    }
    .live-pill[data-mode="demo"] { background: var(--origin-soft); color: var(--origin); }

    .topbar-actions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }

    .segmented {
      display: inline-flex;
      padding: 2px;
      border-radius: var(--radius-sm);
      background: var(--surface);
      border: 1px solid var(--border);
    }
    .segmented button {
      border: 0;
      background: transparent;
      color: var(--fg-3);
      font: inherit;
      font-size: 12px;
      font-weight: 500;
      padding: 5px 10px;
      border-radius: 6px;
      cursor: pointer;
    }
    .segmented button[aria-pressed="true"] {
      background: var(--surface-2);
      color: var(--fg);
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
      background: var(--surface);
      color: var(--fg);
      font: inherit;
      font-size: 12.5px;
      font-weight: 500;
      cursor: pointer;
      transition: background 140ms ease, border-color 140ms ease, opacity 140ms ease;
      white-space: nowrap;
    }
    .btn:hover:not(:disabled) { background: var(--hover); border-color: var(--border-strong); }
    .btn:disabled { opacity: 0.48; cursor: not-allowed; }
    .btn-icon { width: 32px; padding: 0; }
    .btn-brand {
      background: var(--brand);
      border-color: var(--brand);
      color: var(--brand-fg);
      font-weight: 600;
    }
    .btn-brand:hover:not(:disabled) { filter: brightness(0.94); }

    button:focus-visible, input:focus-visible { outline: none; box-shadow: var(--focus); }

    .content {
      padding: 22px 28px 48px;
      display: grid;
      gap: 18px;
      max-width: 1360px;
      width: 100%;
    }

    .banner {
      padding: 10px 14px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border);
      background: var(--surface);
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      font-size: 12.5px;
    }
    .banner[data-tone="ok"] { border-color: var(--ok); background: var(--ok-soft); color: var(--ok); }
    .banner[data-tone="err"] { border-color: var(--err); background: var(--err-soft); color: var(--err); }
    .banner[data-tone="info"] { border-color: var(--border-strong); background: var(--surface-2); color: var(--fg-2); }
    .banner[hidden] { display: none; }

    .view[hidden] { display: none; }

    /* OVERVIEW VIEW: Asymmetric Observatory Bento */
    .overview-hero {
      display: grid;
      grid-template-columns: minmax(0, 1.55fr) minmax(0, 1fr);
      gap: 16px;
    }

    .panel {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 18px 20px;
      min-width: 0;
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
      font-size: 14px;
      font-weight: 600;
      letter-spacing: -0.015em;
    }

    .sub { font-size: 12px; color: var(--fg-3); }

    /* Interactive Edge Map */
    .map-stage {
      position: relative;
      height: 276px;
      border-radius: 10px;
      background: var(--bg);
      border: 1px solid var(--border);
      overflow: hidden;
    }
    .map-svg { width: 100%; height: 100%; display: block; }
    .map-node { cursor: pointer; }
    .map-node:hover .node-core { r: 6.5; }

    .map-overlay-legend {
      position: absolute;
      left: 12px;
      bottom: 12px;
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      padding: 6px 10px;
      border-radius: 8px;
      background: color-mix(in srgb, var(--surface) 88%, transparent);
      border: 1px solid var(--border);
      font-size: 11px;
      color: var(--fg-2);
    }

    .map-readout {
      position: absolute;
      right: 12px;
      top: 12px;
      padding: 8px 11px;
      border-radius: 8px;
      background: color-mix(in srgb, var(--surface) 92%, transparent);
      border: 1px solid var(--border-strong);
      font-size: 11.5px;
      min-width: 170px;
    }

    /* Right Telemetry Stack */
    .telemetry-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10px;
    }

    .stat-tile {
      padding: 14px 15px;
      border-radius: 10px;
      background: var(--bg);
      border: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      gap: 8px;
    }

    .stat-label { font-size: 11.5px; color: var(--fg-2); font-weight: 500; }
    .stat-num { font-size: 24px; font-weight: 600; letter-spacing: -0.03em; line-height: 1.1; }
    .stat-foot { font-size: 11px; color: var(--fg-3); display: flex; justify-content: space-between; gap: 6px; }

    .bar-track {
      height: 4px;
      border-radius: 2px;
      background: var(--surface-2);
      overflow: hidden;
      display: flex;
    }
    .bar-track > span { height: 100%; transition: width 220ms ease; }

    /* Traffic Chart */
    .chart-shell {
      position: relative;
      height: 220px;
      width: 100%;
    }
    .chart-svg { width: 100%; height: 100%; display: block; }
    .chart-tip {
      position: absolute;
      display: none;
      pointer-events: none;
      padding: 8px 11px;
      border-radius: 8px;
      background: var(--surface-2);
      border: 1px solid var(--border-strong);
      font-size: 11.5px;
      min-width: 162px;
      box-shadow: 0 12px 28px rgba(0, 0, 0, 0.32);
      z-index: 10;
    }

    /* PROBES VIEW: Master-Detail Split with Timing Waterfall */
    .master-detail {
      display: grid;
      grid-template-columns: minmax(0, 1.55fr) minmax(300px, 1fr);
      gap: 16px;
      align-items: start;
    }

    .table-wrap { overflow-x: auto; margin: 0 -20px; padding: 0 20px; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th {
      text-align: left;
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--fg-3);
      padding: 8px 10px;
      border-bottom: 1px solid var(--border);
      white-space: nowrap;
    }
    td {
      padding: 11px 10px;
      border-bottom: 1px solid var(--border);
      white-space: nowrap;
      vertical-align: middle;
    }
    tbody tr { cursor: pointer; transition: background 120ms ease; }
    tbody tr:hover td { background: var(--hover); }
    tbody tr[data-selected="true"] td { background: var(--surface-2); }
    tbody tr:last-child td { border-bottom: 0; }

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
    .pill-fair { background: var(--origin-soft); color: var(--origin); }
    .pill-poor, .pill-down { background: var(--err-soft); color: var(--err); }
    .pill-cn { background: var(--cn-soft); color: var(--cn); }
    .pill-cf { background: var(--cf-soft); color: var(--cf); }
    .pill-muted { background: var(--surface-2); color: var(--fg-2); }

    /* Waterfall Inspector */
    .waterfall { display: grid; gap: 12px; }
    .wf-row { display: grid; gap: 5px; }
    .wf-head { display: flex; justify-content: space-between; font-size: 12px; color: var(--fg-2); }
    .wf-head strong { color: var(--fg); }
    .wf-track {
      position: relative;
      height: 10px;
      border-radius: 5px;
      background: var(--bg);
      border: 1px solid var(--border);
      overflow: hidden;
    }
    .wf-seg {
      position: absolute;
      top: 0;
      bottom: 0;
      border-radius: 4px;
    }

    .detail-kv {
      margin-top: 14px;
      padding-top: 12px;
      border-top: 1px solid var(--border);
      display: grid;
      gap: 8px;
      font-size: 12px;
    }
    .detail-kv-row { display: flex; justify-content: space-between; gap: 12px; color: var(--fg-2); }
    .detail-kv-row strong { color: var(--fg); font-weight: 500; }

    /* SECURITY & VERIFY VIEW */
    .verify-list { display: grid; gap: 10px; }
    .verify-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 13px 15px;
      border-radius: 10px;
      background: var(--bg);
      border: 1px solid var(--border);
    }
    .verify-row-left { display: flex; align-items: flex-start; gap: 10px; min-width: 0; }
    .verify-row[data-ok="true"] .v-ic { color: var(--ok); }
    .verify-row[data-ok="false"] .v-ic { color: var(--err); }
    .verify-row-right { display: flex; align-items: center; gap: 8px; flex: none; }

    .empty-box {
      min-height: 160px;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 10px;
      text-align: center;
      color: var(--fg-3);
      font-size: 12.5px;
      padding: 20px;
    }

    .token-form { display: flex; align-items: center; gap: 8px; width: 100%; }
    .token-form input {
      flex: 1;
      max-width: 280px;
      height: 32px;
      padding: 0 10px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border-strong);
      background: var(--bg);
      color: var(--fg);
      font: inherit;
    }

    @media (max-width: 1080px) {
      .workspace { grid-template-columns: 1fr; }
      .rail {
        position: static;
        height: auto;
        border-right: 0;
        border-bottom: 1px solid var(--border);
        padding: 12px 16px;
      }
      .rail-section { display: none; }
      .nav-list { grid-template-columns: repeat(3, minmax(0, 1fr)); }
      .kbd { display: none; }
      .overview-hero, .master-detail { grid-template-columns: 1fr; }
    }

    @media (max-width: 640px) {
      .topbar, .content { padding-left: 14px; padding-right: 14px; }
      .telemetry-grid { grid-template-columns: 1fr; }
      .map-readout { position: static; margin: 10px; }
      .map-stage { height: auto; }
      .map-svg { height: 220px; }
    }
  </style>
</head>
<body>
  <div class="workspace">
    <!-- Left Navigation Rail -->
    <aside class="rail">
      <div>
        <div class="rail-brand">
          <div class="brand-badge">B</div>
          <div style="min-width:0">
            <div class="brand-name">BubAI Edge CDN</div>
            <div class="brand-domain">${safeDomain}</div>
          </div>
        </div>

        <nav class="nav-list" aria-label="主导航">
          <button type="button" class="nav-btn" data-view="overview" aria-current="page">
            <span class="nav-btn-left">
              <svg class="icon" viewBox="0 0 24 24"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>
              <span>总览拓扑</span>
            </span>
            <span class="kbd">1</span>
          </button>
          <button type="button" class="nav-btn" data-view="probes">
            <span class="nav-btn-left">
              <svg class="icon" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>
              <span>全球拨测</span>
            </span>
            <span class="kbd">2</span>
          </button>
          <button type="button" class="nav-btn" data-view="security">
            <span class="nav-btn-left">
              <svg class="icon" viewBox="0 0 24 24"><path d="M12 3l7 4v5c0 5-3.5 8-7 9-3.5-1-7-4-7-9V7l7-4z"/><path d="M9 12l2 2 4-4"/></svg>
              <span>安全与体检</span>
            </span>
            <span class="kbd">3</span>
          </button>
        </nav>

        <div class="rail-section">
          <div class="rail-status">
            <div class="status-row"><span><span class="dot dot-ok" id="dotCf"></span>CF Edge Worker</span><span class="mono" id="stCf">在线</span></div>
            <div class="status-row"><span><span class="dot dot-muted" id="dotTc"></span>腾讯云 CDN</span><span class="mono" id="stTc">待接入</span></div>
            <div class="status-row"><span><span class="dot dot-muted" id="dotCat"></span>腾讯云 CAT</span><span class="mono" id="stCat">未配置</span></div>
            <div class="status-row"><span><span class="dot dot-muted" id="dotSign"></span>Type D 验签</span><span class="mono" id="stSign">未配置</span></div>
          </div>
        </div>
      </div>

      <div class="rail-footer">
        <div class="mode-switch" role="group" aria-label="数据源切换">
          <button type="button" id="modeLiveBtn" aria-pressed="true">真实线上</button>
          <button type="button" id="modeDemoBtn" aria-pressed="false">演示预览</button>
        </div>
        <div class="rail-links">
          <a href="/api/docs" target="_blank" rel="noreferrer">OpenAPI Docs</a>
          <a href="/api/healthz" target="_blank" rel="noreferrer">healthz</a>
          <button type="button" class="btn btn-icon" id="themeBtn" style="height:26px;width:26px" aria-label="切换深浅主题" title="切换深浅主题">
            <svg class="icon" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2"/></svg>
          </button>
        </div>
      </div>
    </aside>

    <!-- Main Focused Canvas -->
    <div class="main">
      <header class="topbar">
        <div class="topbar-left">
          <h1 id="viewTitle">总览拓扑</h1>
          <span class="live-pill num" id="livePill" data-mode="live">
            <span class="dot dot-ok" style="margin:0"></span>
            <span id="livePillText">实时遥测</span>
          </span>
        </div>

        <div class="topbar-actions">
          <div class="segmented" role="group" aria-label="统计周期">
            <button type="button" data-range="24h" aria-pressed="true">24h</button>
            <button type="button" data-range="7d" aria-pressed="false">7d</button>
            <button type="button" data-range="30d" aria-pressed="false">30d</button>
          </div>
          <button type="button" class="btn" id="probeBtn">
            <svg class="icon" viewBox="0 0 24 24"><path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/></svg>
            立即拨测
          </button>
          <button type="button" class="btn btn-brand" id="verifyBtn">
            <svg class="icon" viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg>
            一键体检 Verify
          </button>
        </div>
      </header>

      <main class="content">
        <div class="banner" id="tokenBanner" hidden>
          <form class="token-form" id="tokenForm">
            <span>请输入 DASHBOARD_TOKEN 解锁面板：</span>
            <input type="password" id="tokenInput" placeholder="输入访问令牌" autocomplete="off" />
            <button type="submit" class="btn btn-brand">解锁</button>
          </form>
        </div>

        <div class="banner" id="noticeBanner" hidden></div>

        <!-- VIEW 1: OVERVIEW -->
        <section class="view" id="view-overview">
          <div class="overview-hero">
            <div class="panel">
              <div class="panel-head">
                <h2>双 CDN 全球分流与边缘节点</h2>
                <span class="sub num" id="mapMeta">点击任意节点查看实时延迟</span>
              </div>
              <div class="map-stage">
                <svg class="map-svg" id="edgeMapSvg" viewBox="0 0 760 300" role="img" aria-label="全球双 CDN 边缘节点分布图"></svg>
                <div class="map-readout num" id="mapReadout">
                  <div style="font-weight:600">Private R2 源站</div>
                  <div class="mono" style="color:var(--fg-3);margin-top:2px" id="mapReadoutSub">r2-cdn.microvoid.io · $0 Egress</div>
                </div>
                <div class="map-overlay-legend">
                  <span><span class="dot" style="background:var(--cn)"></span>中国内地 · 腾讯云 CDN</span>
                  <span><span class="dot" style="background:var(--cf)"></span>海外 · Cloudflare Edge</span>
                  <span><span class="dot" style="background:var(--brand)"></span>Private R2</span>
                </div>
              </div>
            </div>

            <div class="panel" style="display:flex;flex-direction:column;justify-content:space-between;gap:12px">
              <div class="panel-head" style="margin-bottom:0">
                <h2>核心遥测</h2>
                <button type="button" class="btn" id="syncTcBtn" style="height:26px;font-size:11.5px;padding:0 9px">同步腾讯云</button>
              </div>
              <div class="telemetry-grid num">
                <div class="stat-tile">
                  <div class="stat-label">周期总流量</div>
                  <div class="stat-num" id="kpiTotalFlux">—</div>
                  <div>
                    <div class="bar-track"><span id="barCn" style="background:var(--cn);width:0%"></span><span id="barCf" style="background:var(--cf);width:0%"></span></div>
                    <div class="stat-foot" style="margin-top:5px"><span id="txtCn">境内 —</span><span id="txtCf">境外 —</span></div>
                  </div>
                </div>
                <div class="stat-tile">
                  <div class="stat-label">综合缓存命中率</div>
                  <div class="stat-num" id="kpiHitRate">—</div>
                  <div>
                    <div class="bar-track"><span id="barHit" style="background:var(--ok);width:0%"></span></div>
                    <div class="stat-foot" style="margin-top:5px"><span id="txtHitCn">境内 —</span><span id="txtHitCf">境外 —</span></div>
                  </div>
                </div>
                <div class="stat-tile">
                  <div class="stat-label">403 盗链拦截</div>
                  <div class="stat-num" id="kpiDenied">—</div>
                  <div>
                    <div class="bar-track"><span id="barDeny" style="background:var(--err);width:0%"></span></div>
                    <div class="stat-foot" style="margin-top:5px"><span id="txtDenyRate">占比 —</span><span id="txtOriginRate">回源 —</span></div>
                  </div>
                </div>
                <div class="stat-tile">
                  <div class="stat-label">本月预估费用</div>
                  <div class="stat-num" id="kpiCost">—</div>
                  <div>
                    <div class="bar-track"><span id="barQuota" style="background:var(--origin);width:0%"></span></div>
                    <div class="stat-foot" style="margin-top:5px"><span>R2 $0</span><span id="txtQuota">警戒 100GB</span></div>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div class="panel" style="margin-top:16px">
            <div class="panel-head">
              <h2>境内外合并流量趋势</h2>
              <div style="display:flex;gap:14px;font-size:12px;color:var(--fg-2)">
                <span><span class="dot" style="background:var(--cn)"></span>腾讯云边缘</span>
                <span><span class="dot" style="background:var(--cf)"></span>CF 边缘</span>
                <span><span class="dot" style="background:var(--origin)"></span>回源 MISS</span>
              </div>
            </div>
            <div class="chart-shell" id="trafficChart"></div>
          </div>
        </section>

        <!-- VIEW 2: GLOBAL PROBES (Master-Detail + Waterfall) -->
        <section class="view" id="view-probes" hidden>
          <div class="master-detail">
            <div class="panel">
              <div class="panel-head">
                <h2>全球与国内分运营商节点</h2>
                <div class="segmented" role="group" aria-label="拨测区域筛选">
                  <button type="button" data-scope="all" aria-pressed="true">全部</button>
                  <button type="button" data-scope="cn" aria-pressed="false">仅国内</button>
                  <button type="button" data-scope="overseas" aria-pressed="false">仅海外</button>
                </div>
              </div>
              <div class="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>节点</th>
                      <th>运营商 / 探针</th>
                      <th>分流校验</th>
                      <th>TTFB</th>
                      <th>总耗时</th>
                      <th>等级</th>
                    </tr>
                  </thead>
                  <tbody id="probeTbody"></tbody>
                </table>
              </div>
            </div>

            <div class="panel" id="waterfallPanel">
              <div class="panel-head">
                <h2>请求耗时瀑布图</h2>
                <span class="mono" style="color:var(--fg-3)" id="wfTarget">选择左侧节点</span>
              </div>
              <div id="waterfallBody" class="empty-box">点击左侧任意拨测节点，查看 DNS → TCP → TLS → TTFB → 传输分段耗时与分流解析 IP。</div>
            </div>
          </div>
        </section>

        <!-- VIEW 3: SECURITY & PROTOCOL VERIFY -->
        <section class="view" id="view-security" hidden>
          <div class="master-detail">
            <div class="panel">
              <div class="panel-head">
                <h2>6 项协议与安全体检 (Type D + Range + CORS)</h2>
                <span class="sub num" id="verifyTime">尚未运行</span>
              </div>
              <div class="verify-list" id="verifyList">
                <div class="empty-box">点击右上角「一键体检 Verify」实时验证未签名拦截、篡改/过期拦截、Range 206 与 CORS 响应头。</div>
              </div>
            </div>

            <div class="panel">
              <div class="panel-head">
                <h2>403 防盗链构成与回源健康</h2>
              </div>
              <div class="waterfall num" id="secBreakdown"></div>
            </div>
          </div>
        </section>
      </main>
    </div>
  </div>

  <script>
    const REQUIRES_TOKEN = ${requiresTokenLiteral};
    const DOMAIN = '${safeDomain}';
    const state = {
      view: 'overview',
      range: '24h',
      scope: 'all',
      demo: false,
      selectedNodeKey: '',
      lastProbes: [],
      token: localStorage.getItem('cdn_dash_token') || '',
      theme: localStorage.getItem('cdn_dash_theme') || 'dark',
    };
    document.documentElement.dataset.theme = state.theme;

    const $ = (id) => document.getElementById(id);

    const MAP_COORDS = {
      'US-West': [132, 128],
      'EU-Central': [392, 98],
      'CN-North': [572, 114],
      'CN-East': [588, 138],
      'CN-South': [574, 158],
      'HK': [582, 165],
      'JP': [638, 128],
      'SG': [560, 204],
      'R2': [236, 134],
    };

    function fmtBytes(bytes) {
      if (!bytes || bytes <= 0) return '0 B';
      const u = ['B', 'KB', 'MB', 'GB', 'TB'];
      let i = 0, v = bytes;
      while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
      return v.toFixed(v >= 100 || i === 0 ? 0 : 2) + ' ' + u[i];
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
      el.innerHTML = msg || '';
    }

    function switchView(next) {
      state.view = next;
      const titles = { overview: '总览拓扑', probes: '全球拨测', security: '安全与体检' };
      $('viewTitle').textContent = titles[next] || '总览拓扑';
      document.querySelectorAll('.nav-btn').forEach((b) => {
        b.setAttribute('aria-current', b.dataset.view === next ? 'page' : 'false');
      });
      document.querySelectorAll('.view').forEach((v) => {
        v.hidden = v.id !== 'view-' + next;
      });
    }

    function buildDemoData() {
      const nowSec = Math.floor(Date.now() / 1000);
      const baseHour = Math.floor(nowSec / 3600) * 3600;
      const hourly = [];
      for (let i = 23; i >= 0; i--) {
        const wave = 0.55 + 0.45 * Math.sin((24 - i) / 3.1);
        const cn = Math.round((460 + wave * 640) * 1024 * 1024);
        const cf = Math.round((260 + (1 - wave * 0.35) * 380) * 1024 * 1024);
        hourly.push({ hourTs: baseHour - i * 3600, cnBytes: cn, cfBytes: cf, originPullBytes: Math.round(cn * 0.019) });
      }
      const cnTotal = hourly.reduce((a, b) => a + b.cnBytes, 0);
      const cfTotal = hourly.reduce((a, b) => a + b.cfBytes, 0);
      const nowMs = Date.now();
      const allNodes = [
        { region: 'CN-East', city: '上海', isp: '中国电信', provider: 'tencent-cat', isChina: true, statusCode: 200, dnsMs: 7, tcpMs: 8, tlsMs: 9, ttfbMs: 24, totalMs: 38, cacheStatus: 'TC-EDGE', resolvedIp: '101.91.42.18', routingLabel: '腾讯云边缘', grade: 'good', checkedAt: nowMs - 180000 },
        { region: 'CN-North', city: '北京', isp: '中国联通', provider: 'tencent-cat', isChina: true, statusCode: 200, dnsMs: 9, tcpMs: 10, tlsMs: 12, ttfbMs: 31, totalMs: 49, cacheStatus: 'TC-EDGE', resolvedIp: '123.125.71.22', routingLabel: '腾讯云边缘', grade: 'good', checkedAt: nowMs - 180000 },
        { region: 'CN-South', city: '广州', isp: '中国移动', provider: 'tencent-cat', isChina: true, statusCode: 200, dnsMs: 8, tcpMs: 9, tlsMs: 11, ttfbMs: 28, totalMs: 44, cacheStatus: 'TC-EDGE', resolvedIp: '183.232.95.14', routingLabel: '腾讯云边缘', grade: 'good', checkedAt: nowMs - 180000 },
        { region: 'HK', city: 'Hong Kong', isp: 'Cloudflare', provider: 'globalping', isChina: false, statusCode: 200, dnsMs: 10, tcpMs: 11, tlsMs: 14, ttfbMs: 35, totalMs: 52, cacheStatus: 'HIT', resolvedIp: '104.21.48.12', routingLabel: 'CF Edge (HIT)', grade: 'good', checkedAt: nowMs - 180000 },
        { region: 'SG', city: 'Singapore', isp: 'Cloudflare', provider: 'globalping', isChina: false, statusCode: 200, dnsMs: 12, tcpMs: 13, tlsMs: 17, ttfbMs: 42, totalMs: 66, cacheStatus: 'HIT', resolvedIp: '172.67.152.8', routingLabel: 'CF Edge (HIT)', grade: 'good', checkedAt: nowMs - 180000 },
        { region: 'JP', city: 'Tokyo', isp: 'Cloudflare', provider: 'globalping', isChina: false, statusCode: 200, dnsMs: 14, tcpMs: 15, tlsMs: 19, ttfbMs: 48, totalMs: 71, cacheStatus: 'HIT', resolvedIp: '104.21.48.99', routingLabel: 'CF Edge (HIT)', grade: 'good', checkedAt: nowMs - 180000 },
        { region: 'US-West', city: 'Los Angeles', isp: 'Cloudflare', provider: 'globalping', isChina: false, statusCode: 200, dnsMs: 11, tcpMs: 12, tlsMs: 16, ttfbMs: 39, totalMs: 61, cacheStatus: 'HIT', resolvedIp: '104.21.48.44', routingLabel: 'CF Edge (HIT)', grade: 'good', checkedAt: nowMs - 180000 },
        { region: 'EU-Central', city: 'Frankfurt', isp: 'Cloudflare', provider: 'globalping', isChina: false, statusCode: 200, dnsMs: 12, tcpMs: 14, tlsMs: 18, ttfbMs: 44, totalMs: 68, cacheStatus: 'HIT', resolvedIp: '172.67.152.71', routingLabel: 'CF Edge (HIT)', grade: 'good', checkedAt: nowMs - 180000 },
      ];
      return {
        overview: {
          range: state.range,
          domain: DOMAIN,
          originDomain: 'r2-cdn.microvoid.io',
          integrations: { cfAnalytics: true, tencentCdn: true, tencentCat: true, cdnSigning: true },
          kpis: {
            totalFluxBytes: cnTotal + cfTotal,
            cnFluxBytes: cnTotal,
            overseasFluxBytes: cfTotal,
            overallHitRate: 97.2,
            cnHitRate: 98.4,
            overseasHitRate: 95.3,
            deniedTotal: 142,
            deniedRate: 0.08,
            estimatedMonthlyCostCny: 12.6,
            monthlyCnFluxLimitGb: 100,
            originPullRate: 1.9,
            avgOriginLatencyMs: 138,
          },
          deniedByReason: { missing_sign: 118, expired: 19, invalid_sign: 5 },
          hourly,
          lastVerify: {
            ok: true,
            targetDomain: DOMAIN,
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
          latestByNode: allNodes.filter((n) => state.scope === 'all' || (state.scope === 'cn' ? n.isChina : !n.isChina)),
        },
      };
    }

    function renderEdgeMap(nodes) {
      const svg = $('edgeMapSvg');
      const [rx, ry] = MAP_COORDS.R2;

      // Subtle latitude/longitude grid + simplified geometric continental blocks
      let grid = '';
      for (let x = 60; x < 760; x += 70) grid += '<line x1="' + x + '" y1="0" x2="' + x + '" y2="300" stroke="var(--map-grid)" />';
      for (let y = 50; y < 300; y += 50) grid += '<line x1="0" y1="' + y + '" x2="760" y2="' + y + '" stroke="var(--map-grid)" />';

      const continents =
        '<g fill="var(--map-land)">' +
          '<path d="M72 74 L196 62 L244 96 L218 154 L152 162 L94 128 Z" />' + // N America
          '<path d="M188 176 L248 188 L234 264 L198 258 L178 214 Z" />' + // S America
          '<path d="M342 66 L444 62 L462 114 L388 124 L344 106 Z" />' + // Europe
          '<path d="M356 134 L442 132 L456 206 L402 252 L362 204 Z" />' + // Africa
          '<path d="M458 66 L646 72 L662 146 L596 184 L512 174 L462 126 Z" />' + // Asia
          '<path d="M584 214 L668 214 L676 262 L606 266 Z" />' + // Oceania
        '</g>';

      const activeNodes = nodes.length ? nodes : [
        { region: 'CN-East', city: '上海', isChina: true, ttfbMs: null, routingLabel: '腾讯云边缘' },
        { region: 'CN-North', city: '北京', isChina: true, ttfbMs: null, routingLabel: '腾讯云边缘' },
        { region: 'CN-South', city: '广州', isChina: true, ttfbMs: null, routingLabel: '腾讯云边缘' },
        { region: 'HK', city: '香港', isChina: false, ttfbMs: null, routingLabel: 'CF Edge' },
        { region: 'SG', city: '新加坡', isChina: false, ttfbMs: null, routingLabel: 'CF Edge' },
        { region: 'JP', city: '东京', isChina: false, ttfbMs: null, routingLabel: 'CF Edge' },
        { region: 'US-West', city: '美西', isChina: false, ttfbMs: null, routingLabel: 'CF Edge' },
        { region: 'EU-Central', city: '法兰克福', isChina: false, ttfbMs: null, routingLabel: 'CF Edge' },
      ];

      let arcs = '';
      let pins = '';
      activeNodes.forEach((n, idx) => {
        const pt = MAP_COORDS[n.region];
        if (!pt) return;
        const [x, y] = pt;
        const color = n.isChina ? 'var(--cn)' : 'var(--cf)';
        const mx = (x + rx) / 2;
        const my = Math.min(y, ry) - 34;
        arcs += '<path d="M' + x + ' ' + y + ' Q' + mx.toFixed(0) + ' ' + my.toFixed(0) + ' ' + rx + ' ' + ry + '" fill="none" stroke="' + color + '" stroke-opacity="0.32" stroke-width="1.25" stroke-dasharray="3,4" />';
        pins += '<g class="map-node" data-idx="' + idx + '">' +
          '<circle cx="' + x + '" cy="' + y + '" r="10" fill="' + color + '" fill-opacity="0.16" />' +
          '<circle class="node-core" cx="' + x + '" cy="' + y + '" r="4.5" fill="' + color + '" stroke="var(--bg)" stroke-width="1.5" />' +
          '<text x="' + (x + 8) + '" y="' + (y + 3.5) + '" font-size="10.5" font-family="var(--font-sans)" fill="var(--fg-2)">' + n.city + (n.ttfbMs !== null ? ' ' + n.ttfbMs + 'ms' : '') + '</text>' +
        '</g>';
      });

      const r2Pin =
        '<g>' +
          '<circle cx="' + rx + '" cy="' + ry + '" r="12" fill="var(--brand)" fill-opacity="0.18" />' +
          '<circle cx="' + rx + '" cy="' + ry + '" r="5.5" fill="var(--brand)" stroke="var(--bg)" stroke-width="1.6" />' +
          '<text x="' + (rx + 9) + '" y="' + (ry + 4) + '" font-size="11" font-weight="600" font-family="var(--font-mono)" fill="var(--fg)">Private R2</text>' +
        '</g>';

      svg.innerHTML = grid + continents + arcs + pins + r2Pin;

      svg.querySelectorAll('.map-node').forEach((el) => {
        el.addEventListener('click', () => {
          const n = activeNodes[Number(el.dataset.idx)];
          $('mapReadout').innerHTML =
            '<div style="font-weight:600">' + n.city + ' · ' + n.region + '</div>' +
            '<div class="mono" style="color:var(--fg-2);margin-top:2px">' + (n.routingLabel || '') + (n.ttfbMs !== null ? ' · TTFB ' + n.ttfbMs + 'ms' : ' · 待拨测') + '</div>';
          if (nodes.length) {
            state.selectedNodeKey = n.provider + '::' + n.region + '::' + n.city + '::' + n.isp;
            renderWaterfall(n);
          }
        });
      });
    }

    function renderWaterfall(node) {
      const panel = $('waterfallBody');
      if (!node) {
        $('wfTarget').textContent = '选择左侧节点';
        panel.className = 'empty-box';
        panel.textContent = '点击左侧任意拨测节点，查看 DNS → TCP → TLS → TTFB → 传输分段耗时。';
        return;
      }
      $('wfTarget').textContent = node.city + ' · ' + node.isp;
      panel.className = '';
      const total = Math.max(1, node.totalMs || node.ttfbMs || 1);
      const dns = node.dnsMs ?? Math.round(total * 0.16);
      const tcp = node.tcpMs ?? Math.round(total * 0.18);
      const tls = node.tlsMs ?? Math.round(total * 0.22);
      const wait = Math.max(1, (node.ttfbMs || total) - dns - tcp - tls);
      const transfer = Math.max(1, total - (node.ttfbMs || total));

      const segs = [
        { label: 'DNS 解析', ms: dns, left: 0, color: 'var(--cn)' },
        { label: 'TCP 建连', ms: tcp, left: dns, color: '#818cf8' },
        { label: 'TLS 握手', ms: tls, left: dns + tcp, color: 'var(--origin)' },
        { label: 'TTFB 等待', ms: wait, left: dns + tcp + tls, color: 'var(--cf)' },
        { label: '内容传输 (10KB)', ms: transfer, left: dns + tcp + tls + wait, color: 'var(--brand)' },
      ];

      panel.innerHTML =
        '<div class="waterfall num">' +
          segs.map((s) => {
            const leftPct = Math.min(96, (s.left / total) * 100);
            const widthPct = Math.max(3, Math.min(100 - leftPct, (s.ms / total) * 100));
            return '<div class="wf-row">' +
              '<div class="wf-head"><span>' + s.label + '</span><strong>' + s.ms + ' ms</strong></div>' +
              '<div class="wf-track"><div class="wf-seg" style="left:' + leftPct.toFixed(1) + '%;width:' + widthPct.toFixed(1) + '%;background:' + s.color + '"></div></div>' +
            '</div>';
          }).join('') +
        '</div>' +
        '<div class="detail-kv num">' +
          '<div class="detail-kv-row"><span>分流线路</span><strong>' + node.routingLabel + '</strong></div>' +
          '<div class="detail-kv-row"><span>解析 IP</span><strong class="mono">' + (node.resolvedIp || '—') + '</strong></div>' +
          '<div class="detail-kv-row"><span>HTTP 状态</span><strong class="mono">' + node.statusCode + '</strong></div>' +
          '<div class="detail-kv-row"><span>缓存状态</span><strong class="mono">' + (node.cacheStatus || '—') + '</strong></div>' +
          '<div class="detail-kv-row"><span>采集时间</span><strong>' + fmtRelative(node.checkedAt) + '</strong></div>' +
        '</div>';
    }

    function renderChart(hourly) {
      const wrap = $('trafficChart');
      if (!hourly || !hourly.length) {
        wrap.innerHTML =
          '<div class="empty-box">' +
            '<span>当前周期暂无实时流量曲线</span>' +
            '<button type="button" class="btn" id="inlineDemoBtn">切换演示预览查看完整图表</button>' +
          '</div>';
        const b = $('inlineDemoBtn');
        if (b) b.addEventListener('click', () => setDemo(true));
        return;
      }

      const maxVal = Math.max(1, ...hourly.map((h) => h.cnBytes + h.cfBytes));
      const W = 960, H = 212, padL = 54, padR = 14, padT = 14, padB = 26;
      const plotW = W - padL - padR, plotH = H - padT - padB;
      const step = plotW / hourly.length;
      const barW = Math.max(6, Math.min(26, step * 0.58));

      const grid = [0, 0.5, 1].map((r) => {
        const y = padT + plotH * (1 - r);
        return '<line x1="' + padL + '" y1="' + y.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + y.toFixed(1) + '" stroke="var(--border)" stroke-dasharray="2,4" />' +
          '<text x="' + (padL - 8) + '" y="' + (y + 3.5).toFixed(1) + '" text-anchor="end" font-size="10.5" font-family="var(--font-mono)" fill="var(--fg-3)">' + fmtBytes(maxVal * r) + '</text>';
      }).join('');

      let bars = '', labels = '';
      const labelStep = Math.max(1, Math.ceil(hourly.length / 8));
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
          labels += '<text x="' + (x + barW / 2).toFixed(1) + '" y="' + (H - 6) + '" text-anchor="middle" font-size="10.5" font-family="var(--font-mono)" fill="var(--fg-3)">' + tLabel + '</text>';
        }
      }

      wrap.innerHTML =
        '<svg class="chart-svg" viewBox="0 0 ' + W + ' ' + H + '">' + grid + bars + labels + '</svg>' +
        '<div class="chart-tip num" id="chartTip"></div>';

      const tip = $('chartTip');
      wrap.querySelectorAll('.bar-col').forEach((g) => {
        g.addEventListener('mouseenter', () => {
          const pt = hourly[Number(g.dataset.idx)];
          const t = new Date(pt.hourTs * 1000).toLocaleString([], { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
          tip.innerHTML =
            '<div class="mono" style="color:var(--fg-3);margin-bottom:4px">' + t + '</div>' +
            '<div style="display:flex;justify-content:space-between;gap:12px"><span style="color:var(--cn)">腾讯云边缘</span><strong>' + fmtBytes(pt.cnBytes) + '</strong></div>' +
            '<div style="display:flex;justify-content:space-between;gap:12px"><span style="color:var(--cf)">CF 边缘</span><strong>' + fmtBytes(pt.cfBytes) + '</strong></div>' +
            '<div style="display:flex;justify-content:space-between;gap:12px"><span style="color:var(--origin)">回源 MISS</span><strong>' + fmtBytes(pt.originPullBytes) + '</strong></div>';
          tip.style.display = 'block';
        });
        g.addEventListener('mousemove', (e) => {
          const rect = wrap.getBoundingClientRect();
          tip.style.left = Math.min(rect.width - 175, Math.max(8, e.clientX - rect.left + 12)) + 'px';
          tip.style.top = Math.max(8, e.clientY - rect.top - 78) + 'px';
        });
        g.addEventListener('mouseleave', () => { tip.style.display = 'none'; });
      });
    }

    function renderProbesTable(nodes) {
      state.lastProbes = nodes;
      const tbody = $('probeTbody');
      if (!nodes.length) {
        tbody.innerHTML = '<tr><td colspan="6"><div class="empty-box"><span>暂无拨测节点样本</span><span>点击右上角「立即拨测」采集全球真实延迟，或在左下角切换「演示预览」。</span></div></td></tr>';
        renderWaterfall(null);
        return;
      }

      const gradeText = { good: '优', fair: '良', poor: '慢', down: '异常' };
      const selected = nodes.find((n) => (n.provider + '::' + n.region + '::' + n.city + '::' + n.isp) === state.selectedNodeKey) || nodes[0];
      state.selectedNodeKey = selected.provider + '::' + selected.region + '::' + selected.city + '::' + selected.isp;

      tbody.innerHTML = nodes.map((n, idx) => {
        const key = n.provider + '::' + n.region + '::' + n.city + '::' + n.isp;
        const routeClass = n.isChina && n.routingLabel.includes('腾讯') ? 'pill-cn' : 'pill-cf';
        return '<tr data-idx="' + idx + '" data-selected="' + (key === state.selectedNodeKey) + '">' +
          '<td><strong>' + n.city + '</strong> <span class="mono" style="color:var(--fg-3)">' + n.region + '</span></td>' +
          '<td>' + n.isp + ' <span class="mono" style="color:var(--fg-3)">· ' + n.provider + '</span></td>' +
          '<td><span class="pill ' + routeClass + '">' + n.routingLabel + '</span></td>' +
          '<td class="num"><strong>' + n.ttfbMs + ' ms</strong></td>' +
          '<td class="num" style="color:var(--fg-2)">' + n.totalMs + ' ms</td>' +
          '<td><span class="pill pill-' + n.grade + '">' + gradeText[n.grade] + '</span></td>' +
        '</tr>';
      }).join('');

      tbody.querySelectorAll('tr[data-idx]').forEach((tr) => {
        tr.addEventListener('click', () => {
          const n = state.lastProbes[Number(tr.dataset.idx)];
          state.selectedNodeKey = n.provider + '::' + n.region + '::' + n.city + '::' + n.isp;
          renderProbesTable(state.lastProbes);
        });
      });

      renderWaterfall(selected);
    }

    function renderVerify(v) {
      const list = $('verifyList');
      if (!v) return;
      $('verifyTime').textContent = '上次运行：' + fmtRelative(v.checkedAt);
      const okSvg = '<svg class="icon v-ic" viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg>';
      const errSvg = '<svg class="icon v-ic" viewBox="0 0 24 24"><path d="M18 6L6 18M6 6l12 12"/></svg>';
      list.innerHTML = v.checks.map((c) => {
        const curlCmd = c.id === 'range_206'
          ? 'curl -i -H "Range: bytes=0-255" "https://' + DOMAIN + '/__probe?sign=...&t=..."'
          : 'curl -i "https://' + DOMAIN + '/__probe"';
        return '<div class="verify-row" data-ok="' + c.ok + '">' +
          '<div class="verify-row-left">' +
            (c.ok ? okSvg : errSvg) +
            '<div><div style="font-weight:600;font-size:13px">' + c.label + '</div><div class="sub">' + c.detail + '</div></div>' +
          '</div>' +
          '<div class="verify-row-right">' +
            (c.statusCode ? '<span class="pill ' + (c.ok ? 'pill-good' : 'pill-down') + ' mono">' + c.statusCode + '</span>' : '') +
            '<button type="button" class="btn" style="height:26px;font-size:11.5px;padding:0 8px" data-curl="' + curlCmd.replace(/"/g, '&quot;') + '">复制 curl</button>' +
          '</div>' +
        '</div>';
      }).join('');

      list.querySelectorAll('[data-curl]').forEach((btn) => {
        btn.addEventListener('click', () => {
          navigator.clipboard?.writeText(btn.dataset.curl);
          const orig = btn.textContent;
          btn.textContent = '已复制';
          setTimeout(() => { btn.textContent = orig; }, 1200);
        });
      });
    }

    function applyData(ov, pr) {
      const k = ov.kpis;
      $('kpiTotalFlux').textContent = fmtBytes(k.totalFluxBytes);
      const cnPct = k.totalFluxBytes > 0 ? Math.round((k.cnFluxBytes / k.totalFluxBytes) * 100) : 0;
      const cfPct = k.totalFluxBytes > 0 ? 100 - cnPct : 0;
      $('barCn').style.width = cnPct + '%';
      $('barCf').style.width = cfPct + '%';
      $('txtCn').textContent = '境内 ' + fmtBytes(k.cnFluxBytes);
      $('txtCf').textContent = '境外 ' + fmtBytes(k.overseasFluxBytes);

      $('kpiHitRate').textContent = k.overallHitRate.toFixed(1) + '%';
      $('barHit').style.width = Math.min(100, k.overallHitRate) + '%';
      $('txtHitCn').textContent = '境内 ' + k.cnHitRate.toFixed(1) + '%';
      $('txtHitCf').textContent = '境外 ' + k.overseasHitRate.toFixed(1) + '%';

      $('kpiDenied').textContent = String(k.deniedTotal);
      $('barDeny').style.width = Math.min(100, k.deniedRate * 10) + '%';
      $('txtDenyRate').textContent = '占比 ' + k.deniedRate.toFixed(2) + '%';
      $('txtOriginRate').textContent = '回源 ' + k.originPullRate + '%';

      $('kpiCost').textContent = '¥' + k.estimatedMonthlyCostCny.toFixed(2);
      const cnGb = k.cnFluxBytes / (1024 ** 3);
      $('barQuota').style.width = Math.min(100, Math.round((cnGb / Math.max(1, k.monthlyCnFluxLimitGb)) * 100)) + '%';
      $('txtQuota').textContent = '警戒 ' + k.monthlyCnFluxLimitGb + ' GB';

      // Sidebar integration health
      const setSt = (dotId, txtId, on, onTxt, offTxt) => {
        $(dotId).className = 'dot ' + (on ? 'dot-ok' : 'dot-muted');
        $(txtId).textContent = on ? onTxt : offTxt;
      };
      setSt('dotCf', 'stCf', true, ov.integrations.cfAnalytics ? '已埋点' : '在线', '离线');
      setSt('dotTc', 'stTc', ov.integrations.tencentCdn, '已同步', '未配置');
      setSt('dotCat', 'stCat', ov.integrations.tencentCat, '已接入', '未配置');
      setSt('dotSign', 'stSign', ov.integrations.cdnSigning, '已启用', '未配置');

      const d = ov.deniedByReason || {};
      const mSign = d.missing_sign || 0;
      const exp = d.expired || 0;
      const bad = (d.invalid_sign || 0) + (d.bad_prefix || 0) + (d.bad_format || 0);
      const dMax = Math.max(1, mSign + exp + bad);
      $('secBreakdown').innerHTML =
        '<div class="wf-row"><div class="wf-head"><span>缺少签名 (missing_sign)</span><strong>' + mSign + '</strong></div><div class="bar-track"><span style="background:var(--err);width:' + Math.round((mSign / dMax) * 100) + '%"></span></div></div>' +
        '<div class="wf-row"><div class="wf-head"><span>签名过期 (expired)</span><strong>' + exp + '</strong></div><div class="bar-track"><span style="background:var(--origin);width:' + Math.round((exp / dMax) * 100) + '%"></span></div></div>' +
        '<div class="wf-row"><div class="wf-head"><span>签名篡改 / 非法路径</span><strong>' + bad + '</strong></div><div class="bar-track"><span style="background:var(--cn);width:' + Math.round((bad / dMax) * 100) + '%"></span></div></div>' +
        '<div class="detail-kv">' +
          '<div class="detail-kv-row"><span>腾讯云回源率</span><strong>' + k.originPullRate + '%</strong></div>' +
          '<div class="detail-kv-row"><span>平均回源耗时</span><strong>' + k.avgOriginLatencyMs + ' ms</strong></div>' +
        '</div>';

      $('livePill').dataset.mode = state.demo ? 'demo' : 'live';
      $('livePillText').textContent = state.demo ? '演示预览（合成数据）' : '实时遥测 · ' + fmtRelative(ov.lastProbeAt);
      if (ov.originDomain) $('mapReadoutSub').textContent = ov.originDomain + ' · $0 Egress';

      renderEdgeMap(pr.latestByNode);
      renderChart(ov.hourly);
      renderProbesTable(pr.latestByNode);
      if (ov.lastVerify) renderVerify(ov.lastVerify);
    }

    async function api(path, options = {}) {
      const headers = { ...(options.headers || {}) };
      if (state.token) headers['Authorization'] = 'Bearer ' + state.token;
      const res = await fetch(path, { ...options, headers });
      if (res.status === 401) { $('tokenBanner').hidden = false; throw new Error('需要有效的 DASHBOARD_TOKEN'); }
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }

    async function loadAll() {
      if (state.demo) {
        const d = buildDemoData();
        applyData(d.overview, d.probes);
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

    function setDemo(on) {
      state.demo = on;
      $('modeLiveBtn').setAttribute('aria-pressed', String(!on));
      $('modeDemoBtn').setAttribute('aria-pressed', String(on));
      showNotice('');
      loadAll();
    }

    document.querySelectorAll('.nav-btn').forEach((b) => {
      b.addEventListener('click', () => switchView(b.dataset.view));
    });
    document.querySelectorAll('[data-range]').forEach((b) => {
      b.addEventListener('click', () => {
        state.range = b.dataset.range;
        document.querySelectorAll('[data-range]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
        loadAll();
      });
    });
    document.querySelectorAll('[data-scope]').forEach((b) => {
      b.addEventListener('click', () => {
        state.scope = b.dataset.scope;
        document.querySelectorAll('[data-scope]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
        loadAll();
      });
    });

    $('modeLiveBtn').addEventListener('click', () => setDemo(false));
    $('modeDemoBtn').addEventListener('click', () => setDemo(true));
    $('themeBtn').addEventListener('click', () => {
      state.theme = state.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = state.theme;
      localStorage.setItem('cdn_dash_theme', state.theme);
    });

    $('verifyBtn').addEventListener('click', async () => {
      const btn = $('verifyBtn');
      btn.disabled = true;
      setDemo(false);
      switchView('security');
      try {
        const res = await api('/api/verify', { method: 'POST' });
        renderVerify(res);
        showNotice(res.ok ? '协议体检全部通过 (6/6)' : '部分体检项未通过，请查看明细', res.ok ? 'ok' : 'err');
      } catch (err) {
        showNotice('体检失败: ' + err.message, 'err');
      } finally { btn.disabled = false; }
    });

    $('probeBtn').addEventListener('click', async () => {
      const btn = $('probeBtn');
      btn.disabled = true;
      setDemo(false);
      switchView('probes');
      try {
        const res = await api('/api/probe-now', { method: 'POST' });
        showNotice(res.detail, res.ok ? 'ok' : 'err');
        await loadAll();
      } catch (err) {
        showNotice('拨测失败: ' + err.message, 'err');
      } finally { btn.disabled = false; }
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
      } finally { btn.disabled = false; }
    });

    $('tokenForm').addEventListener('submit', (e) => {
      e.preventDefault();
      state.token = $('tokenInput').value.trim();
      localStorage.setItem('cdn_dash_token', state.token);
      showNotice('');
      loadAll();
    });

    window.addEventListener('keydown', (e) => {
      if (e.target.tagName === 'INPUT') return;
      if (e.key === '1') switchView('overview');
      else if (e.key === '2') switchView('probes');
      else if (e.key === '3') switchView('security');
    });

    if (REQUIRES_TOKEN && !state.token) $('tokenBanner').hidden = false;
    loadAll();
  </script>
</body>
</html>`;
}
