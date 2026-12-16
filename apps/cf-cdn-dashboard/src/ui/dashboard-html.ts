import { CHINA_TERRITORY_PATH, WORLD_LAND_PATH } from './world-map-data.js';

export function renderDashboardHtml(params: { domain: string; requiresToken: boolean }): string {
  const safeDomain = params.domain.replace(/[<>&"']/g, '');
  const requiresTokenLiteral = params.requiresToken ? 'true' : 'false';

  return `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20viewBox='0%200%2024%2024'%20fill='none'%3E%3Crect%20width='24'%20height='24'%20rx='6'%20fill='%2309090b'/%3E%3Cpath%20d='M5.5%2016.5L12%205.5L18.5%2016.5H5.5Z'%20stroke='%23fafafa'%20stroke-width='1.8'%20stroke-linejoin='round'/%3E%3Ccircle%20cx='12'%20cy='13.6'%20r='1.5'%20fill='%23fafafa'/%3E%3C/svg%3E" />
  <title>BubAI Edge CDN · ${safeDomain}</title>
  <script id="theme-init">
    (() => {
      try {
        const saved = localStorage.getItem('cdn_dash_theme');
        const theme = saved === 'dark' || saved === 'light'
          ? saved
          : (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
        document.documentElement.setAttribute('data-theme', theme);
      } catch {}
    })();
  </script>
  <style>
    :root,
    [data-theme="light"] {
      color-scheme: light;
      --font-sans: -apple-system, BlinkMacSystemFont, "Inter", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      --bg: #fafafa;
      --surface: #ffffff;
      --surface-subtle: #f4f4f5;
      --hover: #f4f4f5;
      --border: #e4e4e7;
      --border-strong: #d4d4d8;
      --fg: #09090b;
      --fg-2: #52525b;
      --fg-3: #606068;
      --accent: #2563eb;
      --accent-soft: rgba(37, 99, 235, 0.1);
      --accent-2: #0d9488;
      --accent-2-soft: rgba(13, 148, 136, 0.12);
      --ok: #15803d;
      --ok-dot: #16a34a;
      --ok-soft: rgba(22, 163, 74, 0.1);
      --warn: #b45309;
      --warn-dot: #d97706;
      --warn-soft: rgba(217, 119, 6, 0.12);
      --err: #b91c1c;
      --err-dot: #dc2626;
      --map-bg: #f8fafc;
      --map-land: #e4e4e7;
      --map-stroke: #d4d4d8;
      --map-china: rgba(37, 99, 235, 0.16);
      --map-china-stroke: rgba(37, 99, 235, 0.5);
      --map-grid: rgba(113, 113, 122, 0.12);
      --err-soft: rgba(220, 38, 38, 0.1);
      --scrim: rgba(9, 9, 11, 0.32);
      --drawer-shadow: -12px 0 36px rgba(9, 9, 11, 0.12);
      --toast-shadow: 0 8px 24px rgba(9, 9, 11, 0.12);
      --skeleton: #e4e4e7;
      --topbar-bg: rgba(255, 255, 255, 0.84);
      --dot-ink: rgba(9, 9, 11, 0.11);
      --hero-wash: rgba(37, 99, 235, 0.075);
      --kpi-bg: #f6f6f8;
      --kpi-hover: #efeff2;
    }

    [data-theme="dark"] {
      color-scheme: dark;
      --bg: #09090b;
      --surface: #111113;
      --surface-subtle: #18181b;
      --hover: #1c1c20;
      --border: #27272a;
      --border-strong: #3f3f46;
      --fg: #fafafa;
      --fg-2: #a1a1aa;
      --fg-3: #92929c;
      --accent: #60a5fa;
      --accent-soft: rgba(59, 130, 246, 0.16);
      --accent-2: #14b8a6;
      --accent-2-soft: rgba(20, 184, 166, 0.16);
      --ok: #4ade80;
      --ok-dot: #22c55e;
      --ok-soft: rgba(34, 197, 94, 0.14);
      --warn: #fbbf24;
      --warn-dot: #f59e0b;
      --warn-soft: rgba(245, 158, 11, 0.15);
      --err: #f87171;
      --err-dot: #ef4444;
      --err-soft: rgba(239, 68, 68, 0.15);
      --map-bg: #0c0c0f;
      --map-land: #222227;
      --map-stroke: #32323a;
      --map-china: rgba(59, 130, 246, 0.22);
      --map-china-stroke: rgba(96, 165, 250, 0.6);
      --map-grid: rgba(161, 161, 170, 0.12);
      --scrim: rgba(0, 0, 0, 0.56);
      --drawer-shadow: -16px 0 44px rgba(0, 0, 0, 0.5);
      --toast-shadow: 0 10px 28px rgba(0, 0, 0, 0.45);
      --skeleton: #27272a;
      --topbar-bg: rgba(17, 17, 19, 0.84);
      --dot-ink: rgba(250, 250, 250, 0.11);
      --hero-wash: rgba(96, 165, 250, 0.1);
      --kpi-bg: #161619;
      --kpi-hover: #1c1c21;
    }

    * { box-sizing: border-box; }
    [hidden] { display: none !important; }

    html, body {
      margin: 0;
      padding: 0;
      background: var(--bg);
      color: var(--fg);
      font-family: -apple-system, BlinkMacSystemFont, "Inter", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      font-size: 14px;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
      text-rendering: optimizeLegibility;
      caret-color: var(--accent);
    }

    body {
      position: relative;
      min-height: 100vh;
    }

    /* Architectural radial DotPattern + soft studio light wash behind header & summary telemetry */
    body::before {
      content: "";
      position: fixed;
      top: 0;
      left: 0;
      right: 0;
      height: 520px;
      pointer-events: none;
      z-index: 0;
      background-image:
        radial-gradient(ellipse 76% 68% at 50% -10%, var(--hero-wash), transparent 72%),
        radial-gradient(circle, var(--dot-ink) 1.25px, transparent 1.25px);
      background-size: 100% 100%, 20px 20px;
      -webkit-mask-image: radial-gradient(ellipse 92% 84% at 50% 12%, #000 32%, transparent 100%);
      mask-image: radial-gradient(ellipse 92% 84% at 50% 12%, #000 32%, transparent 100%);
    }

    ::selection {
      background: var(--accent-soft);
      color: var(--fg);
    }

    :focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }

    .sr-only {
      position: absolute;
      width: 1px;
      height: 1px;
      padding: 0;
      margin: -1px;
      overflow: hidden;
      clip: rect(0, 0, 0, 0);
      white-space: nowrap;
      border: 0;
    }

    .skip-link {
      position: absolute;
      left: 12px;
      top: -48px;
      z-index: 100;
      padding: 8px 14px;
      border-radius: 8px;
      background: var(--fg);
      color: var(--surface);
      font-size: 13px;
      font-weight: 500;
      text-decoration: none;
    }

    .skip-link:focus {
      top: 12px;
    }

    ::-webkit-scrollbar { width: 8px; height: 8px; }
    ::-webkit-scrollbar-track { background: transparent; }
    ::-webkit-scrollbar-thumb { background: var(--border-strong); border-radius: 999px; border: 2px solid transparent; background-clip: content-box; }
    ::-webkit-scrollbar-thumb:hover { background: var(--fg-3); border: 2px solid transparent; background-clip: content-box; }

    .mono {
      font-family: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace;
      font-variant-numeric: tabular-nums;
    }

    .num {
      font-variant-numeric: tabular-nums;
    }

    /* Top bar */
    .topbar {
      position: sticky;
      top: 0;
      z-index: 20;
      height: 56px;
      background: var(--topbar-bg);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      border-bottom: 1px solid var(--border);
    }

    .topbar-inner {
      max-width: 1000px;
      height: 100%;
      margin: 0 auto;
      padding: 0 24px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      min-width: 0;
    }

    .brand-mark {
      width: 26px;
      height: 26px;
      border-radius: 7px;
      background: var(--fg);
      color: var(--surface);
      display: grid;
      place-items: center;
      flex-shrink: 0;
    }

    .brand-title {
      margin: 0;
      font-size: 14px;
      font-weight: 600;
      letter-spacing: -0.015em;
      white-space: nowrap;
    }

    .brand-sep {
      color: var(--border-strong);
      user-select: none;
    }

    .brand-domains {
      font-size: 12px;
      color: var(--fg-2);
      padding: 2px 9px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--surface-subtle);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .topbar-controls {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-shrink: 0;
    }

    .segmented {
      display: inline-flex;
      align-items: center;
      padding: 2px;
      background: var(--surface-subtle);
      border: 1px solid var(--border);
      border-radius: 8px;
    }

    .seg-btn {
      appearance: none;
      border: 0;
      background: transparent;
      color: var(--fg-2);
      font-size: 12px;
      font-weight: 500;
      padding: 4px 10px;
      border-radius: 6px;
      cursor: pointer;
      transition: background 150ms ease, color 150ms ease;
    }

    .seg-btn:hover { color: var(--fg); }

    .seg-btn[aria-pressed="true"] {
      background: var(--surface);
      color: var(--fg);
      box-shadow: 0 1px 2px rgba(9, 9, 11, 0.06);
    }

    .icon-btn {
      appearance: none;
      width: 30px;
      height: 30px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--fg-2);
      display: grid;
      place-items: center;
      cursor: pointer;
      transition: background 150ms ease, color 150ms ease, border-color 150ms ease;
    }

    .icon-btn:hover {
      background: var(--hover);
      color: var(--fg);
      border-color: var(--border-strong);
    }

    /* Main container */
    .main {
      position: relative;
      z-index: 1;
      max-width: 1000px;
      margin: 0 auto;
      padding: 28px 24px 64px;
      display: flex;
      flex-direction: column;
      gap: 20px;
    }

    /* Optional token bar */
    .auth-bar {
      display: none;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 12px 16px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
    }

    .auth-bar.visible { display: flex; }

    .auth-input {
      flex: 1;
      max-width: 320px;
      height: 32px;
      padding: 0 10px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--fg);
      font-size: 13px;
    }

    /* Section (one elevation: crisp 1px studio frame) */
    .section {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 22px 24px;
      transition: border-color 150ms ease, background 150ms ease;
    }

    .section:hover {
      border-color: var(--border-strong);
    }

    .section-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      margin-bottom: 18px;
    }

    .section-title-group {
      display: flex;
      align-items: baseline;
      gap: 10px;
      min-width: 0;
    }

    .section-title {
      margin: 0;
      font-size: 16px;
      font-weight: 600;
      letter-spacing: -0.02em;
      color: var(--fg);
    }

    .section-meta {
      font-size: 12px;
      color: var(--fg-3);
      white-space: nowrap;
    }

    .section-right {
      display: flex;
      align-items: center;
      gap: 12px;
      flex-shrink: 0;
    }

    .section-summary {
      font-size: 13px;
      font-weight: 500;
      font-variant-numeric: tabular-nums;
      color: var(--fg-2);
    }

    .section-cta {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--surface-subtle);
      padding: 5px 10px;
      margin: 0;
      border-radius: 8px;
      font-family: inherit;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      font-size: 12px;
      font-weight: 500;
      color: var(--fg-2);
      transition: color 150ms ease, background 150ms ease, border-color 150ms ease;
    }

    .section:hover .section-cta,
    .section-cta:hover,
    .section-cta:focus-visible {
      color: var(--fg);
      border-color: var(--border-strong);
      background: var(--hover);
    }

    .section:hover .section-cta svg,
    .section-cta:hover svg,
    .section-cta:focus-visible svg {
      transform: translateX(2px);
    }

    .section-cta svg {
      transition: transform 150ms ease;
    }

    /* Section 1: Elevated Tonal KPI Stat Cards + Trend chart */
    .metrics-strip {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 12px;
      margin-bottom: 20px;
    }

    .metric-col {
      padding: 14px 16px;
      border: 1px solid var(--border);
      border-radius: 10px;
      background: var(--kpi-bg);
      min-width: 0;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      transition: border-color 150ms ease, background 150ms ease;
    }

    .metric-col:hover {
      border-color: var(--border-strong);
      background: var(--kpi-hover);
    }

    .metric-label {
      font-size: 12px;
      font-weight: 500;
      color: var(--fg-2);
      margin-bottom: 8px;
    }

    .metric-value {
      font-size: 25px;
      font-weight: 600;
      letter-spacing: -0.03em;
      line-height: 1.15;
      font-variant-numeric: tabular-nums;
      color: var(--fg);
    }

    .metric-sub {
      margin-top: 6px;
      font-size: 12px;
      font-variant-numeric: tabular-nums;
      color: var(--fg-3);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .budget-track {
      margin-top: 8px;
      height: 5px;
      width: 100%;
      background: var(--border);
      border-radius: 999px;
      overflow: hidden;
    }

    .budget-fill {
      height: 100%;
      border-radius: 999px;
      background: var(--accent);
      transition: width 220ms ease;
    }

    .budget-fill.warn { background: var(--warn-dot); }
    .budget-fill.err { background: var(--err-dot); }

    .chart-wrap {
      position: relative;
    }

    .chart-svg {
      display: block;
      width: 100%;
      height: 136px;
      overflow: visible;
    }

    .chart-foot {
      margin-top: 8px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      font-size: 11px;
      color: var(--fg-3);
    }

    .chart-legend {
      display: inline-flex;
      align-items: center;
      gap: 14px;
    }

    .legend-item {
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }

    .swatch {
      width: 8px;
      height: 8px;
      border-radius: 2px;
      display: inline-block;
    }

    .chart-tooltip {
      position: absolute;
      top: 0;
      left: 0;
      display: none;
      visibility: hidden;
      pointer-events: none;
      opacity: 0;
      padding: 6px 10px;
      border-radius: 8px;
      background: var(--fg);
      color: var(--surface);
      font-size: 11px;
      line-height: 1.45;
      white-space: nowrap;
      transition: opacity 120ms ease;
      z-index: 5;
    }

    /* Section 2: Global Edge Map */
    .map-stage {
      position: relative;
      padding-top: 2px;
    }

    .map-canvas {
      position: relative;
      border-radius: 10px;
      border: 1px solid var(--border);
      background: var(--map-bg);
      overflow: hidden;
    }

    .world-map-svg {
      display: block;
      width: 100%;
      height: auto;
      aspect-ratio: 1000 / 430;
    }

    .map-grid-line {
      stroke: var(--map-grid);
      stroke-width: 0.7;
      stroke-dasharray: 2 4;
    }

    .map-land {
      fill: var(--map-land);
      stroke: var(--map-stroke);
      stroke-width: 0.6;
      vector-effect: non-scaling-stroke;
    }

    .map-china {
      fill: var(--map-china);
      stroke: var(--map-china-stroke);
      stroke-width: 0.9;
      vector-effect: non-scaling-stroke;
    }

    .map-arc {
      fill: none;
      stroke-width: 1.1;
      stroke-dasharray: 3 3;
      opacity: 0.5;
    }

    .map-node {
      cursor: pointer;
    }

    .map-node:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }

    .map-node-pulse {
      opacity: 0.25;
      transform-box: fill-box;
      transform-origin: center;
      animation: mapPulse 2.4s ease-out infinite;
    }

    @keyframes mapPulse {
      0% { transform: scale(1); opacity: 0.35; }
      100% { transform: scale(2.4); opacity: 0; }
    }

    .map-node-label {
      font-family: var(--font-sans);
      font-size: 10px;
      font-weight: 500;
      fill: var(--fg-2);
      paint-order: stroke;
      stroke: var(--map-bg);
      stroke-width: 2.5px;
      stroke-linejoin: round;
      pointer-events: none;
      user-select: none;
    }

    .map-tooltip {
      position: absolute;
      top: 0;
      left: 0;
      display: none;
      visibility: hidden;
      pointer-events: none;
      opacity: 0;
      padding: 7px 11px;
      border-radius: 8px;
      background: var(--fg);
      color: var(--surface);
      font-size: 11px;
      line-height: 1.5;
      white-space: nowrap;
      transition: opacity 120ms ease;
      z-index: 6;
      box-shadow: 0 6px 18px rgba(0, 0, 0, 0.18);
    }

    .map-foot {
      margin-top: 12px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 10px 16px;
      font-size: 12px;
      color: var(--fg-2);
    }

    .map-region-pills {
      display: inline-flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px 16px;
    }

    .map-region-item {
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }

    .map-region-ms {
      font-weight: 600;
      color: var(--fg);
    }

    .map-legend {
      display: inline-flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px 12px;
      font-size: 11px;
      color: var(--fg-3);
    }

    /* Section 2: Independent Speed Time Toolbar & Popover */
    .speed-controls-zone {
      cursor: default;
    }

    .speed-toolbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 10px 12px;
      padding: 12px 0;
      border-top: 1px solid var(--border);
    }

    .speed-toolbar-left,
    .speed-toolbar-right {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
      min-width: 0;
    }

    .speed-window-pill {
      appearance: none;
      height: 30px;
      padding: 0 10px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--surface-subtle);
      color: var(--fg-2);
      font-size: 12px;
      font-weight: 500;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      cursor: pointer;
      max-width: 100%;
      transition: background 150ms ease, border-color 150ms ease, color 150ms ease;
    }

    .speed-window-pill:hover {
      background: var(--hover);
      border-color: var(--border-strong);
      color: var(--fg);
    }

    .speed-window-pill.is-custom {
      border-color: var(--accent);
      background: var(--accent-soft);
      color: var(--accent);
    }

    .speed-window-pill-text {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .speed-undo-btn {
      height: 30px;
      padding: 0 9px;
      font-size: 11px;
    }

    .speed-custom-popover {
      margin-bottom: 14px;
      padding: 14px 16px;
      border: 1px solid var(--border-strong);
      border-radius: 10px;
      background: var(--surface-subtle);
      display: flex;
      flex-direction: column;
      gap: 12px;
    }

    .speed-custom-popover[hidden] {
      display: none;
    }

    .speed-popover-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 6px 12px;
    }

    .speed-popover-title {
      font-size: 12px;
      font-weight: 600;
      color: var(--fg);
    }

    .speed-available-window {
      font-size: 11px;
      color: var(--fg-2);
    }

    .speed-quick-presets {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
    }

    .preset-chip {
      appearance: none;
      height: 26px;
      padding: 0 10px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--fg-2);
      font-size: 11px;
      font-weight: 500;
      cursor: pointer;
      transition: background 150ms ease, border-color 150ms ease, color 150ms ease;
    }

    .preset-chip:hover {
      background: var(--hover);
      border-color: var(--border-strong);
      color: var(--fg);
    }

    .preset-chip.active {
      border-color: var(--accent);
      background: var(--accent-soft);
      color: var(--accent);
    }

    .speed-datetime-row {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 10px 12px;
    }

    .speed-field {
      display: flex;
      flex-direction: column;
      gap: 4px;
      min-width: 0;
    }

    .speed-field-label {
      font-size: 11px;
      font-weight: 500;
      color: var(--fg-2);
    }

    .speed-dt-input {
      width: 100%;
      min-width: 0;
      height: 32px;
      padding: 0 10px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--fg);
      font-size: 12px;
      transition: border-color 150ms ease;
    }

    .speed-dt-input:hover {
      border-color: var(--border-strong);
    }

    .speed-dt-input:focus {
      border-color: var(--accent);
      box-shadow: 0 0 0 2px var(--accent-soft);
    }

    .speed-dt-input:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }

    .speed-popover-foot {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 8px 12px;
    }

    .speed-range-error {
      font-size: 12px;
      color: var(--err);
      font-weight: 500;
      flex: 1;
      min-width: 180px;
    }

    .speed-range-error[hidden] {
      display: none;
    }

    .speed-popover-actions {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-left: auto;
    }

    /* Section 2 & Drawer: Global Speed Multi-Region Trend Chart */
    .speed-trend-block {
      margin-top: 14px;
      padding-top: 14px;
      border-top: 1px solid var(--border);
      cursor: default;
    }

    .speed-trend-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 8px 14px;
      margin-bottom: 10px;
    }

    .speed-trend-title-wrap {
      display: flex;
      align-items: baseline;
      gap: 8px;
      flex-wrap: wrap;
    }

    .speed-trend-title {
      font-size: 13px;
      font-weight: 600;
      color: var(--fg);
    }

    .speed-trend-sub {
      font-size: 11px;
      color: var(--fg-3);
    }

    .speed-trend-legend {
      display: inline-flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px 14px;
      font-size: 11px;
      color: var(--fg-2);
    }

    .speed-trend-hint {
      font-size: 11px;
      color: var(--fg-3);
    }

    .speed-trend-stage {
      position: relative;
      user-select: none;
    }

    .speed-trend-svg {
      display: block;
      width: 100%;
      height: 176px;
      cursor: crosshair;
      overflow: visible;
    }

    .speed-trend-svg.compact {
      height: 148px;
    }

    .trend-axis-label {
      font-family: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace;
      font-size: 10.5px;
      fill: #5f5f68;
      user-select: none;
    }

    [data-theme="dark"] .trend-axis-label {
      fill: var(--fg-2);
    }

    .trend-brush-badge {
      position: absolute;
      top: 6px;
      left: 50%;
      transform: translateX(-50%);
      padding: 3px 9px;
      border-radius: 999px;
      background: #1d4ed8;
      color: #ffffff;
      font-size: 11px;
      font-weight: 500;
      pointer-events: none;
      white-space: nowrap;
      z-index: 8;
      visibility: hidden;
      opacity: 0;
      transition: opacity 100ms ease;
    }

    .trend-brush-badge.visible {
      visibility: visible;
      opacity: 1;
    }

    .speed-trend-tooltip {
      position: absolute;
      top: 0;
      left: 0;
      display: none;
      visibility: hidden;
      pointer-events: none;
      opacity: 0;
      min-width: 196px;
      padding: 8px 11px;
      border-radius: 8px;
      background: var(--fg);
      color: var(--surface);
      font-size: 11px;
      line-height: 1.5;
      white-space: nowrap;
      transition: opacity 100ms ease;
      z-index: 7;
      box-shadow: 0 8px 22px rgba(0, 0, 0, 0.22);
    }

    .trend-tip-head {
      font-weight: 600;
      margin-bottom: 4px;
      padding-bottom: 4px;
      border-bottom: 1px solid rgba(128, 128, 128, 0.28);
    }

    .trend-tip-meta {
      font-size: 10px;
      opacity: 0.78;
      margin-bottom: 4px;
    }

    .trend-tip-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }

    .trend-tip-grp {
      display: inline-flex;
      align-items: center;
      gap: 5px;
    }

    .speed-empty-box {
      padding: 24px 16px;
      border: 1px dashed var(--border-strong);
      border-radius: 10px;
      background: var(--surface-subtle);
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      text-align: center;
      gap: 8px;
    }

    .speed-empty-title {
      font-size: 13px;
      font-weight: 500;
      color: var(--fg);
    }

    .speed-empty-sub {
      font-size: 12px;
      color: var(--fg-2);
    }

    .map-region-sub {
      font-size: 11px;
      color: var(--fg-3);
      font-weight: 400;
    }

    /* Speed Drawer KPI Strip & Node History Sparkline */
    .drawer-speed-controls {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .drawer-speed-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 8px;
    }

    .speed-kpi-strip {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 10px;
    }

    .speed-kpi-col {
      padding: 10px 12px;
      border: 1px solid var(--border);
      border-radius: 10px;
      background: var(--kpi-bg);
      min-width: 0;
      transition: border-color 150ms ease;
    }

    .speed-kpi-col:hover {
      border-color: var(--border-strong);
    }

    .speed-kpi-label {
      font-size: 11px;
      font-weight: 500;
      color: var(--fg-2);
      margin-bottom: 4px;
    }

    .speed-kpi-val {
      font-size: 19px;
      font-weight: 600;
      letter-spacing: -0.025em;
      font-variant-numeric: tabular-nums;
      color: var(--fg);
      line-height: 1.2;
    }

    .speed-kpi-sub {
      margin-top: 3px;
      font-size: 11px;
      font-variant-numeric: tabular-nums;
      color: var(--fg-3);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .node-history-block {
      border-top: 1px solid var(--border);
      padding-top: 10px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .node-history-head {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 6px 10px;
    }

    .node-history-title {
      font-size: 12px;
      font-weight: 600;
      color: var(--fg);
    }

    .node-history-stats {
      font-size: 11px;
      color: var(--fg-2);
    }

    .node-history-stage {
      position: relative;
      min-height: 92px;
    }

    .node-history-svg {
      display: block;
      width: 100%;
      height: 108px;
      overflow: visible;
    }

    .node-history-tip {
      position: absolute;
      top: 0;
      left: 0;
      display: none;
      visibility: hidden;
      pointer-events: none;
      opacity: 0;
      padding: 6px 9px;
      border-radius: 7px;
      background: var(--fg);
      color: var(--surface);
      font-size: 11px;
      line-height: 1.45;
      white-space: nowrap;
      z-index: 6;
      transition: opacity 90ms ease;
      box-shadow: 0 6px 16px rgba(0, 0, 0, 0.22);
    }

    .node-history-empty {
      padding: 14px 0;
      font-size: 12px;
      color: var(--fg-3);
    }

    .latency-track {
      height: 6px;
      background: var(--surface-subtle);
      border-radius: 999px;
      overflow: hidden;
    }

    .latency-bar {
      height: 100%;
      border-radius: 999px;
      background: var(--ok-dot);
      transition: width 220ms ease;
    }

    .latency-bar.fair { background: var(--warn-dot); }
    .latency-bar.poor { background: var(--err-dot); }

    /* Section 3: Security & health summary */
    .security-grid {
      display: grid;
      grid-template-columns: 1.35fr 1fr;
      gap: 24px;
      border-top: 1px solid var(--border);
      padding-top: 16px;
    }

    .check-pills {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 10px 20px;
    }

    .check-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 13px;
      color: var(--fg);
    }

    .check-left {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }

    .check-label {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .check-code {
      font-size: 12px;
      color: var(--fg-3);
      flex-shrink: 0;
    }

    .security-right {
      border-left: 1px solid var(--border);
      padding-left: 24px;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      gap: 12px;
    }

    .deny-summary-num {
      font-size: 20px;
      font-weight: 600;
      letter-spacing: -0.02em;
      color: var(--fg);
    }

    .deny-summary-sub {
      font-size: 12px;
      color: var(--fg-2);
      margin-top: 2px;
    }

    .integration-line {
      display: flex;
      flex-wrap: wrap;
      gap: 6px 12px;
      font-size: 12px;
      color: var(--fg-2);
    }

    .int-item {
      display: inline-flex;
      align-items: center;
      gap: 5px;
    }

    /* Status dots & pills */
    .dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      flex-shrink: 0;
      background: var(--fg-3);
    }

    .dot.ok { background: var(--ok-dot); }
    .dot.warn { background: var(--warn-dot); }
    .dot.err { background: var(--err-dot); }

    .pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 2px 9px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 500;
    }

    .pill.ok { background: var(--ok-soft); color: var(--ok); }
    .pill.warn { background: var(--warn-soft); color: var(--warn); }
    .pill.err { background: var(--err-soft); color: var(--err); }
    .pill.neutral { background: var(--surface-subtle); color: var(--fg-2); }

    /* Buttons */
    .btn {
      appearance: none;
      height: 32px;
      padding: 0 12px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--fg);
      font-size: 12px;
      font-weight: 500;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      cursor: pointer;
      transition: background 150ms ease, border-color 150ms ease, opacity 150ms ease;
    }

    .btn:hover:not(:disabled) {
      background: var(--hover);
      border-color: var(--border-strong);
    }

    .btn-primary {
      background: var(--fg);
      border-color: var(--fg);
      color: var(--surface);
    }

    .btn-primary:hover:not(:disabled) {
      opacity: 0.88;
      background: var(--fg);
      border-color: var(--fg);
    }

    .btn:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }

    /* Slide-over Drawer (authored progressive disclosure) */
    .drawer-backdrop {
      position: fixed;
      inset: 0;
      z-index: 40;
      background: var(--scrim);
      opacity: 0;
      pointer-events: none;
      transition: opacity 200ms ease;
    }

    .drawer-backdrop.open {
      opacity: 1;
      pointer-events: auto;
    }

    .drawer {
      position: fixed;
      top: 0;
      right: 0;
      bottom: 0;
      z-index: 50;
      width: min(640px, 100vw);
      background: var(--surface);
      border-left: 1px solid var(--border);
      box-shadow: var(--drawer-shadow);
      display: flex;
      flex-direction: column;
      transform: translateX(100%);
      transition: transform 220ms cubic-bezier(0.16, 1, 0.3, 1);
    }

    .drawer.open {
      transform: translateX(0);
    }

    .drawer-head {
      padding: 18px 24px;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-shrink: 0;
    }

    .drawer-title {
      margin: 0;
      font-size: 16px;
      font-weight: 600;
      letter-spacing: -0.02em;
    }

    .drawer-actions {
      display: flex;
      align-items: center;
      gap: 8px;
    }

    .drawer-body {
      padding: 20px 24px 40px;
      overflow-y: auto;
      flex: 1;
      min-height: 0;
      display: flex;
      flex-direction: column;
      gap: 24px;
    }

    .drawer-body > * {
      flex-shrink: 0;
    }

    .drawer-block-title {
      margin: 0 0 10px;
      font-size: 13px;
      font-weight: 600;
      color: var(--fg);
      display: flex;
      align-items: center;
      justify-content: space-between;
    }

    .drawer-block-sub {
      font-size: 12px;
      font-weight: 400;
      color: var(--fg-3);
    }

    /* Tables inside drawer */
    .table-wrap {
      flex-shrink: 0;
      overflow-x: auto;
      border-top: 1px solid var(--border);
    }

    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12px;
    }

    th {
      text-align: left;
      font-weight: 500;
      color: var(--fg-3);
      padding: 8px 8px 8px 0;
      border-bottom: 1px solid var(--border);
      white-space: nowrap;
    }

    td {
      padding: 10px 8px 10px 0;
      border-bottom: 1px solid var(--border);
      color: var(--fg);
      vertical-align: middle;
    }

    tbody th[scope="row"] {
      color: var(--fg);
      font-weight: 400;
      white-space: normal;
      padding: 10px 8px 10px 0;
      vertical-align: middle;
    }

    th.r, td.r {
      text-align: right;
      padding-right: 0;
      padding-left: 8px;
    }

    tr:last-child td, tr:last-child th { border-bottom: 0; }

    tr.probe-row { cursor: pointer; transition: background 120ms ease; }
    tr.probe-row:hover { background: var(--hover); }
    tr.probe-row.selected { background: var(--accent-soft); }

    .probe-row-btn {
      appearance: none;
      border: 0;
      background: transparent;
      padding: 0;
      color: inherit;
      font: inherit;
      text-align: left;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 7px;
      border-radius: 4px;
    }

    .node-inspector {
      border: 1px solid var(--border);
      border-radius: 10px;
      background: var(--surface-subtle);
      padding: 14px 16px;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }

    .inspector-head {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }

    .inspector-title {
      font-size: 14px;
      font-weight: 600;
      color: var(--fg);
      display: flex;
      align-items: center;
      gap: 8px;
    }

    .inspector-sub {
      font-size: 11px;
      color: var(--fg-2);
      margin-top: 2px;
    }

    .inspector-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 8px 16px;
      font-size: 12px;
    }

    .inspector-kv {
      display: flex;
      justify-content: space-between;
      gap: 8px;
      border-bottom: 1px dashed var(--border);
      padding-bottom: 4px;
    }

    .inspector-k { color: var(--fg-3); }
    .inspector-v { color: var(--fg); text-align: right; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

    .waterfall {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .wf-row {
      display: grid;
      grid-template-columns: 52px 1fr 56px;
      align-items: center;
      gap: 10px;
      font-size: 11px;
    }

    .wf-label { color: var(--fg-2); }
    .wf-track { height: 7px; border-radius: 999px; background: var(--border); overflow: hidden; }
    .wf-bar { height: 100%; border-radius: 999px; }
    .wf-val { text-align: right; color: var(--fg); }

    .td-sub {
      display: block;
      font-size: 11px;
      color: var(--fg-3);
      margin-top: 1px;
    }

    .bar-row {
      display: grid;
      grid-template-columns: 140px 1fr 72px;
      align-items: center;
      gap: 12px;
      padding: 8px 0;
      border-bottom: 1px solid var(--border);
      font-size: 12px;
    }

    .bar-row:last-child { border-bottom: 0; }

    .empty-state {
      padding: 18px 0;
      font-size: 13px;
      color: var(--fg-3);
    }

    /* Skeleton */
    .skel {
      display: inline-block;
      height: 14px;
      border-radius: 4px;
      background: var(--skeleton);
      animation: pulse 1.4s ease-in-out infinite;
    }

    @keyframes pulse {
      0%, 100% { opacity: 0.45; }
      50% { opacity: 0.9; }
    }

    /* Toast */
    .toast {
      position: fixed;
      top: 68px;
      right: 24px;
      z-index: 60;
      max-width: 380px;
      padding: 10px 14px;
      border-radius: 10px;
      background: var(--fg);
      color: var(--surface);
      font-size: 12px;
      line-height: 1.45;
      box-shadow: var(--toast-shadow);
      opacity: 0;
      transform: translateY(-6px);
      pointer-events: none;
      transition: opacity 160ms ease, transform 160ms ease;
    }

    .toast.show {
      opacity: 1;
      transform: translateY(0);
    }

    .toast.err {
      background: #b91c1c;
      color: #ffffff;
    }

    @media (prefers-reduced-motion: reduce) {
      *,
      *::before,
      *::after {
        animation-duration: 0.01ms !important;
        animation-iteration-count: 1 !important;
        transition-duration: 0.01ms !important;
        scroll-behavior: auto !important;
      }
      .map-node-pulse,
      .skel {
        animation: none !important;
      }
    }

    @media (max-width: 760px) {
      .topbar-inner { padding: 0 16px; }
      .brand-domains, .brand-sep { display: none; }
      .main { padding: 20px 16px 48px; }
      .section { padding: 18px 16px; }
      .section-head { flex-direction: column; align-items: flex-start; gap: 6px; margin-bottom: 14px; }
      .section-title-group { flex-wrap: wrap; gap: 4px 10px; }
      .section-title { white-space: nowrap; }
      .section-meta { white-space: normal; }
      .section-right { width: 100%; justify-content: space-between; gap: 8px; }
      .section-summary { font-size: 12px; }
      .metrics-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
      .metric-col { padding: 12px 14px; }
      .metric-value { font-size: 21px; }
      .security-grid { grid-template-columns: 1fr; gap: 18px; }
      .security-right { border-left: 0; border-top: 1px solid var(--border); padding-left: 0; padding-top: 16px; }
      .speed-toolbar { gap: 8px; }
      .speed-toolbar .seg-btn { padding: 4px 8px; }
      .speed-datetime-row { grid-template-columns: 1fr; }
      .speed-kpi-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
      .speed-trend-hint { display: none; }
    }
  </style>
</head>
<body>
  <a class="skip-link" href="#main">跳转到主要内容</a>
  <header class="topbar">
    <div class="topbar-inner">
      <div class="brand">
        <div class="brand-mark" aria-hidden="true">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M2.5 11.5L8 2.5L13.5 11.5H2.5Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>
            <circle cx="8" cy="9.2" r="1.2" fill="currentColor"/>
          </svg>
        </div>
        <h1 class="brand-title">BubAI Edge CDN</h1>
        <span class="brand-sep" aria-hidden="true">/</span>
        <span class="brand-domains mono" id="domainLabel">${safeDomain}</span>
      </div>
      <div class="topbar-controls">
        <div class="segmented" role="group" aria-label="时间范围">
          <button type="button" class="seg-btn" data-range="24h" aria-pressed="true">24h</button>
          <button type="button" class="seg-btn" data-range="7d" aria-pressed="false">7d</button>
          <button type="button" class="seg-btn" data-range="30d" aria-pressed="false">30d</button>
        </div>
        <button type="button" class="icon-btn" id="themeBtn" aria-label="切换浅色或深色主题" aria-pressed="false" title="切换主题">
          <svg id="themeIcon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>
          </svg>
        </button>
      </div>
    </div>
  </header>

  <main class="main" id="main" tabindex="-1">
    <div class="auth-bar" id="authBar">
      <span style="font-size:13px;color:var(--fg-2)">此面板已启用访问口令，请输入后加载实时数据</span>
      <form id="authForm" style="display:flex;gap:8px;align-items:center">
        <label for="tokenInput" class="sr-only">访问口令</label>
        <input class="auth-input mono" id="tokenInput" type="password" autocomplete="current-password" placeholder="DASHBOARD_TOKEN" />
        <button type="submit" class="btn btn-primary" id="tokenSaveBtn">解锁</button>
      </form>
    </div>

    <!-- Section 1: Traffic & Spend -->
    <section class="section" id="secTraffic" aria-labelledby="secTrafficHeading">
      <div class="section-head">
        <div class="section-title-group">
          <h2 class="section-title" id="secTrafficHeading">流量与成本</h2>
          <span class="section-meta" id="trafficMeta">加载中…</span>
        </div>
        <div class="section-right">
          <span class="section-summary mono" id="trafficSummary">—</span>
          <button type="button" class="section-cta" data-open-drawer="traffic" aria-label="查看明细 · 流量与成本">查看明细
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3.5L10.5 8L6 12.5"/></svg>
          </button>
        </div>
      </div>

      <div class="metrics-strip">
        <div class="metric-col">
          <div class="metric-label">境内流量（腾讯云）</div>
          <div class="metric-value mono" id="mCnFlux"><span class="skel" style="width:76px"></span></div>
          <div class="metric-sub" id="mCnSub">按量计费</div>
        </div>
        <div class="metric-col">
          <div class="metric-label">境外流量（Cloudflare）</div>
          <div class="metric-value mono" id="mCfFlux"><span class="skel" style="width:68px"></span></div>
          <div class="metric-sub" id="mCfSub">零出网费</div>
        </div>
        <div class="metric-col">
          <div class="metric-label">本月预估与预算</div>
          <div class="metric-value mono" id="mCost"><span class="skel" style="width:60px"></span></div>
          <div class="budget-track"><div class="budget-fill" id="budgetFill" style="width:0%"></div></div>
          <div class="metric-sub mono" id="mBudgetSub">0 / 100 GB</div>
        </div>
        <div class="metric-col">
          <div class="metric-label">缓存命中与回源</div>
          <div class="metric-value mono" id="mHit"><span class="skel" style="width:60px"></span></div>
          <div class="metric-sub mono" id="mOriginSub">回源 —</div>
        </div>
      </div>

      <div class="chart-wrap">
        <svg class="chart-svg" id="trendSvg" role="img" viewBox="0 0 950 136" preserveAspectRatio="none" aria-label="境内外每小时流量趋势"></svg>
        <div class="chart-tooltip mono" id="chartTooltip"></div>
        <div class="chart-foot">
          <span class="mono" id="chartAxisLeft">—</span>
          <div class="chart-legend">
            <span class="legend-item"><i class="swatch" aria-hidden="true" style="background:var(--accent)"></i>境内腾讯云</span>
            <span class="legend-item"><i class="swatch" aria-hidden="true" style="background:var(--accent-2)"></i>境外 Cloudflare</span>
          </div>
          <span class="mono" id="chartAxisRight">—</span>
        </div>
      </div>
    </section>

    <!-- Section 2: Global Speed & Routing -->
    <section class="section" id="secSpeed" aria-labelledby="secSpeedHeading">
      <div class="section-head">
        <div class="section-title-group">
          <h2 class="section-title" id="secSpeedHeading">全球速度与分流</h2>
          <span class="section-meta mono" id="speedMeta">加载中…</span>
        </div>
        <div class="section-right">
          <span class="section-summary mono" id="speedSummary">—</span>
          <button type="button" class="section-cta" data-open-drawer="speed" aria-label="节点明细 · 全球速度与分流">节点明细
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3.5L10.5 8L6 12.5"/></svg>
          </button>
        </div>
      </div>

      <div class="speed-controls-zone" data-stop-drawer="true">
        <div class="speed-toolbar" id="speedTimeToolbar" data-testid="speed-time-toolbar">
          <div class="speed-toolbar-left">
            <div class="segmented" role="group" aria-label="全球速度时间范围">
              <button type="button" class="seg-btn" data-speed-range="6h" data-testid="speed-preset-6h" aria-pressed="false">6h</button>
              <button type="button" class="seg-btn" data-speed-range="24h" data-testid="speed-preset-24h" aria-pressed="true">24h</button>
              <button type="button" class="seg-btn" data-speed-range="7d" data-testid="speed-preset-7d" aria-pressed="false">7d</button>
              <button type="button" class="seg-btn" data-speed-range="30d" data-testid="speed-preset-30d" aria-pressed="false">30d</button>
              <button type="button" class="seg-btn" data-speed-range="custom" data-testid="speed-preset-custom" aria-pressed="false" aria-expanded="false" aria-controls="speedCustomPopover">自定义</button>
            </div>
            <button type="button" class="speed-window-pill mono" id="speedWindowPill" aria-expanded="false" aria-controls="speedCustomPopover" title="点击选择自定义时间段">
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <rect x="2" y="3" width="12" height="11" rx="2"/>
                <path d="M5 1.75V4M11 1.75V4M2 6.5H14"/>
              </svg>
              <span class="speed-window-pill-text" id="speedWindowPillText">最近 24 小时</span>
            </button>
            <button type="button" class="btn speed-undo-btn" id="speedUndoZoomBtn" hidden>
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M6.5 4L3 7.5L6.5 11"/>
                <path d="M3.5 7.5H10C11.9 7.5 13.5 9.1 13.5 11V12"/>
              </svg>
              <span>返回上一时段</span>
            </button>
          </div>
          <div class="speed-toolbar-right">
            <div class="segmented" role="group" aria-label="地图指标口径" data-testid="speed-metric-mode">
              <button type="button" class="seg-btn" data-speed-metric="avg" data-testid="speed-metric-avg" aria-pressed="true">时段均值</button>
              <button type="button" class="seg-btn" data-speed-metric="p95" data-testid="speed-metric-p95" aria-pressed="false">P95</button>
              <button type="button" class="seg-btn" data-speed-metric="latest" data-testid="speed-metric-latest" aria-pressed="false">时段最新</button>
            </div>
          </div>
        </div>

        <div class="speed-custom-popover" id="speedCustomPopover" data-testid="speed-custom-popover" hidden>
          <div class="speed-popover-top">
            <span class="speed-popover-title">自定义查询时间段 <span class="speed-available-window mono" id="speedLocalTz"></span></span>
            <span class="speed-available-window mono" id="speedAvailableWindow" data-testid="speed-available-window">已存历史：加载中…</span>
          </div>
          <div class="speed-quick-presets" id="speedQuickPresets" data-testid="speed-quick-presets">
            <button type="button" class="preset-chip" data-quick="6h" aria-pressed="false">近 6 小时</button>
            <button type="button" class="preset-chip" data-quick="today" aria-pressed="false">今天</button>
            <button type="button" class="preset-chip" data-quick="yesterday" aria-pressed="false">昨天</button>
            <button type="button" class="preset-chip" data-quick="last-peak" data-testid="speed-quick-peak" aria-pressed="false">昨晚高峰 (20:00–23:00)</button>
            <button type="button" class="preset-chip" data-quick="3d" aria-pressed="false">近 3 天</button>
            <button type="button" class="preset-chip" data-quick="all-available" aria-pressed="false">全部已有数据</button>
          </div>
          <div class="speed-datetime-row">
            <label class="speed-field">
              <span class="speed-field-label">开始时间</span>
              <input type="datetime-local" class="speed-dt-input mono" id="speedFromInput" data-testid="speed-from-input" />
            </label>
            <label class="speed-field">
              <span class="speed-field-label">结束时间</span>
              <input type="datetime-local" class="speed-dt-input mono" id="speedToInput" data-testid="speed-to-input" />
            </label>
          </div>
          <div class="speed-popover-foot">
            <span class="speed-range-error" id="speedRangeError" data-testid="speed-range-error" role="alert" hidden></span>
            <div class="speed-popover-actions">
              <button type="button" class="btn" id="speedRangeReset" data-testid="speed-range-reset">重置</button>
              <button type="button" class="btn btn-primary" id="speedRangeApply" data-testid="speed-range-apply">应用范围</button>
            </div>
          </div>
        </div>
      </div>

      <div class="map-stage">
        <div class="map-canvas">
          <svg class="world-map-svg" id="speedMapSvg" role="region" viewBox="0 25 1000 430" aria-label="全球边缘节点与境内外分流地图"></svg>
          <div class="map-tooltip mono" id="mapTooltip"></div>
        </div>
        <div class="map-foot">
          <div class="map-region-pills" id="mapRegionPills"></div>
          <div class="map-legend">
            <span class="legend-item"><i class="swatch" aria-hidden="true" style="background:var(--accent)"></i>境内腾讯云</span>
            <span class="legend-item"><i class="swatch" aria-hidden="true" style="background:var(--accent-2)"></i>境外 Cloudflare</span>
            <span class="legend-item"><i class="dot ok" aria-hidden="true"></i>&le;80ms</span>
            <span class="legend-item"><i class="dot warn" aria-hidden="true"></i>&le;220ms</span>
            <span class="legend-item"><i class="dot err" aria-hidden="true"></i>&gt;220ms</span>
          </div>
        </div>
      </div>

      <div class="speed-trend-block" id="speedTrendChart" data-testid="speed-trend-chart" data-stop-drawer="true">
        <div class="speed-trend-head">
          <div class="speed-trend-title-wrap">
            <span class="speed-trend-title">全球访问速度趋势</span>
            <span class="speed-trend-sub mono" id="speedTrendSub">均值 TTFB</span>
          </div>
          <div style="display:flex;align-items:center;gap:14px;flex-wrap:wrap">
            <div class="speed-trend-legend" id="speedTrendLegend"></div>
            <span class="speed-trend-hint">拖拽选区缩放</span>
          </div>
        </div>
        <div class="speed-trend-stage" id="speedTrendStage">
          <svg class="speed-trend-svg" id="speedTrendSvg" role="img" viewBox="0 0 950 184" aria-label="全球多区域访问速度时间趋势"></svg>
          <div class="trend-brush-badge mono" id="speedTrendBrushBadge"></div>
          <div class="speed-trend-tooltip mono" id="speedTrendTooltip" data-testid="speed-trend-tooltip"></div>
          <div id="speedTrendEmpty" hidden></div>
        </div>
      </div>
    </section>

    <!-- Section 3: Security & Protocol Health -->
    <section class="section" id="secSecurity" aria-labelledby="secSecurityHeading">
      <div class="section-head">
        <div class="section-title-group">
          <h2 class="section-title" id="secSecurityHeading">安全与协议健康</h2>
          <span class="section-meta" id="securityMeta">加载中…</span>
        </div>
        <div class="section-right">
          <span id="securityBadge"></span>
          <button type="button" class="section-cta" data-open-drawer="security" aria-label="体检详情 · 安全与协议健康">体检详情
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3.5L10.5 8L6 12.5"/></svg>
          </button>
        </div>
      </div>
      <div class="security-grid">
        <div class="check-pills" id="checkSummaryList">
          <span class="skel" style="width:140px"></span>
          <span class="skel" style="width:140px"></span>
        </div>
        <div class="security-right">
          <div>
            <div class="deny-summary-num mono" id="denySummaryNum">—</div>
            <div class="deny-summary-sub" id="denySummarySub">正在读取 403 拦截统计…</div>
          </div>
          <div class="integration-line" id="integrationLine"></div>
        </div>
      </div>
    </section>
  </main>

  <div class="drawer-backdrop" id="drawerBackdrop"></div>
  <div class="drawer" id="drawer" role="dialog" aria-modal="true" aria-labelledby="drawerTitle" inert aria-hidden="true">
    <div class="drawer-head">
      <h3 class="drawer-title" id="drawerTitle">详情</h3>
      <div class="drawer-actions">
        <div id="drawerPrimaryAction"></div>
        <button type="button" class="icon-btn" id="drawerCloseBtn" aria-label="关闭详情">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
            <path d="M18 6L6 18M6 6l12 12"/>
          </svg>
        </button>
      </div>
    </div>
    <div class="drawer-body" id="drawerBody"></div>
  </div>

  <div class="toast" id="toast" role="status" aria-live="polite"></div>

  <script>
    const REQUIRES_TOKEN = ${requiresTokenLiteral};
    const DEFAULT_DOMAIN = ${JSON.stringify(safeDomain)};

    const state = {
      range: '24h',
      speedRange: '24h',
      speedFrom: null,
      speedTo: null,
      speedMetric: 'avg',
      speedPopoverOpen: false,
      drawerPopoverOpen: false,
      speedRangeError: '',
      speedQuickActive: '',
      speedWindowHistory: [],
      probesReqId: 0,
      probesLoading: false,
      probeScope: 'all',
      selectedProbeKey: null,
      nodeHistoryCacheKey: '',
      nodeHistoryReqId: 0,
      nodeHistoryLoading: false,
      nodeHistoryError: '',
      nodeHistory: null,
      drawerSection: null,
      overview: null,
      probes: null,
      health: null,
      busyAction: false,
    };

    const SPEED_MAX_WINDOW_MS = 90 * 24 * 3600 * 1000;
    const SPEED_RANGE_DURATION_MS = {
      '6h': 6 * 3600 * 1000,
      '24h': 24 * 3600 * 1000,
      '7d': 7 * 24 * 3600 * 1000,
      '30d': 30 * 24 * 3600 * 1000,
    };
    const SPEED_SERIES_DEFS = [
      { group: '中国内地', color: 'var(--accent)', alwaysShow: true },
      { group: '亚太', color: 'var(--accent-2)', alwaysShow: true },
      { group: '欧美', color: '#8b5cf6', alwaysShow: true },
      { group: '其他', color: '#f59e0b', alwaysShow: false },
    ];

    function probeKey(n) {
      return [n.provider || '', n.region || '', n.city || '', n.isp || ''].join('|');
    }

    function pad2(v) {
      return String(v).padStart(2, '0');
    }

    function getLocalTzLabel() {
      const offsetMin = -new Date().getTimezoneOffset();
      const sign = offsetMin >= 0 ? '+' : '-';
      const absMin = Math.abs(offsetMin);
      const hrs = Math.floor(absMin / 60);
      const mins = absMin % 60;
      return 'UTC' + sign + hrs + (mins ? (':' + pad2(mins)) : '');
    }

    function fmtMs(val, spaced = false) {
      if (val == null || !Number.isFinite(Number(val))) return '—';
      return Number(val) + (spaced ? ' ms' : 'ms');
    }

    function localizeProbeError(msg) {
      const raw = String(msg || '').trim();
      if (!raw) return '时间段参数无效';
      if (/cannot exceed 90 days/i.test(raw)) return '单次查询跨度不能超过 90 天';
      if (/"from" must be earlier than "to"/i.test(raw)) return '开始时间必须早于结束时间';
      if (/"from" must be earlier than current time/i.test(raw)) return '开始时间必须早于当前时间';
      if (/requires "from" or "to"/i.test(raw)) return '自定义范围需要提供开始或结束时间';
      if (/calendar date does not exist|time component out of range|timezone offset|Invalid "(from|to)"/i.test(raw)) {
        return '时间格式或日期无效，请重新选择';
      }
      if (/Invalid "range"/i.test(raw)) return '时间范围参数无效';
      if (/Invalid "bucket"/i.test(raw)) return '时间聚合粒度参数无效';
      return raw;
    }

    function toLocalDateTimeInputValue(ms) {
      if (!Number.isFinite(ms)) return '';
      const d = new Date(ms);
      return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
        'T' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    }

    function parseLocalDateTimeInput(raw) {
      const s = String(raw || '').trim();
      if (!s) return null;
      const m = /^(\\d{4})-(\\d{2})-(\\d{2})[T ](\\d{2}):(\\d{2})(?::(\\d{2}))?$/.exec(s);
      if (!m) return null;
      const year = Number(m[1]);
      const month = Number(m[2]);
      const day = Number(m[3]);
      const hour = Number(m[4]);
      const minute = Number(m[5]);
      const sec = m[6] ? Number(m[6]) : 0;
      if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || sec > 59) return null;
      const d = new Date(year, month - 1, day, hour, minute, sec, 0);
      if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) return null;
      const ms = d.getTime();
      return Number.isFinite(ms) && ms > 0 ? ms : null;
    }

    const ISO_8601_URL_RE = /^(\\d{4})-(\\d{2})-(\\d{2})(?:[T ](\\d{2}):(\\d{2})(?::(\\d{2})(?:\\.(\\d{1,9}))?)?(?:Z|([+-])(\\d{2}):?(\\d{2}))?)?$/i;

    function parseUrlTimestampMs(raw) {
      if (raw == null) return null;
      const s = String(raw).trim();
      if (!s) return null;
      if (/^\\d+$/.test(s)) {
        const ms = Number(s);
        return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
      }
      const m = ISO_8601_URL_RE.exec(s);
      if (!m) return null;
      const year = Number(m[1]);
      const month = Number(m[2]);
      const day = Number(m[3]);
      const maxDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
      if (month < 1 || month > 12 || day < 1 || day > maxDay) return null;
      const hour = m[4] !== undefined ? Number(m[4]) : 0;
      const minute = m[5] !== undefined ? Number(m[5]) : 0;
      const sec = m[6] !== undefined ? Number(m[6]) : 0;
      if (hour > 23 || minute > 59 || sec > 59) return null;
      const fracMs = m[7] !== undefined ? Number(m[7].slice(0, 3).padEnd(3, '0')) : 0;
      let tzOffsetMs = 0;
      if (m[8] !== undefined) {
        const tzHour = Number(m[9]);
        const tzMin = Number(m[10]);
        if (tzHour > 23 || tzMin > 59) return null;
        tzOffsetMs = (m[8] === '+' ? 1 : -1) * (tzHour * 60 + tzMin) * 60000;
      }
      const parsed = Date.UTC(year, month - 1, day, hour, minute, sec, fracMs) - tzOffsetMs;
      return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    }

    function fmtDateTimeShort(ms, includeYear) {
      if (!Number.isFinite(ms)) return '—';
      const d = new Date(ms);
      const base = pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
      return includeYear ? (d.getFullYear() + '-' + base) : base;
    }

    function fmtDateTimeWithSec(ms) {
      if (!Number.isFinite(ms)) return '—';
      const d = new Date(ms);
      const base = pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' +
        pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
      return d.getFullYear() !== new Date().getFullYear() ? (d.getFullYear() + '-' + base) : base;
    }

    function fmtWindowRange(fromMs, toMs) {
      if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return '—';
      const nowYear = new Date().getFullYear();
      const fy = new Date(fromMs).getFullYear();
      const ty = new Date(toMs).getFullYear();
      const incYear = fy !== ty || fy !== nowYear;
      return fmtDateTimeShort(fromMs, incYear) + ' ~ ' + fmtDateTimeShort(toMs, incYear);
    }

    function fmtBucketSpan(bucketMs) {
      if (!Number.isFinite(bucketMs) || bucketMs <= 0) return '自动';
      const mins = Math.round(bucketMs / 60000);
      if (mins < 60) return mins + 'm';
      const hrs = mins / 60;
      if (hrs < 24) return (Number.isInteger(hrs) ? hrs : hrs.toFixed(1)) + 'h';
      const days = hrs / 24;
      return (Number.isInteger(days) ? days : days.toFixed(1)) + 'd';
    }

    function fmtAxisTick(ms, spanMs, isEdge, isNarrow) {
      if (!Number.isFinite(ms)) return '';
      const d = new Date(ms);
      if (isNarrow) {
        if (spanMs <= 24 * 3600 * 1000) {
          return isEdge
            ? (pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()))
            : (pad2(d.getHours()) + ':' + pad2(d.getMinutes()));
        }
        return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
      }
      if (spanMs <= 24 * 3600 * 1000 && !isEdge) {
        return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
      }
      if (spanMs > 14 * 24 * 3600 * 1000 && !isEdge) {
        return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
      }
      return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    }

    function estimateSvgTextWidth(str, fontSize) {
      let w = 0;
      const s = String(str || '');
      for (let i = 0; i < s.length; i++) {
        w += s.charCodeAt(i) > 127 ? fontSize * 1.02 : fontSize * 0.62;
      }
      return w;
    }

    function mapPinGeoBucket(p) {
      const r = String(p.region || '').toUpperCase();
      if (p.isChina || r.startsWith('CN')) return 'cn';
      if (r.startsWith('US') || r === 'CA' || r === 'MX' || r === 'BR' || r === 'CL' || r === 'AR') return 'americas';
      if (r.startsWith('EU') || ['GB', 'IE', 'DE', 'FR', 'NL', 'ES', 'PT', 'IT', 'CH', 'PL', 'SE', 'FI', 'NO'].includes(r)) return 'europe';
      if (['HK', 'TW', 'JP', 'KR', 'SG', 'MY', 'TH', 'VN', 'ID', 'PH', 'IN', 'BD', 'AU', 'NZ'].includes(r)) return 'apac';
      return 'other';
    }

    function getCurrentSpeedWindowMs() {
      if (state.speedRange === 'custom' && Number.isFinite(state.speedFrom) && Number.isFinite(state.speedTo)) {
        return { fromMs: state.speedFrom, toMs: state.speedTo };
      }
      const win = state.probes?.window;
      if (win && Number.isFinite(win.fromMs) && Number.isFinite(win.toMs)) {
        return { fromMs: win.fromMs, toMs: win.toMs };
      }
      const now = Date.now();
      const dur = SPEED_RANGE_DURATION_MS[state.speedRange] || SPEED_RANGE_DURATION_MS['24h'];
      return { fromMs: now - dur, toMs: now };
    }

    function getMetricLabel(metric) {
      if (metric === 'p95') return 'P95 TTFB';
      if (metric === 'latest') return '最新 TTFB';
      return '均值 TTFB';
    }

    function getNodeMetricValue(n, metric) {
      if (metric === 'p95') return n.p95TtfbMs != null ? Number(n.p95TtfbMs) : null;
      if (metric === 'latest') {
        if (n.statusCode < 200 || n.statusCode >= 400) return null;
        return Number.isFinite(Number(n.ttfbMs)) ? Number(n.ttfbMs) : null;
      }
      return n.avgTtfbMs != null ? Number(n.avgTtfbMs) : null;
    }

    function getGradeFromMs(ms) {
      if (ms == null || !Number.isFinite(ms)) return 'down';
      if (ms <= 80) return 'good';
      if (ms <= 220) return 'fair';
      return 'poor';
    }

    function getNodeMetricGrade(n, metric) {
      if (metric === 'latest') {
        if (n.statusCode < 200 || n.statusCode >= 400) return 'down';
        return n.grade || getGradeFromMs(Number(n.ttfbMs));
      }
      if (metric === 'p95') {
        if (n.okCount === 0 || n.p95TtfbMs == null) return 'down';
        return getGradeFromMs(Number(n.p95TtfbMs));
      }
      if (n.okCount === 0 || n.avgTtfbMs == null) return 'down';
      return n.avgGrade || getGradeFromMs(Number(n.avgTtfbMs));
    }

    function gradeToDotClass(grade) {
      if (grade === 'good') return 'ok';
      if (grade === 'fair') return 'warn';
      return 'err';
    }

    function gradeToStatusText(grade) {
      if (grade === 'good') return '正常';
      if (grade === 'fair') return '偏慢';
      if (grade === 'poor') return '较慢';
      return '异常';
    }

    function gradeToColor(grade) {
      if (grade === 'good') return 'var(--ok-dot)';
      if (grade === 'fair') return 'var(--warn-dot)';
      return 'var(--err-dot)';
    }

    function syncSpeedUrl() {
      try {
        const url = new URL(location.href);
        url.searchParams.set('speedRange', state.speedRange);
        if (state.speedRange === 'custom' && Number.isFinite(state.speedFrom) && Number.isFinite(state.speedTo)) {
          url.searchParams.set('speedFrom', String(state.speedFrom));
          url.searchParams.set('speedTo', String(state.speedTo));
        } else {
          url.searchParams.delete('speedFrom');
          url.searchParams.delete('speedTo');
        }
        url.searchParams.set('speedMetric', state.speedMetric);
        history.replaceState(null, '', url.pathname + url.search + url.hash);
      } catch {}
    }

    function initSpeedStateFromUrl() {
      try {
        const q = new URLSearchParams(location.search);
        const metric = q.get('speedMetric');
        if (metric === 'avg' || metric === 'p95' || metric === 'latest') {
          state.speedMetric = metric;
        }
        const sRange = q.get('speedRange');
        const fromMs = parseUrlTimestampMs(q.get('speedFrom'));
        const toMs = parseUrlTimestampMs(q.get('speedTo'));
        if (fromMs != null && toMs != null && fromMs < toMs && (toMs - fromMs) <= SPEED_MAX_WINDOW_MS) {
          state.speedRange = 'custom';
          state.speedFrom = fromMs;
          state.speedTo = toMs;
        } else if (sRange === '6h' || sRange === '24h' || sRange === '7d' || sRange === '30d') {
          state.speedRange = sRange;
          state.speedFrom = null;
          state.speedTo = null;
        } else {
          state.speedRange = state.range;
        }
      } catch {}
    }

    function buildProbesApiUrl() {
      const params = new URLSearchParams();
      params.set('scope', 'all');
      params.set('bucket', 'auto');
      if (state.speedRange === 'custom' && Number.isFinite(state.speedFrom) && Number.isFinite(state.speedTo)) {
        params.set('range', 'custom');
        params.set('from', String(state.speedFrom));
        params.set('to', String(state.speedTo));
      } else {
        const r = ['6h', '24h', '7d', '30d'].includes(state.speedRange) ? state.speedRange : '24h';
        params.set('range', r);
      }
      return '/api/probes?' + params.toString();
    }

    function buildNodeHistoryApiUrl(node) {
      const params = new URLSearchParams();
      params.set('region', node.region || '');
      params.set('city', node.city || '');
      if (node.isp) params.set('isp', node.isp);
      if (node.provider) params.set('provider', node.provider);
      const win = state.probes?.window;
      if (state.speedRange === 'custom' && Number.isFinite(state.speedFrom) && Number.isFinite(state.speedTo)) {
        params.set('range', 'custom');
        params.set('from', String(state.speedFrom));
        params.set('to', String(state.speedTo));
      } else if (win && Number.isFinite(win.fromMs) && Number.isFinite(win.toMs)) {
        params.set('from', String(win.fromMs));
        params.set('to', String(win.toMs));
      } else {
        params.set('range', ['6h', '24h', '7d', '30d'].includes(state.speedRange) ? state.speedRange : '24h');
      }
      params.set('limit', '240');
      return '/api/probes/node-history?' + params.toString();
    }

    function validateCustomInputs(fromVal, toVal) {
      if (!String(fromVal || '').trim() || !String(toVal || '').trim()) {
        return { error: '请选择完整的开始时间与结束时间' };
      }
      const fromMs = parseLocalDateTimeInput(fromVal);
      const toMs = parseLocalDateTimeInput(toVal);
      if (fromMs == null || toMs == null) {
        return { error: '时间格式无效，请重新选择' };
      }
      if (fromMs >= toMs) {
        return { error: '开始时间必须早于结束时间' };
      }
      if (toMs - fromMs > SPEED_MAX_WINDOW_MS) {
        return { error: '单次查询跨度不能超过 90 天' };
      }
      return { fromMs, toMs, error: '' };
    }

    function computeQuickPresetWindow(presetKey) {
      const now = Date.now();
      const nowEnd = Math.ceil(now / 60000) * 60000;
      if (presetKey === '6h') {
        return { fromMs: nowEnd - 6 * 3600 * 1000, toMs: nowEnd };
      }
      if (presetKey === 'today') {
        const d = new Date(now);
        let start = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
        if (nowEnd <= start) start = nowEnd - 3600 * 1000;
        return { fromMs: start, toMs: nowEnd };
      }
      if (presetKey === 'yesterday') {
        const d = new Date(now);
        const end = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
        const start = new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1, 0, 0, 0, 0).getTime();
        return { fromMs: start, toMs: end };
      }
      if (presetKey === 'last-peak') {
        const d = new Date(now);
        d.setDate(d.getDate() - 1);
        const start = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 20, 0, 0, 0).getTime();
        const end = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 0, 0, 0).getTime();
        return { fromMs: start, toMs: end };
      }
      if (presetKey === '3d') {
        return { fromMs: nowEnd - 3 * 24 * 3600 * 1000, toMs: nowEnd };
      }
      if (presetKey === 'all-available') {
        const avail = state.probes?.availableWindow;
        if (!avail || avail.minCheckedAt == null || avail.maxCheckedAt == null) {
          return { error: '当前数据库暂无已存历史拨测样本' };
        }
        let fromMs = Math.floor(avail.minCheckedAt / 60000) * 60000;
        let toMs = Math.ceil(avail.maxCheckedAt / 60000) * 60000;
        if (toMs <= fromMs) {
          fromMs -= 30 * 60 * 1000;
          toMs += 30 * 60 * 1000;
        }
        if (toMs - fromMs > SPEED_MAX_WINDOW_MS) {
          fromMs = toMs - SPEED_MAX_WINDOW_MS;
          return { fromMs, toMs, notice: '历史跨度超过 90 天，已自动截取最近 90 天' };
        }
        return { fromMs, toMs };
      }
      return { error: '未知的时间预设' };
    }

    function pushSpeedWindowHistory() {
      const cur = getCurrentSpeedWindowMs();
      state.speedWindowHistory.push({
        range: state.speedRange,
        fromMs: state.speedRange === 'custom' ? state.speedFrom : cur.fromMs,
        toMs: state.speedRange === 'custom' ? state.speedTo : cur.toMs,
      });
      if (state.speedWindowHistory.length > 10) {
        state.speedWindowHistory.shift();
      }
    }

    async function copyText(text, successMsg) {
      try {
        await navigator.clipboard.writeText(text);
        showToast(successMsg || '已复制到剪贴板');
      } catch {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        showToast(successMsg || '已复制到剪贴板');
      }
    }

    const BT = String.fromCharCode(96);
    const FENCE = BT + BT + BT;

    function buildWindowPromptMeta() {
      const win = getCurrentSpeedWindowMs();
      return {
        range: state.speedRange,
        from: Number.isFinite(win.fromMs) ? new Date(win.fromMs).toISOString() : null,
        to: Number.isFinite(win.toMs) ? new Date(win.toMs).toISOString() : null,
        label: fmtWindowRange(win.fromMs, win.toMs),
      };
    }

    function buildSingleNodeAiPrompt(n) {
      const target = n.targetHost || state.overview?.domain || '${safeDomain}';
      const expectedRoute = n.isChina ? '中国内地 → 腾讯云 CDN（回源 r2-cdn.microvoid.io）' : '海外 → Cloudflare for SaaS（r2-cdn.microvoid.io Worker 直连 R2）';
      const winMeta = buildWindowPromptMeta();
      const payload = {
        targetHost: target,
        queryWindow: winMeta,
        region: n.region,
        city: n.city,
        isp: n.isp,
        isChina: n.isChina,
        provider: n.provider,
        statusCode: n.statusCode,
        grade: n.grade,
        avgGrade: n.avgGrade || null,
        routingLabel: n.routingLabel,
        resolvedIp: n.resolvedIp || null,
        serverHeader: n.serverHeader || null,
        cacheStatus: n.cacheStatus || null,
        windowStats: {
          sampleCount: n.sampleCount ?? null,
          okCount: n.okCount ?? null,
          availabilityPct: n.availabilityPct ?? null,
          avgTtfbMs: n.avgTtfbMs ?? null,
          p95TtfbMs: n.p95TtfbMs ?? null,
          minTtfbMs: n.minTtfbMs ?? null,
          maxTtfbMs: n.maxTtfbMs ?? null,
          avgTotalMs: n.avgTotalMs ?? null,
        },
        timingsMs: {
          dns: n.dnsMs ?? null,
          tcp: n.tcpMs ?? null,
          tls: n.tlsMs ?? null,
          ttfb: n.ttfbMs,
          total: n.totalMs,
        },
        checkedAt: n.checkedAt ? new Date(n.checkedAt).toISOString() : null,
      };
      return [
        '请帮我排查这个 CDN 拨测节点的异常/延迟问题：',
        '',
        '- 目标域名：' + BT + target + BT,
        '- 查询时间段：' + BT + winMeta.label + BT + ' (' + (winMeta.from || '—') + ' ~ ' + (winMeta.to || '—') + ')',
        '- 预期分流：' + expectedRoute,
        '- 节点位置：' + n.city + ' (' + n.region + ') · ' + n.isp,
        '- 时段统计：均值 TTFB ' + BT + fmtMs(n.avgTtfbMs, true) + BT + ' · P95 ' + BT + fmtMs(n.p95TtfbMs, true) + BT + ' · 可用率 ' + BT + (n.availabilityPct != null ? (n.availabilityPct + '%') : '—') + BT + ' (' + (n.okCount ?? 0) + '/' + (n.sampleCount ?? 0) + ' 样本)',
        '- 最新实测：HTTP ' + BT + n.statusCode + BT + ' · TTFB ' + BT + n.ttfbMs + ' ms' + BT + ' · 总耗时 ' + BT + n.totalMs + ' ms' + BT + ' · 解析 IP ' + BT + (n.resolvedIp || '—') + BT,
        '- 命中与缓存：' + n.routingLabel + (n.serverHeader ? (' · Server: ' + BT + n.serverHeader + BT) : '') + (n.cacheStatus ? (' · Cache: ' + BT + n.cacheStatus + BT) : ''),
        '- 耗时拆解：DNS ' + BT + fmtMs(n.dnsMs) + BT + ' / TCP ' + BT + fmtMs(n.tcpMs) + BT + ' / TLS ' + BT + fmtMs(n.tlsMs) + BT + ' / TTFB ' + BT + n.ttfbMs + 'ms' + BT,
        '',
        FENCE + 'json',
        JSON.stringify(payload, null, 2),
        FENCE,
        '',
        '请分析：1) 分流是否命中预期节点；2) 延迟瓶颈在 DNS/TCP/TLS 还是回源 TTFB；3) 给出具体优化或排查命令。',
      ].join('\\n');
    }

    function buildAnomalousNodesAiPrompt(allNodes) {
      const target = state.overview?.domain || '${safeDomain}';
      const winMeta = buildWindowPromptMeta();
      const abnormal = allNodes.filter((n) => n.grade === 'down' || n.grade === 'poor' || n.avgGrade === 'down' || n.avgGrade === 'poor' || n.statusCode < 200 || n.statusCode >= 400);
      const list = abnormal.length ? abnormal : allNodes.slice().sort((a, b) => (b.avgTtfbMs ?? b.ttfbMs ?? 0) - (a.avgTtfbMs ?? a.ttfbMs ?? 0)).slice(0, 8);
      const header = abnormal.length
        ? '以下是 ' + BT + target + BT + ' 在 ' + BT + winMeta.label + BT + ' 时段内的 ' + abnormal.length + ' 个异常/高延迟节点（共 ' + allNodes.length + ' 个节点）：'
        : '在 ' + BT + winMeta.label + BT + ' 时段内无明显异常节点，以下是 ' + BT + target + BT + ' 平均延迟最高的 ' + list.length + ' 个节点（共 ' + allNodes.length + ' 个节点）：';
      return [
        '请帮我分析以下 CDN 全球拨测结果并给出排查/优化建议：',
        '',
        header,
        '- 查询时间段（ISO）：' + BT + (winMeta.from || '—') + ' ~ ' + (winMeta.to || '—') + BT,
        '',
        FENCE + 'json',
        JSON.stringify({
          targetHost: target,
          queryWindow: winMeta,
          summary: state.probes?.summary || null,
          regionAverages: state.probes?.regionAverages || [],
          nodes: list.map((n) => ({
            region: n.region,
            city: n.city,
            isp: n.isp,
            isChina: n.isChina,
            statusCode: n.statusCode,
            grade: n.grade,
            avgGrade: n.avgGrade || null,
            resolvedIp: n.resolvedIp || null,
            cacheStatus: n.cacheStatus || null,
            sampleCount: n.sampleCount ?? null,
            availabilityPct: n.availabilityPct ?? null,
            avgTtfbMs: n.avgTtfbMs ?? null,
            p95TtfbMs: n.p95TtfbMs ?? null,
            dnsMs: n.dnsMs ?? null,
            tcpMs: n.tcpMs ?? null,
            tlsMs: n.tlsMs ?? null,
            ttfbMs: n.ttfbMs,
            totalMs: n.totalMs,
          })),
        }, null, 2),
        FENCE,
      ].join('\\n');
    }

    const $ = (id) => document.getElementById(id);

    function hideTip(el) {
      if (!el) return;
      el.style.opacity = '0';
      el.style.visibility = 'hidden';
      el.style.display = 'none';
      el.style.left = '0px';
      el.style.top = '0px';
    }

    function showTip(el, html, computePos) {
      if (!el) return;
      el.innerHTML = html;
      el.style.left = '0px';
      el.style.top = '0px';
      el.style.visibility = 'hidden';
      el.style.display = 'block';
      const pos = computePos(el.offsetWidth || 200, el.offsetHeight || 60);
      el.style.left = pos.left + 'px';
      el.style.top = pos.top + 'px';
      el.style.visibility = 'visible';
      el.style.opacity = '1';
    }

    function hideAllTooltips() {
      document.querySelectorAll('.chart-tooltip, .map-tooltip, .speed-trend-tooltip, .node-history-tip').forEach(hideTip);
    }

    function esc(s) {
      return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    function fmtBytes(n) {
      const v = Number(n || 0);
      if (v <= 0) return '0 B';
      const units = ['B', 'KB', 'MB', 'GB', 'TB'];
      let i = 0;
      let val = v;
      while (val >= 1024 && i < units.length - 1) { val /= 1024; i++; }
      return (val >= 100 || i === 0 ? val.toFixed(0) : val.toFixed(1)) + ' ' + units[i];
    }

    function fmtTimeShort(sec) {
      const d = new Date(sec * 1000);
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      const dd = String(d.getDate()).padStart(2, '0');
      const hh = String(d.getHours()).padStart(2, '0');
      return state.range === '24h' ? hh + ':00' : mm + '-' + dd + ' ' + hh + ':00';
    }

    function fmtRel(ms) {
      if (!ms) return '尚未采集';
      const diff = Math.max(0, Math.floor((Date.now() - ms) / 1000));
      if (diff < 60) return diff + ' 秒前';
      if (diff < 3600) return Math.floor(diff / 60) + ' 分钟前';
      if (diff < 86400) return Math.floor(diff / 3600) + ' 小时前';
      return Math.floor(diff / 86400) + ' 天前';
    }

    let toastTimer = null;
    function showToast(msg, isErr = false) {
      const el = $('toast');
      el.textContent = msg;
      el.className = 'toast show' + (isErr ? ' err' : '');
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => { el.className = 'toast'; }, 3600);
    }

    function getToken() {
      return localStorage.getItem('cdn_dash_token') || '';
    }

    async function api(path, opts = {}) {
      const headers = { ...(opts.headers || {}) };
      const tok = getToken();
      if (tok) headers['Authorization'] = 'Bearer ' + tok;
      const res = await fetch(path, { ...opts, headers });
      if (res.status === 401) {
        $('authBar').classList.add('visible');
        throw new Error('需要访问口令');
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const err = new Error(data.message || ('HTTP ' + res.status));
        err.status = res.status;
        throw err;
      }
      return data;
    }

    /* Theme */
    const themeMedia = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    function resolvePreferredTheme() {
      try {
        const saved = localStorage.getItem('cdn_dash_theme');
        if (saved === 'dark' || saved === 'light') return saved;
      } catch {}
      return themeMedia && themeMedia.matches ? 'dark' : 'light';
    }
    function applyTheme(theme, persist = true) {
      document.documentElement.setAttribute('data-theme', theme);
      if (persist) {
        try { localStorage.setItem('cdn_dash_theme', theme); } catch {}
      }
      const themeBtn = $('themeBtn');
      if (themeBtn) themeBtn.setAttribute('aria-pressed', String(theme === 'dark'));
      $('themeIcon').innerHTML = theme === 'dark'
        ? '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>'
        : '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>';
    }

    applyTheme(resolvePreferredTheme(), false);
    if (themeMedia && themeMedia.addEventListener) {
      themeMedia.addEventListener('change', (e) => {
        try {
          const saved = localStorage.getItem('cdn_dash_theme');
          if (saved === 'dark' || saved === 'light') return;
        } catch {}
        applyTheme(e.matches ? 'dark' : 'light', false);
      });
    }
    $('themeBtn').addEventListener('click', () => {
      const cur = document.documentElement.getAttribute('data-theme');
      applyTheme(cur === 'dark' ? 'light' : 'dark', true);
    });

    /* Render Section 1 */
    function renderTraffic() {
      const ov = state.overview;
      if (!ov) return;
      const k = ov.kpis;
      const domains = Array.isArray(ov.domains) && ov.domains.length ? ov.domains : [ov.domain || DEFAULT_DOMAIN];
      $('domainLabel').textContent = domains.join(' · ');

      $('trafficMeta').textContent = state.range === '24h' ? '最近 24 小时' : state.range === '7d' ? '最近 7 天' : '最近 30 天';
      $('trafficSummary').textContent = fmtBytes(k.totalFluxBytes) + ' · 预估 ¥' + Number(k.estimatedMonthlyCostCny || 0).toFixed(2);

      $('mCnFlux').textContent = fmtBytes(k.cnFluxBytes);
      $('mCnSub').textContent = ov.integrations.tencentCdn ? ('命中率 ' + k.cnHitRate + '%') : '未接入腾讯云';
      $('mCfFlux').textContent = fmtBytes(k.overseasFluxBytes);
      $('mCfSub').textContent = '命中率 ' + k.overseasHitRate + '%';

      $('mCost').textContent = '¥' + Number(k.estimatedMonthlyCostCny || 0).toFixed(2);
      const limitGb = Number(k.monthlyCnFluxLimitGb || 100);
      const usedGb = Number(k.cnFluxBytes || 0) / (1024 ** 3);
      const pct = Math.min(100, limitGb > 0 ? (usedGb / limitGb) * 100 : 0);
      const fill = $('budgetFill');
      fill.style.width = (pct > 0 ? Math.max(2, pct) : 0) + '%';
      fill.className = 'budget-fill' + (pct >= 90 ? ' err' : pct >= 70 ? ' warn' : '');
      $('mBudgetSub').textContent = usedGb.toFixed(2) + ' / ' + limitGb + ' GB';

      $('mHit').textContent = k.overallHitRate + '%';
      $('mOriginSub').textContent = '回源 ' + k.originPullRate + '% · ' + k.avgOriginLatencyMs + 'ms';

      renderTrendChart(ov.hourly || []);
    }

    function renderTrendChart(hourly) {
      const svg = $('trendSvg');
      const tip = $('chartTooltip');
      if (!hourly.length) {
        svg.innerHTML = '<text x="475" y="72" text-anchor="middle" fill="var(--fg-3)" font-size="12">暂无该时间段的小时流量数据</text>';
        $('chartAxisLeft').textContent = '—';
        $('chartAxisRight').textContent = '—';
        return;
      }

      const W = 950;
      const H = 136;
      const padTop = 10;
      const padBottom = 4;
      const plotH = H - padTop - padBottom;
      const maxVal = Math.max(1, ...hourly.map((h) => Number(h.cnBytes || 0) + Number(h.cfBytes || 0)));
      const step = W / hourly.length;
      const barW = Math.max(3, Math.min(22, step * 0.62));

      let html = '';
      // Subtle baseline & mid guideline
      html += '<line x1="0" y1="' + (H - padBottom) + '" x2="' + W + '" y2="' + (H - padBottom) + '" stroke="var(--border)" stroke-width="1"/>';
      html += '<line x1="0" y1="' + (padTop + plotH / 2) + '" x2="' + W + '" y2="' + (padTop + plotH / 2) + '" stroke="var(--border)" stroke-width="1" stroke-dasharray="2 4" opacity="0.7"/>';

      hourly.forEach((h, i) => {
        const cn = Number(h.cnBytes || 0);
        const cf = Number(h.cfBytes || 0);
        const total = cn + cf;
        const x = i * step + (step - barW) / 2;
        const cnH = total > 0 ? Math.max(cn > 0 ? 2 : 0, (cn / maxVal) * plotH) : 0;
        const cfH = total > 0 ? Math.max(cf > 0 ? 2 : 0, (cf / maxVal) * plotH) : 0;
        const yCn = H - padBottom - cnH;
        const yCf = yCn - cfH;
        if (cnH > 0) {
          html += '<rect x="' + x.toFixed(1) + '" y="' + yCn.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + cnH.toFixed(1) + '" rx="2" fill="var(--accent)"/>';
        }
        if (cfH > 0) {
          html += '<rect x="' + x.toFixed(1) + '" y="' + yCf.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + cfH.toFixed(1) + '" rx="2" fill="var(--accent-2)"/>';
        }
        html += '<rect class="hit-col" data-idx="' + i + '" x="' + (i * step).toFixed(1) + '" y="0" width="' + step.toFixed(1) + '" height="' + H + '" fill="transparent"/>';
      });

      svg.innerHTML = html;
      $('chartAxisLeft').textContent = fmtTimeShort(hourly[0].hourTs);
      $('chartAxisRight').textContent = fmtTimeShort(hourly[hourly.length - 1].hourTs);

      svg.onmousemove = (e) => {
        const col = e.target.closest('.hit-col');
        if (!col) { hideTip(tip); return; }
        const h = hourly[Number(col.dataset.idx)];
        if (!h) return;
        const rect = svg.getBoundingClientRect();
        const relX = e.clientX - rect.left;
        showTip(
          tip,
          esc(fmtTimeShort(h.hourTs)) + '<br/>境内 ' + fmtBytes(h.cnBytes) + ' · 境外 ' + fmtBytes(h.cfBytes) + (h.originPullBytes ? '<br/>回源 ' + fmtBytes(h.originPullBytes) : ''),
          (tipW) => ({ left: Math.min(Math.max(8, relX - tipW / 2), Math.max(8, rect.width - tipW - 8)), top: 4 }),
        );
      };
      svg.onmouseleave = () => { hideTip(tip); };
    }

    /* Render Section 2: Interactive Natural Earth World / China Map */
    const WORLD_LAND_D = ${JSON.stringify(WORLD_LAND_PATH)};
    const CHINA_TERRITORY_D = ${JSON.stringify(CHINA_TERRITORY_PATH)};
    const DEFAULT_EDGE_NODES = [
      { key: 'CN-North', label: '北京', lon: 116.4, lat: 39.9, isChina: true },
      { key: 'CN-East', label: '上海', lon: 121.5, lat: 31.2, isChina: true },
      { key: 'CN-South', label: '广州', lon: 113.3, lat: 23.1, isChina: true },
      { key: 'CN-West', label: '成都', lon: 104.1, lat: 30.7, isChina: true },
      { key: 'HK', label: '香港', lon: 114.2, lat: 22.3, isChina: false },
      { key: 'TW', label: '台北', lon: 121.5, lat: 25.0, isChina: false },
      { key: 'JP', label: '东京', lon: 139.7, lat: 35.7, isChina: false },
      { key: 'KR', label: '首尔', lon: 127.0, lat: 37.6, isChina: false },
      { key: 'SG', label: '新加坡', lon: 103.8, lat: 1.35, isChina: false },
      { key: 'IN', label: '孟买', lon: 72.9, lat: 19.1, isChina: false },
      { key: 'AU', label: '悉尼', lon: 151.2, lat: -33.9, isChina: false },
      { key: 'US-West', label: '美西', lon: -118.2, lat: 34.0, isChina: false },
      { key: 'US-Central', label: '达拉斯', lon: -96.8, lat: 32.8, isChina: false },
      { key: 'US-East', label: '纽约', lon: -74.0, lat: 40.7, isChina: false },
      { key: 'CA', label: '多伦多', lon: -79.4, lat: 43.7, isChina: false },
      { key: 'GB', label: '伦敦', lon: -0.1, lat: 51.5, isChina: false },
      { key: 'DE', label: '法兰克福', lon: 8.7, lat: 50.1, isChina: false },
      { key: 'FR', label: '巴黎', lon: 2.3, lat: 48.9, isChina: false },
      { key: 'NL', label: '阿姆斯特丹', lon: 4.9, lat: 52.4, isChina: false },
      { key: 'SE', label: '斯德哥尔摩', lon: 18.1, lat: 59.3, isChina: false },
      { key: 'ES', label: '马德里', lon: -3.7, lat: 40.4, isChina: false },
      { key: 'BR', label: '圣保罗', lon: -46.6, lat: -23.5, isChina: false },
      { key: 'CL', label: '圣地亚哥', lon: -70.6, lat: -33.4, isChina: false },
      { key: 'AE', label: '迪拜', lon: 55.3, lat: 25.2, isChina: false },
      { key: 'ZA', label: '约翰内斯堡', lon: 28.0, lat: -26.2, isChina: false },
    ];
    const CITY_COORDS = {
      'beijing': [116.4, 39.9], 'shanghai': [121.5, 31.2], 'guangzhou': [113.3, 23.1],
      'shenzhen': [114.1, 22.5], 'chengdu': [104.1, 30.7], 'chongqing': [106.5, 29.6],
      'wuhan': [114.3, 30.6], 'hangzhou': [120.2, 30.3], 'nanjing': [118.8, 32.1],
      'hong kong': [114.2, 22.3], 'taipei': [121.5, 25.0], 'singapore': [103.8, 1.35],
      'tokyo': [139.7, 35.7], 'osaka': [135.5, 34.7], 'seoul': [127.0, 37.6],
      'mumbai': [72.9, 19.1], 'bengaluru': [77.6, 13.0], 'new delhi': [77.2, 28.6],
      'sydney': [151.2, -33.9], 'melbourne': [144.9, -37.8], 'auckland': [174.8, -36.8],
      'los angeles': [-118.2, 34.0], 'san jose': [-121.9, 37.3], 'san francisco': [-122.4, 37.8],
      'fremont': [-121.9, 37.5], 'seattle': [-122.3, 47.6], 'dallas': [-96.8, 32.8],
      'houston': [-95.4, 29.8], 'chicago': [-87.6, 41.9], 'new york': [-74.0, 40.7],
      'newark': [-74.2, 40.7], 'ashburn': [-77.5, 39.0], 'miami': [-80.2, 25.8],
      'toronto': [-79.4, 43.7], 'montreal': [-73.6, 45.5], 'vancouver': [-123.1, 49.3],
      'frankfurt': [8.7, 50.1], 'falkenstein': [12.4, 50.5], 'munich': [11.6, 48.1],
      'london': [-0.1, 51.5], 'manchester': [-2.2, 53.5], 'amsterdam': [4.9, 52.4],
      'paris': [2.3, 48.9], 'marseille': [5.4, 43.3], 'stockholm': [18.1, 59.3],
      'madrid': [-3.7, 40.4], 'barcelona': [2.2, 41.4], 'zurich': [8.5, 47.4],
      'warsaw': [21.0, 52.2], 'milan': [9.2, 45.5], 'dublin': [-6.3, 53.3],
      'sao paulo': [-46.6, -23.5], 'são paulo': [-46.6, -23.5], 'rio de janeiro': [-43.2, -22.9],
      'santiago': [-70.6, -33.4], 'buenos aires': [-58.4, -34.6], 'bogota': [-74.1, 4.7],
      'dubai': [55.3, 25.2], 'fujairah': [56.3, 25.1], 'riyadh': [46.7, 24.7],
      'johannesburg': [28.0, -26.2], 'cape town': [18.4, -33.9],
    };
    const REGION_COORDS = {
      'CN-North': [116.4, 39.9], 'CN-East': [121.5, 31.2], 'CN-South': [113.3, 23.1],
      'CN-West': [104.1, 30.7], 'CN-Central': [114.3, 30.6], 'CN': [121.5, 31.2],
      'HK': [114.2, 22.3], 'TW': [121.5, 25.0], 'JP': [139.7, 35.7], 'KR': [127.0, 37.6],
      'SG': [103.8, 1.35], 'MY': [101.7, 3.1], 'TH': [100.5, 13.75], 'VN': [106.7, 10.8],
      'ID': [106.8, -6.2], 'PH': [121.0, 14.6], 'IN': [72.9, 19.1], 'BD': [90.4, 23.8],
      'AU': [151.2, -33.9], 'NZ': [174.8, -36.8],
      'US-West': [-118.2, 34.0], 'US-Central': [-96.8, 32.8], 'US-East': [-74.0, 40.7],
      'US': [-118.2, 34.0], 'CA': [-79.4, 43.7], 'MX': [-99.1, 19.4],
      'BR': [-46.6, -23.5], 'CL': [-70.6, -33.4], 'AR': [-58.4, -34.6],
      'CO': [-74.1, 4.7], 'PE': [-77.0, -12.0],
      'EU-Central': [8.7, 50.1], 'GB': [-0.1, 51.5], 'IE': [-6.3, 53.3], 'DE': [8.7, 50.1],
      'FR': [2.3, 48.9], 'NL': [4.9, 52.4], 'ES': [-3.7, 40.4], 'PT': [-9.1, 38.7],
      'IT': [9.2, 45.5], 'CH': [8.5, 47.4], 'PL': [21.0, 52.2], 'SE': [18.1, 59.3],
      'FI': [24.9, 60.2], 'NO': [10.7, 59.9], 'GR': [23.7, 38.0], 'TR': [29.0, 41.0],
      'RU': [37.6, 55.75],
      'AE': [55.3, 25.2], 'IL': [34.8, 32.1], 'SA': [46.7, 24.7],
      'EG': [31.2, 30.0], 'KE': [36.8, -1.3], 'ZA': [28.0, -26.2],
    };

    function projectLonLat(lon, lat) {
      return [((lon + 180) / 360) * 1000, ((82 - lat) / 138) * 480];
    }

    function coordsForProbe(n) {
      const cityKey = String(n.city || '').trim().toLowerCase();
      if (CITY_COORDS[cityKey]) return CITY_COORDS[cityKey];
      if (REGION_COORDS[n.region]) return REGION_COORDS[n.region];
      return n.isChina ? [116.4, 35.0] : [10.0, 48.0];
    }

    function niceAxisMax(v) {
      const target = Math.max(40, Number(v || 0) * 1.15);
      const steps = [10, 20, 25, 50, 100, 150, 200, 250, 500, 1000];
      for (const s of steps) {
        if (target <= s * 4) return s * 4;
      }
      return Math.ceil(target / 400) * 400;
    }

    function fmtAvailableWindowText(avail) {
      if (!avail || avail.minCheckedAt == null || avail.maxCheckedAt == null || !avail.totalSamples) {
        return '已存历史：暂无历史拨测样本';
      }
      return '已存历史：' + fmtWindowRange(avail.minCheckedAt, avail.maxCheckedAt) + '（共 ' + avail.totalSamples + ' 条）';
    }

    function prefillCustomInputs(fromInputEl, toInputEl) {
      if (!fromInputEl || !toInputEl) return;
      const win = getCurrentSpeedWindowMs();
      fromInputEl.value = toLocalDateTimeInputValue(win.fromMs);
      toInputEl.value = toLocalDateTimeInputValue(win.toMs);
    }

    function syncSpeedToolbarUI() {
      const toolbar = $('speedTimeToolbar');
      if (!toolbar) return;
      toolbar.querySelectorAll('[data-speed-range]').forEach((btn) => {
        const r = btn.dataset.speedRange;
        btn.setAttribute('aria-pressed', String(state.speedRange === r));
        if (r === 'custom') {
          btn.setAttribute('aria-expanded', String(state.speedPopoverOpen));
        }
      });
      toolbar.querySelectorAll('[data-speed-metric]').forEach((btn) => {
        btn.setAttribute('aria-pressed', String(state.speedMetric === btn.dataset.speedMetric));
      });

      const pill = $('speedWindowPill');
      const pillText = $('speedWindowPillText');
      if (pill && pillText) {
        const win = getCurrentSpeedWindowMs();
        pillText.textContent = fmtWindowRange(win.fromMs, win.toMs);
        pill.classList.toggle('is-custom', state.speedRange === 'custom');
        pill.setAttribute('aria-expanded', String(state.speedPopoverOpen));
      }

      const undoBtn = $('speedUndoZoomBtn');
      if (undoBtn) {
        undoBtn.hidden = state.speedWindowHistory.length === 0;
      }

      const pop = $('speedCustomPopover');
      if (pop) {
        pop.hidden = !state.speedPopoverOpen;
        pop.querySelectorAll('[data-quick]').forEach((chip) => {
          const isActive = state.speedQuickActive === chip.dataset.quick;
          chip.classList.toggle('active', isActive);
          chip.setAttribute('aria-pressed', String(isActive));
        });
      }

      const tzEl = $('speedLocalTz');
      if (tzEl) {
        tzEl.textContent = '（本地 ' + getLocalTzLabel() + '）';
      }

      const availEl = $('speedAvailableWindow');
      if (availEl) {
        availEl.textContent = fmtAvailableWindowText(state.probes?.availableWindow);
      }

      const errEl = $('speedRangeError');
      if (errEl) {
        if (state.speedRangeError) {
          errEl.textContent = state.speedRangeError;
          errEl.hidden = false;
        } else {
          errEl.textContent = '';
          errEl.hidden = true;
        }
      }
    }

    async function refreshProbesOnly(opts = {}) {
      const reqId = ++state.probesReqId;
      state.probesLoading = true;
      try {
        const probes = await api(buildProbesApiUrl());
        if (reqId !== state.probesReqId) return false;
        state.probes = probes;
        state.speedRangeError = '';
        state.nodeHistoryCacheKey = '';
        state.nodeHistory = null;
        $('authBar').classList.remove('visible');
        renderSpeed();
        if (state.drawerSection === 'speed') renderDrawer();
        return true;
      } catch (e) {
        if (reqId !== state.probesReqId) return false;
        if (e.message === '需要访问口令') return false;
        if (e.status === 400) {
          state.speedRangeError = localizeProbeError(e.message);
          if (state.drawerSection === 'speed') {
            state.drawerPopoverOpen = true;
            renderDrawer();
          } else {
            state.speedPopoverOpen = true;
          }
          syncSpeedToolbarUI();
          if (!opts.silentToast) showToast(state.speedRangeError, true);
        } else if (!opts.silentToast) {
          showToast('加载全球速度失败：' + e.message, true);
        }
        return false;
      } finally {
        if (reqId === state.probesReqId) {
          state.probesLoading = false;
        }
      }
    }

    async function selectSpeedPresetRange(rangeKey, opts = {}) {
      if (opts.pushHistory) pushSpeedWindowHistory();
      state.speedRange = rangeKey;
      state.speedFrom = null;
      state.speedTo = null;
      state.speedQuickActive = '';
      state.speedRangeError = '';
      state.speedPopoverOpen = false;
      state.drawerPopoverOpen = false;
      syncSpeedUrl();
      syncSpeedToolbarUI();
      await refreshProbesOnly();
    }

    async function applyCustomSpeedWindow(fromMs, toMs, opts = {}) {
      if (opts.pushHistory) pushSpeedWindowHistory();
      state.speedRange = 'custom';
      state.speedFrom = fromMs;
      state.speedTo = toMs;
      state.speedRangeError = '';
      if (opts.quickKey !== undefined) state.speedQuickActive = opts.quickKey;
      if (opts.closePopover) {
        state.speedPopoverOpen = false;
        state.drawerPopoverOpen = false;
      }
      const fromEl = $('speedFromInput');
      const toEl = $('speedToInput');
      if (fromEl && toEl) {
        fromEl.value = toLocalDateTimeInputValue(fromMs);
        toEl.value = toLocalDateTimeInputValue(toMs);
      }
      syncSpeedUrl();
      syncSpeedToolbarUI();
      const ok = await refreshProbesOnly();
      if (ok && opts.toastMsg) showToast(opts.toastMsg);
      return ok;
    }

    async function undoSpeedZoom() {
      if (!state.speedWindowHistory.length) return;
      const prev = state.speedWindowHistory.pop();
      state.speedQuickActive = '';
      state.speedRangeError = '';
      if (prev.range === 'custom' && Number.isFinite(prev.fromMs) && Number.isFinite(prev.toMs)) {
        state.speedRange = 'custom';
        state.speedFrom = prev.fromMs;
        state.speedTo = prev.toMs;
      } else {
        state.speedRange = ['6h', '24h', '7d', '30d'].includes(prev.range) ? prev.range : '24h';
        state.speedFrom = null;
        state.speedTo = null;
      }
      syncSpeedUrl();
      syncSpeedToolbarUI();
      await refreshProbesOnly();
    }

    async function resetSpeedRange() {
      state.speedRange = state.range;
      state.speedFrom = null;
      state.speedTo = null;
      state.speedQuickActive = '';
      state.speedRangeError = '';
      state.speedWindowHistory = [];
      state.speedPopoverOpen = false;
      state.drawerPopoverOpen = false;
      syncSpeedUrl();
      syncSpeedToolbarUI();
      await refreshProbesOnly();
    }

    async function jumpToLatestAvailableWindow() {
      const avail = state.probes?.availableWindow;
      if (!avail || avail.maxCheckedAt == null) return;
      const toMs = avail.maxCheckedAt;
      const fromMs = toMs - 24 * 3600 * 1000;
      await applyCustomSpeedWindow(fromMs, toMs, {
        pushHistory: true,
        closePopover: true,
        quickKey: '',
        toastMsg: '已跳转到最近有数据的 24 小时时段',
      });
    }

    function setSpeedMetric(metric) {
      if (metric !== 'avg' && metric !== 'p95' && metric !== 'latest') return;
      state.speedMetric = metric;
      syncSpeedUrl();
      renderSpeed();
      if (state.drawerSection === 'speed') renderDrawer();
    }

    function renderSpeedTrendChart(opts) {
      const { svgEl, tipEl, emptyEl, legendEl, subEl, badgeEl, emptyJumpTestId, compact } = opts;
      const pr = state.probes;
      if (!pr || !svgEl || !tipEl || !emptyEl) return;

      const ts = pr.timeseries || [];
      const win = pr.window || {};
      const avail = pr.availableWindow || {};
      const bucketMs = Number(win.bucketMs || 3600000);
      const useP95 = state.speedMetric === 'p95';
      const hasOther = ts.some((pt) => pt.byGroup && pt.byGroup['其他'] && pt.byGroup['其他'].sampleCount > 0) ||
        (pr.regionAverages || []).some((r) => r.group === '其他' && r.sampleCount > 0);
      const activeSeries = SPEED_SERIES_DEFS.filter((s) => s.alwaysShow || (s.group === '其他' && hasOther));

      if (subEl) {
        subEl.textContent = (useP95 ? 'P95 TTFB' : '均值 TTFB') + ' · ' + fmtBucketSpan(bucketMs) + ' 粒度';
      }
      if (legendEl) {
        legendEl.innerHTML = activeSeries.map((s) =>
          '<span class="legend-item"><i class="swatch" aria-hidden="true" style="background:' + s.color + '"></i>' + esc(s.group) + '</span>'
        ).join('');
      }

      if (!ts.length || win.totalSamples === 0) {
        svgEl.style.display = 'none';
        svgEl.innerHTML = '';
        hideTip(tipEl);
        if (badgeEl) badgeEl.classList.remove('visible');
        emptyEl.hidden = false;
        const winLabel = Number.isFinite(win.fromMs) && Number.isFinite(win.toMs)
          ? fmtWindowRange(win.fromMs, win.toMs)
          : '所选时间段';
        const hasAvail = avail && avail.maxCheckedAt != null;
        emptyEl.innerHTML =
          '<div class="speed-empty-box">' +
            '<div class="speed-empty-title">当前时间段暂无全球访问速度样本</div>' +
            '<div class="speed-empty-sub mono">' + esc(winLabel) + (hasAvail ? (' · ' + esc(fmtAvailableWindowText(avail))) : ' · 数据库暂无历史拨测记录') + '</div>' +
            (hasAvail
              ? '<button type="button" class="btn btn-primary js-empty-jump" data-testid="' + esc(emptyJumpTestId) + '">跳到最近有数据的时段</button>'
              : '') +
          '</div>';
        const jumpBtn = emptyEl.querySelector('.js-empty-jump');
        if (jumpBtn) {
          jumpBtn.onclick = (e) => {
            e.stopPropagation();
            void jumpToLatestAvailableWindow();
          };
        }
        return;
      }

      emptyEl.hidden = true;
      emptyEl.innerHTML = '';
      svgEl.style.display = 'block';

      const stageEl = svgEl.parentElement;
      const measuredW = Math.round(
        svgEl.getBoundingClientRect().width ||
        (stageEl ? stageEl.getBoundingClientRect().width : 0) ||
        (compact ? 540 : 900)
      );
      const W = Math.max(280, measuredW);
      const isNarrow = W < 520;
      const H = compact ? (isNarrow ? 156 : 148) : (isNarrow ? 168 : 184);
      const axisFontSize = isNarrow ? 11 : 10.5;
      const padL = isNarrow ? 48 : (compact ? 46 : 50);
      const padR = isNarrow ? 10 : 14;
      const padT = 14;
      const padB = 26;
      const plotW = W - padL - padR;
      const plotH = H - padT - padB;
      svgEl.style.height = H + 'px';
      svgEl.setAttribute('viewBox', '0 0 ' + W + ' ' + H);

      const winFrom = Number.isFinite(win.fromMs) ? win.fromMs : ts[0].bucketTs;
      const winTo = Number.isFinite(win.toMs) ? win.toMs : (ts[ts.length - 1].bucketTs + bucketMs);
      const spanMs = Math.max(1, winTo - winFrom);
      const xOf = (ms) => padL + ((Math.min(winTo, Math.max(winFrom, ms)) - winFrom) / spanMs) * plotW;

      const allVals = [];
      for (const pt of ts) {
        const bg = pt.byGroup || {};
        for (const s of activeSeries) {
          const g = bg[s.group];
          if (!g) continue;
          const v = useP95 ? g.p95TtfbMs : g.avgTtfbMs;
          if (v != null && Number.isFinite(Number(v))) allVals.push(Number(v));
        }
      }
      const yMax = niceAxisMax(allVals.length ? Math.max(...allVals) : 100);
      const yOf = (val) => padT + plotH - (Math.min(yMax, Math.max(0, Number(val))) / yMax) * plotH;

      const pts = ts.map((pt) => {
        const centerMs = Math.min(winTo, Math.max(winFrom, pt.bucketTs + bucketMs / 2));
        return { raw: pt, centerMs, x: xOf(centerMs) };
      });

      let html = '';
      // Horizontal gridlines + Y-axis labels
      const yFracs = (compact || isNarrow) ? [0, 0.5, 1] : [0, 0.25, 0.5, 0.75, 1];
      for (const frac of yFracs) {
        const val = Math.round(yMax * frac);
        const y = yOf(val);
        const isBase = frac === 0;
        html += '<line x1="' + padL + '" y1="' + y.toFixed(1) + '" x2="' + (padL + plotW) + '" y2="' + y.toFixed(1) + '" stroke="var(--border)" stroke-width="1"' + (isBase ? '' : ' stroke-dasharray="2 4" opacity="0.75"') + '/>';
        html += '<text class="trend-axis-label" style="font-size:' + axisFontSize + 'px" x="' + (padL - 8) + '" y="' + (y + 3.8).toFixed(1) + '" text-anchor="end">' + val + 'ms</text>';
      }

      // X-axis ticks (start, midpoints, end)
      const xFracs = (compact || isNarrow) ? [0, 0.5, 1] : [0, 0.25, 0.5, 0.75, 1];
      for (const frac of xFracs) {
        const t = winFrom + spanMs * frac;
        const x = padL + plotW * frac;
        const anchor = frac === 0 ? 'start' : frac === 1 ? 'end' : 'middle';
        const isEdge = frac === 0 || frac === 1;
        html += '<text class="trend-axis-label" style="font-size:' + axisFontSize + 'px" x="' + x.toFixed(1) + '" y="' + (H - 6) + '" text-anchor="' + anchor + '">' + esc(fmtAxisTick(t, spanMs, isEdge, isNarrow)) + '</text>';
      }

      // Series lines & markers
      const showNodes = pts.length <= 28;
      for (const s of activeSeries) {
        const segments = [];
        let curSeg = [];
        for (const p of pts) {
          const g = p.raw.byGroup && p.raw.byGroup[s.group];
          const val = g ? (useP95 ? g.p95TtfbMs : g.avgTtfbMs) : null;
          if (val != null && Number.isFinite(Number(val))) {
            curSeg.push({ x: p.x, y: yOf(val) });
          } else if (curSeg.length) {
            segments.push(curSeg);
            curSeg = [];
          }
        }
        if (curSeg.length) segments.push(curSeg);

        for (const seg of segments) {
          if (seg.length >= 2) {
            const d = seg.map((pt, idx) => (idx === 0 ? 'M' : 'L') + pt.x.toFixed(1) + ',' + pt.y.toFixed(1)).join(' ');
            html += '<path d="' + d + '" fill="none" stroke="' + s.color + '" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"/>';
          }
          if (seg.length === 1 || showNodes) {
            for (const pt of seg) {
              const r = seg.length === 1 ? '3.4' : '2.2';
              html += '<circle cx="' + pt.x.toFixed(1) + '" cy="' + pt.y.toFixed(1) + '" r="' + r + '" fill="' + s.color + '" stroke="var(--surface)" stroke-width="1"/>';
            }
          }
        }
      }

      // Crosshair, hover dots, brush selection rect
      html += '<line class="js-crosshair" x1="0" y1="' + padT + '" x2="0" y2="' + (padT + plotH) + '" stroke="var(--border-strong)" stroke-width="1" stroke-dasharray="3 3" opacity="0"/>';
      html += '<g class="js-hover-dots"></g>';
      html += '<rect class="js-brush-rect" x="' + padL + '" y="' + padT + '" width="0" height="' + plotH + '" fill="var(--accent-soft)" stroke="var(--accent)" stroke-width="1" stroke-dasharray="3 2" opacity="0"/>';

      svgEl.innerHTML = html;

      const crosshair = svgEl.querySelector('.js-crosshair');
      const hoverDots = svgEl.querySelector('.js-hover-dots');
      const brushRect = svgEl.querySelector('.js-brush-rect');
      let brushing = false;

      function clientXToSvgX(clientX) {
        const rect = svgEl.getBoundingClientRect();
        if (!rect.width) return padL;
        const raw = ((clientX - rect.left) / rect.width) * W;
        return Math.min(padL + plotW, Math.max(padL, raw));
      }

      svgEl.onmousemove = (e) => {
        if (brushing) return;
        const rect = svgEl.getBoundingClientRect();
        if (!rect.width) return;
        const svgX = clientXToSvgX(e.clientX);
        let nearest = pts[0];
        let bestDist = Infinity;
        for (const p of pts) {
          const dist = Math.abs(p.x - svgX);
          if (dist < bestDist) {
            bestDist = dist;
            nearest = p;
          }
        }
        if (!nearest) return;

        crosshair.setAttribute('x1', nearest.x.toFixed(1));
        crosshair.setAttribute('x2', nearest.x.toFixed(1));
        crosshair.setAttribute('opacity', '1');

        const pt = nearest.raw;
        const bg = pt.byGroup || {};
        let dotsHtml = '';
        let rowsHtml = '';
        for (const s of activeSeries) {
          const g = bg[s.group];
          if (!g) continue;
          const plotVal = useP95 ? g.p95TtfbMs : g.avgTtfbMs;
          if (plotVal != null && Number.isFinite(Number(plotVal))) {
            dotsHtml += '<circle cx="' + nearest.x.toFixed(1) + '" cy="' + yOf(plotVal).toFixed(1) + '" r="4.2" fill="' + s.color + '" stroke="var(--surface)" stroke-width="1.6"/>';
          }
          rowsHtml += '<div class="trend-tip-row">' +
            '<span class="trend-tip-grp"><i class="swatch" aria-hidden="true" style="background:' + s.color + '"></i>' + esc(s.group) + '</span>' +
            '<span>均 ' + (g.avgTtfbMs != null ? (g.avgTtfbMs + 'ms') : '—') + ' · P95 ' + (g.p95TtfbMs != null ? (g.p95TtfbMs + 'ms') : '—') + '</span>' +
          '</div>';
        }
        hoverDots.innerHTML = dotsHtml;

        const bEnd = Math.min(winTo, pt.bucketTs + bucketMs);
        const availTxt = pt.availabilityPct != null ? (pt.availabilityPct + '%') : '—';
        const totalTxt = pt.avgTotalMs != null ? (pt.avgTotalMs + 'ms') : '—';
        const relX = e.clientX - rect.left;
        showTip(
          tipEl,
          '<div class="trend-tip-head">' + esc(fmtWindowRange(pt.bucketTs, bEnd)) + '</div>' +
            '<div class="trend-tip-meta">可用率 ' + esc(availTxt) + ' · ' + pt.sampleCount + ' 样本 · 总耗时 ' + esc(totalTxt) + '</div>' +
            (rowsHtml || '<div class="trend-tip-meta">该桶无有效分组数据</div>'),
          (tipW) => ({
            left: relX > rect.width * 0.56
              ? Math.max(6, relX - tipW - 14)
              : Math.min(Math.max(6, relX + 14), Math.max(6, rect.width - tipW - 6)),
            top: 8,
          }),
        );
      };

      svgEl.onmouseleave = () => {
        if (brushing) return;
        crosshair.setAttribute('opacity', '0');
        hoverDots.innerHTML = '';
        hideTip(tipEl);
      };

      svgEl.onclick = (e) => {
        e.stopPropagation();
      };

      svgEl.onmousedown = (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        brushing = true;
        crosshair.setAttribute('opacity', '0');
        hoverDots.innerHTML = '';
        hideTip(tipEl);

        const startX = clientXToSvgX(e.clientX);
        let curX = startX;

        const onMove = (ev) => {
          curX = clientXToSvgX(ev.clientX);
          const x1 = Math.min(startX, curX);
          const x2 = Math.max(startX, curX);
          const w = x2 - x1;
          if (w >= 4) {
            brushRect.setAttribute('x', x1.toFixed(1));
            brushRect.setAttribute('width', w.toFixed(1));
            brushRect.setAttribute('opacity', '1');
            const bFrom = winFrom + ((x1 - padL) / plotW) * spanMs;
            const bTo = winFrom + ((x2 - padL) / plotW) * spanMs;
            if (badgeEl) {
              badgeEl.textContent = '缩放到 ' + fmtWindowRange(bFrom, bTo);
              badgeEl.classList.add('visible');
            }
          } else {
            brushRect.setAttribute('opacity', '0');
            if (badgeEl) badgeEl.classList.remove('visible');
          }
        };

        const onUp = () => {
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
          brushing = false;
          brushRect.setAttribute('opacity', '0');
          if (badgeEl) badgeEl.classList.remove('visible');

          const x1 = Math.min(startX, curX);
          const x2 = Math.max(startX, curX);
          if (x2 - x1 >= 8) {
            let newFrom = Math.round((winFrom + ((x1 - padL) / plotW) * spanMs) / 60000) * 60000;
            let newTo = Math.round((winFrom + ((x2 - padL) / plotW) * spanMs) / 60000) * 60000;
            if (newTo - newFrom < 60000) {
              newTo = newFrom + 60000;
            }
            void applyCustomSpeedWindow(newFrom, newTo, {
              pushHistory: true,
              closePopover: true,
              quickKey: '',
              toastMsg: '已缩放到 ' + fmtWindowRange(newFrom, newTo),
            });
          }
        };

        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
      };
    }

    function renderSpeed() {
      syncSpeedToolbarUI();
      const pr = state.probes;
      const svg = $('speedMapSvg');
      const tip = $('mapTooltip');
      const pills = $('mapRegionPills');
      if (!pr || !svg) return;
      const nodes = pr.latestByNode || [];
      const win = pr.window || {};
      const sum = pr.summary || {};

      if (Number.isFinite(win.fromMs) && Number.isFinite(win.toMs)) {
        $('speedMeta').textContent = fmtWindowRange(win.fromMs, win.toMs) + ' · ' + (win.totalSamples ?? 0) + ' 样本';
      } else {
        const lastAt = nodes.length ? Math.max(...nodes.map((n) => n.checkedAt || 0)) : null;
        $('speedMeta').textContent = lastAt ? ('更新于 ' + fmtRel(lastAt)) : '暂无拨测样本';
      }

      const okCount = nodes.filter((n) => n.statusCode >= 200 && n.statusCode < 400).length;
      if (nodes.length) {
        const avgStr = sum.avgTtfbMs != null ? (' · 均 ' + fmtMs(sum.avgTtfbMs) + ' / P95 ' + fmtMs(sum.p95TtfbMs)) : '';
        $('speedSummary').textContent = okCount + '/' + nodes.length + ' 节点正常' + avgStr;
      } else {
        $('speedSummary').textContent = '当前时段暂无样本';
      }

      // Build map pins: merge real probe samples with baseline topology pins
      const activePins = nodes.map((n, idx) => {
        const [lon, lat] = coordsForProbe(n);
        const [x, y] = projectLonLat(lon, lat);
        const metricMs = getNodeMetricValue(n, state.speedMetric);
        const metricGrade = getNodeMetricGrade(n, state.speedMetric);
        const color = gradeToColor(metricGrade);
        return {
          idx,
          probeKey: probeKey(n),
          x,
          y,
          label: n.city || n.region,
          region: n.region,
          isChina: Boolean(n.isChina),
          ms: metricMs,
          avgTtfbMs: n.avgTtfbMs,
          p95TtfbMs: n.p95TtfbMs,
          latestTtfbMs: n.ttfbMs,
          availabilityPct: n.availabilityPct,
          sampleCount: n.sampleCount ?? 0,
          statusCode: n.statusCode,
          isp: n.isp || '',
          ip: n.resolvedIp || '',
          color,
          hasSample: true,
        };
      });

      const coveredRegions = new Set(activePins.map((p) => p.region));
      const ghostPins = DEFAULT_EDGE_NODES.filter((d) => !coveredRegions.has(d.key)).map((d) => {
        const [x, y] = projectLonLat(d.lon, d.lat);
        return {
          x,
          y,
          label: d.label,
          region: d.key,
          isChina: d.isChina,
          color: d.isChina ? 'var(--accent)' : 'var(--accent-2)',
          hasSample: false,
        };
      });

      const allPins = [...ghostPins, ...activePins];

      // Subtle graticule lines
      const gridLines = [
        '<line class="map-grid-line" x1="0" y1="140" x2="1000" y2="140"/>',
        '<line class="map-grid-line" x1="0" y1="285" x2="1000" y2="285"/>',
        '<line class="map-grid-line" x1="250" y1="25" x2="250" y2="455"/>',
        '<line class="map-grid-line" x1="500" y1="25" x2="500" y2="455"/>',
        '<line class="map-grid-line" x1="750" y1="25" x2="750" y2="455"/>',
      ].join('');

      // Routing arcs: China pins -> Shanghai/Tencent hub, Overseas pins -> Singapore/Cloudflare hub
      const [cnHubX, cnHubY] = projectLonLat(121.5, 31.2);
      const [cfHubX, cfHubY] = projectLonLat(103.8, 1.35);
      const arcs = activePins.map((p) => {
        const tx = p.isChina ? cnHubX : cfHubX;
        const ty = p.isChina ? cnHubY : cfHubY;
        const dist = Math.hypot(p.x - tx, p.y - ty);
        if (dist < 14) return '';
        const mx = (p.x + tx) / 2;
        const my = Math.min(p.y, ty) - Math.min(48, dist * 0.16);
        const stroke = p.isChina ? 'var(--accent)' : 'var(--accent-2)';
        return '<path class="map-arc" d="M' + p.x.toFixed(1) + ',' + p.y.toFixed(1) + ' Q' + mx.toFixed(1) + ',' + my.toFixed(1) + ' ' + tx.toFixed(1) + ',' + ty.toFixed(1) + '" stroke="' + stroke + '"/>';
      }).join('');

      const mapRectW = svg.getBoundingClientRect().width || (svg.parentElement ? svg.parentElement.getBoundingClientRect().width : 0) || 900;
      const mapScale = Math.min(1, Math.max(0.22, mapRectW / 1000));
      const isMobileMap = mapScale < 0.55;
      const labelFontSize = isMobileMap ? Math.round(10.4 / mapScale) : 10;
      const labelStrokeW = isMobileMap ? (2.8 / mapScale).toFixed(1) : '2.5';
      const activeDotR = isMobileMap ? Math.min(11.5, 3.6 / mapScale) : 4.6;
      const activePulseR = isMobileMap ? Math.min(16, 5.2 / mapScale) : 6;
      const activeStrokeW = isMobileMap ? (1.4 / mapScale).toFixed(1) : '1.5';
      const ghostDotR = isMobileMap ? Math.min(6.5, 2.2 / mapScale) : 3.2;
      const hitTargetR = isMobileMap ? Math.min(28, 12 / mapScale) : 0;

      const placedLabels = [];
      const boxH = Math.max(13, labelFontSize * 1.24);
      const padBoxX = isMobileMap ? labelFontSize * 0.25 : 4;
      const padBoxY = isMobileMap ? labelFontSize * 0.18 : 2;
      function canPlaceBox(bx, by, bw, bh) {
        if (bx < 6 || bx + bw > 994 || by - bh < 28 || by > 450) return false;
        for (const b of placedLabels) {
          if (bx < b.x + b.w + padBoxX && bx + bw + padBoxX > b.x && by - bh < b.y + padBoxY && by + padBoxY > b.y - b.h) return false;
        }
        return true;
      }

      const labelLayoutMap = new Map();
      if (isMobileMap) {
        const bucketOrder = ['americas', 'europe', 'cn', 'apac', 'other'];
        const activeEntries = allPins.map((p, i) => ({ p, i, bucket: mapPinGeoBucket(p) })).filter((x) => x.p.hasSample);
        const candidates = [];
        if (activeEntries.length) {
          const primaryByBucket = new Map();
          const secondary = [];
          for (const entry of activeEntries) {
            if (!primaryByBucket.has(entry.bucket)) primaryByBucket.set(entry.bucket, entry);
            else secondary.push(entry);
          }
          for (const b of bucketOrder) {
            if (primaryByBucket.has(b)) candidates.push(primaryByBucket.get(b));
          }
          candidates.push(...secondary);
        } else {
          const primaryByBucket = new Map();
          for (const entry of allPins.map((p, i) => ({ p, i, bucket: mapPinGeoBucket(p) }))) {
            if (!primaryByBucket.has(entry.bucket)) primaryByBucket.set(entry.bucket, entry);
          }
          for (const b of bucketOrder) {
            if (primaryByBucket.has(b)) candidates.push(primaryByBucket.get(b));
          }
        }
        const maxLabels = activeEntries.length ? 6 : 4;
        const gap = activeDotR + labelFontSize * 0.26;
        const pinClearance = activeDotR + 4;
        const countDotHits = (bx, by, bw, bh, selfIdx) => {
          let hits = 0;
          for (let j = 0; j < allPins.length; j++) {
            if (j === selfIdx || !allPins[j].hasSample) continue;
            const o = allPins[j];
            if (o.x >= bx - pinClearance && o.x <= bx + bw + pinClearance && o.y >= by - bh - pinClearance && o.y <= by + pinClearance) hits++;
          }
          return hits;
        };
        for (const { p, i } of candidates) {
          if (labelLayoutMap.size >= maxLabels) break;
          const valText = p.ms != null ? (p.ms + 'ms') : '—';
          const text = p.hasSample ? (p.label + ' ' + valText) : p.label;
          const estW = Math.max(labelFontSize * 2.2, estimateSvgTextWidth(text, labelFontSize));
          const baselineShift = labelFontSize * 0.34;
          const tries = [
            { tx: p.x + gap, ty: p.y + baselineShift, anchor: 'start', bx: p.x + gap, by: p.y + baselineShift },
            { tx: p.x - gap, ty: p.y + baselineShift, anchor: 'end', bx: p.x - gap - estW, by: p.y + baselineShift },
            { tx: p.x, ty: p.y - gap, anchor: 'middle', bx: p.x - estW / 2, by: p.y - gap },
            { tx: p.x, ty: p.y + gap + labelFontSize * 0.85, anchor: 'middle', bx: p.x - estW / 2, by: p.y + gap + labelFontSize * 0.85 },
          ];
          let best = null;
          let bestHits = Infinity;
          for (const tr of tries) {
            if (!canPlaceBox(tr.bx, tr.by, estW, boxH)) continue;
            const hits = countDotHits(tr.bx, tr.by, estW, boxH, i);
            if (hits < bestHits) {
              bestHits = hits;
              best = tr;
              if (hits === 0) break;
            }
          }
          if (best) {
            placedLabels.push({ x: best.bx, y: best.by, w: estW, h: boxH });
            labelLayoutMap.set(i, best);
          }
        }
      } else {
        // Desktop: active pins first for label priority, then ghost pins
        const orderedIndices = [
          ...allPins.map((p, i) => ({ p, i })).filter((x) => x.p.hasSample),
          ...allPins.map((p, i) => ({ p, i })).filter((x) => !x.p.hasSample),
        ];
        for (const { p, i } of orderedIndices) {
          const valText = p.ms != null ? (p.ms + 'ms') : '—';
          const text = p.hasSample ? (p.label + ' ' + valText) : p.label;
          const estW = Math.max(28, estimateSvgTextWidth(text, 10));
          const lx = p.x + 8;
          const ly = p.y + 3;
          if (canPlaceBox(lx, ly, estW, 13)) {
            placedLabels.push({ x: lx, y: ly, w: estW, h: 13 });
            labelLayoutMap.set(i, { tx: lx, ty: ly, anchor: 'start' });
          }
        }
      }

      const labelStyleAttr = 'font-size="' + labelFontSize + '" style="font-size:' + labelFontSize + 'px;stroke-width:' + labelStrokeW + 'px"';
      const pinsSvg = allPins.map((p, i) => {
        const route = p.isChina ? '境内腾讯云 CDN' : '境外 Cloudflare Edge';
        if (!p.hasSample) {
          const ghostAria = p.label + ' (' + p.region + ')，' + route + '，该时段无样本';
          return '<g class="map-node" data-pin="' + i + '" tabindex="0" role="button" aria-label="' + esc(ghostAria) + '">' +
            '<circle cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="' + ghostDotR.toFixed(1) + '" fill="' + p.color + '" opacity="0.45"/>' +
          '</g>';
        }
        const valText = p.ms != null ? (p.ms + 'ms') : '异常';
        const activeAria = p.label + ' (' + p.region + ')，' + route + '，' + valText + '，查看节点详情';
        return '<g class="map-node" data-pin="' + i + '" tabindex="0" role="button" aria-label="' + esc(activeAria) + '">' +
          (hitTargetR > 0 ? '<circle cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="' + hitTargetR.toFixed(1) + '" fill="transparent"/>' : '') +
          '<circle class="map-node-pulse" cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="' + activePulseR.toFixed(1) + '" fill="' + p.color + '"/>' +
          '<circle cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="' + activeDotR.toFixed(1) + '" fill="' + p.color + '" stroke="var(--surface)" stroke-width="' + activeStrokeW + '"/>' +
        '</g>';
      }).join('');

      const labelsSvg = allPins.map((p, i) => {
        const lbl = labelLayoutMap.get(i);
        if (!lbl) return '';
        if (!p.hasSample) {
          return '<text class="map-node-label" ' + labelStyleAttr + ' text-anchor="' + lbl.anchor + '" x="' + lbl.tx.toFixed(1) + '" y="' + lbl.ty.toFixed(1) + '" opacity="0.6">' + esc(p.label) + '</text>';
        }
        const valText = p.ms != null ? (p.ms + 'ms') : '—';
        return '<text class="map-node-label" ' + labelStyleAttr + ' text-anchor="' + lbl.anchor + '" x="' + lbl.tx.toFixed(1) + '" y="' + lbl.ty.toFixed(1) + '">' + esc(p.label) + ' ' + esc(valText) + '</text>';
      }).join('');

      svg.innerHTML =
        gridLines +
        '<path class="map-land" d="' + WORLD_LAND_D + '"/>' +
        '<path class="map-china" d="' + CHINA_TERRITORY_D + '"/>' +
        arcs +
        pinsSvg +
        '<g class="map-labels-layer" aria-hidden="true">' + labelsSvg + '</g>';

      const buildPinTipHtml = (p) => {
        const route = p.isChina ? '境内 · 腾讯云 CDN' : '境外 · Cloudflare Edge';
        if (p.hasSample) {
          const avgTxt = p.avgTtfbMs != null ? (p.avgTtfbMs + 'ms') : '—';
          const p95Txt = p.p95TtfbMs != null ? (p.p95TtfbMs + 'ms') : '—';
          const latestTxt = p.latestTtfbMs != null ? (p.latestTtfbMs + 'ms') : '—';
          const availTxt = p.availabilityPct != null ? (p.availabilityPct + '%') : '—';
          return (
            '<strong>' + esc(p.label) + '</strong> (' + esc(p.region) + ') · ' + route +
            '<br/>均值 ' + avgTxt + ' · P95 ' + p95Txt + ' · 最新 ' + latestTxt +
            '<br/>可用率 ' + availTxt + ' · ' + p.sampleCount + ' 样本 · HTTP ' + (p.statusCode ?? '—') +
            '<br/>IP ' + esc(p.ip || '—')
          );
        }
        return '<strong>' + esc(p.label) + '</strong> (' + esc(p.region) + ')<br/>' + route + '<br/>该时段无样本';
      };

      const showPinTipAt = (p, relX, relY, rect) => {
        showTip(tip, buildPinTipHtml(p), (tipW, tipH) => ({
          left: relX > rect.width * 0.62
            ? Math.max(8, relX - tipW - 12)
            : Math.min(Math.max(8, relX + 12), Math.max(8, rect.width - tipW - 8)),
          top: Math.min(Math.max(8, relY - 12), Math.max(8, rect.height - tipH - 8)),
        }));
      };

      const activateMapPin = (p, e) => {
        if (!p) return;
        if (p.hasSample && p.probeKey) {
          e.stopPropagation();
          state.selectedProbeKey = p.probeKey;
          state.probeScope = 'all';
          openDrawer('speed');
        } else {
          const rect = svg.getBoundingClientRect();
          showPinTipAt(p, (p.x / 1000) * rect.width, ((p.y - 25) / 430) * rect.height, rect);
        }
      };

      svg.onmousemove = (e) => {
        const g = e.target.closest('.map-node');
        if (!g) { hideTip(tip); return; }
        const p = allPins[Number(g.dataset.pin)];
        if (!p) return;
        const rect = svg.getBoundingClientRect();
        showPinTipAt(p, e.clientX - rect.left, e.clientY - rect.top, rect);
      };
      svg.onmouseleave = () => { hideTip(tip); };
      svg.onfocusin = (e) => {
        const g = e.target.closest && e.target.closest('.map-node');
        if (!g) return;
        const p = allPins[Number(g.dataset.pin)];
        if (!p) return;
        const rect = svg.getBoundingClientRect();
        showPinTipAt(p, (p.x / 1000) * rect.width, ((p.y - 25) / 430) * rect.height, rect);
      };
      svg.onfocusout = () => { hideTip(tip); };
      svg.onclick = (e) => {
        const g = e.target.closest('.map-node');
        if (!g) return;
        activateMapPin(allPins[Number(g.dataset.pin)], e);
      };
      svg.onkeydown = (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const g = e.target.closest && e.target.closest('.map-node');
        if (!g) return;
        e.preventDefault();
        activateMapPin(allPins[Number(g.dataset.pin)], e);
      };

      const avgMap = new Map((pr.regionAverages || []).map((g) => [g.group, g]));
      const groups = ['中国内地', '亚太', '欧美'];
      if (avgMap.has('其他') && avgMap.get('其他').sampleCount > 0) {
        groups.push('其他');
      }
      pills.innerHTML = groups.map((name) => {
        const st = avgMap.get(name);
        if (!st || !st.sampleCount) {
          return '<span class="map-region-item"><span class="dot" aria-hidden="true"></span><span class="sr-only">无样本：</span>' + esc(name) + '<span class="map-region-ms mono" style="color:var(--fg-3)">—</span></span>';
        }
        const refMs = state.speedMetric === 'p95' ? st.p95TtfbMs : st.avgTtfbMs;
        const grade = getGradeFromMs(refMs);
        const dotCls = gradeToDotClass(grade);
        const statusTxt = gradeToStatusText(grade);
        const avgTxt = fmtMs(st.avgTtfbMs, true);
        const p95Txt = 'P95 ' + fmtMs(st.p95TtfbMs, true);
        const availTxt = st.availabilityPct != null ? (st.availabilityPct + '%') : '—';
        return '<span class="map-region-item">' +
          '<span class="dot ' + dotCls + '" aria-hidden="true"></span>' +
          '<span class="sr-only">' + esc(statusTxt) + '：</span>' +
          esc(name) +
          '<span class="map-region-ms mono">' + avgTxt + '</span>' +
          '<span class="map-region-sub mono">' + p95Txt + ' · ' + availTxt + '</span>' +
        '</span>';
      }).join('');

      renderSpeedTrendChart({
        svgEl: $('speedTrendSvg'),
        tipEl: $('speedTrendTooltip'),
        emptyEl: $('speedTrendEmpty'),
        legendEl: $('speedTrendLegend'),
        subEl: $('speedTrendSub'),
        badgeEl: $('speedTrendBrushBadge'),
        emptyJumpTestId: 'speed-empty-jump',
        compact: false,
      });
    }

    /* Render Section 3 */
    function renderSecurity() {
      const ov = state.overview;
      if (!ov) return;
      const v = ov.lastVerify;
      const checks = v?.checks || [];
      const passCount = checks.filter((c) => c.ok).length;

      $('securityMeta').textContent = v?.checkedAt ? ('上次体检 ' + fmtRel(v.checkedAt)) : '尚未运行体检';

      if (!checks.length) {
        $('securityBadge').innerHTML = '<span class="pill neutral">待体检</span>';
        $('checkSummaryList').innerHTML = '<div class="empty-state" style="grid-column:1/-1;padding:6px 0">点击进入详情运行 6 项协议与安全体检</div>';
      } else {
        const allOk = passCount === checks.length;
        $('securityBadge').innerHTML = '<span class="pill ' + (allOk ? 'ok' : 'err') + '"><i class="dot ' + (allOk ? 'ok' : 'err') + '" aria-hidden="true"></i>' + passCount + '/' + checks.length + ' 通过</span>';
        $('checkSummaryList').innerHTML = checks.map((c) =>
          '<div class="check-item">' +
            '<div class="check-left"><span class="dot ' + (c.ok ? 'ok' : 'err') + '" aria-hidden="true"></span><span class="sr-only">' + (c.ok ? '通过：' : '失败：') + '</span><span class="check-label">' + esc(c.label.replace(/\\s*\\(\\d+\\)$/, '')) + '</span></div>' +
            '<span class="check-code mono">' + (c.statusCode ?? '—') + '</span>' +
          '</div>'
        ).join('');
      }

      const denies = ov.deniedByReason || {};
      const topDeny = Object.entries(denies).sort((a, b) => b[1] - a[1])[0];
      $('denySummaryNum').textContent = (ov.kpis.deniedTotal || 0) + ' 次 403 拦截';
      $('denySummarySub').textContent = topDeny
        ? ('占比 ' + ov.kpis.deniedRate + '% · 主因 ' + topDeny[0] + ' (' + topDeny[1] + ')')
        : ('占比 ' + ov.kpis.deniedRate + '% · 当前无异常拦截');

      const intg = ov.integrations || {};
      const backendOk = state.health?.backend === 'd1';
      const items = [
        ['D1', backendOk],
        ['CF Analytics', Boolean(intg.cfAnalytics)],
        ['腾讯云 CDN', Boolean(intg.tencentCdn)],
        ['腾讯云 CAT', Boolean(intg.tencentCat)],
      ];
      $('integrationLine').innerHTML = items.map(([label, ok]) =>
        '<span class="int-item"><span class="dot ' + (ok ? 'ok' : '') + '" aria-hidden="true"></span>' + esc(label) + '<span class="sr-only">（' + (ok ? '已接入' : '未配置') + '）</span></span>'
      ).join('');
    }

    /* Drawer */
    let drawerOpener = null;

    function openDrawer(section) {
      if (!state.drawerSection) {
        drawerOpener = document.activeElement instanceof Element ? document.activeElement : null;
      }
      state.drawerSection = section;
      const drawer = $('drawer');
      const skipEl = document.querySelector('.skip-link');
      const headerEl = document.querySelector('header.topbar');
      const mainEl = $('main');
      if (skipEl) skipEl.setAttribute('inert', '');
      if (headerEl) headerEl.setAttribute('inert', '');
      if (mainEl) mainEl.setAttribute('inert', '');
      drawer.removeAttribute('inert');
      drawer.removeAttribute('aria-hidden');
      $('drawerBackdrop').classList.add('open');
      drawer.classList.add('open');
      document.body.style.overflow = 'hidden';
      renderDrawer();
      const closeBtn = $('drawerCloseBtn');
      if (closeBtn) closeBtn.focus();
    }

    function closeDrawer() {
      state.drawerSection = null;
      hideAllTooltips();
      const drawer = $('drawer');
      const skipEl = document.querySelector('.skip-link');
      const headerEl = document.querySelector('header.topbar');
      const mainEl = $('main');
      $('drawerBackdrop').classList.remove('open');
      drawer.classList.remove('open');
      drawer.setAttribute('inert', '');
      drawer.setAttribute('aria-hidden', 'true');
      if (skipEl) skipEl.removeAttribute('inert');
      if (headerEl) headerEl.removeAttribute('inert');
      if (mainEl) mainEl.removeAttribute('inert');
      document.body.style.overflow = '';
      if (drawerOpener && document.contains(drawerOpener) && typeof drawerOpener.focus === 'function') {
        drawerOpener.focus();
      }
      drawerOpener = null;
    }

    function renderNodeHistorySparkline() {
      const container = $('nodeHistorySparkline');
      if (!container) return;

      if (state.nodeHistoryLoading) {
        container.innerHTML =
          '<div class="node-history-head">' +
            '<span class="node-history-title">该时段历史走势</span>' +
            '<span class="node-history-stats mono">加载中…</span>' +
          '</div>' +
          '<div class="node-history-stage"><span class="skel" style="width:100%;height:78px;border-radius:8px"></span></div>';
        return;
      }

      if (state.nodeHistoryError) {
        container.innerHTML =
          '<div class="node-history-head">' +
            '<span class="node-history-title">该时段历史走势</span>' +
          '</div>' +
          '<div class="node-history-empty" style="color:var(--err)">加载历史走势失败：' + esc(state.nodeHistoryError) + '</div>';
        return;
      }

      const nh = state.nodeHistory;
      const pts = nh?.points || [];
      const st = nh?.stats || {};
      const win = nh?.window || getCurrentSpeedWindowMs();

      if (!pts.length) {
        container.innerHTML =
          '<div class="node-history-head">' +
            '<span class="node-history-title">该时段历史走势</span>' +
            '<span class="node-history-stats mono">0 样本</span>' +
          '</div>' +
          '<div class="node-history-empty">该节点在当前时间段暂无历史采样记录。</div>';
        return;
      }

      const statsText =
        '最小 ' + (st.minTtfbMs != null ? (st.minTtfbMs + 'ms') : '—') +
        ' · 均值 ' + (st.avgTtfbMs != null ? (st.avgTtfbMs + 'ms') : '—') +
        ' · P95 ' + (st.p95TtfbMs != null ? (st.p95TtfbMs + 'ms') : '—') +
        ' · 最大 ' + (st.maxTtfbMs != null ? (st.maxTtfbMs + 'ms') : '—') +
        ' · 可用率 ' + (st.availabilityPct != null ? (st.availabilityPct + '%') : '—');

      const measuredNhW = Math.round(container.getBoundingClientRect().width || 540);
      const W = Math.max(260, measuredNhW);
      const isNarrowNh = W < 420;
      const H = isNarrowNh ? 120 : 108;
      const nhFontSize = isNarrowNh ? 11 : 10.5;
      const padL = isNarrowNh ? 46 : 44;
      const padR = 10;
      const padT = 10;
      const padB = 22;
      const plotW = W - padL - padR;
      const plotH = H - padT - padB;

      const xMin = Math.min(Number.isFinite(win.fromMs) ? win.fromMs : pts[0].checkedAt, pts[0].checkedAt);
      const xMax = Math.max(Number.isFinite(win.toMs) ? win.toMs : pts[pts.length - 1].checkedAt, pts[pts.length - 1].checkedAt);
      const xSpan = Math.max(1, xMax - xMin);
      const xOf = (ts) => pts.length === 1 && xMax === xMin
        ? (padL + plotW / 2)
        : (padL + ((ts - xMin) / xSpan) * plotW);

      const okVals = pts.filter((p) => p.statusCode >= 200 && p.statusCode < 400).map((p) => Number(p.ttfbMs || 0));
      const yMax = niceAxisMax(okVals.length ? Math.max(...okVals) : Math.max(80, ...pts.map((p) => Number(p.ttfbMs || 0))));
      const yOf = (val) => padT + plotH - (Math.min(yMax, Math.max(0, Number(val || 0))) / yMax) * plotH;

      const mapped = pts.map((p) => {
        const ok = p.statusCode >= 200 && p.statusCode < 400;
        return {
          raw: p,
          ok,
          x: xOf(p.checkedAt),
          y: ok ? yOf(p.ttfbMs) : (padT + plotH),
        };
      });

      let svgHtml = '';
      // Gridlines & Y labels
      for (const frac of [0, 0.5, 1]) {
        const val = Math.round(yMax * frac);
        const y = yOf(val);
        svgHtml += '<line x1="' + padL + '" y1="' + y.toFixed(1) + '" x2="' + (padL + plotW) + '" y2="' + y.toFixed(1) + '" stroke="var(--border)" stroke-width="1"' + (frac === 0 ? '' : ' stroke-dasharray="2 4" opacity="0.75"') + '/>';
        svgHtml += '<text class="trend-axis-label" style="font-size:' + nhFontSize + 'px" x="' + (padL - 6) + '" y="' + (y + 3.5).toFixed(1) + '" text-anchor="end">' + val + 'ms</text>';
      }

      // X-axis start & end labels
      svgHtml += '<text class="trend-axis-label" style="font-size:' + nhFontSize + 'px" x="' + padL + '" y="' + (H - 4) + '" text-anchor="start">' + esc(fmtAxisTick(xMin, xSpan, true, isNarrowNh)) + '</text>';
      svgHtml += '<text class="trend-axis-label" style="font-size:' + nhFontSize + 'px" x="' + (padL + plotW) + '" y="' + (H - 4) + '" text-anchor="end">' + esc(fmtAxisTick(xMax, xSpan, true, isNarrowNh)) + '</text>';

      // Build contiguous ok segments for area + polyline
      const segments = [];
      let seg = [];
      for (const m of mapped) {
        if (m.ok) {
          seg.push(m);
        } else if (seg.length) {
          segments.push(seg);
          seg = [];
        }
      }
      if (seg.length) segments.push(seg);

      const baseLineY = (padT + plotH).toFixed(1);
      for (const s of segments) {
        if (s.length >= 2) {
          const linePath = s.map((pt, i) => (i === 0 ? 'M' : 'L') + pt.x.toFixed(1) + ',' + pt.y.toFixed(1)).join(' ');
          const areaPath = linePath + ' L' + s[s.length - 1].x.toFixed(1) + ',' + baseLineY + ' L' + s[0].x.toFixed(1) + ',' + baseLineY + ' Z';
          svgHtml += '<path d="' + areaPath + '" fill="var(--accent-soft)" opacity="0.55"/>';
          svgHtml += '<path d="' + linePath + '" fill="none" stroke="var(--accent)" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/>';
        } else {
          svgHtml += '<circle cx="' + s[0].x.toFixed(1) + '" cy="' + s[0].y.toFixed(1) + '" r="3.2" fill="var(--accent)" stroke="var(--surface)" stroke-width="1"/>';
        }
      }

      // Down / failed sample markers
      for (const m of mapped) {
        if (!m.ok) {
          svgHtml += '<circle cx="' + m.x.toFixed(1) + '" cy="' + (padT + plotH - 3).toFixed(1) + '" r="3.2" fill="var(--err-dot)" stroke="var(--surface)" stroke-width="1"/>';
        }
      }

      svgHtml += '<line class="js-nh-cross" x1="0" y1="' + padT + '" x2="0" y2="' + (padT + plotH) + '" stroke="var(--border-strong)" stroke-width="1" stroke-dasharray="2 2" opacity="0"/>';
      svgHtml += '<circle class="js-nh-dot" cx="0" cy="0" r="4" fill="var(--accent)" stroke="var(--surface)" stroke-width="1.5" opacity="0"/>';

      container.innerHTML =
        '<div class="node-history-head">' +
          '<span class="node-history-title">该时段历史走势</span>' +
          '<span class="node-history-stats mono">' + esc(statsText) + '</span>' +
        '</div>' +
        '<div class="node-history-stage">' +
          '<svg class="node-history-svg" id="nodeHistorySvg" role="img" style="height:' + H + 'px" viewBox="0 0 ' + W + ' ' + H + '" aria-label="单节点历史 TTFB 走势">' + svgHtml + '</svg>' +
          '<div class="node-history-tip mono" id="nodeHistoryTip"></div>' +
        '</div>';

      const svg = $('nodeHistorySvg');
      const tip = $('nodeHistoryTip');
      if (!svg || !tip) return;
      const cross = svg.querySelector('.js-nh-cross');
      const activeDot = svg.querySelector('.js-nh-dot');

      svg.onmousemove = (e) => {
        const rect = svg.getBoundingClientRect();
        if (!rect.width) return;
        const svgX = ((e.clientX - rect.left) / rect.width) * W;
        let nearest = mapped[0];
        let bestDist = Infinity;
        for (const m of mapped) {
          const dist = Math.abs(m.x - svgX);
          if (dist < bestDist) {
            bestDist = dist;
            nearest = m;
          }
        }
        if (!nearest) return;
        const p = nearest.raw;
        cross.setAttribute('x1', nearest.x.toFixed(1));
        cross.setAttribute('x2', nearest.x.toFixed(1));
        cross.setAttribute('opacity', '1');
        activeDot.setAttribute('cx', nearest.x.toFixed(1));
        activeDot.setAttribute('cy', (nearest.ok ? nearest.y : (padT + plotH - 3)).toFixed(1));
        activeDot.setAttribute('fill', nearest.ok ? gradeToColor(p.grade) : 'var(--err-dot)');
        activeDot.setAttribute('opacity', '1');

        const relX = e.clientX - rect.left;
        showTip(
          tip,
          '<strong>' + esc(fmtDateTimeWithSec(p.checkedAt)) + '</strong> · HTTP ' + esc(p.statusCode) +
            '<br/>TTFB ' + p.ttfbMs + 'ms · 总耗时 ' + p.totalMs + 'ms' +
            '<br/>DNS ' + fmtMs(p.dnsMs) + ' · TCP ' + fmtMs(p.tcpMs) + ' · TLS ' + fmtMs(p.tlsMs) +
            (p.cacheStatus || p.resolvedIp ? ('<br/>' + (p.cacheStatus ? ('Cache ' + esc(p.cacheStatus) + ' · ') : '') + esc(p.resolvedIp || '—')) : ''),
          (tipW) => ({
            left: relX > rect.width * 0.54
              ? Math.max(4, relX - tipW - 12)
              : Math.min(Math.max(4, relX + 12), Math.max(4, rect.width - tipW - 4)),
            top: 2,
          }),
        );
      };

      svg.onmouseleave = () => {
        cross.setAttribute('opacity', '0');
        activeDot.setAttribute('opacity', '0');
        hideTip(tip);
      };
    }

    async function ensureNodeHistoryLoaded(node) {
      if (!node) return;
      const url = buildNodeHistoryApiUrl(node);
      const cacheKey = probeKey(node) + '@' + url;
      if (state.nodeHistoryCacheKey === cacheKey) {
        renderNodeHistorySparkline();
        return;
      }
      state.nodeHistoryCacheKey = cacheKey;
      state.nodeHistoryLoading = true;
      state.nodeHistoryError = '';
      state.nodeHistory = null;
      renderNodeHistorySparkline();

      const reqId = ++state.nodeHistoryReqId;
      try {
        const data = await api(url);
        if (reqId !== state.nodeHistoryReqId) return;
        state.nodeHistory = data;
        state.nodeHistoryLoading = false;
        renderNodeHistorySparkline();
      } catch (e) {
        if (reqId !== state.nodeHistoryReqId) return;
        state.nodeHistoryLoading = false;
        state.nodeHistoryError = e.message || '请求失败';
        renderNodeHistorySparkline();
      }
    }

    function captureDrawerFocus() {
      const drawer = $('drawer');
      const active = document.activeElement;
      if (!drawer || !active || !drawer.contains(active)) return null;
      if (active.id) return { kind: 'id', value: active.id };
      if (active.dataset && active.dataset.rangeKey) return { kind: 'rangeKey', value: active.dataset.rangeKey };
      if (active.dataset && active.dataset.scope) return { kind: 'scope', value: active.dataset.scope };
      if (active.dataset && active.dataset.quick) return { kind: 'quick', value: active.dataset.quick };
      if (active.dataset && active.dataset.probeKey) return { kind: 'probeKey', value: active.dataset.probeKey };
      return { kind: 'fallback', value: '' };
    }

    function restoreDrawerFocus(saved) {
      if (!saved) return;
      const drawer = $('drawer');
      if (!drawer || drawer.hasAttribute('inert')) return;
      if (document.activeElement && drawer.contains(document.activeElement) && document.activeElement !== drawer) {
        return;
      }
      let target = null;
      if (saved.kind === 'id') {
        target = $(saved.value);
      } else if (saved.kind === 'rangeKey') {
        target = Array.from(drawer.querySelectorAll('.js-drawer-range')).find((el) => el.dataset.rangeKey === saved.value) || null;
      } else if (saved.kind === 'scope') {
        target = Array.from(drawer.querySelectorAll('.scope-btn')).find((el) => el.dataset.scope === saved.value) || null;
      } else if (saved.kind === 'quick') {
        target = Array.from(drawer.querySelectorAll('.js-drawer-quick')).find((el) => el.dataset.quick === saved.value) || null;
      } else if (saved.kind === 'probeKey') {
        target = Array.from(drawer.querySelectorAll('.probe-row-btn')).find((el) => el.dataset.probeKey === saved.value) || null;
      }
      if (target && !target.disabled && drawer.contains(target)) {
        target.focus();
        return;
      }
      const closeBtn = $('drawerCloseBtn');
      if (closeBtn) closeBtn.focus();
    }

    function renderDrawer() {
      const sec = state.drawerSection;
      if (!sec) return;
      const savedFocus = captureDrawerFocus();
      const body = $('drawerBody');
      const actionSlot = $('drawerPrimaryAction');

      if (sec === 'traffic') {
        $('drawerTitle').textContent = '流量与成本详情';
        actionSlot.innerHTML = '<button type="button" class="btn btn-primary" id="btnSyncTc"' + (state.busyAction ? ' disabled' : '') + '>同步腾讯云</button>';
        const ov = state.overview;
        const paths = ov?.topPaths || [];
        const maxPathBytes = Math.max(1, ...paths.map((p) => Number(p.bytes || 0)));
        const hourly = (ov?.hourly || []).slice().reverse().filter((h) => h.cnBytes > 0 || h.cfBytes > 0 || h.originPullBytes > 0).slice(0, 24);
        const k = ov?.kpis || {};
        const usedGb = Number(k.cnFluxBytes || 0) / (1024 ** 3);

        body.innerHTML =
          '<div>' +
            '<h4 class="drawer-block-title">热点路径排行<span class="drawer-block-sub">按出网字节排序</span></h4>' +
            (paths.length
              ? paths.map((p) => {
                  const pct = Math.max(4, (Number(p.bytes || 0) / maxPathBytes) * 100);
                  return '<div class="bar-row">' +
                    '<span class="mono" style="overflow:hidden;text-overflow:ellipsis" title="' + esc(p.pathBucket) + '">' + esc(p.pathBucket) + '</span>' +
                    '<div class="latency-track"><div class="latency-bar" style="width:' + pct.toFixed(1) + '%;background:var(--accent)"></div></div>' +
                    '<span class="mono" style="text-align:right">' + fmtBytes(p.bytes) + '<span class="td-sub">' + p.requests + ' req</span></span>' +
                  '</div>';
                }).join('')
              : '<div class="empty-state">该时间段暂无路径命中数据。</div>') +
          '</div>' +
          '<div>' +
            '<h4 class="drawer-block-title">月度费用拆解<span class="drawer-block-sub">国内按量 · 海外零出网费</span></h4>' +
            '<div class="table-wrap"><table><tbody>' +
              '<tr><th scope="row">腾讯云 CDN（境内按量）</th><td class="r mono">' + usedGb.toFixed(3) + ' GB · ¥' + Number(k.estimatedMonthlyCostCny || 0).toFixed(2) + '</td></tr>' +
              '<tr><th scope="row">Cloudflare R2 + Edge（境外）</th><td class="r mono">' + fmtBytes(k.overseasFluxBytes) + ' · ¥0.00</td></tr>' +
              '<tr><th scope="row">月度警戒阈值</th><td class="r mono">' + (k.monthlyCnFluxLimitGb || 100) + ' GB</td></tr>' +
            '</tbody></table></div>' +
          '</div>' +
          '<div>' +
            '<h4 class="drawer-block-title">活跃小时明细<span class="drawer-block-sub">仅展示有流量时段</span></h4>' +
            (hourly.length
              ? '<div class="table-wrap"><table><thead><tr><th scope="col">时间</th><th scope="col" class="r">境内</th><th scope="col" class="r">境外</th><th scope="col" class="r">回源</th></tr></thead><tbody>' +
                hourly.map((h) => '<tr><td class="mono">' + esc(fmtTimeShort(h.hourTs)) + '</td><td class="r mono">' + fmtBytes(h.cnBytes) + '</td><td class="r mono">' + fmtBytes(h.cfBytes) + '</td><td class="r mono">' + fmtBytes(h.originPullBytes) + '</td></tr>').join('') +
                '</tbody></table></div>'
              : '<div class="empty-state">暂无活跃小时记录。</div>') +
          '</div>';

        $('btnSyncTc').onclick = async () => {
          state.busyAction = true; renderDrawer();
          try {
            const res = await api('/api/sync-tencent', { method: 'POST' });
            showToast(res.detail || '腾讯云数据同步完成', !res.ok);
            await refreshAll();
          } catch (e) { showToast(e.message, true); }
          finally { state.busyAction = false; renderDrawer(); }
        };
      } else if (sec === 'speed') {
        $('drawerTitle').textContent = '全球节点延迟与诊断';
        const pr = state.probes || {};
        const win = pr.window || {};
        const sum = pr.summary || {};
        const avail = pr.availableWindow || {};
        const allNodes = pr.latestByNode || [];
        const isAbnormalNode = (n) => n.grade === 'down' || n.grade === 'poor' || n.avgGrade === 'down' || n.avgGrade === 'poor' || n.statusCode < 200 || n.statusCode >= 400;
        const abnormalCount = allNodes.filter(isAbnormalNode).length;

        actionSlot.innerHTML =
          '<div style="display:flex;gap:8px;align-items:center">' +
            '<button type="button" class="btn" id="btnCopyAbnormalAi"' + (!allNodes.length ? ' disabled' : '') + '>导出异常给 AI</button>' +
            '<button type="button" class="btn btn-primary" id="btnProbeNow"' + (state.busyAction ? ' disabled' : '') + '>立即拨测</button>' +
          '</div>';

        const nodes = allNodes.filter((n) => {
          if (state.probeScope === 'cn') return n.isChina;
          if (state.probeScope === 'overseas') return !n.isChina;
          if (state.probeScope === 'abnormal') return isAbnormalNode(n);
          return true;
        });

        let selected = allNodes.find((n) => probeKey(n) === state.selectedProbeKey) || null;
        if (!selected && nodes.length) {
          selected = nodes.find(isAbnormalNode) || nodes[0];
        }

        const curWin = getCurrentSpeedWindowMs();
        const winLabel = fmtWindowRange(curWin.fromMs, curWin.toMs);

        const drawerTimeControlsHtml =
          '<div class="drawer-speed-controls" data-testid="drawer-speed-time-toolbar">' +
            '<div class="drawer-speed-bar">' +
              '<div class="segmented" role="group" aria-label="全球速度时间范围">' +
                ['6h', '24h', '7d', '30d', 'custom'].map((r) =>
                  '<button type="button" class="seg-btn js-drawer-range" data-range-key="' + r + '" aria-pressed="' + (state.speedRange === r) + '"' + (r === 'custom' ? (' aria-expanded="' + Boolean(state.drawerPopoverOpen) + '" aria-controls="drawerCustomPopover"') : '') + '>' + (r === 'custom' ? '自定义' : r) + '</button>'
                ).join('') +
              '</div>' +
              '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">' +
                '<button type="button" class="speed-window-pill mono' + (state.speedRange === 'custom' ? ' is-custom' : '') + '" id="drawerWindowPill" aria-expanded="' + Boolean(state.drawerPopoverOpen) + '" aria-controls="drawerCustomPopover">' +
                  '<span class="speed-window-pill-text">' + esc(winLabel) + '</span>' +
                '</button>' +
                (state.speedWindowHistory.length
                  ? '<button type="button" class="btn speed-undo-btn" id="drawerUndoZoomBtn">返回上一时段</button>'
                  : '') +
              '</div>' +
            '</div>' +
            '<div class="speed-custom-popover" id="drawerCustomPopover"' + (state.drawerPopoverOpen ? '' : ' hidden') + '>' +
              '<div class="speed-popover-top">' +
                '<span class="speed-popover-title">自定义查询时间段 <span class="speed-available-window mono">（本地 ' + esc(getLocalTzLabel()) + '）</span></span>' +
                '<span class="speed-available-window mono">' + esc(fmtAvailableWindowText(avail)) + '</span>' +
              '</div>' +
              '<div class="speed-quick-presets">' +
                '<button type="button" class="preset-chip js-drawer-quick' + (state.speedQuickActive === '6h' ? ' active' : '') + '" data-quick="6h" aria-pressed="' + (state.speedQuickActive === '6h') + '">近 6 小时</button>' +
                '<button type="button" class="preset-chip js-drawer-quick' + (state.speedQuickActive === 'today' ? ' active' : '') + '" data-quick="today" aria-pressed="' + (state.speedQuickActive === 'today') + '">今天</button>' +
                '<button type="button" class="preset-chip js-drawer-quick' + (state.speedQuickActive === 'yesterday' ? ' active' : '') + '" data-quick="yesterday" aria-pressed="' + (state.speedQuickActive === 'yesterday') + '">昨天</button>' +
                '<button type="button" class="preset-chip js-drawer-quick' + (state.speedQuickActive === 'last-peak' ? ' active' : '') + '" data-quick="last-peak" aria-pressed="' + (state.speedQuickActive === 'last-peak') + '">昨晚高峰 (20:00–23:00)</button>' +
                '<button type="button" class="preset-chip js-drawer-quick' + (state.speedQuickActive === '3d' ? ' active' : '') + '" data-quick="3d" aria-pressed="' + (state.speedQuickActive === '3d') + '">近 3 天</button>' +
                '<button type="button" class="preset-chip js-drawer-quick' + (state.speedQuickActive === 'all-available' ? ' active' : '') + '" data-quick="all-available" aria-pressed="' + (state.speedQuickActive === 'all-available') + '">全部已有数据</button>' +
              '</div>' +
              '<div class="speed-datetime-row">' +
                '<label class="speed-field"><span class="speed-field-label">开始时间</span><input type="datetime-local" class="speed-dt-input mono" id="drawerFromInput" value="' + esc(toLocalDateTimeInputValue(curWin.fromMs)) + '" /></label>' +
                '<label class="speed-field"><span class="speed-field-label">结束时间</span><input type="datetime-local" class="speed-dt-input mono" id="drawerToInput" value="' + esc(toLocalDateTimeInputValue(curWin.toMs)) + '" /></label>' +
              '</div>' +
              '<div class="speed-popover-foot">' +
                '<span class="speed-range-error" id="drawerRangeError" role="alert"' + (state.speedRangeError ? '' : ' hidden') + '>' + esc(state.speedRangeError) + '</span>' +
                '<div class="speed-popover-actions">' +
                  '<button type="button" class="btn" id="drawerRangeReset">重置</button>' +
                  '<button type="button" class="btn btn-primary" id="drawerRangeApply">应用范围</button>' +
                '</div>' +
              '</div>' +
            '</div>' +
          '</div>';

        const kpiStripHtml =
          '<div class="speed-kpi-strip" data-testid="speed-drawer-summary">' +
            '<div class="speed-kpi-col">' +
              '<div class="speed-kpi-label">均值 TTFB</div>' +
              '<div class="speed-kpi-val mono">' + (sum.avgTtfbMs != null ? (sum.avgTtfbMs + ' ms') : '—') + '</div>' +
              '<div class="speed-kpi-sub mono">P50 ' + (sum.p50TtfbMs != null ? (sum.p50TtfbMs + ' ms') : '—') + '</div>' +
            '</div>' +
            '<div class="speed-kpi-col">' +
              '<div class="speed-kpi-label">P95 TTFB</div>' +
              '<div class="speed-kpi-val mono">' + (sum.p95TtfbMs != null ? (sum.p95TtfbMs + ' ms') : '—') + '</div>' +
              '<div class="speed-kpi-sub mono">总耗时 ' + (sum.avgTotalMs != null ? (sum.avgTotalMs + ' ms') : '—') + '</div>' +
            '</div>' +
            '<div class="speed-kpi-col">' +
              '<div class="speed-kpi-label">可用率</div>' +
              '<div class="speed-kpi-val mono">' + (sum.availabilityPct != null ? (sum.availabilityPct + '%') : '—') + '</div>' +
              '<div class="speed-kpi-sub mono">' + (win.okSamples ?? 0) + '/' + (win.totalSamples ?? 0) + ' 成功</div>' +
            '</div>' +
            '<div class="speed-kpi-col">' +
              '<div class="speed-kpi-label">样本数</div>' +
              '<div class="speed-kpi-val mono">' + (sum.sampleCount ?? 0) + '</div>' +
              '<div class="speed-kpi-sub mono">' + (sum.nodeCount ?? allNodes.length) + ' 个节点</div>' +
            '</div>' +
          '</div>';

        const drawerTrendHtml =
          '<div class="speed-trend-block" style="margin-top:0;padding-top:0;border-top:0" data-testid="drawer-speed-trend-chart">' +
            '<div class="speed-trend-head">' +
              '<div class="speed-trend-title-wrap">' +
                '<span class="speed-trend-title">时段访问速度趋势</span>' +
                '<span class="speed-trend-sub mono" id="drawerTrendSub">均值 TTFB</span>' +
              '</div>' +
              '<div class="speed-trend-legend" id="drawerTrendLegend"></div>' +
            '</div>' +
            '<div class="speed-trend-stage">' +
              '<svg class="speed-trend-svg compact" id="drawerTrendSvg" role="img" viewBox="0 0 580 132" aria-label="全球访问速度时间趋势"></svg>' +
              '<div class="trend-brush-badge mono" id="drawerTrendBrushBadge"></div>' +
              '<div class="speed-trend-tooltip mono" id="drawerTrendTooltip"></div>' +
              '<div id="drawerTrendEmpty" hidden></div>' +
            '</div>' +
          '</div>';

        let inspectorHtml = '';
        if (selected) {
          const sGrade = getNodeMetricGrade(selected, state.speedMetric);
          const sDot = gradeToDotClass(sGrade);
          const sStatusTxt = gradeToStatusText(sGrade);
          const wfMax = Math.max(1, selected.totalMs || selected.ttfbMs || 1);
          const wfItems = [
            ['DNS', selected.dnsMs, 'var(--accent-2)'],
            ['TCP', selected.tcpMs, '#6366f1'],
            ['TLS', selected.tlsMs, '#8b5cf6'],
            ['TTFB', selected.ttfbMs, gradeToColor(selected.grade)],
            ['总耗时', selected.totalMs, 'var(--accent)'],
          ];
          inspectorHtml =
            '<div class="node-inspector">' +
              '<div class="inspector-head">' +
                '<div>' +
                  '<div class="inspector-title"><span class="dot ' + sDot + '" aria-hidden="true"></span><span class="sr-only">' + esc(sStatusTxt) + '：</span>' + esc(selected.city) + ' <span class="mono" style="font-size:12px;color:var(--fg-2)">(' + esc(selected.region) + ')</span></div>' +
                  '<div class="inspector-sub">' + esc(selected.isp) + ' · ' + esc(selected.routingLabel) + ' · 最新实测 ' + fmtRel(selected.checkedAt) + ' · ' + (selected.sampleCount ?? 0) + ' 样本</div>' +
                '</div>' +
                '<button type="button" class="btn btn-primary" id="btnCopyNodeAi">复制给 AI 排查</button>' +
              '</div>' +
              '<div class="waterfall">' +
                wfItems.map(([lbl, val, col]) => {
                  const pct = val != null ? Math.max(3, Math.min(100, (Number(val) / wfMax) * 100)) : 0;
                  return '<div class="wf-row">' +
                    '<span class="wf-label">' + lbl + '</span>' +
                    '<div class="wf-track"><div class="wf-bar" style="width:' + pct.toFixed(1) + '%;background:' + col + '"></div></div>' +
                    '<span class="wf-val mono">' + (val != null ? (val + ' ms') : '—') + '</span>' +
                  '</div>';
                }).join('') +
              '</div>' +
              '<div class="node-history-block" id="nodeHistorySparkline" data-testid="node-history-sparkline"></div>' +
              '<div class="inspector-grid mono">' +
                '<div class="inspector-kv"><span class="inspector-k">HTTP 状态</span><span class="inspector-v">' + esc(selected.statusCode) + '</span></div>' +
                '<div class="inspector-kv"><span class="inspector-k">解析 IP</span><span class="inspector-v">' + esc(selected.resolvedIp || '—') + '</span></div>' +
                '<div class="inspector-kv"><span class="inspector-k">时段均值 / P95</span><span class="inspector-v">' + fmtMs(selected.avgTtfbMs, true) + ' / ' + fmtMs(selected.p95TtfbMs, true) + '</span></div>' +
                '<div class="inspector-kv"><span class="inspector-k">时段可用率</span><span class="inspector-v">' + (selected.availabilityPct != null ? (selected.availabilityPct + '%') : '—') + ' (' + (selected.okCount ?? 0) + '/' + (selected.sampleCount ?? 0) + ')</span></div>' +
                '<div class="inspector-kv"><span class="inspector-k">Cache</span><span class="inspector-v">' + esc(selected.cacheStatus || '—') + '</span></div>' +
                '<div class="inspector-kv"><span class="inspector-k">采集源</span><span class="inspector-v">' + esc(selected.provider) + '</span></div>' +
              '</div>' +
            '</div>';
        }

        body.innerHTML =
          drawerTimeControlsHtml +
          kpiStripHtml +
          drawerTrendHtml +
          inspectorHtml +
          '<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">' +
            '<div class="segmented" role="group" aria-label="节点范围">' +
              '<button type="button" class="seg-btn scope-btn" data-scope="all" aria-pressed="' + (state.probeScope === 'all') + '">全部 (' + allNodes.length + ')</button>' +
              '<button type="button" class="seg-btn scope-btn" data-scope="abnormal" aria-pressed="' + (state.probeScope === 'abnormal') + '">异常/慢 (' + abnormalCount + ')</button>' +
              '<button type="button" class="seg-btn scope-btn" data-scope="cn" aria-pressed="' + (state.probeScope === 'cn') + '">中国内地</button>' +
              '<button type="button" class="seg-btn scope-btn" data-scope="overseas" aria-pressed="' + (state.probeScope === 'overseas') + '">海外</button>' +
            '</div>' +
            '<span class="drawer-block-sub">点击节点行查看时段历史走势与诊断</span>' +
          '</div>' +
          '<div class="table-wrap">' +
            (nodes.length
              ? '<table><thead><tr><th scope="col">节点 / 运营商</th><th scope="col">分流路由</th><th scope="col" class="r">时段均值</th><th scope="col" class="r">可用率</th><th scope="col" class="r">最新总耗时</th></tr></thead><tbody>' +
                nodes.map((n) => {
                  const key = probeKey(n);
                  const isSel = selected && probeKey(selected) === key;
                  const nGrade = getNodeMetricGrade(n, state.speedMetric);
                  const dotCls = gradeToDotClass(nGrade);
                  const gradeTxt = gradeToStatusText(nGrade);
                  const avgTxt = n.avgTtfbMs != null ? (n.avgTtfbMs + ' ms') : '—';
                  const p95Txt = n.p95TtfbMs != null ? ('P95 ' + n.p95TtfbMs + ' ms') : 'P95 —';
                  const availTxt = n.availabilityPct != null ? (n.availabilityPct + '%') : '—';
                  return '<tr class="probe-row' + (isSel ? ' selected' : '') + '" data-probe-key="' + esc(key) + '">' +
                    '<td><button type="button" class="probe-row-btn" data-probe-key="' + esc(key) + '" aria-pressed="' + Boolean(isSel) + '"><span class="dot ' + dotCls + '" aria-hidden="true"></span><span class="sr-only">' + esc(gradeTxt) + '：</span><span>' + esc(n.city) + '</span></button><span class="td-sub">' + esc(n.isp) + '</span></td>' +
                    '<td>' + esc(n.routingLabel) + '<span class="td-sub mono">' + esc(n.provider) + ' · ' + n.statusCode + '</span></td>' +
                    '<td class="r mono" style="font-weight:600">' + avgTxt + '<span class="td-sub">' + p95Txt + '</span></td>' +
                    '<td class="r mono">' + availTxt + '<span class="td-sub">' + (n.sampleCount ?? 0) + ' 样本</span></td>' +
                    '<td class="r mono">' + n.totalMs + ' ms<span class="td-sub">TTFB ' + n.ttfbMs + ' ms</span></td>' +
                  '</tr>';
                }).join('') +
                '</tbody></table>'
              : '<div class="empty-state">当前筛选范围暂无节点样本。</div>') +
          '</div>';

        renderSpeedTrendChart({
          svgEl: $('drawerTrendSvg'),
          tipEl: $('drawerTrendTooltip'),
          emptyEl: $('drawerTrendEmpty'),
          legendEl: $('drawerTrendLegend'),
          subEl: $('drawerTrendSub'),
          badgeEl: $('drawerTrendBrushBadge'),
          emptyJumpTestId: 'drawer-speed-empty-jump',
          compact: true,
        });

        if (selected) {
          void ensureNodeHistoryLoaded(selected);
        }

        body.querySelectorAll('.js-drawer-range').forEach((btn) => {
          btn.onclick = () => {
            const r = btn.dataset.rangeKey;
            if (r === 'custom') {
              state.drawerPopoverOpen = !state.drawerPopoverOpen;
              state.speedRangeError = '';
              renderDrawer();
            } else {
              void selectSpeedPresetRange(r);
            }
          };
        });

        const drawerPill = $('drawerWindowPill');
        if (drawerPill) {
          drawerPill.onclick = () => {
            state.drawerPopoverOpen = !state.drawerPopoverOpen;
            state.speedRangeError = '';
            renderDrawer();
          };
        }

        const drawerUndo = $('drawerUndoZoomBtn');
        if (drawerUndo) {
          drawerUndo.onclick = () => { void undoSpeedZoom(); };
        }

        body.querySelectorAll('.js-drawer-quick').forEach((chip) => {
          chip.onclick = () => {
            const key = chip.dataset.quick;
            const res = computeQuickPresetWindow(key);
            if (res.error) {
              state.speedRangeError = res.error;
              renderDrawer();
              return;
            }
            void applyCustomSpeedWindow(res.fromMs, res.toMs, {
              pushHistory: false,
              closePopover: false,
              quickKey: key,
              toastMsg: res.notice,
            });
          };
        });

        const handleDrawerRangeApply = () => {
          const v = validateCustomInputs($('drawerFromInput')?.value, $('drawerToInput')?.value);
          if (v.error) {
            state.speedRangeError = v.error;
            const errEl = $('drawerRangeError');
            if (errEl) {
              errEl.textContent = v.error;
              errEl.hidden = false;
            }
            return;
          }
          void applyCustomSpeedWindow(v.fromMs, v.toMs, {
            pushHistory: true,
            closePopover: true,
            quickKey: '',
          });
        };

        const drawerApply = $('drawerRangeApply');
        if (drawerApply) {
          drawerApply.onclick = handleDrawerRangeApply;
        }

        [$('drawerFromInput'), $('drawerToInput')].forEach((inp) => {
          if (!inp) return;
          inp.oninput = () => {
            if (state.speedRangeError) {
              state.speedRangeError = '';
              const errEl = $('drawerRangeError');
              if (errEl) { errEl.textContent = ''; errEl.hidden = true; }
            }
          };
          inp.onkeydown = (e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              handleDrawerRangeApply();
            }
          };
        });

        const drawerReset = $('drawerRangeReset');
        if (drawerReset) {
          drawerReset.onclick = () => { void resetSpeedRange(); };
        }

        body.querySelectorAll('.scope-btn').forEach((btn) => {
          btn.onclick = () => { state.probeScope = btn.dataset.scope; renderDrawer(); };
        });

        const selectProbeRow = (key, restoreFocus) => {
          state.selectedProbeKey = key;
          renderDrawer();
          if (restoreFocus) {
            const matchBtn = Array.from(body.querySelectorAll('.probe-row-btn')).find((b) => b.dataset.probeKey === key);
            if (matchBtn) matchBtn.focus();
          }
        };

        body.querySelectorAll('.probe-row-btn').forEach((btn) => {
          btn.onclick = (e) => {
            e.stopPropagation();
            selectProbeRow(btn.dataset.probeKey, e.detail === 0);
          };
        });

        body.querySelectorAll('tr.probe-row').forEach((tr) => {
          tr.onclick = () => {
            selectProbeRow(tr.dataset.probeKey, false);
          };
        });

        const btnCopyNode = $('btnCopyNodeAi');
        if (btnCopyNode && selected) {
          btnCopyNode.onclick = () => { void copyText(buildSingleNodeAiPrompt(selected), '已复制节点诊断上下文，可直接粘贴给 AI 排查'); };
        }

        const btnCopyAbn = $('btnCopyAbnormalAi');
        if (btnCopyAbn) {
          btnCopyAbn.onclick = () => { void copyText(buildAnomalousNodesAiPrompt(allNodes), '已复制异常节点诊断报告，可直接粘贴给 AI'); };
        }

        $('btnProbeNow').onclick = async () => {
          state.busyAction = true; renderDrawer();
          try {
            const res = await api('/api/probe-now', { method: 'POST' });
            showToast(res.detail || '拨测完成', !res.ok);
            await refreshAll();
          } catch (e) { showToast(e.message, true); }
          finally { state.busyAction = false; renderDrawer(); }
        };
      } else if (sec === 'security') {
        $('drawerTitle').textContent = '安全与协议健康详情';
        actionSlot.innerHTML = '<button type="button" class="btn btn-primary" id="btnVerifyNow"' + (state.busyAction ? ' disabled' : '') + '>重新体检</button>';
        const ov = state.overview;
        const checks = ov?.lastVerify?.checks || [];
        const denies = Object.entries(ov?.deniedByReason || {}).sort((a, b) => b[1] - a[1]);
        const maxDeny = Math.max(1, ...denies.map((d) => d[1]));
        const topDeniedPaths = Array.isArray(ov?.topDeniedPaths) ? ov.topDeniedPaths : [];
        const intg = ov?.integrations || {};
        const sources = [
          ['Cloudflare D1 持久化', state.health?.backend === 'd1', state.health?.backend === 'd1' ? '已绑定 D1' : '内存模式'],
          ['Cloudflare Analytics Engine', Boolean(intg.cfAnalytics), intg.cfAnalytics ? '已接入' : '未配置'],
          ['腾讯云 CDN 流量同步', Boolean(intg.tencentCdn), intg.tencentCdn ? '已接入' : '未配置'],
          ['腾讯云 CAT 云拨测', Boolean(intg.tencentCat), intg.tencentCat ? '已接入' : '待配置 TaskID'],
          ['Type D 签名校验', Boolean(intg.cdnSigning), intg.cdnSigning ? '已启用' : '未配置密钥'],
        ];

        body.innerHTML =
          '<div>' +
            '<h4 class="drawer-block-title">协议与防盗链体检<span class="drawer-block-sub">' + (ov?.lastVerify?.checkedAt ? fmtRel(ov.lastVerify.checkedAt) : '尚未运行') + '</span></h4>' +
            (checks.length
              ? '<div class="table-wrap"><table><tbody>' +
                checks.map((c) => '<tr><th scope="row"><div style="display:flex;align-items:center;gap:8px"><span class="dot ' + (c.ok ? 'ok' : 'err') + '" aria-hidden="true"></span><span class="sr-only">' + (c.ok ? '通过：' : '失败：') + '</span><span>' + esc(c.label) + '</span></div></th><td class="r mono">' + (c.statusCode ?? '—') + '<span class="td-sub">' + esc(c.detail) + '</span></td></tr>').join('') +
                '</tbody></table></div>'
              : '<div class="empty-state">尚未运行体检，点击右上角「重新体检」立即检测。</div>') +
          '</div>' +
          '<div>' +
            '<h4 class="drawer-block-title">403 拦截原因分布<span class="drawer-block-sub">共 ' + (ov?.kpis?.deniedTotal || 0) + ' 次</span></h4>' +
            (denies.length
              ? denies.map(([reason, cnt]) =>
                  '<div class="bar-row">' +
                    '<span class="mono">' + esc(reason) + '</span>' +
                    '<div class="latency-track"><div class="latency-bar" style="width:' + Math.max(6, (cnt / maxDeny) * 100).toFixed(1) + '%;background:var(--err-dot)"></div></div>' +
                    '<span class="mono" style="text-align:right">' + cnt + ' 次</span>' +
                  '</div>'
                ).join('')
              : '<div class="empty-state">该时间段没有 403 拦截记录。</div>') +
          '</div>' +
          '<div>' +
            '<h4 class="drawer-block-title">403 拦截热点路径<span class="drawer-block-sub">Top 10</span></h4>' +
            (topDeniedPaths.length
              ? '<div class="table-wrap"><table><thead><tr><th scope="col">路径前缀</th><th scope="col">拦截原因</th><th scope="col" class="r">次数</th></tr></thead><tbody>' +
                topDeniedPaths.map((p) => '<tr><td class="mono">' + esc(p.pathBucket || '/') + '</td><td class="mono">' + esc(p.reason || 'unknown') + '</td><td class="r mono">' + Number(p.requests || 0) + '</td></tr>').join('') +
                '</tbody></table></div>'
              : '<div class="empty-state">该时间段没有 403 路径记录。</div>') +
          '</div>' +
          '<div>' +
            '<h4 class="drawer-block-title">数据源与存储状态</h4>' +
            '<div class="table-wrap"><table><tbody>' +
              sources.map(([name, ok, text]) => '<tr><th scope="row"><div style="display:flex;align-items:center;gap:8px"><span class="dot ' + (ok ? 'ok' : '') + '" aria-hidden="true"></span><span>' + esc(name) + '</span></div></th><td class="r" style="color:' + (ok ? 'var(--ok)' : 'var(--fg-3)') + '">' + esc(text) + '</td></tr>').join('') +
            '</tbody></table></div>' +
          '</div>';

        $('btnVerifyNow').onclick = async () => {
          state.busyAction = true; renderDrawer();
          try {
            const res = await api('/api/verify', { method: 'POST' });
            const okCnt = (res.checks || []).filter((c) => c.ok).length;
            showToast('体检完成：' + okCnt + '/' + (res.checks || []).length + ' 项通过', !res.ok);
            await refreshAll();
          } catch (e) { showToast(e.message, true); }
          finally { state.busyAction = false; renderDrawer(); }
        };
      }
      restoreDrawerFocus(savedFocus);
    }

    async function refreshAll() {
      const probeReqId = ++state.probesReqId;
      try {
        const [health, overview, probes] = await Promise.all([
          fetch('/api/healthz').then((r) => r.json()).catch(() => null),
          api('/api/overview?range=' + encodeURIComponent(state.range)),
          api(buildProbesApiUrl()),
        ]);
        if (probeReqId !== state.probesReqId) return;
        state.health = health;
        state.overview = overview;
        state.probes = probes;
        state.speedRangeError = '';
        state.nodeHistoryCacheKey = '';
        state.nodeHistory = null;
        $('authBar').classList.remove('visible');
        renderTraffic();
        renderSpeed();
        renderSecurity();
        if (state.drawerSection) renderDrawer();
      } catch (e) {
        if (e.message === '需要访问口令') return;
        if (e.status === 400) {
          state.speedRangeError = localizeProbeError(e.message);
          state.speedPopoverOpen = true;
          syncSpeedToolbarUI();
          showToast(state.speedRangeError, true);
          return;
        }
        showToast('加载失败：' + e.message, true);
      }
    }

    /* Wire up interactions */
    document.querySelectorAll('.topbar [data-range]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.range = btn.dataset.range;
        document.querySelectorAll('.topbar [data-range]').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
        // Sync global speed range to topbar 24h / 7d / 30d and clear custom override
        state.speedRange = state.range;
        state.speedFrom = null;
        state.speedTo = null;
        state.speedQuickActive = '';
        state.speedRangeError = '';
        state.speedWindowHistory = [];
        state.speedPopoverOpen = false;
        state.drawerPopoverOpen = false;
        syncSpeedUrl();
        syncSpeedToolbarUI();
        refreshAll();
      });
    });

    // Event isolation for Section 2 interactive controls & trend chart
    document.querySelectorAll('[data-stop-drawer="true"]').forEach((zone) => {
      zone.addEventListener('click', (e) => { e.stopPropagation(); });
      zone.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') return;
        e.stopPropagation();
      });
    });

    const toggleSectionCustomPopover = () => {
      state.speedPopoverOpen = !state.speedPopoverOpen;
      state.speedRangeError = '';
      if (state.speedPopoverOpen) {
        prefillCustomInputs($('speedFromInput'), $('speedToInput'));
      }
      syncSpeedToolbarUI();
      if (state.speedPopoverOpen) {
        const fromEl = $('speedFromInput');
        if (fromEl) fromEl.focus();
      }
    };

    document.querySelectorAll('#speedTimeToolbar [data-speed-range]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const r = btn.dataset.speedRange;
        if (r === 'custom') {
          toggleSectionCustomPopover();
        } else {
          void selectSpeedPresetRange(r);
        }
      });
    });

    $('speedWindowPill').addEventListener('click', (e) => {
      e.stopPropagation();
      toggleSectionCustomPopover();
    });

    $('speedUndoZoomBtn').addEventListener('click', (e) => {
      e.stopPropagation();
      void undoSpeedZoom();
    });

    document.querySelectorAll('#speedTimeToolbar [data-speed-metric]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        setSpeedMetric(btn.dataset.speedMetric);
      });
    });

    document.querySelectorAll('#speedQuickPresets [data-quick]').forEach((chip) => {
      chip.addEventListener('click', (e) => {
        e.stopPropagation();
        const key = chip.dataset.quick;
        const res = computeQuickPresetWindow(key);
        if (res.error) {
          state.speedRangeError = res.error;
          syncSpeedToolbarUI();
          return;
        }
        $('speedFromInput').value = toLocalDateTimeInputValue(res.fromMs);
        $('speedToInput').value = toLocalDateTimeInputValue(res.toMs);
        void applyCustomSpeedWindow(res.fromMs, res.toMs, {
          pushHistory: false,
          closePopover: false,
          quickKey: key,
          toastMsg: res.notice,
        });
      });
    });

    const handleSectionRangeApply = () => {
      const v = validateCustomInputs($('speedFromInput').value, $('speedToInput').value);
      if (v.error) {
        state.speedRangeError = v.error;
        syncSpeedToolbarUI();
        return;
      }
      void applyCustomSpeedWindow(v.fromMs, v.toMs, {
        pushHistory: true,
        closePopover: true,
        quickKey: '',
      });
    };

    $('speedRangeApply').addEventListener('click', (e) => {
      e.stopPropagation();
      handleSectionRangeApply();
    });

    $('speedRangeReset').addEventListener('click', (e) => {
      e.stopPropagation();
      void resetSpeedRange();
    });

    [$('speedFromInput'), $('speedToInput')].forEach((inp) => {
      inp.addEventListener('input', () => {
        if (state.speedRangeError) {
          state.speedRangeError = '';
          syncSpeedToolbarUI();
        }
      });
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          handleSectionRangeApply();
        }
      });
    });

    const bindSection = (id, key) => {
      const el = $(id);
      el.addEventListener('click', (e) => {
        if (e.target && e.target.closest && e.target.closest('[data-stop-drawer="true"], button, a, input, select, textarea, .map-node')) return;
        if (window.getSelection && String(window.getSelection()).trim()) return;
        openDrawer(key);
      });
    };
    bindSection('secTraffic', 'traffic');
    bindSection('secSpeed', 'speed');
    bindSection('secSecurity', 'security');
    document.querySelectorAll('[data-open-drawer]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openDrawer(btn.dataset.openDrawer);
      });
    });

    $('drawerBackdrop').addEventListener('click', closeDrawer);
    $('drawerCloseBtn').addEventListener('click', closeDrawer);
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (state.drawerSection) {
        if (state.drawerPopoverOpen) {
          state.drawerPopoverOpen = false;
          renderDrawer();
        } else {
          closeDrawer();
        }
      } else if (state.speedPopoverOpen) {
        const wasInsidePopover = $('speedCustomPopover')?.contains(document.activeElement);
        state.speedPopoverOpen = false;
        syncSpeedToolbarUI();
        if (wasInsidePopover) {
          $('speedWindowPill')?.focus();
        }
      }
    });

    $('authForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const val = $('tokenInput').value.trim();
      if (!val) return;
      localStorage.setItem('cdn_dash_token', val);
      refreshAll();
    });

    let resizeTimer = null;
    let lastResizeWidth = window.innerWidth;
    window.addEventListener('resize', () => {
      hideAllTooltips();
      const w = window.innerWidth;
      if (w === lastResizeWidth) return;
      lastResizeWidth = w;
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        hideAllTooltips();
        if (state.probes) {
          renderSpeed();
          if (state.drawerSection === 'speed') {
            renderSpeedTrendChart({
              svgEl: $('drawerTrendSvg'),
              tipEl: $('drawerTrendTooltip'),
              emptyEl: $('drawerTrendEmpty'),
              legendEl: $('drawerTrendLegend'),
              subEl: $('drawerTrendSub'),
              badgeEl: $('drawerTrendBrushBadge'),
              emptyJumpTestId: 'drawer-speed-empty-jump',
              compact: true,
            });
            renderNodeHistorySparkline();
          }
        }
      }, 120);
    });

    initSpeedStateFromUrl();
    syncSpeedToolbarUI();

    if (REQUIRES_TOKEN && !getToken()) {
      $('authBar').classList.add('visible');
    } else {
      const initialDrawer = new URLSearchParams(location.search).get('drawer');
      refreshAll().then(() => {
        if (initialDrawer === 'traffic' || initialDrawer === 'speed' || initialDrawer === 'security') {
          openDrawer(initialDrawer);
        }
      });
    }
  </script>
</body>
</html>`;
}
