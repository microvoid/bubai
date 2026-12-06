import { CHINA_TERRITORY_PATH, WORLD_LAND_PATH } from './world-map-data.js';

export function renderDashboardHtml(params: { domain: string; requiresToken: boolean }): string {
  const safeDomain = params.domain.replace(/[<>&"']/g, '');
  const requiresTokenLiteral = params.requiresToken ? 'true' : 'false';
  const worldPathLiteral = JSON.stringify(WORLD_LAND_PATH);
  const chinaPathLiteral = JSON.stringify(CHINA_TERRITORY_PATH);

  return `<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <title>BubAI Edge CDN · ${safeDomain}</title>
  <style>
    :root,
    [data-theme="dark"] {
      color-scheme: dark;
      --bg: #090b0f;
      --rail: #0e1117;
      --surface: #12161f;
      --surface-2: #171c27;
      --hover: #1d2331;
      --border: rgba(255, 255, 255, 0.08);
      --border-strong: rgba(255, 255, 255, 0.16);
      --fg: #f3f5f8;
      --fg-2: #9aa3b2;
      --fg-3: #646e7f;
      --brand: #d7f037;
      --brand-fg: #090b0f;
      --brand-soft: rgba(215, 240, 55, 0.12);
      --cn: #38bdf8;
      --cn-soft: rgba(56, 189, 248, 0.16);
      --cf: #34d399;
      --cf-soft: rgba(52, 211, 153, 0.16);
      --origin: #fbbf24;
      --origin-soft: rgba(251, 191, 36, 0.16);
      --err: #fb7185;
      --err-soft: rgba(251, 113, 133, 0.16);
      --ok: #34d399;
      --ok-soft: rgba(52, 211, 153, 0.16);

      /* High-contrast geographic map palette (Dark Observatory) */
      --map-ocean: #0b101b;
      --map-ocean-2: #0f1726;
      --map-grid: rgba(148, 163, 184, 0.07);
      --map-land: #1c2536;
      --map-land-stroke: rgba(148, 163, 184, 0.24);
      --map-cn-fill: rgba(56, 189, 248, 0.20);
      --map-cn-stroke: rgba(56, 189, 248, 0.60);
      --map-label-bg: rgba(9, 11, 15, 0.84);
      --map-label-fg: #e2e8f0;

      --radius: 12px;
      --radius-sm: 8px;
      --font-sans: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      --font-mono: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace;
    }

    [data-theme="light"] {
      color-scheme: light;
      --bg: #f6f7f9;
      --rail: #ffffff;
      --surface: #ffffff;
      --surface-2: #f1f3f7;
      --hover: #eaedf3;
      --border: rgba(15, 23, 42, 0.09);
      --border-strong: rgba(15, 23, 42, 0.17);
      --fg: #0f172a;
      --fg-2: #475569;
      --fg-3: #64748b;
      --brand: #0f172a;
      --brand-fg: #ffffff;
      --brand-soft: rgba(15, 23, 42, 0.08);
      --cn: #0284c7;
      --cn-soft: rgba(2, 132, 199, 0.12);
      --cf: #059669;
      --cf-soft: rgba(5, 150, 105, 0.12);
      --origin: #d97706;
      --origin-soft: rgba(217, 119, 6, 0.13);
      --err: #e11d48;
      --err-soft: rgba(225, 29, 72, 0.12);
      --ok: #059669;
      --ok-soft: rgba(5, 150, 105, 0.12);

      /* High-contrast geographic map palette (Light Cartographic) */
      --map-ocean: #eef3f8;
      --map-ocean-2: #e6eef6;
      --map-grid: rgba(15, 23, 42, 0.06);
      --map-land: #ffffff;
      --map-land-stroke: rgba(100, 116, 139, 0.42);
      --map-cn-fill: rgba(2, 132, 199, 0.16);
      --map-cn-stroke: rgba(2, 132, 199, 0.65);
      --map-label-bg: rgba(255, 255, 255, 0.92);
      --map-label-fg: #0f172a;
    }

    * { box-sizing: border-box; }
    ::selection { background: var(--brand-soft); color: var(--fg); }

    html, body {
      min-height: 100%;
      margin: 0;
      background: var(--bg);
      color: var(--fg);
      font-family: var(--font-sans);
      font-size: 13.5px;
      line-height: 1.48;
      -webkit-font-smoothing: antialiased;
      -webkit-tap-highlight-color: transparent;
    }

    .num { font-variant-numeric: tabular-nums; }
    .mono { font-family: var(--font-mono); font-size: 12px; }
    .icon {
      width: 15px;
      height: 15px;
      stroke: currentColor;
      fill: none;
      stroke-width: 1.7;
      stroke-linecap: round;
      stroke-linejoin: round;
      flex: none;
    }

    /* Mobile Header (hidden on desktop) */
    .mobile-header {
      display: none;
      position: sticky;
      top: 0;
      z-index: 30;
      background: var(--rail);
      border-bottom: 1px solid var(--border);
      padding: 10px 14px 8px;
    }
    .mobile-bar-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }
    .mobile-brand {
      display: flex;
      align-items: center;
      gap: 9px;
      min-width: 0;
    }
    .mobile-bar-actions {
      display: flex;
      align-items: center;
      gap: 6px;
      flex: none;
    }
    .mobile-tabs {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 4px;
      margin-top: 10px;
      padding: 3px;
      border-radius: var(--radius-sm);
      background: var(--bg);
      border: 1px solid var(--border);
    }
    .mobile-tab {
      border: 0;
      background: transparent;
      color: var(--fg-2);
      font: inherit;
      font-size: 12.5px;
      font-weight: 500;
      padding: 6px 8px;
      border-radius: 6px;
      cursor: pointer;
    }
    .mobile-tab[aria-current="page"] {
      background: var(--surface);
      color: var(--fg);
      font-weight: 600;
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
    }

    /* Desktop Workspace Shell */
    .workspace {
      display: grid;
      grid-template-columns: 232px minmax(0, 1fr);
      min-height: 100vh;
    }

    .rail {
      position: sticky;
      top: 0;
      height: 100vh;
      background: var(--rail);
      border-right: 1px solid var(--border);
      padding: 16px 12px;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      gap: 14px;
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
    .brand-domain { font-family: var(--font-mono); font-size: 11px; color: var(--fg-3); margin-top: 1px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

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
      background: var(--surface-2);
      color: var(--fg);
      border-color: var(--border-strong);
      font-weight: 600;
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
      margin-top: 16px;
      padding-top: 14px;
      border-top: 1px solid var(--border);
    }

    .rail-status {
      display: grid;
      gap: 8px;
      padding: 10px;
      border-radius: var(--radius-sm);
      background: var(--surface-2);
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
      flex: none;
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
      padding: 6px 4px;
      border-radius: 6px;
      cursor: pointer;
    }
    .mode-switch button[aria-pressed="true"] {
      background: var(--surface);
      color: var(--fg);
      font-weight: 600;
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
    }

    /* Main Canvas */
    .canvas {
      padding: 20px 26px 44px;
      max-width: 1280px;
      width: 100%;
      margin: 0 auto;
    }

    .canvas-head {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding-bottom: 16px;
      border-bottom: 1px solid var(--border);
    }

    .canvas-title-wrap {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .canvas-title {
      margin: 0;
      font-size: 19px;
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
    .live-pill[data-mode="demo"] {
      background: var(--origin-soft);
      color: var(--origin);
    }

    .toolbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }

    .seg {
      display: inline-flex;
      padding: 2px;
      border-radius: var(--radius-sm);
      background: var(--surface);
      border: 1px solid var(--border);
    }
    .seg button {
      border: 0;
      background: transparent;
      color: var(--fg-2);
      font: inherit;
      font-size: 12px;
      font-weight: 500;
      padding: 5px 10px;
      border-radius: 6px;
      cursor: pointer;
      white-space: nowrap;
    }
    .seg button[aria-pressed="true"] {
      background: var(--surface-2);
      color: var(--fg);
      font-weight: 600;
    }

    .btn {
      height: 31px;
      padding: 0 11px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border-strong);
      background: var(--surface);
      color: var(--fg);
      font: inherit;
      font-size: 12.5px;
      font-weight: 500;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      cursor: pointer;
      white-space: nowrap;
      transition: background 140ms ease, border-color 140ms ease, opacity 140ms ease;
    }
    .btn:hover:not(:disabled) { background: var(--hover); }
    .btn:disabled { opacity: 0.48; cursor: wait; }
    .btn-primary {
      background: var(--brand);
      color: var(--brand-fg);
      border-color: var(--brand);
      font-weight: 600;
    }
    .btn-primary:hover:not(:disabled) { opacity: 0.9; background: var(--brand); }
    .btn-sm { height: 27px; padding: 0 9px; font-size: 11.5px; }

    /* Banners */
    .notice {
      margin-top: 12px;
      padding: 9px 12px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border);
      background: var(--surface);
      font-size: 12.5px;
      display: none;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }
    .notice[data-show="true"] { display: flex; }
    .notice[data-tone="ok"] { border-color: var(--ok); color: var(--ok); }
    .notice[data-tone="err"] { border-color: var(--err); color: var(--err); }

    .onboarding-bar {
      margin-top: 14px;
      padding: 10px 14px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border-strong);
      background: var(--surface);
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      font-size: 12.5px;
      color: var(--fg-2);
    }
    .onboarding-bar[hidden] { display: none; }

    .token-bar {
      margin-top: 12px;
      padding: 10px 14px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--origin);
      background: var(--origin-soft);
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 10px;
    }
    .token-bar[hidden] { display: none; }
    .token-bar input {
      flex: 1 1 200px;
      height: 31px;
      padding: 0 10px;
      border-radius: 6px;
      border: 1px solid var(--border-strong);
      background: var(--surface);
      color: var(--fg);
      font: inherit;
    }

    /* Views */
    .view { display: none; margin-top: 16px; }
    .view[data-active="true"] { display: block; }

    /* Surface Panels */
    .panel {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      overflow: hidden;
    }
    .panel-head {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 12px 16px;
      border-bottom: 1px solid var(--border);
    }
    .panel-title { font-size: 13.5px; font-weight: 600; letter-spacing: -0.01em; }
    .panel-sub { font-size: 12px; color: var(--fg-3); }
    .panel-body { padding: 16px; }

    /* Unified Flat 4-KPI Strip (Zero nested cards!) */
    .kpi-strip {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      overflow: hidden;
      margin-bottom: 16px;
    }
    .kpi-cell {
      padding: 15px 16px;
      border-right: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: 6px;
      min-width: 0;
    }
    .kpi-cell:last-child { border-right: 0; }
    .kpi-label {
      font-size: 12px;
      color: var(--fg-3);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
    }
    .kpi-val {
      font-size: 24px;
      font-weight: 700;
      letter-spacing: -0.03em;
      line-height: 1.1;
    }
    .bar-track {
      height: 4px;
      border-radius: 999px;
      background: var(--surface-2);
      overflow: hidden;
      display: flex;
      margin-top: 2px;
    }
    .bar-track span { height: 100%; display: block; transition: width 260ms ease; }
    .kpi-meta {
      display: flex;
      justify-content: space-between;
      gap: 6px;
      font-size: 11.5px;
      color: var(--fg-2);
    }

    /* Real Geographic Map Widget */
    .map-stage {
      position: relative;
      background: radial-gradient(ellipse at 55% 40%, var(--map-ocean-2) 0%, var(--map-ocean) 100%);
      width: 100%;
      aspect-ratio: 1000 / 480;
      min-height: 240px;
      max-height: 460px;
      overflow: hidden;
      user-select: none;
    }
    .map-svg {
      width: 100%;
      height: 100%;
      display: block;
    }
    .map-arc {
      fill: none;
      stroke-dasharray: 4 5;
      animation: arcFlow 24s linear infinite;
    }
    @keyframes arcFlow {
      from { stroke-dashoffset: 180; }
      to { stroke-dashoffset: 0; }
    }
    .map-pulse {
      transform-box: fill-box;
      transform-origin: center;
      animation: nodePulse 2.8s ease-out infinite;
    }
    @keyframes nodePulse {
      0% { transform: scale(0.8); opacity: 0.55; }
      70% { transform: scale(2.1); opacity: 0; }
      100% { transform: scale(2.1); opacity: 0; }
    }
    @media (prefers-reduced-motion: reduce) {
      .map-arc, .map-pulse { animation: none; }
    }

    .map-node { cursor: pointer; }
    .map-node .node-core { transition: r 140ms ease, stroke-width 140ms ease; }
    .map-node:hover .node-core,
    .map-node[data-selected="true"] .node-core {
      r: 6.2;
      stroke-width: 2.2;
    }

    /* Clean Non-Overlapping Map Footer Strip */
    .map-footer {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px 16px;
      padding: 11px 16px;
      border-top: 1px solid var(--border);
      background: var(--surface);
      font-size: 12px;
    }
    .map-legend {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 12px;
      color: var(--fg-2);
    }
    .legend-item {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      white-space: nowrap;
    }
    .map-readout {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px 12px;
      color: var(--fg);
      font-size: 12.5px;
    }

    /* Overview Grid */
    .overview-stack {
      display: grid;
      gap: 16px;
    }

    /* Chart */
    .chart-wrap { position: relative; width: 100%; height: 210px; }
    .chart-svg { width: 100%; height: 100%; display: block; }
    .chart-tip {
      position: absolute;
      pointer-events: none;
      display: none;
      z-index: 10;
      min-width: 168px;
      padding: 8px 10px;
      border-radius: 8px;
      background: var(--surface-2);
      border: 1px solid var(--border-strong);
      font-size: 11.5px;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.3);
    }

    /* View 2: Global Probes (Map OR Table + Waterfall Inspector) */
    .split-grid {
      display: grid;
      grid-template-columns: minmax(0, 1.45fr) minmax(300px, 0.95fr);
      gap: 16px;
      align-items: start;
    }

    .table-wrap { width: 100%; overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; }
    th {
      text-align: left;
      font-size: 11.5px;
      font-weight: 500;
      color: var(--fg-3);
      padding: 9px 14px;
      border-bottom: 1px solid var(--border);
      white-space: nowrap;
    }
    td {
      padding: 10px 14px;
      border-bottom: 1px solid var(--border);
      font-size: 12.5px;
      white-space: nowrap;
    }
    tbody tr { cursor: pointer; transition: background 110ms ease; }
    tbody tr:hover { background: var(--hover); }
    tbody tr[data-selected="true"] { background: var(--brand-soft); }
    tbody tr:last-child td { border-bottom: 0; }

    .pill {
      display: inline-flex;
      align-items: center;
      padding: 2px 7px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      white-space: nowrap;
    }
    .pill-cn { background: var(--cn-soft); color: var(--cn); }
    .pill-cf { background: var(--cf-soft); color: var(--cf); }
    .pill-good { background: var(--ok-soft); color: var(--ok); }
    .pill-fair { background: var(--origin-soft); color: var(--origin); }
    .pill-poor, .pill-down { background: var(--err-soft); color: var(--err); }

    /* Waterfall Inspector */
    .waterfall { display: grid; gap: 11px; }
    .wf-row { display: grid; gap: 5px; }
    .wf-head {
      display: flex;
      justify-content: space-between;
      font-size: 12px;
      color: var(--fg-2);
    }
    .wf-head strong { color: var(--fg); font-family: var(--font-mono); font-size: 11.5px; }
    .wf-track {
      position: relative;
      height: 8px;
      border-radius: 4px;
      background: var(--surface-2);
      overflow: hidden;
    }
    .wf-seg { position: absolute; top: 0; bottom: 0; border-radius: 4px; }

    .detail-kv {
      margin-top: 16px;
      padding-top: 12px;
      border-top: 1px solid var(--border);
      display: grid;
      gap: 8px;
      font-size: 12px;
    }
    .detail-kv-row {
      display: flex;
      justify-content: space-between;
      gap: 10px;
      color: var(--fg-2);
    }
    .detail-kv-row strong { color: var(--fg); font-weight: 500; }

    /* View 3: Security & Verify */
    .verify-list { display: grid; gap: 8px; }
    .verify-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 11px 13px;
      border-radius: var(--radius-sm);
      background: var(--surface-2);
      border: 1px solid var(--border);
    }
    .verify-row-left { display: flex; align-items: center; gap: 10px; min-width: 0; }
    .verify-row[data-ok="true"] .v-ic { color: var(--ok); }
    .verify-row[data-ok="false"] .v-ic { color: var(--err); }
    .verify-row-right { display: flex; align-items: center; gap: 8px; }

    .empty-box {
      padding: 30px 16px;
      text-align: center;
      color: var(--fg-3);
      font-size: 12.5px;
      display: grid;
      gap: 10px;
      justify-items: center;
    }

    @media (max-width: 1080px) {
      .kpi-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .kpi-cell:nth-child(2) { border-right: 0; }
      .kpi-cell:nth-child(1), .kpi-cell:nth-child(2) { border-bottom: 1px solid var(--border); }
      .split-grid { grid-template-columns: 1fr; }
    }

    @media (max-width: 860px) {
      .mobile-header { display: block; }
      .workspace { grid-template-columns: 1fr; min-height: auto; }
      .rail { display: none; }
      .canvas { padding: 14px 14px 36px; }
      .canvas-title { font-size: 17px; }
      .kpi-val { font-size: 20px; }
      .panel-head { padding: 11px 13px; }
      .panel-body { padding: 13px; }
      .map-stage { min-height: 215px; }
    }
  </style>
</head>
<body>
  <!-- Mobile Sticky Header & Segmented Navigation -->
  <header class="mobile-header">
    <div class="mobile-bar-top">
      <div class="mobile-brand">
        <div class="brand-badge">B</div>
        <div style="min-width:0">
          <div class="brand-name">BubAI Edge CDN</div>
          <div class="brand-domain">${safeDomain}</div>
        </div>
      </div>
      <div class="mobile-bar-actions">
        <button type="button" class="btn btn-sm" id="mobileDemoBtn">演示预览</button>
        <button type="button" class="btn btn-sm" id="mobileThemeBtn" aria-label="切换主题">
          <svg class="icon" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2"/></svg>
        </button>
      </div>
    </div>
    <nav class="mobile-tabs" aria-label="移动端视图导航">
      <button type="button" class="mobile-tab" data-view="overview" aria-current="page">总览拓扑</button>
      <button type="button" class="mobile-tab" data-view="probes">全球拨测</button>
      <button type="button" class="mobile-tab" data-view="security">安全体检</button>
    </nav>
  </header>

  <div class="workspace">
    <!-- Desktop Fixed Left Rail -->
    <aside class="rail" aria-label="主导航">
      <div>
        <div class="rail-brand">
          <div class="brand-badge">B</div>
          <div style="min-width:0">
            <div class="brand-name">BubAI Edge CDN</div>
            <div class="brand-domain">${safeDomain}</div>
          </div>
        </div>

        <nav class="nav-list">
          <button type="button" class="nav-btn" data-view="overview" aria-current="page">
            <span class="nav-btn-left">
              <svg class="icon" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>
              总览拓扑
            </span>
            <span class="kbd">1</span>
          </button>
          <button type="button" class="nav-btn" data-view="probes">
            <span class="nav-btn-left">
              <svg class="icon" viewBox="0 0 24 24"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>
              全球拨测
            </span>
            <span class="kbd">2</span>
          </button>
          <button type="button" class="nav-btn" data-view="security">
            <span class="nav-btn-left">
              <svg class="icon" viewBox="0 0 24 24"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
              安全与体检
            </span>
            <span class="kbd">3</span>
          </button>
        </nav>

        <div class="rail-section">
          <div class="rail-status">
            <div class="status-row"><span><span class="dot" id="dotCf"></span>CF Analytics</span><span class="mono" id="stCf">--</span></div>
            <div class="status-row"><span><span class="dot" id="dotTc"></span>腾讯云 CDN</span><span class="mono" id="stTc">--</span></div>
            <div class="status-row"><span><span class="dot" id="dotCat"></span>腾讯云 CAT</span><span class="mono" id="stCat">--</span></div>
            <div class="status-row"><span><span class="dot" id="dotSign"></span>Type D 验签</span><span class="mono" id="stSign">--</span></div>
          </div>
        </div>
      </div>

      <div class="rail-footer">
        <div class="mode-switch" role="group" aria-label="数据源模式">
          <button type="button" id="modeLiveBtn" aria-pressed="true">真实线上</button>
          <button type="button" id="modeDemoBtn" aria-pressed="false">演示预览</button>
        </div>
        <button type="button" class="btn" id="themeBtn" style="width:100%">
          <svg class="icon" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2"/></svg>
          切换深浅主题
        </button>
      </div>
    </aside>

    <!-- Right Focused Canvas -->
    <main class="canvas">
      <header class="canvas-head">
        <div class="canvas-title-wrap">
          <h1 class="canvas-title" id="viewHeading">总览拓扑</h1>
          <span class="live-pill" id="livePill" data-mode="live">
            <span class="dot dot-ok" style="margin:0"></span>
            <span id="livePillText">实时遥测</span>
          </span>
        </div>

        <div class="toolbar">
          <div class="seg" role="group" aria-label="时间范围">
            <button type="button" data-range="24h" aria-pressed="false">24h</button>
            <button type="button" data-range="7d" aria-pressed="true">7d</button>
            <button type="button" data-range="30d" aria-pressed="false">30d</button>
          </div>
          <button type="button" class="btn" id="probeBtn">
            <svg class="icon" viewBox="0 0 24 24"><path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/></svg>
            立即拨测
          </button>
          <button type="button" class="btn btn-primary" id="verifyBtn">
            <svg class="icon" viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg>
            一键体检
          </button>
        </div>
      </header>

      <div class="notice" id="noticeBar" data-show="false" role="status"></div>

      <div class="onboarding-bar" id="emptyLiveHint" hidden>
        <span>当前 Worker 尚未绑定线上统计密钥（D1 / 腾讯云 / CF Analytics），已展示空态。</span>
        <div style="display:flex;gap:8px">
          <button type="button" class="btn btn-sm" id="hintProbeBtn">执行一次实时拨测</button>
          <button type="button" class="btn btn-sm btn-primary" id="hintDemoBtn">开启演示预览</button>
        </div>
      </div>

      <form class="token-bar" id="tokenBanner" hidden>
        <span style="font-size:12.5px;font-weight:600">需要访问令牌</span>
        <input type="password" id="tokenInput" placeholder="输入 DASHBOARD_TOKEN 解锁" autocomplete="off" />
        <button type="submit" class="btn btn-primary">解锁</button>
      </form>

      <!-- VIEW 1: OVERVIEW & REAL GEO MAP -->
      <section class="view" id="view-overview" data-active="true">
        <!-- Unified 4-KPI Strip (Zero nested cards) -->
        <div class="kpi-strip num">
          <div class="kpi-cell">
            <div class="kpi-label"><span>周期总流量</span><span class="mono" style="color:var(--fg-3)">EDGE</span></div>
            <div class="kpi-val" id="kpiTotalFlux">0 B</div>
            <div class="bar-track"><span id="barCn" style="background:var(--cn);width:0%"></span><span id="barCf" style="background:var(--cf);width:0%"></span></div>
            <div class="kpi-meta"><span id="txtCn">境内 0 B</span><span id="txtCf">境外 0 B</span></div>
          </div>
          <div class="kpi-cell">
            <div class="kpi-label"><span>综合缓存命中率</span><span class="mono" style="color:var(--fg-3)">HIT</span></div>
            <div class="kpi-val" id="kpiHitRate">0.0%</div>
            <div class="bar-track"><span id="barHit" style="background:var(--ok);width:0%"></span></div>
            <div class="kpi-meta"><span id="txtHitCn">境内 0%</span><span id="txtHitCf">境外 0%</span></div>
          </div>
          <div class="kpi-cell">
            <div class="kpi-label"><span>403 盗链拦截</span><span class="mono" style="color:var(--fg-3)">WAF</span></div>
            <div class="kpi-val" id="kpiDenied">0</div>
            <div class="bar-track"><span id="barDeny" style="background:var(--err);width:0%"></span></div>
            <div class="kpi-meta"><span id="txtDenyRate">占比 0.00%</span><span id="txtOriginRate">回源 0%</span></div>
          </div>
          <div class="kpi-cell">
            <div class="kpi-label"><span>本月预估费用</span><span class="mono" style="color:var(--fg-3)">CNY</span></div>
            <div class="kpi-val" id="kpiCost">¥0.00</div>
            <div class="bar-track"><span id="barQuota" style="background:var(--origin);width:0%"></span></div>
            <div class="kpi-meta"><span>R2 $0 · CF $0</span><span id="txtQuota">警戒 100 GB</span></div>
          </div>
        </div>

        <div class="overview-stack">
          <!-- Real Geographic Dual-CDN Map -->
          <div class="panel">
            <div class="panel-head">
              <div>
                <div class="panel-title">全球双 CDN 边缘拓扑与实时速度</div>
                <div class="panel-sub">Natural Earth 真实地理投影 · 点击节点查看分流与耗时</div>
              </div>
              <div class="seg" role="group" aria-label="地图视野">
                <button type="button" data-map-zoom="global" aria-pressed="true">全球视野</button>
                <button type="button" data-map-zoom="apac" aria-pressed="false">亚太 · 中国</button>
              </div>
            </div>
            <div class="map-stage">
              <svg class="map-svg" id="overviewMapSvg" viewBox="0 0 1000 480" preserveAspectRatio="xMidYMid meet"></svg>
            </div>
            <div class="map-footer">
              <div class="map-legend">
                <span class="legend-item"><span class="dot" style="background:var(--cn);margin:0"></span>中国内地 · 腾讯云 CDN</span>
                <span class="legend-item"><span class="dot" style="background:var(--cf);margin:0"></span>海外 · Cloudflare Edge</span>
                <span class="legend-item"><span class="dot" style="background:var(--brand);margin:0"></span>Private R2 源站</span>
              </div>
              <div class="map-readout" id="overviewMapReadout">
                <span class="mono" style="color:var(--fg-2)">点击地图节点查看实测 TTFB</span>
              </div>
            </div>
          </div>

          <!-- Traffic Trend Chart -->
          <div class="panel">
            <div class="panel-head">
              <div>
                <div class="panel-title">境内外边缘流量与回源趋势</div>
                <div class="panel-sub">悬停柱体查看腾讯云边缘、CF 边缘与 R2 回源 MISS 明细</div>
              </div>
              <button type="button" class="btn btn-sm" id="syncTcBtn">同步腾讯云</button>
            </div>
            <div class="panel-body">
              <div class="chart-wrap" id="trafficChart"></div>
            </div>
          </div>
        </div>
      </section>

      <!-- VIEW 2: GLOBAL PROBES (MAP VIEW <-> LIST VIEW + WATERFALL) -->
      <section class="view" id="view-probes" data-active="false">
        <div class="split-grid">
          <div class="panel">
            <div class="panel-head">
              <div class="seg" role="group" aria-label="拨测视图切换">
                <button type="button" data-probe-display="map" aria-pressed="true">地图视角</button>
                <button type="button" data-probe-display="list" aria-pressed="false">列表视角</button>
              </div>
              <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">
                <div class="seg" role="group" aria-label="区域筛选">
                  <button type="button" data-scope="all" aria-pressed="true">全部</button>
                  <button type="button" data-scope="cn" aria-pressed="false">国内</button>
                  <button type="button" data-scope="overseas" aria-pressed="false">海外</button>
                </div>
                <div class="seg" id="probeMapZoomSeg" role="group" aria-label="拨测地图视野">
                  <button type="button" data-map-zoom="global" aria-pressed="true">全球</button>
                  <button type="button" data-map-zoom="apac" aria-pressed="false">亚太</button>
                </div>
              </div>
            </div>

            <!-- Map Mode -->
            <div id="probeMapContainer">
              <div class="map-stage">
                <svg class="map-svg" id="probeMapSvg" viewBox="0 0 1000 480" preserveAspectRatio="xMidYMid meet"></svg>
              </div>
              <div class="map-footer">
                <div class="map-legend">
                  <span class="legend-item"><span class="dot" style="background:var(--ok);margin:0"></span>&lt; 50ms 优</span>
                  <span class="legend-item"><span class="dot" style="background:var(--origin);margin:0"></span>50–150ms 良</span>
                  <span class="legend-item"><span class="dot" style="background:var(--err);margin:0"></span>&gt; 150ms 慢</span>
                </div>
                <span class="mono" style="color:var(--fg-3)">点击节点同步右侧耗时瀑布</span>
              </div>
            </div>

            <!-- List Mode -->
            <div id="probeListContainer" class="table-wrap" hidden>
              <table>
                <thead>
                  <tr>
                    <th>节点</th>
                    <th>运营商 / 来源</th>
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

          <!-- Right Timing Waterfall Inspector -->
          <div class="panel">
            <div class="panel-head">
              <div>
                <div class="panel-title">HTTP 请求耗时瀑布</div>
                <div class="panel-sub" id="wfTarget">选择地图或列表节点</div>
              </div>
            </div>
            <div class="panel-body" id="waterfallBody">
              <div class="empty-box">点击任意拨测节点，查看 DNS → TCP → TLS → TTFB → 传输分段耗时。</div>
            </div>
          </div>
        </div>
      </section>

      <!-- VIEW 3: SECURITY & PROTOCOL VERIFY -->
      <section class="view" id="view-security" data-active="false">
        <div class="split-grid">
          <div class="panel">
            <div class="panel-head">
              <div>
                <div class="panel-title">协议验收体检（6 项）</div>
                <div class="panel-sub" id="verifyTime">尚未运行</div>
              </div>
            </div>
            <div class="panel-body">
              <div class="verify-list" id="verifyList">
                <div class="empty-box">点击右上角「一键体检」，实时校验未签名/篡改/过期拦截、200 放行、Range 206 与 CORS 头。</div>
              </div>
            </div>
          </div>

          <div class="panel">
            <div class="panel-head">
              <div>
                <div class="panel-title">403 拦截构成与回源健康</div>
                <div class="panel-sub">来源：CF Workers Analytics Engine</div>
              </div>
            </div>
            <div class="panel-body" id="secBreakdown">
              <div class="empty-box">暂无 403 拦截记录</div>
            </div>
          </div>
        </div>
      </section>
    </main>
  </div>

  <script>
    const DOMAIN = ${JSON.stringify(safeDomain)};
    const REQUIRES_TOKEN = ${requiresTokenLiteral};
    const WORLD_LAND_PATH = ${worldPathLiteral};
    const CHINA_TERRITORY_PATH = ${chinaPathLiteral};

    const MAP_VIEWS = {
      global: '0 0 1000 480',
      apac: '615 86 340 250',
    };

    // Exact geographic coordinates (lon, lat) + non-overlapping label placement
    const NODE_GEO = {
      'CN-North':   { lon: 116.4,  lat: 39.9,  city: '北京',   isChina: true,  dx: -8, dy: -8, anchor: 'end' },
      'CN-East':    { lon: 121.5,  lat: 31.2,  city: '上海',   isChina: true,  dx: 9,  dy: 3,  anchor: 'start' },
      'CN-South':   { lon: 113.3,  lat: 23.1,  city: '广州',   isChina: true,  dx: -9, dy: 2,  anchor: 'end' },
      'HK':         { lon: 114.2,  lat: 21.8,  city: '香港',   isChina: false, dx: 9,  dy: 11, anchor: 'start' },
      'JP':         { lon: 139.7,  lat: 35.7,  city: '东京',   isChina: false, dx: 9,  dy: 3,  anchor: 'start' },
      'SG':         { lon: 103.8,  lat: 1.35,  city: '新加坡', isChina: false, dx: 9,  dy: 4,  anchor: 'start' },
      'US-West':    { lon: -118.2, lat: 34.0,  city: '美西',   isChina: false, dx: -9, dy: 4,  anchor: 'end' },
      'US-East':    { lon: -77.5,  lat: 39.0,  city: '美东',   isChina: false, dx: 9,  dy: 3,  anchor: 'start' },
      'EU-Central': { lon: 8.7,    lat: 50.1,  city: '法兰克福', isChina: false, dx: 9, dy: -6, anchor: 'start' },
      'R2':         { lon: -97.5,  lat: 38.5,  city: 'Private R2', isOrigin: true, dx: 10, dy: -8, anchor: 'start' },
    };

    function projectLonLat(lon, lat) {
      const x = ((lon + 180) / 360) * 1000;
      const clamped = Math.max(-56, Math.min(82, lat));
      const y = ((82 - clamped) / 138) * 480;
      return [x, y];
    }

    const state = {
      view: 'overview',
      range: '7d',
      scope: 'all',
      mapZoom: 'global',
      probeDisplay: 'map',
      demo: false,
      selectedNodeKey: null,
      lastProbes: [],
      lastOriginDomain: 'r2-cdn.microvoid.io',
      token: localStorage.getItem('cdn_dash_token') || '',
      theme: localStorage.getItem('cdn_dash_theme') || 'dark',
    };
    document.documentElement.dataset.theme = state.theme;

    const $ = (id) => document.getElementById(id);
    const fmtBytes = (b) => {
      if (!b) return '0 B';
      const u = ['B', 'KB', 'MB', 'GB', 'TB'];
      const i = Math.min(u.length - 1, Math.floor(Math.log(Math.max(1, b)) / Math.log(1024)));
      return (b / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1) + ' ' + u[i];
    };
    const fmtRelative = (ts) => {
      if (!ts) return '暂无';
      const diff = Math.max(0, Math.floor(Date.now() / 1000) - ts);
      if (diff < 60) return diff + '秒前';
      if (diff < 3600) return Math.floor(diff / 60) + '分钟前';
      return Math.floor(diff / 3600) + '小时前';
    };

    function showNotice(msg, tone) {
      const el = $('noticeBar');
      if (!msg) { el.dataset.show = 'false'; return; }
      el.textContent = msg;
      el.dataset.tone = tone || '';
      el.dataset.show = 'true';
    }

    function switchView(view) {
      state.view = view;
      const titles = { overview: '总览拓扑', probes: '全球拨测', security: '安全与体检' };
      $('viewHeading').textContent = titles[view] || '总览拓扑';
      document.querySelectorAll('.view').forEach((s) => {
        s.dataset.active = String(s.id === 'view-' + view);
      });
      document.querySelectorAll('[data-view]').forEach((b) => {
        b.setAttribute('aria-current', b.dataset.view === view ? 'page' : 'false');
      });
    }

    function setMapZoom(zoom) {
      state.mapZoom = zoom;
      document.querySelectorAll('[data-map-zoom]').forEach((b) => {
        b.setAttribute('aria-pressed', String(b.dataset.mapZoom === zoom));
      });
      const vb = MAP_VIEWS[zoom] || MAP_VIEWS.global;
      $('overviewMapSvg').setAttribute('viewBox', vb);
      $('probeMapSvg').setAttribute('viewBox', vb);
      renderGeoMap('overviewMapSvg', state.lastProbes, 'route');
      renderGeoMap('probeMapSvg', state.lastProbes, 'latency');
    }

    function setProbeDisplay(mode) {
      state.probeDisplay = mode;
      document.querySelectorAll('[data-probe-display]').forEach((b) => {
        b.setAttribute('aria-pressed', String(b.dataset.probeDisplay === mode));
      });
      $('probeMapContainer').hidden = mode !== 'map';
      $('probeListContainer').hidden = mode !== 'list';
      $('probeMapZoomSeg').style.display = mode === 'map' ? 'inline-flex' : 'none';
    }

    function buildDemoData() {
      const now = Math.floor(Date.now() / 1000);
      const hourly = [];
      for (let i = 23; i >= 0; i--) {
        const wave = 0.55 + 0.45 * Math.sin((24 - i) * 0.48);
        const cn = Math.round((520 + 460 * wave) * 1024 * 1024);
        const cf = Math.round((310 + 280 * wave) * 1024 * 1024);
        hourly.push({ hourTs: now - i * 3600, cnBytes: cn, cfBytes: cf, originPullBytes: Math.round((cn + cf) * 0.022), deniedCount: Math.round(4 + 9 * wave) });
      }
      const allNodes = [
        { provider: 'tencent-cat', region: 'CN-East', city: '上海', isp: '电信', isChina: true, dnsMs: 4, tcpMs: 6, tlsMs: 7, ttfbMs: 22, totalMs: 34, statusCode: 200, resolvedIp: '101.226.18.42', cacheStatus: 'HIT', routingLabel: '腾讯云边缘', grade: 'good', checkedAt: now - 95 },
        { provider: 'tencent-cat', region: 'CN-North', city: '北京', isp: '联通', isChina: true, dnsMs: 5, tcpMs: 8, tlsMs: 8, ttfbMs: 29, totalMs: 44, statusCode: 200, resolvedIp: '123.151.72.19', cacheStatus: 'HIT', routingLabel: '腾讯云边缘', grade: 'good', checkedAt: now - 95 },
        { provider: 'tencent-cat', region: 'CN-South', city: '广州', isp: '移动', isChina: true, dnsMs: 4, tcpMs: 7, tlsMs: 8, ttfbMs: 26, totalMs: 40, statusCode: 200, resolvedIp: '183.60.15.88', cacheStatus: 'HIT', routingLabel: '腾讯云边缘', grade: 'good', checkedAt: now - 95 },
        { provider: 'globalping', region: 'HK', city: '香港', isp: 'Globalping', isChina: false, dnsMs: 6, tcpMs: 9, tlsMs: 11, ttfbMs: 36, totalMs: 53, statusCode: 200, resolvedIp: '172.67.184.12', cacheStatus: 'HIT', routingLabel: 'CF Edge', grade: 'good', checkedAt: now - 110 },
        { provider: 'globalping', region: 'SG', city: '新加坡', isp: 'Globalping', isChina: false, dnsMs: 7, tcpMs: 11, tlsMs: 13, ttfbMs: 44, totalMs: 65, statusCode: 200, resolvedIp: '104.21.48.91', cacheStatus: 'HIT', routingLabel: 'CF Edge', grade: 'good', checkedAt: now - 110 },
        { provider: 'globalping', region: 'JP', city: '东京', isp: 'Globalping', isChina: false, dnsMs: 5, tcpMs: 9, tlsMs: 10, ttfbMs: 33, totalMs: 49, statusCode: 200, resolvedIp: '104.21.48.91', cacheStatus: 'HIT', routingLabel: 'CF Edge', grade: 'good', checkedAt: now - 110 },
        { provider: 'globalping', region: 'US-West', city: '美西', isp: 'Globalping', isChina: false, dnsMs: 8, tcpMs: 14, tlsMs: 16, ttfbMs: 54, totalMs: 78, statusCode: 200, resolvedIp: '172.67.184.12', cacheStatus: 'HIT', routingLabel: 'CF Edge', grade: 'fair', checkedAt: now - 110 },
        { provider: 'globalping', region: 'EU-Central', city: '法兰克福', isp: 'Globalping', isChina: false, dnsMs: 9, tcpMs: 16, tlsMs: 18, ttfbMs: 62, totalMs: 89, statusCode: 200, resolvedIp: '104.21.48.91', cacheStatus: 'HIT', routingLabel: 'CF Edge', grade: 'fair', checkedAt: now - 110 },
      ];
      const filtered = state.scope === 'cn' ? allNodes.filter((n) => n.isChina) : state.scope === 'overseas' ? allNodes.filter((n) => !n.isChina) : allNodes;
      return {
        overview: {
          domain: DOMAIN, originDomain: 'r2-cdn.microvoid.io',
          kpis: { totalFluxBytes: 18.4 * 1024 ** 3, cnFluxBytes: 11.2 * 1024 ** 3, overseasFluxBytes: 7.2 * 1024 ** 3, overallHitRate: 97.1, cnHitRate: 98.4, overseasHitRate: 95.2, deniedTotal: 148, deniedRate: 0.08, originPullRate: 1.9, avgOriginLatencyMs: 142, estimatedMonthlyCostCny: 12.6, monthlyCnFluxLimitGb: 100 },
          deniedByReason: { missing_sign: 118, expired: 22, invalid_sign: 8 },
          hourly, lastProbeAt: now - 95,
          integrations: { cfAnalytics: true, tencentCdn: true, tencentCat: true, cdnSigning: true },
          lastVerify: {
            ok: true, checkedAt: now - 180,
            checks: [
              { id: 'unsigned_403', label: '未签名请求拦截', ok: true, statusCode: 403, detail: 'HTTP 403 (拒绝无签名直连)' },
              { id: 'tampered_403', label: '篡改签名拦截', ok: true, statusCode: 403, detail: 'HTTP 403 (MD5 常量时间验签)' },
              { id: 'expired_403', label: '过期签名拦截', ok: true, statusCode: 403, detail: 'HTTP 403 (时间戳已过期)' },
              { id: 'valid_200', label: '合法签名放行', ok: true, statusCode: 200, detail: 'HTTP 200 (10KB 探针正常)' },
              { id: 'range_206', label: 'Range 拖动支持', ok: true, statusCode: 206, detail: 'HTTP 206 (视频分片就绪)' },
              { id: 'cors_headers', label: 'CORS 响应头完整', ok: true, statusCode: 200, detail: 'ACAO=*' },
            ],
          },
        },
        probes: { latestByNode: filtered },
      };
    }

    function latencyColor(ms) {
      if (ms === null || ms === undefined) return 'var(--fg-3)';
      if (ms < 50) return 'var(--ok)';
      if (ms <= 150) return 'var(--origin)';
      return 'var(--err)';
    }

    function renderGeoMap(svgId, nodes, colorMode) {
      const svg = $(svgId);
      if (!svg) return;
      const isApac = state.mapZoom === 'apac';
      const scaleFactor = isApac ? 0.42 : 1;
      const rCore = isApac ? 3.2 : 4.8;
      const rPulse = isApac ? 5.5 : 8.5;
      const fontSize = isApac ? 7.2 : 10.5;
      const strokeW = isApac ? 0.5 : 0.75;

      // Subtle lat/lon graticule
      let grid = '';
      for (let lon = -150; lon <= 150; lon += 30) {
        const [x] = projectLonLat(lon, 0);
        grid += '<line x1="' + x.toFixed(1) + '" y1="0" x2="' + x.toFixed(1) + '" y2="480" stroke="var(--map-grid)" stroke-width="' + strokeW + '" />';
      }
      for (let lat = -30; lat <= 60; lat += 30) {
        const [, y] = projectLonLat(0, lat);
        grid += '<line x1="0" y1="' + y.toFixed(1) + '" x2="1000" y2="' + y.toFixed(1) + '" stroke="var(--map-grid)" stroke-width="' + strokeW + '" />';
      }

      const land =
        '<path d="' + WORLD_LAND_PATH + '" fill="var(--map-land)" stroke="var(--map-land-stroke)" stroke-width="' + (isApac ? 0.45 : 0.65) + '" stroke-linejoin="round" />' +
        '<path d="' + CHINA_TERRITORY_PATH + '" fill="var(--map-cn-fill)" stroke="var(--map-cn-stroke)" stroke-width="' + (isApac ? 0.65 : 0.9) + '" stroke-linejoin="round" />';

      const [rx, ry] = projectLonLat(NODE_GEO.R2.lon, NODE_GEO.R2.lat);

      const activeNodes = nodes.length ? nodes : [
        { region: 'CN-North', city: '北京', isChina: true, ttfbMs: null, routingLabel: '腾讯云边缘' },
        { region: 'CN-East', city: '上海', isChina: true, ttfbMs: null, routingLabel: '腾讯云边缘' },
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
        const geo = NODE_GEO[n.region];
        if (!geo) return;
        const [x, y] = projectLonLat(geo.lon, geo.lat);
        const key = n.provider ? (n.provider + '::' + n.region + '::' + n.city + '::' + n.isp) : n.region;
        const isSel = key === state.selectedNodeKey;
        const color = colorMode === 'latency' && n.ttfbMs !== null
          ? latencyColor(n.ttfbMs)
          : (n.isChina ? 'var(--cn)' : 'var(--cf)');

        // Smooth geodesic-like curve toward R2 origin
        const mx = (x + rx) / 2;
        const my = Math.min(y, ry) - (Math.abs(x - rx) * 0.14 + 24);
        arcs += '<path class="map-arc" d="M' + x.toFixed(1) + ',' + y.toFixed(1) + ' Q' + mx.toFixed(1) + ',' + my.toFixed(1) + ' ' + rx.toFixed(1) + ',' + ry.toFixed(1) + '" stroke="' + color + '" stroke-opacity="' + (isSel ? '0.8' : '0.35') + '" stroke-width="' + (isApac ? 0.9 : 1.35) + '" />';

        const lx = x + geo.dx * scaleFactor;
        const ly = y + geo.dy * scaleFactor;
        const label = n.city + (n.ttfbMs !== null ? ' ' + n.ttfbMs + 'ms' : '');

        pins += '<g class="map-node" data-idx="' + idx + '" data-selected="' + isSel + '">' +
          '<circle class="map-pulse" cx="' + x.toFixed(1) + '" cy="' + y.toFixed(1) + '" r="' + rPulse + '" fill="' + color + '" />' +
          '<circle class="node-core" cx="' + x.toFixed(1) + '" cy="' + y.toFixed(1) + '" r="' + (isSel ? rCore * 1.25 : rCore) + '" fill="' + color + '" stroke="var(--map-ocean)" stroke-width="' + (isApac ? 1.1 : 1.6) + '" />' +
          '<text x="' + lx.toFixed(1) + '" y="' + ly.toFixed(1) + '" text-anchor="' + geo.anchor + '" font-size="' + fontSize + '" font-weight="600" font-family="var(--font-sans)" fill="var(--map-label-fg)" paint-order="stroke" stroke="var(--map-ocean)" stroke-width="' + (isApac ? 2.4 : 3.4) + '" stroke-linejoin="round">' + label + '</text>' +
        '</g>';
      });

      // Private R2 Origin Marker
      const r2Pin =
        '<g>' +
          '<circle cx="' + rx.toFixed(1) + '" cy="' + ry.toFixed(1) + '" r="' + (rPulse * 1.15) + '" fill="var(--brand)" fill-opacity="0.20" />' +
          '<circle cx="' + rx.toFixed(1) + '" cy="' + ry.toFixed(1) + '" r="' + (rCore * 1.15) + '" fill="var(--brand)" stroke="var(--map-ocean)" stroke-width="1.8" />' +
          '<text x="' + (rx + 10 * scaleFactor).toFixed(1) + '" y="' + (ry - 7 * scaleFactor).toFixed(1) + '" font-size="' + fontSize + '" font-weight="700" font-family="var(--font-mono)" fill="var(--map-label-fg)" paint-order="stroke" stroke="var(--map-ocean)" stroke-width="3.4">Private R2</text>' +
        '</g>';

      svg.innerHTML = grid + land + arcs + pins + r2Pin;

      svg.querySelectorAll('.map-node').forEach((el) => {
        el.addEventListener('click', () => {
          const n = activeNodes[Number(el.dataset.idx)];
          if (!n) return;
          if (nodes.length) {
            state.selectedNodeKey = n.provider + '::' + n.region + '::' + n.city + '::' + n.isp;
            renderWaterfall(n);
            renderProbesTable(state.lastProbes);
            renderGeoMap('overviewMapSvg', state.lastProbes, 'route');
            renderGeoMap('probeMapSvg', state.lastProbes, 'latency');
          }
          $('overviewMapReadout').innerHTML =
            '<strong>' + n.city + ' (' + n.region + ')</strong>' +
            '<span class="pill ' + (n.isChina ? 'pill-cn' : 'pill-cf') + '">' + (n.routingLabel || '') + '</span>' +
            '<span class="mono">' + (n.ttfbMs !== null ? 'TTFB ' + n.ttfbMs + 'ms · 总耗时 ' + n.totalMs + 'ms' : '待拨测') + '</span>' +
            (nodes.length ? '<button type="button" class="btn btn-sm" id="jumpWfBtn">查看耗时瀑布</button>' : '');
          const jBtn = $('jumpWfBtn');
          if (jBtn) jBtn.addEventListener('click', () => switchView('probes'));
        });
      });
    }

    function renderWaterfall(node) {
      const panel = $('waterfallBody');
      if (!node) {
        $('wfTarget').textContent = '选择地图或列表节点';
        panel.innerHTML = '<div class="empty-box">点击任意拨测节点，查看 DNS → TCP → TLS → TTFB → 传输分段耗时。</div>';
        return;
      }
      $('wfTarget').textContent = node.city + ' · ' + node.isp + ' (' + node.region + ')';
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
            '<button type="button" class="btn btn-sm" id="inlineDemoBtn">开启演示预览查看完整图表</button>' +
          '</div>';
        const b = $('inlineDemoBtn');
        if (b) b.addEventListener('click', () => setDemo(true));
        return;
      }

      const maxVal = Math.max(1, ...hourly.map((h) => h.cnBytes + h.cfBytes));
      const W = 960, H = 204, padL = 52, padR = 14, padT = 14, padB = 26;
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
        tbody.innerHTML = '<tr><td colspan="6"><div class="empty-box"><span>暂无拨测节点样本</span><span>点击「立即拨测」采集全球延迟，或开启「演示预览」。</span></div></td></tr>';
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
          renderGeoMap('probeMapSvg', state.lastProbes, 'latency');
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
            '<div><div style="font-weight:600;font-size:13px">' + c.label + '</div><div class="panel-sub">' + c.detail + '</div></div>' +
          '</div>' +
          '<div class="verify-row-right">' +
            (c.statusCode ? '<span class="pill ' + (c.ok ? 'pill-good' : 'pill-down') + ' mono">' + c.statusCode + '</span>' : '') +
            '<button type="button" class="btn btn-sm" data-curl="' + curlCmd.replace(/"/g, '&quot;') + '">复制 curl</button>' +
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
      state.lastOriginDomain = ov.originDomain || state.lastOriginDomain;

      const isEmptyLive = !state.demo && k.totalFluxBytes === 0 && (!pr.latestByNode || !pr.latestByNode.length);
      $('emptyLiveHint').hidden = !isEmptyLive;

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
        '<div class="waterfall">' +
          '<div class="wf-row"><div class="wf-head"><span>缺少签名 (missing_sign)</span><strong>' + mSign + '</strong></div><div class="bar-track"><span style="background:var(--err);width:' + Math.round((mSign / dMax) * 100) + '%"></span></div></div>' +
          '<div class="wf-row"><div class="wf-head"><span>签名过期 (expired)</span><strong>' + exp + '</strong></div><div class="bar-track"><span style="background:var(--origin);width:' + Math.round((exp / dMax) * 100) + '%"></span></div></div>' +
          '<div class="wf-row"><div class="wf-head"><span>签名篡改 / 非法路径</span><strong>' + bad + '</strong></div><div class="bar-track"><span style="background:var(--cn);width:' + Math.round((bad / dMax) * 100) + '%"></span></div></div>' +
        '</div>' +
        '<div class="detail-kv">' +
          '<div class="detail-kv-row"><span>腾讯云回源率</span><strong>' + k.originPullRate + '%</strong></div>' +
          '<div class="detail-kv-row"><span>平均回源耗时</span><strong>' + k.avgOriginLatencyMs + ' ms</strong></div>' +
        '</div>';

      $('livePill').dataset.mode = state.demo ? 'demo' : 'live';
      $('livePillText').textContent = state.demo ? '演示预览（合成数据）' : '实时遥测 · ' + fmtRelative(ov.lastProbeAt);
      $('mobileDemoBtn').textContent = state.demo ? '切回真实' : '演示预览';

      renderProbesTable(pr.latestByNode);
      renderGeoMap('overviewMapSvg', pr.latestByNode, 'route');
      renderGeoMap('probeMapSvg', pr.latestByNode, 'latency');
      renderChart(ov.hourly);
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

    function toggleTheme() {
      state.theme = state.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = state.theme;
      localStorage.setItem('cdn_dash_theme', state.theme);
    }

    async function triggerProbe() {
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
    }

    document.querySelectorAll('[data-view]').forEach((b) => b.addEventListener('click', () => switchView(b.dataset.view)));
    document.querySelectorAll('[data-map-zoom]').forEach((b) => b.addEventListener('click', () => setMapZoom(b.dataset.mapZoom)));
    document.querySelectorAll('[data-probe-display]').forEach((b) => b.addEventListener('click', () => setProbeDisplay(b.dataset.probeDisplay)));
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
    $('mobileDemoBtn').addEventListener('click', () => setDemo(!state.demo));
    $('hintDemoBtn').addEventListener('click', () => setDemo(true));
    $('hintProbeBtn').addEventListener('click', triggerProbe);
    $('themeBtn').addEventListener('click', toggleTheme);
    $('mobileThemeBtn').addEventListener('click', toggleTheme);
    $('probeBtn').addEventListener('click', triggerProbe);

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
