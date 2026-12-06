import { CHINA_TERRITORY_PATH, WORLD_LAND_PATH } from './world-map-data.js';

export function renderDashboardHtml(params: { domain: string; requiresToken: boolean }): string {
  const safeDomain = params.domain.replace(/[<>&"']/g, '');
  const requiresTokenLiteral = params.requiresToken ? 'true' : 'false';

  return `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <title>BubAI Edge CDN · ${safeDomain}</title>
  <style>
    :root,
    [data-theme="light"] {
      color-scheme: light;
      --bg: #fafafa;
      --surface: #ffffff;
      --surface-subtle: #f4f4f5;
      --hover: #f4f4f5;
      --border: #e4e4e7;
      --border-strong: #d4d4d8;
      --fg: #09090b;
      --fg-2: #52525b;
      --fg-3: #71717a;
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
      --fg-3: #71717a;
      --accent: #3b82f6;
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
    }

    * { box-sizing: border-box; }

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

    ::selection {
      background: var(--accent-soft);
      color: var(--fg);
    }

    :focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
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
      background: var(--surface);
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
      width: 24px;
      height: 24px;
      border-radius: 6px;
      background: var(--fg);
      color: var(--surface);
      display: grid;
      place-items: center;
      flex-shrink: 0;
    }

    .brand-title {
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

    /* Section (one elevation: 1px border, no nested cards) */
    .section {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 22px 24px;
      cursor: pointer;
      transition: border-color 150ms ease, background 150ms ease;
    }

    .section:hover {
      border-color: var(--border-strong);
    }

    .section-head {
      display: flex;
      align-items: baseline;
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
      color: var(--fg-2);
    }

    .section-cta {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      font-size: 12px;
      font-weight: 500;
      color: var(--fg-3);
      transition: color 150ms ease, transform 150ms ease;
    }

    .section:hover .section-cta {
      color: var(--fg);
    }

    .section:hover .section-cta svg {
      transform: translateX(2px);
    }

    .section-cta svg {
      transition: transform 150ms ease;
    }

    /* Section 1: Metrics strip + Trend chart */
    .metrics-strip {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      border-top: 1px solid var(--border);
      border-bottom: 1px solid var(--border);
      padding: 16px 0;
      margin-bottom: 18px;
    }

    .metric-col {
      padding: 0 18px;
      border-left: 1px solid var(--border);
      min-width: 0;
    }

    .metric-col:first-child {
      padding-left: 0;
      border-left: 0;
    }

    .metric-col:last-child {
      padding-right: 0;
    }

    .metric-label {
      font-size: 12px;
      color: var(--fg-2);
      margin-bottom: 6px;
    }

    .metric-value {
      font-size: 22px;
      font-weight: 600;
      letter-spacing: -0.025em;
      line-height: 1.2;
      color: var(--fg);
    }

    .metric-sub {
      margin-top: 4px;
      font-size: 12px;
      color: var(--fg-3);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .budget-track {
      margin-top: 8px;
      height: 4px;
      width: 100%;
      background: var(--surface-subtle);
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
      border-top: 1px solid var(--border);
      padding-top: 14px;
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
      pointer-events: none;
      user-select: none;
    }

    .map-tooltip {
      position: absolute;
      top: 0;
      left: 0;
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
      gap: 12px;
      font-size: 11px;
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
      width: min(600px, 100vw);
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
      display: flex;
      flex-direction: column;
      gap: 24px;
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

    th.r, td.r {
      text-align: right;
      padding-right: 0;
      padding-left: 8px;
    }

    tr:last-child td { border-bottom: 0; }

    tr.probe-row { cursor: pointer; transition: background 120ms ease; }
    tr.probe-row:hover { background: var(--hover); }
    tr.probe-row.selected { background: var(--accent-soft); }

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
      background: var(--err-dot);
      color: #ffffff;
    }

    @media (max-width: 760px) {
      .topbar-inner { padding: 0 16px; }
      .brand-domains, .brand-sep { display: none; }
      .main { padding: 20px 16px 48px; }
      .section { padding: 18px 16px; }
      .metrics-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px 0; }
      .metric-col:nth-child(3) { padding-left: 0; border-left: 0; }
      .region-row { grid-template-columns: 96px 1fr 64px; gap: 10px; }
      .region-route, .region-count { display: none; }
      .security-grid { grid-template-columns: 1fr; gap: 18px; }
      .security-right { border-left: 0; border-top: 1px solid var(--border); padding-left: 0; padding-top: 16px; }
    }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="topbar-inner">
      <div class="brand">
        <div class="brand-mark" aria-hidden="true">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
            <path d="M2.5 11.5L8 2.5L13.5 11.5H2.5Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>
            <circle cx="8" cy="9.2" r="1.2" fill="currentColor"/>
          </svg>
        </div>
        <span class="brand-title">BubAI Edge CDN</span>
        <span class="brand-sep">/</span>
        <span class="brand-domains mono" id="domainLabel">${safeDomain}</span>
      </div>
      <div class="topbar-controls">
        <div class="segmented" role="group" aria-label="时间范围">
          <button type="button" class="seg-btn" data-range="24h" aria-pressed="true">24h</button>
          <button type="button" class="seg-btn" data-range="7d" aria-pressed="false">7d</button>
          <button type="button" class="seg-btn" data-range="30d" aria-pressed="false">30d</button>
        </div>
        <button type="button" class="icon-btn" id="themeBtn" aria-label="切换浅色或深色主题" title="切换主题">
          <svg id="themeIcon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>
          </svg>
        </button>
      </div>
    </div>
  </header>

  <main class="main">
    <div class="auth-bar" id="authBar">
      <span style="font-size:13px;color:var(--fg-2)">此面板已启用访问口令，请输入后加载实时数据</span>
      <div style="display:flex;gap:8px;align-items:center">
        <input class="auth-input mono" id="tokenInput" type="password" placeholder="DASHBOARD_TOKEN" />
        <button type="button" class="btn btn-primary" id="tokenSaveBtn">解锁</button>
      </div>
    </div>

    <!-- Section 1: Traffic & Spend -->
    <section class="section" id="secTraffic" role="button" tabindex="0" aria-label="展开流量与成本详情">
      <div class="section-head">
        <div class="section-title-group">
          <h2 class="section-title">流量与成本</h2>
          <span class="section-meta" id="trafficMeta">加载中…</span>
        </div>
        <div class="section-right">
          <span class="section-summary mono" id="trafficSummary">—</span>
          <span class="section-cta">查看明细
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3.5L10.5 8L6 12.5"/></svg>
          </span>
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
        <svg class="chart-svg" id="trendSvg" viewBox="0 0 950 136" preserveAspectRatio="none" aria-label="境内外每小时流量趋势"></svg>
        <div class="chart-tooltip mono" id="chartTooltip"></div>
        <div class="chart-foot">
          <span class="mono" id="chartAxisLeft">—</span>
          <div class="chart-legend">
            <span class="legend-item"><i class="swatch" style="background:var(--accent)"></i>境内腾讯云</span>
            <span class="legend-item"><i class="swatch" style="background:var(--accent-2)"></i>境外 Cloudflare</span>
          </div>
          <span class="mono" id="chartAxisRight">—</span>
        </div>
      </div>
    </section>

    <!-- Section 2: Global Speed & Routing -->
    <section class="section" id="secSpeed" role="button" tabindex="0" aria-label="展开全球速度与分流详情">
      <div class="section-head">
        <div class="section-title-group">
          <h2 class="section-title">全球速度与分流</h2>
          <span class="section-meta" id="speedMeta">加载中…</span>
        </div>
        <div class="section-right">
          <span class="section-summary" id="speedSummary">—</span>
          <span class="section-cta">节点明细
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3.5L10.5 8L6 12.5"/></svg>
          </span>
        </div>
      </div>
      <div class="map-stage">
        <div class="map-canvas">
          <svg class="world-map-svg" id="speedMapSvg" viewBox="0 25 1000 430" aria-label="全球边缘节点与境内外分流地图"></svg>
          <div class="map-tooltip mono" id="mapTooltip"></div>
        </div>
        <div class="map-foot">
          <div class="map-region-pills" id="mapRegionPills"></div>
          <div class="map-legend">
            <span class="legend-item"><i class="swatch" style="background:var(--accent)"></i>境内腾讯云</span>
            <span class="legend-item"><i class="swatch" style="background:var(--accent-2)"></i>境外 Cloudflare</span>
            <span class="legend-item"><i class="dot ok"></i>&lt;80ms</span>
            <span class="legend-item"><i class="dot warn"></i>&lt;200ms</span>
            <span class="legend-item"><i class="dot err"></i>&ge;200ms</span>
          </div>
        </div>
      </div>
    </section>

    <!-- Section 3: Security & Protocol Health -->
    <section class="section" id="secSecurity" role="button" tabindex="0" aria-label="展开安全与协议健康详情">
      <div class="section-head">
        <div class="section-title-group">
          <h2 class="section-title">安全与协议健康</h2>
          <span class="section-meta" id="securityMeta">加载中…</span>
        </div>
        <div class="section-right">
          <span id="securityBadge"></span>
          <span class="section-cta">体检详情
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3.5L10.5 8L6 12.5"/></svg>
          </span>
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
  <aside class="drawer" id="drawer" role="dialog" aria-modal="true" aria-labelledby="drawerTitle">
    <div class="drawer-head">
      <h3 class="drawer-title" id="drawerTitle">详情</h3>
      <div class="drawer-actions">
        <div id="drawerPrimaryAction"></div>
        <button type="button" class="icon-btn" id="drawerCloseBtn" aria-label="关闭详情">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
            <path d="M18 6L6 18M6 6l12 12"/>
          </svg>
        </button>
      </div>
    </div>
    <div class="drawer-body" id="drawerBody"></div>
  </aside>

  <div class="toast" id="toast" role="status" aria-live="polite"></div>

  <script>
    const REQUIRES_TOKEN = ${requiresTokenLiteral};
    const DEFAULT_DOMAIN = ${JSON.stringify(safeDomain)};

    const state = {
      range: '24h',
      probeScope: 'all',
      selectedProbeKey: null,
      drawerSection: null,
      overview: null,
      probes: null,
      health: null,
      busyAction: false,
    };

    function probeKey(n) {
      return [n.region || '', n.city || '', n.isp || ''].join('|');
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

    function buildSingleNodeAiPrompt(n) {
      const target = n.targetHost || state.overview?.domain || '${safeDomain}';
      const expectedRoute = n.isChina ? '中国内地 → 腾讯云 CDN（回源 r2-cdn.microvoid.io）' : '海外 → Cloudflare for SaaS（r2-cdn.microvoid.io Worker 直连 R2）';
      const payload = {
        targetHost: target,
        region: n.region,
        city: n.city,
        isp: n.isp,
        isChina: n.isChina,
        provider: n.provider,
        statusCode: n.statusCode,
        grade: n.grade,
        routingLabel: n.routingLabel,
        resolvedIp: n.resolvedIp || null,
        serverHeader: n.serverHeader || null,
        cacheStatus: n.cacheStatus || null,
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
        '- 预期分流：' + expectedRoute,
        '- 节点位置：' + n.city + ' (' + n.region + ') · ' + n.isp,
        '- 实测结果：HTTP ' + BT + n.statusCode + BT + ' · TTFB ' + BT + n.ttfbMs + ' ms' + BT + ' · 总耗时 ' + BT + n.totalMs + ' ms' + BT + ' · 解析 IP ' + BT + (n.resolvedIp || '—') + BT,
        '- 命中与缓存：' + n.routingLabel + (n.serverHeader ? (' · Server: ' + BT + n.serverHeader + BT) : '') + (n.cacheStatus ? (' · Cache: ' + BT + n.cacheStatus + BT) : ''),
        '- 耗时拆解：DNS ' + BT + (n.dnsMs ?? '—') + 'ms' + BT + ' / TCP ' + BT + (n.tcpMs ?? '—') + 'ms' + BT + ' / TLS ' + BT + (n.tlsMs ?? '—') + 'ms' + BT + ' / TTFB ' + BT + n.ttfbMs + 'ms' + BT,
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
      const abnormal = allNodes.filter((n) => n.grade === 'down' || n.grade === 'poor' || n.statusCode < 200 || n.statusCode >= 400);
      const list = abnormal.length ? abnormal : allNodes.slice().sort((a, b) => (b.ttfbMs || 0) - (a.ttfbMs || 0)).slice(0, 8);
      const header = abnormal.length
        ? '以下是 ' + BT + target + BT + ' 最新全球拨测中的 ' + abnormal.length + ' 个异常/高延迟节点（共 ' + allNodes.length + ' 个节点）：'
        : '当前无明显异常节点，以下是 ' + BT + target + BT + ' 最新拨测中延迟最高的 ' + list.length + ' 个节点（共 ' + allNodes.length + ' 个节点）：';
      return [
        '请帮我分析以下 CDN 全球拨测结果并给出排查/优化建议：',
        '',
        header,
        '',
        FENCE + 'json',
        JSON.stringify({
          targetHost: target,
          regionAverages: state.probes?.regionAverages || [],
          nodes: list.map((n) => ({
            region: n.region,
            city: n.city,
            isp: n.isp,
            isChina: n.isChina,
            statusCode: n.statusCode,
            grade: n.grade,
            resolvedIp: n.resolvedIp || null,
            serverHeader: n.serverHeader || null,
            cacheStatus: n.cacheStatus || null,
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
      if (!res.ok) throw new Error(data.message || ('HTTP ' + res.status));
      return data;
    }

    /* Theme */
    function applyTheme(theme) {
      document.documentElement.setAttribute('data-theme', theme);
      localStorage.setItem('cdn_dash_theme', theme);
      $('themeIcon').innerHTML = theme === 'dark'
        ? '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>'
        : '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>';
    }

    applyTheme(localStorage.getItem('cdn_dash_theme') || 'light');
    $('themeBtn').addEventListener('click', () => {
      const cur = document.documentElement.getAttribute('data-theme');
      applyTheme(cur === 'dark' ? 'light' : 'dark');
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

      $('mHit').textContent = k.overseasHitRate + '%';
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
        if (!col) { tip.style.opacity = '0'; return; }
        const h = hourly[Number(col.dataset.idx)];
        if (!h) return;
        tip.innerHTML = esc(fmtTimeShort(h.hourTs)) + '<br/>境内 ' + fmtBytes(h.cnBytes) + ' · 境外 ' + fmtBytes(h.cfBytes) + (h.originPullBytes ? '<br/>回源 ' + fmtBytes(h.originPullBytes) : '');
        const rect = svg.getBoundingClientRect();
        const relX = e.clientX - rect.left;
        const left = Math.min(Math.max(8, relX - 70), rect.width - 170);
        tip.style.left = left + 'px';
        tip.style.top = '4px';
        tip.style.opacity = '1';
      };
      svg.onmouseleave = () => { tip.style.opacity = '0'; };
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

    function renderSpeed() {
      const pr = state.probes;
      const svg = $('speedMapSvg');
      const tip = $('mapTooltip');
      const pills = $('mapRegionPills');
      if (!pr || !svg) return;
      const nodes = pr.latestByNode || [];
      const lastAt = nodes.length ? Math.max(...nodes.map((n) => n.checkedAt || 0)) : null;
      $('speedMeta').textContent = lastAt ? ('更新于 ' + fmtRel(lastAt)) : '暂无拨测样本';

      const okCount = nodes.filter((n) => n.statusCode >= 200 && n.statusCode < 400).length;
      $('speedSummary').textContent = nodes.length
        ? (okCount + '/' + nodes.length + ' 节点正常')
        : '点击查看并立即拨测';

      // Build map pins: merge real probe samples with baseline topology pins
      const activePins = nodes.map((n, idx) => {
        const [lon, lat] = coordsForProbe(n);
        const [x, y] = projectLonLat(lon, lat);
        const ok = n.statusCode >= 200 && n.statusCode < 400;
        const ms = Number(n.ttfbMs || 0);
        const color = !ok ? 'var(--err-dot)' : ms <= 80 ? 'var(--ok-dot)' : ms <= 200 ? 'var(--warn-dot)' : 'var(--err-dot)';
        return {
          idx,
          probeKey: probeKey(n),
          x,
          y,
          label: n.city || n.region,
          region: n.region,
          isChina: Boolean(n.isChina),
          ms,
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

      const placedLabels = [];
      function canPlaceLabel(lx, ly, w) {
        const h = 13;
        for (const b of placedLabels) {
          if (lx < b.x + b.w + 4 && lx + w + 4 > b.x && ly - h < b.y && ly > b.y - h) return false;
        }
        placedLabels.push({ x: lx, y: ly, w });
        return true;
      }

      // Render active pins first for label priority, then ghost pins
      const orderedIndices = [
        ...allPins.map((p, i) => ({ p, i })).filter((x) => x.p.hasSample),
        ...allPins.map((p, i) => ({ p, i })).filter((x) => !x.p.hasSample),
      ];
      const showLabelSet = new Set();
      for (const { p, i } of orderedIndices) {
        const text = p.hasSample ? (p.label + ' ' + p.ms + 'ms') : p.label;
        const estW = Math.max(28, text.length * 6.5);
        const lx = p.x + 8;
        const ly = p.y + 3;
        if (lx + estW < 992 && canPlaceLabel(lx, ly, estW)) {
          showLabelSet.add(i);
        }
      }

      const pinsSvg = allPins.map((p, i) => {
        const showLbl = showLabelSet.has(i);
        if (!p.hasSample) {
          return '<g class="map-node" data-pin="' + i + '">' +
            '<circle cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="3.2" fill="' + p.color + '" opacity="0.45"/>' +
            (showLbl ? '<text class="map-node-label" x="' + (p.x + 8).toFixed(1) + '" y="' + (p.y + 3).toFixed(1) + '" opacity="0.55">' + esc(p.label) + '</text>' : '') +
          '</g>';
        }
        return '<g class="map-node" data-pin="' + i + '">' +
          '<circle class="map-node-pulse" cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="6" fill="' + p.color + '"/>' +
          '<circle cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="4.6" fill="' + p.color + '" stroke="var(--surface)" stroke-width="1.5"/>' +
          (showLbl ? '<text class="map-node-label" x="' + (p.x + 8).toFixed(1) + '" y="' + (p.y + 3).toFixed(1) + '">' + esc(p.label) + ' ' + p.ms + 'ms</text>' : '') +
        '</g>';
      }).join('');

      svg.innerHTML =
        gridLines +
        '<path class="map-land" d="' + WORLD_LAND_D + '"/>' +
        '<path class="map-china" d="' + CHINA_TERRITORY_D + '"/>' +
        arcs +
        pinsSvg;

      svg.onmousemove = (e) => {
        const g = e.target.closest('.map-node');
        if (!g) { tip.style.opacity = '0'; return; }
        const p = allPins[Number(g.dataset.pin)];
        if (!p) return;
        const route = p.isChina ? '境内 · 腾讯云 CDN' : '境外 · Cloudflare Edge';
        tip.innerHTML = p.hasSample
          ? '<strong>' + esc(p.label) + '</strong> (' + esc(p.region) + ')<br/>' + route + '<br/>TTFB ' + p.ms + ' ms · HTTP ' + (p.statusCode ?? '—') + (p.ip ? '<br/>IP ' + esc(p.ip) : '')
          : '<strong>' + esc(p.label) + '</strong> (' + esc(p.region) + ')<br/>' + route + '<br/>待拨测';
        const rect = svg.getBoundingClientRect();
        const relX = e.clientX - rect.left;
        const relY = e.clientY - rect.top;
        tip.style.left = Math.min(Math.max(8, relX + 12), Math.max(8, rect.width - 210)) + 'px';
        tip.style.top = Math.min(Math.max(8, relY - 12), Math.max(8, rect.height - 76)) + 'px';
        tip.style.opacity = '1';
      };
      svg.onmouseleave = () => { tip.style.opacity = '0'; };
      svg.onclick = (e) => {
        const g = e.target.closest('.map-node');
        if (!g) return;
        const p = allPins[Number(g.dataset.pin)];
        if (p && p.hasSample && p.probeKey) {
          e.stopPropagation();
          state.selectedProbeKey = p.probeKey;
          state.probeScope = 'all';
          openDrawer('speed');
        }
      };

      const groups = ['中国内地', '亚太', '欧美'];
      const avgMap = new Map((pr.regionAverages || []).map((g) => [g.group, g]));
      pills.innerHTML = groups.map((name) => {
        const st = avgMap.get(name);
        if (!st) {
          return '<span class="map-region-item"><span class="dot"></span>' + esc(name) + '<span class="map-region-ms mono" style="color:var(--fg-3)">—</span></span>';
        }
        const ms = st.avgTtfbMs;
        const dotCls = ms <= 80 ? 'ok' : ms <= 200 ? 'warn' : 'err';
        return '<span class="map-region-item"><span class="dot ' + dotCls + '"></span>' + esc(name) + '<span class="map-region-ms mono">' + ms + ' ms</span></span>';
      }).join('');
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
        $('securityBadge').innerHTML = '<span class="pill ' + (allOk ? 'ok' : 'err') + '"><i class="dot ' + (allOk ? 'ok' : 'err') + '"></i>' + passCount + '/' + checks.length + ' 通过</span>';
        $('checkSummaryList').innerHTML = checks.map((c) =>
          '<div class="check-item">' +
            '<div class="check-left"><span class="dot ' + (c.ok ? 'ok' : 'err') + '"></span><span class="check-label">' + esc(c.label.replace(/\\s*\\(\\d+\\)$/, '')) + '</span></div>' +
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
        '<span class="int-item"><span class="dot ' + (ok ? 'ok' : '') + '"></span>' + esc(label) + '</span>'
      ).join('');
    }

    /* Drawer */
    function openDrawer(section) {
      state.drawerSection = section;
      $('drawerBackdrop').classList.add('open');
      $('drawer').classList.add('open');
      document.body.style.overflow = 'hidden';
      renderDrawer();
    }

    function closeDrawer() {
      state.drawerSection = null;
      $('drawerBackdrop').classList.remove('open');
      $('drawer').classList.remove('open');
      document.body.style.overflow = '';
    }

    function renderDrawer() {
      const sec = state.drawerSection;
      if (!sec) return;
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
            '<div class="table-wrap"><table>' +
              '<tr><td>腾讯云 CDN（境内按量）</td><td class="r mono">' + usedGb.toFixed(3) + ' GB · ¥' + Number(k.estimatedMonthlyCostCny || 0).toFixed(2) + '</td></tr>' +
              '<tr><td>Cloudflare R2 + Edge（境外）</td><td class="r mono">' + fmtBytes(k.overseasFluxBytes) + ' · ¥0.00</td></tr>' +
              '<tr><td>月度警戒阈值</td><td class="r mono">' + (k.monthlyCnFluxLimitGb || 100) + ' GB</td></tr>' +
            '</table></div>' +
          '</div>' +
          '<div>' +
            '<h4 class="drawer-block-title">活跃小时明细<span class="drawer-block-sub">仅展示有流量时段</span></h4>' +
            (hourly.length
              ? '<div class="table-wrap"><table><thead><tr><th>时间</th><th class="r">境内</th><th class="r">境外</th><th class="r">回源</th></tr></thead><tbody>' +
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
        const allNodes = state.probes?.latestByNode || [];
        const abnormalCount = allNodes.filter((n) => n.grade === 'down' || n.grade === 'poor' || n.statusCode < 200 || n.statusCode >= 400).length;
        actionSlot.innerHTML =
          '<div style="display:flex;gap:8px;align-items:center">' +
            '<button type="button" class="btn" id="btnCopyAbnormalAi"' + (!allNodes.length ? ' disabled' : '') + '>导出异常给 AI</button>' +
            '<button type="button" class="btn btn-primary" id="btnProbeNow"' + (state.busyAction ? ' disabled' : '') + '>立即拨测</button>' +
          '</div>';

        const nodes = allNodes.filter((n) => {
          if (state.probeScope === 'cn') return n.isChina;
          if (state.probeScope === 'overseas') return !n.isChina;
          if (state.probeScope === 'abnormal') return n.grade === 'down' || n.grade === 'poor' || n.statusCode < 200 || n.statusCode >= 400;
          return true;
        });

        let selected = allNodes.find((n) => probeKey(n) === state.selectedProbeKey) || null;
        if (!selected && nodes.length) {
          selected = nodes.find((n) => n.grade === 'down' || n.grade === 'poor') || nodes[0];
        }

        let inspectorHtml = '';
        if (selected) {
          const sDot = selected.grade === 'good' ? 'ok' : selected.grade === 'fair' ? 'warn' : 'err';
          const wfMax = Math.max(1, selected.totalMs || selected.ttfbMs || 1);
          const wfItems = [
            ['DNS', selected.dnsMs, 'var(--accent-2)'],
            ['TCP', selected.tcpMs, '#6366f1'],
            ['TLS', selected.tlsMs, '#8b5cf6'],
            ['TTFB', selected.ttfbMs, selected.grade === 'good' ? 'var(--ok-dot)' : selected.grade === 'fair' ? 'var(--warn-dot)' : 'var(--err-dot)'],
            ['总耗时', selected.totalMs, 'var(--accent)'],
          ];
          inspectorHtml =
            '<div class="node-inspector">' +
              '<div class="inspector-head">' +
                '<div>' +
                  '<div class="inspector-title"><span class="dot ' + sDot + '"></span>' + esc(selected.city) + ' <span class="mono" style="font-size:12px;color:var(--fg-2)">(' + esc(selected.region) + ')</span></div>' +
                  '<div class="inspector-sub">' + esc(selected.isp) + ' · ' + esc(selected.routingLabel) + ' · 实测于 ' + fmtRel(selected.checkedAt) + '</div>' +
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
              '<div class="inspector-grid mono">' +
                '<div class="inspector-kv"><span class="inspector-k">HTTP 状态</span><span class="inspector-v">' + esc(selected.statusCode) + '</span></div>' +
                '<div class="inspector-kv"><span class="inspector-k">解析 IP</span><span class="inspector-v">' + esc(selected.resolvedIp || '—') + '</span></div>' +
                '<div class="inspector-kv"><span class="inspector-k">Server</span><span class="inspector-v">' + esc(selected.serverHeader || '—') + '</span></div>' +
                '<div class="inspector-kv"><span class="inspector-k">Cache</span><span class="inspector-v">' + esc(selected.cacheStatus || '—') + '</span></div>' +
                '<div class="inspector-kv"><span class="inspector-k">目标域名</span><span class="inspector-v">' + esc(selected.targetHost || state.overview?.domain || '${safeDomain}') + '</span></div>' +
                '<div class="inspector-kv"><span class="inspector-k">采集源</span><span class="inspector-v">' + esc(selected.provider) + '</span></div>' +
              '</div>' +
            '</div>';
        }

        body.innerHTML =
          inspectorHtml +
          '<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">' +
            '<div class="segmented" role="group" aria-label="节点范围">' +
              '<button type="button" class="seg-btn scope-btn" data-scope="all" aria-pressed="' + (state.probeScope === 'all') + '">全部 (' + allNodes.length + ')</button>' +
              '<button type="button" class="seg-btn scope-btn" data-scope="abnormal" aria-pressed="' + (state.probeScope === 'abnormal') + '">异常/慢 (' + abnormalCount + ')</button>' +
              '<button type="button" class="seg-btn scope-btn" data-scope="cn" aria-pressed="' + (state.probeScope === 'cn') + '">中国内地</button>' +
              '<button type="button" class="seg-btn scope-btn" data-scope="overseas" aria-pressed="' + (state.probeScope === 'overseas') + '">海外</button>' +
            '</div>' +
            '<span class="drawer-block-sub">点击任意行查看耗时瀑布与 AI 诊断</span>' +
          '</div>' +
          '<div class="table-wrap">' +
            (nodes.length
              ? '<table><thead><tr><th>节点 / 运营商</th><th>分流路由</th><th class="r">TTFB</th><th class="r">总耗时</th><th class="r">解析 IP</th></tr></thead><tbody>' +
                nodes.map((n) => {
                  const key = probeKey(n);
                  const isSel = selected && probeKey(selected) === key;
                  const dotCls = n.grade === 'good' ? 'ok' : n.grade === 'fair' ? 'warn' : 'err';
                  return '<tr class="probe-row' + (isSel ? ' selected' : '') + '" data-probe-key="' + esc(key) + '">' +
                    '<td><div style="display:flex;align-items:center;gap:7px"><span class="dot ' + dotCls + '"></span><span>' + esc(n.city) + '</span></div><span class="td-sub">' + esc(n.isp) + '</span></td>' +
                    '<td>' + esc(n.routingLabel) + '<span class="td-sub mono">' + esc(n.provider) + ' · ' + n.statusCode + '</span></td>' +
                    '<td class="r mono" style="font-weight:600">' + n.ttfbMs + ' ms</td>' +
                    '<td class="r mono">' + n.totalMs + ' ms<span class="td-sub">DNS ' + (n.dnsMs ?? '—') + ' · TLS ' + (n.tlsMs ?? '—') + '</span></td>' +
                    '<td class="r mono" style="color:var(--fg-2)">' + esc(n.resolvedIp || '—') + '</td>' +
                  '</tr>';
                }).join('') +
                '</tbody></table>'
              : '<div class="empty-state">当前筛选范围暂无节点样本。</div>') +
          '</div>';

        body.querySelectorAll('.scope-btn').forEach((btn) => {
          btn.onclick = () => { state.probeScope = btn.dataset.scope; renderDrawer(); };
        });

        body.querySelectorAll('tr.probe-row').forEach((tr) => {
          tr.onclick = () => {
            state.selectedProbeKey = tr.dataset.probeKey;
            renderDrawer();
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
                checks.map((c) => '<tr><td><div style="display:flex;align-items:center;gap:8px"><span class="dot ' + (c.ok ? 'ok' : 'err') + '"></span><span>' + esc(c.label) + '</span></div></td><td class="r mono">' + (c.statusCode ?? '—') + '<span class="td-sub">' + esc(c.detail) + '</span></td></tr>').join('') +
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
            '<h4 class="drawer-block-title">数据源与存储状态</h4>' +
            '<div class="table-wrap"><table><tbody>' +
              sources.map(([name, ok, text]) => '<tr><td><div style="display:flex;align-items:center;gap:8px"><span class="dot ' + (ok ? 'ok' : '') + '"></span><span>' + esc(name) + '</span></div></td><td class="r" style="color:' + (ok ? 'var(--ok)' : 'var(--fg-3)') + '">' + esc(text) + '</td></tr>').join('') +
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
    }

    async function refreshAll() {
      try {
        const probeRange = state.range === '24h' ? '24h' : '7d';
        const [health, overview, probes] = await Promise.all([
          fetch('/api/healthz').then((r) => r.json()).catch(() => null),
          api('/api/overview?range=' + encodeURIComponent(state.range)),
          api('/api/probes?range=' + encodeURIComponent(probeRange) + '&scope=all'),
        ]);
        state.health = health;
        state.overview = overview;
        state.probes = probes;
        $('authBar').classList.remove('visible');
        renderTraffic();
        renderSpeed();
        renderSecurity();
        if (state.drawerSection) renderDrawer();
      } catch (e) {
        if (e.message !== '需要访问口令') showToast('加载失败：' + e.message, true);
      }
    }

    /* Wire up interactions */
    document.querySelectorAll('.topbar [data-range]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.range = btn.dataset.range;
        document.querySelectorAll('.topbar [data-range]').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
        refreshAll();
      });
    });

    const bindSection = (id, key) => {
      const el = $(id);
      el.addEventListener('click', () => openDrawer(key));
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDrawer(key); }
      });
    };
    bindSection('secTraffic', 'traffic');
    bindSection('secSpeed', 'speed');
    bindSection('secSecurity', 'security');

    $('drawerBackdrop').addEventListener('click', closeDrawer);
    $('drawerCloseBtn').addEventListener('click', closeDrawer);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && state.drawerSection) closeDrawer(); });

    $('tokenSaveBtn').addEventListener('click', () => {
      const val = $('tokenInput').value.trim();
      if (!val) return;
      localStorage.setItem('cdn_dash_token', val);
      refreshAll();
    });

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
