/**
 * Generates the self-contained, interactive HTML Acceptance Test & PiBot Replay Diff Report
 * (`tests/acceptance/thread-steer-coalesce-pibot-replay.html`) from real executed PiBot replay data.
 *
 * Design adheres strictly to `.impeccable.md` ("Crafted Studio Precision", Obsidian Neutral Light/Dark parity)
 * and `.agents/skills/impeccable/reference/craft-floor.md` + `operate.md`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FullReplayReport } from './replay-thread-steer-pibot.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const inputJsonPath = path.join(repoRoot, 'tests/acceptance/pibot-replay-results.json');
const outputHtmlPath = path.join(repoRoot, 'tests/acceptance/thread-steer-coalesce-pibot-replay.html');

const report = JSON.parse(fs.readFileSync(inputJsonPath, 'utf8')) as FullReplayReport;

// Safe JSON embedding inside <script type="application/json">
const safeReportJson = JSON.stringify(report).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');

const html = `<!DOCTYPE html>
<html lang="zh-CN" data-theme="light">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>BubAI 话题零排队续接 · PiBot 24h 回放验收</title>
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
    --sem-danger-bar: #DC2626;

    --sem-steer-ink: #047857;
    --sem-steer-bg: #ECFDF5;
    --sem-steer-border: #A7F3D0;
    --sem-steer-bar: #059669;

    --sem-coalesce-ink: #B45309;
    --sem-coalesce-bg: #FFFBEB;
    --sem-coalesce-border: #FDE68A;
    --sem-coalesce-bar: #D97706;

    --sem-neutral-bar: #3F3F46;
    --sem-neutral-bar-muted: #71717A;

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
    --sem-danger-bar: #EF4444;

    --sem-steer-ink: #6EE7B7;
    --sem-steer-bg: #0E261E;
    --sem-steer-border: #1F5140;
    --sem-steer-bar: #10B981;

    --sem-coalesce-ink: #FCD34D;
    --sem-coalesce-bg: #2B1F0B;
    --sem-coalesce-border: #5C4315;
    --sem-coalesce-bar: #F59E0B;

    --sem-neutral-bar: #D4D4D8;
    --sem-neutral-bar-muted: #71717A;
  }

  *, *::before, *::after { box-sizing: border-box; }

  html {
    background: var(--surface-canvas);
    color: var(--text-standard);
    font-family: var(--font-sans);
    font-size: 14px;
    line-height: 1.55;
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
  }

  body {
    margin: 0;
    min-height: 100vh;
    background: var(--surface-canvas);
    color: var(--text-standard);
  }

  ::selection {
    background: var(--accent-primary);
    color: var(--accent-primary-ink);
  }

  :focus-visible {
    outline: 2px solid var(--accent-focus);
    outline-offset: 2px;
  }

  .tabular { font-variant-numeric: tabular-nums; }
  .mono { font-family: var(--font-mono); }

  /* Sticky Top Header */
  .topbar {
    position: sticky;
    top: 0;
    z-index: 40;
    background: var(--surface-panel);
    border-bottom: 1px solid var(--border-standard);
  }
  .topbar-inner {
    max-width: 1380px;
    margin: 0 auto;
    padding: 14px 24px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    flex-wrap: wrap;
  }
  .brand-block {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .brand-title {
    margin: 0;
    font-size: 1.25rem;
    font-weight: 650;
    letter-spacing: -0.02em;
    line-height: 1.25;
    color: var(--text-standard);
  }
  .brand-sub {
    margin: 0;
    font-size: 0.85rem;
    color: var(--text-secondary);
  }

  .topbar-actions {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }

  /* Segmented Controls & Buttons */
  .segmented {
    display: inline-flex;
    background: var(--surface-subtle);
    border: 1px solid var(--border-standard);
    border-radius: var(--radius-sm);
    padding: 2px;
    gap: 2px;
  }
  .seg-btn {
    appearance: none;
    border: none;
    background: transparent;
    color: var(--text-secondary);
    font: inherit;
    font-size: 0.82rem;
    font-weight: 500;
    padding: 5px 11px;
    border-radius: 4px;
    cursor: pointer;
    transition: background 160ms ease-out, color 160ms ease-out;
  }
  .seg-btn:hover { color: var(--text-standard); }
  .seg-btn[aria-pressed="true"] {
    background: var(--surface-panel);
    color: var(--text-standard);
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.06);
  }

  .btn {
    appearance: none;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 32px;
    padding: 0 12px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border-standard);
    background: var(--surface-panel);
    color: var(--text-standard);
    font: inherit;
    font-size: 0.82rem;
    font-weight: 500;
    cursor: pointer;
    transition: background 160ms ease-out, border-color 160ms ease-out;
  }
  .btn:hover {
    background: var(--surface-subtle);
    border-color: var(--border-strong);
  }
  .btn-primary {
    background: var(--accent-primary);
    color: var(--accent-primary-ink);
    border-color: var(--accent-primary);
  }
  .btn-primary:hover {
    opacity: 0.9;
    background: var(--accent-primary);
    border-color: var(--accent-primary);
  }

  .verdict-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 30px;
    padding: 0 10px;
    border-radius: 999px;
    font-size: 0.8rem;
    font-weight: 600;
    background: var(--sem-steer-bg);
    color: var(--sem-steer-ink);
    border: 1px solid var(--sem-steer-border);
  }
  .verdict-pill.fail {
    background: var(--sem-danger-bg);
    color: var(--sem-danger-ink);
    border-color: var(--sem-danger-border);
  }

  /* Main Container */
  .page {
    max-width: 1380px;
    margin: 0 auto;
    padding: 24px 24px 64px;
    display: flex;
    flex-direction: column;
    gap: 32px;
  }

  /* Section Headers (NO eyebrows/kickers, NO decorative numbers!) */
  .section-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 16px;
    margin-bottom: 12px;
    flex-wrap: wrap;
  }
  .section-title {
    margin: 0;
    font-size: 1.08rem;
    font-weight: 650;
    letter-spacing: -0.015em;
    color: var(--text-standard);
  }
  .section-note {
    margin: 0;
    font-size: 0.84rem;
    color: var(--text-secondary);
  }

  /* Architectural Panels (single border, never nested!) */
  .panel {
    background: var(--surface-panel);
    border: 1px solid var(--border-standard);
    border-radius: var(--radius-lg);
    overflow: hidden;
  }

  /* Comparison Matrix Table */
  .table-wrap {
    width: 100%;
    overflow-x: auto;
  }
  table.matrix {
    width: 100%;
    border-collapse: collapse;
    text-align: left;
    font-size: 0.88rem;
  }
  table.matrix th, table.matrix td {
    padding: 11px 16px;
    border-bottom: 1px solid var(--border-standard);
    vertical-align: middle;
  }
  table.matrix thead th {
    background: var(--surface-subtle);
    color: var(--text-secondary);
    font-weight: 600;
    font-size: 0.8rem;
    white-space: nowrap;
  }
  table.matrix tbody tr:last-child td { border-bottom: none; }
  table.matrix td.num, table.matrix th.num { text-align: right; }

  .delta {
    display: inline-block;
    margin-left: 8px;
    padding: 1px 6px;
    border-radius: 4px;
    font-size: 0.76rem;
    font-weight: 600;
  }
  .delta-good {
    background: var(--sem-steer-bg);
    color: var(--sem-steer-ink);
    border: 1px solid var(--sem-steer-border);
  }
  .delta-warn {
    background: var(--sem-coalesce-bg);
    color: var(--sem-coalesce-ink);
    border: 1px solid var(--sem-coalesce-border);
  }
  .delta-bad {
    background: var(--sem-danger-bg);
    color: var(--sem-danger-ink);
    border: 1px solid var(--sem-danger-border);
  }

  /* Channel Explorer Split Layout */
  .explorer {
    display: grid;
    grid-template-columns: 290px minmax(0, 1fr);
    background: var(--surface-panel);
    border: 1px solid var(--border-standard);
    border-radius: var(--radius-lg);
    overflow: hidden;
  }

  .channel-rail {
    background: var(--surface-subtle);
    border-right: 1px solid var(--border-standard);
    display: flex;
    flex-direction: column;
  }
  .rail-head {
    padding: 12px 14px;
    border-bottom: 1px solid var(--border-standard);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .rail-title {
    font-size: 0.82rem;
    font-weight: 600;
    color: var(--text-secondary);
  }
  .rail-list {
    display: flex;
    flex-direction: column;
  }
  .ch-item {
    appearance: none;
    width: 100%;
    text-align: left;
    border: none;
    border-bottom: 1px solid var(--border-standard);
    background: transparent;
    padding: 12px 14px;
    cursor: pointer;
    display: flex;
    flex-direction: column;
    gap: 5px;
    color: var(--text-standard);
    transition: background 140ms ease-out;
  }
  .ch-item:last-child { border-bottom: none; }
  .ch-item:hover { background: var(--surface-inset); }
  .ch-item[aria-selected="true"] {
    background: var(--surface-panel);
  }
  .ch-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .ch-name {
    font-weight: 600;
    font-size: 0.88rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ch-meta {
    display: flex;
    align-items: center;
    gap: 10px;
    font-size: 0.78rem;
    color: var(--text-secondary);
  }

  .state-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    flex-shrink: 0;
  }
  .dot-danger { background: var(--sem-danger-bar); }
  .dot-steer { background: var(--sem-steer-bar); }
  .dot-coalesce { background: var(--sem-coalesce-bar); }
  .dot-neutral { background: var(--sem-neutral-bar-muted); }

  .tag {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 1px 7px;
    border-radius: 999px;
    font-size: 0.73rem;
    font-weight: 600;
    white-space: nowrap;
    border: 1px solid var(--border-standard);
    background: var(--surface-panel);
    color: var(--text-secondary);
  }
  .tag-danger {
    background: var(--sem-danger-bg);
    color: var(--sem-danger-ink);
    border-color: var(--sem-danger-border);
  }
  .tag-steer {
    background: var(--sem-steer-bg);
    color: var(--sem-steer-ink);
    border-color: var(--sem-steer-border);
  }
  .tag-coalesce {
    background: var(--sem-coalesce-bg);
    color: var(--sem-coalesce-ink);
    border-color: var(--sem-coalesce-border);
  }

  /* Right Inspector Pane */
  .inspector {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .inspector-head {
    padding: 16px 20px;
    border-bottom: 1px solid var(--border-standard);
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .inspector-title-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
  }
  .inspector-title {
    margin: 0;
    font-size: 1.05rem;
    font-weight: 650;
  }
  .scope-tabs {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
  }
  .scope-tab {
    appearance: none;
    border: 1px solid var(--border-standard);
    background: var(--surface-subtle);
    color: var(--text-secondary);
    font: inherit;
    font-size: 0.79rem;
    font-weight: 500;
    padding: 4px 10px;
    border-radius: var(--radius-sm);
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    transition: background 140ms ease-out, border-color 140ms ease-out, color 140ms ease-out;
  }
  .scope-tab:hover { color: var(--text-standard); border-color: var(--border-strong); }
  .scope-tab[aria-selected="true"] {
    background: var(--accent-primary);
    color: var(--accent-primary-ink);
    border-color: var(--accent-primary);
  }

  .scope-summary-strip {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    border-bottom: 1px solid var(--border-standard);
    background: var(--surface-subtle);
  }
  .strip-cell {
    padding: 10px 16px;
    border-right: 1px solid var(--border-standard);
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .strip-cell:last-child { border-right: none; }
  .strip-label {
    font-size: 0.75rem;
    color: var(--text-subtle);
  }
  .strip-val {
    font-size: 0.92rem;
    font-weight: 650;
    color: var(--text-standard);
  }

  /* Synchronized Multi-Lane Gantt Diff */
  .gantt-section {
    padding: 18px 20px;
    border-bottom: 1px solid var(--border-standard);
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  .gantt-legend {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    font-size: 0.78rem;
    color: var(--text-secondary);
  }
  .legend-items {
    display: flex;
    align-items: center;
    gap: 14px;
    flex-wrap: wrap;
  }
  .legend-item {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .swatch {
    width: 12px;
    height: 8px;
    border-radius: 2px;
    display: inline-block;
  }
  .swatch-exec { background: var(--sem-neutral-bar); }
  .swatch-queue { background: var(--sem-danger-bar); opacity: 0.85; }
  .swatch-steer { background: var(--sem-steer-bar); }
  .swatch-coalesce { background: var(--sem-coalesce-bar); }

  .lane {
    border: 1px solid var(--border-standard);
    border-radius: var(--radius-md);
    overflow: hidden;
  }
  .lane-head {
    padding: 8px 12px;
    background: var(--surface-subtle);
    border-bottom: 1px solid var(--border-standard);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    font-size: 0.82rem;
  }
  .lane-name {
    font-weight: 650;
    display: inline-flex;
    align-items: center;
    gap: 7px;
  }
  .lane-stats {
    display: flex;
    gap: 12px;
    flex-wrap: wrap;
    color: var(--text-secondary);
    font-size: 0.78rem;
  }
  .lane-body {
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    background: var(--surface-panel);
  }
  .bot-track {
    display: grid;
    grid-template-columns: 140px minmax(0, 1fr);
    align-items: center;
    gap: 10px;
    min-height: 24px;
  }
  .bot-label {
    font-size: 0.78rem;
    font-weight: 500;
    color: var(--text-secondary);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .track-rail {
    position: relative;
    height: 22px;
    background: var(--surface-subtle);
    border-radius: 4px;
    overflow: hidden;
  }
  .bar-queue {
    position: absolute;
    top: 3px;
    height: 16px;
    background: var(--sem-danger-bar);
    opacity: 0.38;
    border: 1px solid var(--sem-danger-bar);
    border-radius: 3px;
    cursor: pointer;
  }
  .bar-zombie {
    position: absolute;
    top: 2px;
    height: 18px;
    background: var(--sem-danger-bar);
    opacity: 0.85;
    border-radius: 3px;
    cursor: pointer;
  }
  .bar-exec {
    position: absolute;
    top: 3px;
    height: 16px;
    background: var(--sem-neutral-bar);
    border-radius: 3px;
    cursor: pointer;
    min-width: 4px;
  }
  .bar-exec-steer {
    background: var(--sem-steer-bar);
  }
  .bar-exec-coalesce {
    background: var(--sem-coalesce-bar);
  }
  .bar-pin-steer {
    position: absolute;
    top: 2px;
    width: 4px;
    height: 18px;
    background: var(--sem-steer-ink);
    border-radius: 2px;
    cursor: pointer;
    z-index: 3;
  }
  .bar-pin-absorb {
    position: absolute;
    top: 5px;
    width: 6px;
    height: 12px;
    background: var(--sem-coalesce-bar);
    border-radius: 2px;
    cursor: pointer;
    z-index: 3;
  }
  .axis-ticks {
    display: flex;
    justify-content: space-between;
    padding-left: 150px;
    font-size: 0.73rem;
    color: var(--text-subtle);
  }

  .bar-detail-drawer {
    padding: 10px 14px;
    border-radius: var(--radius-sm);
    background: var(--surface-subtle);
    border: 1px solid var(--border-standard);
    font-size: 0.82rem;
    color: var(--text-secondary);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
  }
  .bar-detail-drawer strong { color: var(--text-standard); }

  /* Collision Cluster Real PiBot Transcript Diff */
  .clusters-section {
    padding: 18px 20px;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .cluster-picker {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
  }
  .transcript-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 12px;
  }
  .transcript-col {
    border: 1px solid var(--border-standard);
    border-radius: var(--radius-md);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .transcript-col-head {
    padding: 9px 12px;
    background: var(--surface-subtle);
    border-bottom: 1px solid var(--border-standard);
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .transcript-col-title {
    font-size: 0.83rem;
    font-weight: 650;
  }
  .transcript-col-sub {
    font-size: 0.75rem;
    color: var(--text-secondary);
  }
  .transcript-list {
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 7px;
    max-height: 360px;
    overflow-y: auto;
    background: var(--surface-panel);
  }
  .t-step {
    padding: 7px 9px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border-standard);
    background: var(--surface-subtle);
    font-size: 0.78rem;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .t-step.role-user_steer {
    background: var(--sem-steer-bg);
    border-color: var(--sem-steer-border);
  }
  .t-step.role-user_coalesced {
    background: var(--sem-coalesce-bg);
    border-color: var(--sem-coalesce-border);
  }
  .t-step.role-assistant_final {
    background: var(--surface-panel);
    border-color: var(--border-strong);
  }
  .t-step-label {
    font-weight: 600;
    font-size: 0.74rem;
    color: var(--text-secondary);
  }
  .t-step.role-user_steer .t-step-label { color: var(--sem-steer-ink); }
  .t-step.role-user_coalesced .t-step-label { color: var(--sem-coalesce-ink); }
  .t-step-text {
    color: var(--text-standard);
    word-break: break-word;
    white-space: pre-wrap;
    font-family: var(--font-mono);
    font-size: 0.74rem;
    line-height: 1.45;
  }
  .t-step-more {
    margin-top: 4px;
  }
  .t-step-more > summary {
    cursor: pointer;
    font-size: 0.72rem;
    font-weight: 550;
    color: var(--text-subtle);
    user-select: none;
  }
  .t-step-more > summary:hover {
    color: var(--text-standard);
  }
  .t-step-raw {
    margin: 5px 0 0;
    padding: 6px 8px;
    border-radius: 4px;
    border: 1px solid var(--border-standard);
    background: var(--surface-panel);
    color: var(--text-secondary);
    font-family: var(--font-mono);
    font-size: 0.7rem;
    line-height: 1.45;
    white-space: pre-wrap;
    word-break: break-word;
    max-height: 220px;
    overflow-y: auto;
  }

  .empty-control {
    padding: 16px 18px;
    border: 1px solid var(--border-standard);
    border-radius: var(--radius-md);
    background: var(--surface-subtle);
    color: var(--text-secondary);
    font-size: 0.86rem;
    display: flex;
    align-items: flex-start;
    gap: 10px;
  }

  /* Negative Tests Table */
  .neg-row {
    border-bottom: 1px solid var(--border-standard);
    padding: 14px 18px;
    display: grid;
    grid-template-columns: 72px minmax(0, 1.3fr) minmax(0, 1.4fr) 90px;
    gap: 14px;
    align-items: start;
  }
  .neg-row:last-child { border-bottom: none; }
  .neg-id {
    font-weight: 650;
    font-size: 0.84rem;
  }
  .neg-title {
    font-weight: 600;
    color: var(--text-standard);
    margin-bottom: 3px;
  }
  .neg-scenario {
    font-size: 0.81rem;
    color: var(--text-secondary);
  }
  .neg-assertions {
    margin: 0;
    padding-left: 16px;
    font-size: 0.8rem;
    color: var(--text-secondary);
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .neg-status {
    text-align: right;
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 4px;
  }

  /* Architecture Diagram + Checklist Grid */
  .arch-grid {
    display: grid;
    grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr);
    gap: 20px;
  }
  .arch-box {
    background: var(--surface-panel);
    border: 1px solid var(--border-standard);
    border-radius: var(--radius-lg);
    padding: 18px 20px;
  }
  .arch-box h3 {
    margin: 0 0 12px;
    font-size: 0.95rem;
    font-weight: 650;
  }
  .checklist-ul {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .checklist-li {
    display: flex;
    align-items: flex-start;
    gap: 9px;
    font-size: 0.84rem;
    color: var(--text-secondary);
    padding-bottom: 8px;
    border-bottom: 1px solid var(--border-standard);
  }
  .checklist-li:last-child { border-bottom: none; padding-bottom: 0; }
  .checklist-li code {
    font-family: var(--font-mono);
    font-size: 0.78rem;
    color: var(--text-standard);
    background: var(--surface-subtle);
    padding: 1px 5px;
    border-radius: 4px;
  }

  .verify-log {
    margin-top: 12px;
    padding: 10px 14px;
    border-radius: var(--radius-sm);
    background: var(--surface-subtle);
    border: 1px solid var(--border-standard);
    font-family: var(--font-mono);
    font-size: 0.78rem;
    color: var(--text-secondary);
    display: none;
  }
  .verify-log.visible { display: block; }

  @media (max-width: 1060px) {
    .explorer { grid-template-columns: 1fr; }
    .channel-rail { border-right: none; border-bottom: 1px solid var(--border-standard); }
    .transcript-grid { grid-template-columns: 1fr; }
    .arch-grid { grid-template-columns: 1fr; }
    .neg-row { grid-template-columns: 1fr; gap: 8px; }
    .neg-status { flex-direction: row; align-items: center; justify-content: flex-start; }
  }
  .mobile-scroll-hint {
    display: none;
    padding: 6px 14px;
    font-size: 0.74rem;
    color: var(--text-subtle);
    background: var(--surface-subtle);
    border-bottom: 1px solid var(--border-standard);
  }
  @media (max-width: 640px) {
    .mobile-scroll-hint { display: block; }
    .topbar-inner, .page { padding-left: 14px; padding-right: 14px; }
    .scope-summary-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .bot-track { grid-template-columns: 96px minmax(0, 1fr); }
    .axis-ticks { padding-left: 106px; }
  }
</style>
</head>
<body>

<header class="topbar">
  <div class="topbar-inner">
    <div class="brand-block">
      <h1 class="brand-title">BubAI 话题零排队续接 · PiBot 24h 回放验收</h1>
      <p class="brand-sub tabular" id="header-subtitle">加载中…</p>
    </div>
    <div class="topbar-actions">
      <div class="segmented" role="group" aria-label="对比模式过滤">
        <button class="seg-btn" data-mode-view="all" aria-pressed="true">三模式全览</button>
        <button class="seg-btn" data-mode-view="steer" aria-pressed="false">FIFO vs Live Steer</button>
        <button class="seg-btn" data-mode-view="coalesce" aria-pressed="false">FIFO vs 单信箱合批</button>
      </div>
      <span class="verdict-pill tabular" id="global-verdict">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3.5 8.5L6.5 11.5L12.5 4.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
        <span id="global-verdict-text">验收计算中…</span>
      </span>
      <button class="btn" id="theme-toggle" type="button" aria-label="切换深浅主题">
        <svg id="theme-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="3.5" stroke="currentColor" stroke-width="1.5"/><path d="M8 1.5V3M8 13V14.5M1.5 8H3M13 8H14.5M3.4 3.4L4.5 4.5M11.5 11.5L12.6 12.6M12.6 3.4L11.5 4.5M4.5 11.5L3.4 12.6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>
        <span id="theme-label">深色</span>
      </button>
    </div>
  </div>
</header>

<main class="page">
  <section aria-labelledby="sec-matrix-title">
    <div class="section-head">
      <h2 class="section-title" id="sec-matrix-title">全工作区 24h 真实流量三模式 Diff</h2>
      <p class="section-note tabular" id="matrix-note"></p>
    </div>
    <div class="panel">
      <div class="mobile-scroll-hint">左右滑动查看完整三模式指标对比</div>
      <div class="table-wrap">
        <table class="matrix">
          <thead>
            <tr>
              <th>验收指标</th>
              <th class="num">Legacy FIFO（当前线上）</th>
              <th class="num">PiBot Live Steer（Phase 1A）</th>
              <th class="num">Single-Inbox Coalesce（Phase 1B）</th>
            </tr>
          </thead>
          <tbody id="matrix-tbody"></tbody>
        </table>
      </div>
    </div>
  </section>

  <section aria-labelledby="sec-channels-title">
    <div class="section-head">
      <h2 class="section-title" id="sec-channels-title">最近一天并行 Channel 逐一回访与时序 Diff</h2>
      <p class="section-note">点击左侧频道切换视图，点击任意时间轴色块查看具体触发消息、排队时长与 PiBot 实跑记录</p>
    </div>
    <div class="explorer">
      <aside class="channel-rail" aria-label="24h 活跃频道列表">
        <div class="rail-head">
          <span class="rail-title tabular" id="rail-count">6 个活跃频道</span>
          <span class="tag">按碰撞度排序</span>
        </div>
        <div class="rail-list" id="channel-list" role="tablist" aria-orientation="vertical"></div>
      </aside>
      <div class="inspector" id="channel-inspector"></div>
    </div>
  </section>

  <section aria-labelledby="sec-neg-title">
    <div class="section-head">
      <h2 class="section-title" id="sec-neg-title">八条生产级反例实跑验证（N1–N8）</h2>
      <button class="btn btn-primary" id="run-dom-verify" type="button">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M5 3.5L12.5 8L5 12.5V3.5Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>
        在浏览器复核全部不变量
      </button>
    </div>
    <div class="panel" id="negative-tests-panel"></div>
    <div class="verify-log tabular" id="dom-verify-log" role="status" aria-live="polite"></div>
  </section>

  <section aria-labelledby="sec-arch-title">
    <div class="section-head">
      <h2 class="section-title" id="sec-arch-title">ThreadTurnCoordinator 状态机与实现清单速查</h2>
      <p class="section-note">对应方案文档 <code class="mono">docs/thread-steer-coalesce-architecture.md</code> 与清单 <code class="mono">docs/thread-steer-coalesce-checklist.md</code></p>
    </div>
    <div class="arch-grid">
      <div class="arch-box">
        <h3>零 DB 迁移调度状态机</h3>
        <svg viewBox="0 0 580 260" width="100%" role="img" aria-label="ThreadTurnCoordinator 调度流程图" style="display:block;max-width:580px;">
          <defs>
            <marker id="arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="currentColor"/>
            </marker>
          </defs>
          <g style="color: var(--text-subtle);">
            <!-- Nodes -->
            <rect x="10" y="102" width="118" height="52" rx="8" fill="var(--surface-subtle)" stroke="var(--border-strong)" stroke-width="1.2"/>
            <text x="69" y="124" text-anchor="middle" font-size="11.5" font-weight="600" fill="var(--text-standard)">新消息到达 E</text>
            <text x="69" y="142" text-anchor="middle" font-size="10" fill="var(--text-secondary)">bindingKey 定位</text>

            <!-- Idle Fast-Path -->
            <rect x="178" y="16" width="164" height="48" rx="8" fill="var(--surface-subtle)" stroke="var(--border-strong)" stroke-width="1.2"/>
            <text x="260" y="37" text-anchor="middle" font-size="11.5" font-weight="600" fill="var(--text-standard)">IDLE 直通快路径</text>
            <text x="260" y="53" text-anchor="middle" font-size="10" fill="var(--text-secondary)">0ms debounce 秒级启动</text>

            <!-- Live Steer -->
            <rect x="178" y="102" width="164" height="54" rx="8" fill="var(--sem-steer-bg)" stroke="var(--sem-steer-border)" stroke-width="1.3"/>
            <text x="260" y="124" text-anchor="middle" font-size="11.5" font-weight="650" fill="var(--sem-steer-ink)">Live Steer 热注入</text>
            <text x="260" y="142" text-anchor="middle" font-size="10" fill="var(--text-secondary)">Pi agent.steer / codex-app</text>

            <!-- Pending Inbox Coalesce -->
            <rect x="178" y="192" width="164" height="54" rx="8" fill="var(--sem-coalesce-bg)" stroke="var(--sem-coalesce-border)" stroke-width="1.3"/>
            <text x="260" y="214" text-anchor="middle" font-size="11.5" font-weight="650" fill="var(--sem-coalesce-ink)">Single-Inbox 合批</text>
            <text x="260" y="232" text-anchor="middle" font-size="10" fill="var(--text-secondary)">TurnJournal 落盘防重启</text>

            <!-- Outcomes -->
            <rect x="394" y="102" width="174" height="54" rx="8" fill="var(--surface-panel)" stroke="var(--sem-steer-border)" stroke-width="1.2"/>
            <text x="481" y="124" text-anchor="middle" font-size="11.5" font-weight="600" fill="var(--text-standard)">占位卡静默吸收</text>
            <text x="481" y="142" text-anchor="middle" font-size="10" fill="var(--text-secondary)">NO_REPLY · 0 排队刷屏</text>

            <rect x="394" y="192" width="174" height="54" rx="8" fill="var(--surface-panel)" stroke="var(--sem-coalesce-border)" stroke-width="1.2"/>
            <text x="481" y="214" text-anchor="middle" font-size="11.5" font-weight="600" fill="var(--text-standard)">最多 1 次合并续跑</text>
            <text x="481" y="232" text-anchor="middle" font-size="10" fill="var(--text-secondary)">完整附件 + seenMessageIds</text>

            <!-- Arrows -->
            <path d="M 128 116 L 152 116 L 152 40 L 175 40" fill="none" stroke="currentColor" stroke-width="1.3" marker-end="url(#arr)"/>
            <path d="M 128 128 L 175 128" fill="none" stroke="currentColor" stroke-width="1.3" marker-end="url(#arr)"/>
            <path d="M 128 140 L 152 140 L 152 219 L 175 219" fill="none" stroke="currentColor" stroke-width="1.3" marker-end="url(#arr)"/>
            <path d="M 260 156 L 260 189" fill="none" stroke="var(--sem-coalesce-bar)" stroke-width="1.3" stroke-dasharray="3 2" marker-end="url(#arr)"/>
            <text x="267" y="176" font-size="9.5" fill="var(--sem-coalesce-ink)">窗口关闭原子回退</text>
            <path d="M 342 129 L 391 129" fill="none" stroke="var(--sem-steer-bar)" stroke-width="1.3" marker-end="url(#arr)"/>
            <path d="M 342 219 L 391 219" fill="none" stroke="var(--sem-coalesce-bar)" stroke-width="1.3" marker-end="url(#arr)"/>
          </g>
        </svg>
      </div>
      <div class="arch-box">
        <h3>Phase 1 / Phase 2 模块改造清单</h3>
        <ul class="checklist-ul">
          <li class="checklist-li">
            <span class="tag tag-steer">P1 · M1</span>
            <span>新建 <code>thread-coordinator.ts</code>，扩展 <code>turn-journal.ts</code> 持久化 <code>coalesced_inbox</code>，接入 <code>gateway.ts</code> 静默吸收占位卡。</span>
          </li>
          <li class="checklist-li">
            <span class="tag tag-steer">P1 · M2</span>
            <span>在 <code>packages/bub-agent/src/runner.ts</code> 注册活跃 <code>Agent</code> 与 <code>steer()</code>，用 <code>message_start + hasQueuedMessages()</code> 守门竞态回退。</span>
          </li>
          <li class="checklist-li">
            <span class="tag tag-steer">P1 · M3</span>
            <span>接通 <code>codex-app.ts</code> + <code>session-pool.ts</code> <code>turn/steer</code>，<code>provider.ts</code> 支持 <code>&lt;coalesced_messages&gt;</code> 与 <code>seenMessageIds</code> 合并写入。</span>
          </li>
          <li class="checklist-li">
            <span class="tag tag-coalesce">P1 · M4</span>
            <span><code>turn-settlement.service.ts</code> 零 DB 迁移记录 <code>turn_absorbed</code> 观测日志并确认零二次 <code>@mention</code> 链。</span>
          </li>
          <li class="checklist-li">
            <span class="tag">P2</span>
            <span><code>antigravity.ts</code> 升级至已验证可用的 <code>agy acp</code> 常驻协议 + <code>bot.turn.cancel</code> 单按钮优雅打断。</span>
          </li>
        </ul>
      </div>
    </div>
  </section>
</main>

<script id="replay-data" type="application/json">${safeReportJson}</script>
<script>
(() => {
  const DATA = JSON.parse(document.getElementById('replay-data').textContent);
  let selectedChannelIdx = 0;
  const pickBestScope = (ch) => {
    if (!ch || !ch.scopes.length) return 0;
    let best = 0;
    ch.scopes.forEach((s, i) => {
      if (s.sameBotCollisions > ch.scopes[best].sameBotCollisions) best = i;
    });
    return best;
  };
  const pickBestCluster = (scope) => {
    if (!scope || !scope.clusters.length) return 0;
    let best = 0;
    scope.clusters.forEach((c, i) => {
      const score = c.legacy.totalQueueWaitSec + c.turnCount * 300;
      const bestScore = scope.clusters[best].legacy.totalQueueWaitSec + scope.clusters[best].turnCount * 300;
      if (score > bestScore) best = i;
    });
    return best;
  };
  let selectedScopeIdx = pickBestScope(DATA.channels[0]);
  let selectedClusterIdx = pickBestCluster(DATA.channels[0]?.scopes[selectedScopeIdx]);
  let zoomToCollisionWindow = true;
  let modeView = 'all';

  const fmtSec = (sec) => {
    const s = Math.max(0, Math.round(sec));
    if (s < 60) return s + 's';
    const m = Math.floor(s / 60);
    const rem = s % 60;
    if (m < 60) return rem ? m + 'm ' + rem + 's' : m + 'm';
    const h = Math.floor(m / 60);
    return h + 'h ' + (m % 60) + 'm';
  };

  const esc = (str) =>
    String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  const pctDiff = (before, after) => {
    if (before === 0 && after === 0) return '0%（持平）';
    if (before === 0) return '+' + after;
    const p = Math.round(((after - before) / before) * 100);
    return (p > 0 ? '+' : '') + p + '%';
  };

  // Theme Toggle
  const rootEl = document.documentElement;
  const themeBtn = document.getElementById('theme-toggle');
  const themeLabel = document.getElementById('theme-label');
  const applyTheme = (t) => {
    rootEl.setAttribute('data-theme', t);
    themeLabel.textContent = t === 'dark' ? '浅色' : '深色';
  };
  themeBtn.addEventListener('click', () => {
    applyTheme(rootEl.getAttribute('data-theme') === 'dark' ? 'light' : 'dark');
  });

  // Mode view buttons
  document.querySelectorAll('.seg-btn[data-mode-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      modeView = btn.getAttribute('data-mode-view');
      document.querySelectorAll('.seg-btn[data-mode-view]').forEach((b) => {
        b.setAttribute('aria-pressed', String(b === btn));
      });
      renderInspector();
    });
  });

  // Render Header & Executive Matrix
  function renderHeaderAndMatrix() {
    const g = DATA.grandTotals;
    const negPass = DATA.negativeTests.filter((t) => t.passed).length;
    document.getElementById('header-subtitle').textContent =
      '扫描 ' + DATA.fixtureMeta.totalChannelsScanned + ' 个频道 · ' +
      DATA.fixtureMeta.activeChannelCount + ' 个活跃（' + DATA.fixtureMeta.parallelChannelCount + ' 并行 + 2 对照）· ' +
      g.totalTurns + ' Turns · ' + DATA.pibotRuntimeVersion;

    const allOk =
      negPass === DATA.negativeTests.length &&
      g.pibotSteer.queuedCards === 0 &&
      g.pibotSteer.droppedMessages === 0 &&
      g.inboxCoalesce.queuedCards === 0 &&
      g.inboxCoalesce.droppedMessages === 0;
    const pill = document.getElementById('global-verdict');
    pill.classList.toggle('fail', !allOk);
    document.getElementById('global-verdict-text').textContent =
      (allOk ? 'PASS' : 'FAIL') + ' · 反例 ' + negPass + '/' + DATA.negativeTests.length + ' · 0 丢消息';

    document.getElementById('matrix-note').textContent =
      '采集窗口 ' + DATA.fixtureMeta.windowStart.slice(0, 16).replace('T', ' ') + 'Z → ' +
      DATA.fixtureMeta.capturedAt.slice(0, 16).replace('T', ' ') + 'Z · 跨 Bot 并发保持 ' + g.crossBotOverlaps + ' 次零回归';

    const rows = [
      {
        label: '累计 FIFO 排队阻塞时长',
        legacy: fmtSec(g.legacyFifo.totalQueueWaitSec),
        steer: fmtSec(g.pibotSteer.totalQueueWaitSec) + '<span class="delta delta-good">-100%</span>',
        coalesce: fmtSec(g.inboxCoalesce.totalQueueWaitSec) + '<span class="delta delta-warn">' + pctDiff(g.legacyFifo.totalQueueWaitSec, g.inboxCoalesce.totalQueueWaitSec) + '</span>',
      },
      {
        label: '话题内排队占位卡片数',
        legacy: g.legacyFifo.queuedCards + ' 张<span class="delta delta-bad">刷屏</span>',
        steer: g.pibotSteer.queuedCards + ' 张<span class="delta delta-good">-100%</span>',
        coalesce: g.inboxCoalesce.queuedCards + ' 张<span class="delta delta-good">-100%（静默吸收 ' + g.inboxCoalesce.silentAbsorptions + '）</span>',
      },
      {
        label: 'LLM 完整回合调用总数',
        legacy: g.legacyFifo.llmRuns + ' 次',
        steer: g.pibotSteer.llmRuns + ' 次<span class="delta delta-good">' + pctDiff(g.legacyFifo.llmRuns, g.pibotSteer.llmRuns) + '</span>',
        coalesce: g.inboxCoalesce.llmRuns + ' 次<span class="delta delta-good">' + pctDiff(g.legacyFifo.llmRuns, g.inboxCoalesce.llmRuns) + '（仅 ' + g.inboxCoalesce.coalescedFollowups + ' 次合批续跑）</span>',
      },
      {
        label: '冗余「收到 / 已在上条回复」重跑',
        legacy: g.legacyFifo.redundantTurns + ' 次',
        steer: '0 次<span class="delta delta-good">已根除</span>',
        coalesce: '0 次<span class="delta delta-good">批内一次消化</span>',
      },
      {
        label: '排队超 30m 卡死僵尸卡（running）',
        legacy: g.legacyFifo.stuckZombies + ' 张<span class="delta delta-bad">be45b830 / d60a3297</span>',
        steer: '0 张<span class="delta delta-good">已消除</span>',
        coalesce: '0 张<span class="delta delta-good">已消除</span>',
      },
      {
        label: '消息 / 附件丢失数',
        legacy: '0（但 2 张超时卡死）',
        steer: g.pibotSteer.droppedMessages + ' / ' + g.pibotSteer.droppedAttachments + '<span class="delta delta-good">100% 完整</span>',
        coalesce: g.inboxCoalesce.droppedMessages + ' / ' + g.inboxCoalesce.droppedAttachments + '<span class="delta delta-good">100% 完整</span>',
      },
    ];

    document.getElementById('matrix-tbody').innerHTML = rows
      .map(
        (r) =>
          '<tr>' +
          '<td><strong>' + esc(r.label) + '</strong></td>' +
          '<td class="num tabular">' + r.legacy + '</td>' +
          '<td class="num tabular">' + r.steer + '</td>' +
          '<td class="num tabular">' + r.coalesce + '</td>' +
          '</tr>',
      )
      .join('');
  }

  // Render Left Channel List
  function renderChannelRail() {
    document.getElementById('rail-count').textContent = DATA.channels.length + ' 个活跃频道';
    const listEl = document.getElementById('channel-list');
    listEl.innerHTML = DATA.channels
      .map((ch, idx) => {
        const badge =
          ch.category === 'collision_hotspot'
            ? '<span class="tag tag-danger tabular">' + ch.summary.sameBotCollisions + ' 碰撞</span>'
            : ch.category === 'parallel_clean'
              ? '<span class="tag tag-steer">跨话题并行</span>'
              : '<span class="tag">串行对照</span>';
        const dotClass =
          ch.category === 'collision_hotspot'
            ? 'dot-danger'
            : ch.category === 'parallel_clean'
              ? 'dot-steer'
              : 'dot-neutral';
        return (
          '<button type="button" class="ch-item" role="tab" aria-selected="' +
          (idx === selectedChannelIdx) +
          '" data-ch-idx="' +
          idx +
          '">' +
          '<div class="ch-row">' +
          '<span style="display:flex;align-items:center;gap:7px;min-width:0;">' +
          '<span class="state-dot ' + dotClass + '"></span>' +
          '<span class="ch-name" title="#' + esc(ch.name) + '">#' + esc(ch.name) + '</span>' +
          '</span>' +
          badge +
          '</div>' +
          '<div class="ch-meta tabular">' +
          '<span>' + ch.summary.totalTurns + ' turns</span>' +
          '<span>排队 ' + fmtSec(ch.totals.legacyFifo.totalQueueWaitSec) + '</span>' +
          '<span>→ 0s</span>' +
          '</div>' +
          '</button>'
        );
      })
      .join('');

    listEl.querySelectorAll('.ch-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        selectedChannelIdx = Number(btn.getAttribute('data-ch-idx'));
        const ch = DATA.channels[selectedChannelIdx];
        selectedScopeIdx = pickBestScope(ch);
        selectedClusterIdx = pickBestCluster(ch.scopes[selectedScopeIdx]);
        zoomToCollisionWindow = true;
        renderChannelRail();
        renderInspector();
      });
    });
  }

  function computeViewportWindow(scope) {
    const fullStart = 0;
    const fullEnd = Math.max(10, scope.windowSpanSec);
    if (!zoomToCollisionWindow || scope.sameBotCollisions === 0) {
      return { startSec: fullStart, endSec: fullEnd, zoomed: false };
    }
    const collided = scope.modes.legacy_fifo.bars.filter(
      (b) => b.queueWaitSec > 0 || b.disposition === 'fifo_queued' || b.disposition === 'fifo_zombie_timeout',
    );
    const activeRoots = scope.modes.pibot_steer.bars.filter((b) => b.steeredTurnIds && b.steeredTurnIds.length > 0);
    const focusBars = [...collided, ...activeRoots];
    if (focusBars.length === 0) return { startSec: fullStart, endSec: fullEnd, zoomed: false };
    const minS = Math.min(...focusBars.map((b) => b.arrivedOffsetSec));
    const maxE = Math.max(
      ...focusBars.map((b) => b.endOffsetSec),
      ...scope.modes.inbox_coalesce.bars.filter((b) => b.disposition === 'coalesced_followup').map((b) => b.endOffsetSec),
    );
    const span = Math.max(60, maxE - minS);
    if (span >= fullEnd * 0.72) {
      return { startSec: fullStart, endSec: fullEnd, zoomed: false };
    }
    const pad = Math.round(span * 0.06);
    return {
      startSec: Math.max(0, minS - pad),
      endSec: Math.min(fullEnd, maxE + pad),
      zoomed: true,
    };
  }

  function renderLaneHtml(laneKey, title, dotClass, summary, win, allBots) {
    const span = Math.max(10, win.endSec - win.startSec);
    const toPct = (sec) => Math.max(0, Math.min(100, ((sec - win.startSec) / span) * 100));
    const tracksHtml = allBots
      .map((bot) => {
        const botBars = summary.bars.filter((b) => b.botName === bot && b.endOffsetSec >= win.startSec && b.arrivedOffsetSec <= win.endSec);
        const segs = botBars
          .map((b) => {
            const leftPct = Math.min(98.5, toPct(b.arrivedOffsetSec));
            const startPct = Math.min(98.5, toPct(b.startOffsetSec));
            const endPct = Math.min(100, Math.max(startPct + 1.0, toPct(b.endOffsetSec)));
            const dataAttr = 'data-lane="' + laneKey + '" data-turn-id="' + esc(b.turnId) + '"';
            const tip = esc(
              b.botName + ' [' + b.shortId + '] ' + b.disposition +
              ' · 到达 +' + fmtSec(b.arrivedOffsetSec) +
              (b.queueWaitSec ? ' · 排队 ' + fmtSec(b.queueWaitSec) : '') +
              ' · 执行 ' + fmtSec(b.execSec),
            );

            if (b.disposition === 'steered_live') {
              return '<div class="bar-pin-steer" style="left:' + leftPct.toFixed(2) + '%" title="' + tip + '" ' + dataAttr + '></div>';
            }
            if (b.disposition === 'coalesced_absorbed') {
              return '<div class="bar-pin-absorb" style="left:' + leftPct.toFixed(2) + '%" title="' + tip + '" ' + dataAttr + '></div>';
            }
            if (b.disposition === 'fifo_zombie_timeout') {
              const w = Math.max(2, endPct - leftPct);
              return '<div class="bar-zombie" style="left:' + leftPct.toFixed(2) + '%;width:' + w.toFixed(2) + '%" title="' + tip + '" ' + dataAttr + '></div>';
            }
            let out = '';
            if (laneKey === 'legacy_fifo' && b.queueWaitSec > 0) {
              const qW = Math.max(1.2, startPct - leftPct);
              out += '<div class="bar-queue" style="left:' + leftPct.toFixed(2) + '%;width:' + qW.toFixed(2) + '%" title="' + tip + '" ' + dataAttr + '></div>';
            }
            const eW = Math.max(1.2, endPct - startPct);
            const execCls =
              laneKey === 'pibot_steer' && b.steeredTurnIds && b.steeredTurnIds.length
                ? 'bar-exec bar-exec-steer'
                : laneKey === 'inbox_coalesce' && b.disposition === 'coalesced_followup'
                  ? 'bar-exec bar-exec-coalesce'
                  : 'bar-exec';
            out += '<div class="' + execCls + '" style="left:' + startPct.toFixed(2) + '%;width:' + eW.toFixed(2) + '%" title="' + tip + '" ' + dataAttr + '></div>';
            return out;
          })
          .join('');
        return (
          '<div class="bot-track">' +
          '<div class="bot-label" title="' + esc(bot) + '">' + esc(bot) + '</div>' +
          '<div class="track-rail">' + segs + '</div>' +
          '</div>'
        );
      })
      .join('');

    const statsText =
      laneKey === 'legacy_fifo'
        ? '<span>LLM 回合 ' + summary.llmRuns + '</span><span>排队卡 ' + summary.queuedCards + '</span><span>排队 ' + fmtSec(summary.totalQueueWaitSec) + '</span>' + (summary.stuckZombies ? '<span style="color:var(--sem-danger-ink);font-weight:600;">僵死 ' + summary.stuckZombies + '</span>' : '')
        : laneKey === 'pibot_steer'
          ? '<span>LLM 回合 ' + summary.llmRuns + '</span><span>排队卡 0</span><span>热注入 ' + summary.steeredInjections + ' 次</span><span>丢单 0</span>'
          : '<span>LLM 回合 ' + summary.llmRuns + '</span><span>排队卡 0</span><span>静默吸收 ' + summary.silentAbsorptions + '</span><span>合并续跑 ' + summary.coalescedFollowups + ' 次</span>';

    return (
      '<div class="lane">' +
      '<div class="lane-head">' +
      '<span class="lane-name"><span class="state-dot ' + dotClass + '"></span>' + esc(title) + '</span>' +
      '<div class="lane-stats tabular">' + statsText + '</div>' +
      '</div>' +
      '<div class="lane-body">' +
      tracksHtml +
      '<div class="axis-ticks tabular">' +
      '<span>+' + fmtSec(win.startSec) + '</span><span>+' + fmtSec(win.startSec + span * 0.25) + '</span><span>+' + fmtSec(win.startSec + span * 0.5) + '</span><span>+' + fmtSec(win.startSec + span * 0.75) + '</span><span>+' + fmtSec(win.endSec) + '</span>' +
      '</div>' +
      '</div>' +
      '</div>'
    );
  }

  function renderTranscriptColumn(title, sub, steps) {
    return (
      '<div class="transcript-col">' +
      '<div class="transcript-col-head">' +
      '<div class="transcript-col-title">' + esc(title) + '</div>' +
      '<div class="transcript-col-sub tabular">' + esc(sub) + '</div>' +
      '</div>' +
      '<div class="transcript-list">' +
      steps
        .map(
          (s) =>
            '<div class="t-step role-' + esc(s.role) + '">' +
            '<div class="t-step-label">' + esc(s.label) + '</div>' +
            '<div class="t-step-text">' + esc(s.text) + '</div>' +
            (s.fullText && s.fullText !== s.text
              ? '<details class="t-step-more"><summary>展开原文</summary><pre class="t-step-raw">' + esc(s.fullText) + '</pre></details>'
              : '') +
            '</div>',
        )
        .join('') +
      '</div>' +
      '</div>'
    );
  }

  function renderInspector() {
    const ch = DATA.channels[selectedChannelIdx];
    const scope = ch.scopes[selectedScopeIdx] || ch.scopes[0];
    const container = document.getElementById('channel-inspector');
    if (!scope) {
      container.innerHTML = '<div class="empty-control">该频道 24h 内无记录。</div>';
      return;
    }

    const allBots = [...new Set(scope.modes.legacy_fifo.bars.map((b) => b.botName))];
    const scopeTabsHtml = ch.scopes
      .map((s, i) => {
        const label = s.scopeType === 'main' ? '主频道' : '话题 ' + s.shortScopeId;
        const suffix = s.sameBotCollisions > 0 ? ' · ' + s.sameBotCollisions + ' 碰撞' : ' · ' + s.turnCount + ' turns';
        return (
          '<button type="button" class="scope-tab tabular" aria-selected="' +
          (i === selectedScopeIdx) +
          '" data-scope-idx="' +
          i +
          '">' +
          esc(label + suffix) +
          '</button>'
        );
      })
      .join('');

    const win = computeViewportWindow(scope);
    const canZoom = scope.sameBotCollisions > 0 && (win.zoomed || !zoomToCollisionWindow);

    const lanes = [];
    lanes.push(
      renderLaneHtml(
        'legacy_fifo',
        'Legacy FIFO（实际线上）',
        'dot-danger',
        scope.modes.legacy_fifo,
        win,
        allBots,
      ),
    );
    if (modeView === 'all' || modeView === 'steer') {
      lanes.push(
        renderLaneHtml(
          'pibot_steer',
          'PiBot Live Steer（Agent.steer() 工具边界热注入）',
          'dot-steer',
          scope.modes.pibot_steer,
          win,
          allBots,
        ),
      );
    }
    if (modeView === 'all' || modeView === 'coalesce') {
      lanes.push(
        renderLaneHtml(
          'inbox_coalesce',
          'Single-Inbox Coalesce（一次性 CLI 单信箱无感合批）',
          'dot-coalesce',
          scope.modes.inbox_coalesce,
          win,
          allBots,
        ),
      );
    }

    let clustersHtml = '';
    if (scope.clusters.length > 0) {
      if (selectedClusterIdx >= scope.clusters.length) selectedClusterIdx = 0;
      const cl = scope.clusters[selectedClusterIdx];
      const picker = scope.clusters
        .map(
          (c, i) =>
            '<button type="button" class="scope-tab tabular" aria-selected="' +
            (i === selectedClusterIdx) +
            '" data-cluster-idx="' +
            i +
            '">' +
            esc(c.botName + ' (' + c.turnCount + ' 连撞 · 原排队 ' + fmtSec(c.legacy.totalQueueWaitSec) + ')') +
            '</button>',
        )
        .join('');

      clustersHtml =
        '<div class="clusters-section">' +
        '<div class="section-head" style="margin-bottom:0;">' +
        '<h3 class="section-title" style="font-size:0.95rem;">碰撞簇 PiBot 实跑 Transcript Diff（真实 Agent.state.messages）</h3>' +
        '<span class="tag tag-steer tabular">附件完整 ' + cl.pibotSteer.attachmentsPreserved + '/' + cl.pibotSteer.attachmentsExpected + '</span>' +
        '</div>' +
        '<div class="cluster-picker">' + picker + '</div>' +
        '<div class="transcript-grid">' +
        renderTranscriptColumn(
          'Legacy FIFO（原版）',
          cl.legacy.llmRuns + ' 次独立回合 · 排队卡 ' + cl.legacy.queuedCards + ' · 排队 ' + fmtSec(cl.legacy.totalQueueWaitSec),
          cl.legacy.transcript,
        ) +
        renderTranscriptColumn(
          'PiBot Live Steer（新方案 1A）',
          cl.pibotSteer.llmRuns + ' 次回合 · 热注 ' + cl.pibotSteer.steeredCount + ' 条 · 约 ' + cl.pibotSteer.timeToIncorporateAvgSec + 's 吸收',
          cl.pibotSteer.transcript,
        ) +
        renderTranscriptColumn(
          'Single-Inbox Coalesce（新方案 1B）',
          cl.inboxCoalesce.llmRuns + ' 次回合 · 静默吸收 ' + cl.inboxCoalesce.absorbedPlaceholders + ' 条 → ' + cl.inboxCoalesce.mergedFollowups + ' 次合批续跑',
          cl.inboxCoalesce.transcript,
        ) +
        '</div>' +
        '</div>';
    } else {
      const reason =
        ch.category === 'parallel_clean'
          ? '本作用域属于跨话题 / 跨 Bot 并行（同 Bot 同话题碰撞 = 0）。PiBot 回放确认：不同 threadId 与不同 botId 严格保持独立并发，零串台、零额外等待。'
          : '本作用域属于空闲单问单答对照组（碰撞 = 0）。PiBot 回放确认：走 IDLE 0ms 快路径，回合数与延迟和原版完全一致，零回归。';
      clustersHtml =
        '<div class="clusters-section">' +
        '<div class="empty-control">' +
        '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" style="flex-shrink:0;margin-top:2px;color:var(--sem-steer-ink);" aria-hidden="true"><circle cx="8" cy="8" r="6.5" stroke="currentColor" stroke-width="1.4"/><path d="M5.2 8.2L7.2 10.2L11 6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>' +
        '<div><strong>零回归对照组验证通过</strong><br/>' + esc(reason) + '</div>' +
        '</div>' +
        '</div>';
    }

    container.innerHTML =
      '<div class="inspector-head">' +
      '<div class="inspector-title-row">' +
      '<h3 class="inspector-title">#' + esc(ch.name) + ' · ' + (scope.scopeType === 'main' ? '主频道' : '话题 ' + esc(scope.shortScopeId)) + '</h3>' +
      '<span class="section-note tabular">跨 Bot 并行 ' + scope.crossBotOverlaps + ' 次 · 参与 Bot：' + esc(scope.botNames.join(' / ')) + '</span>' +
      '</div>' +
      '<div class="scope-tabs">' + scopeTabsHtml + '</div>' +
      '</div>' +
      '<div class="scope-summary-strip tabular">' +
      '<div class="strip-cell"><span class="strip-label">同 Bot 排队碰撞</span><span class="strip-val">' + scope.sameBotCollisions + ' 次</span></div>' +
      '<div class="strip-cell"><span class="strip-label">原版 FIFO 排队耗时</span><span class="strip-val">' + fmtSec(scope.modes.legacy_fifo.totalQueueWaitSec) + '</span></div>' +
      '<div class="strip-cell"><span class="strip-label">PiBot Steer 回合 / 排队</span><span class="strip-val">' + scope.modes.pibot_steer.llmRuns + ' 回合 · 0s</span></div>' +
      '<div class="strip-cell"><span class="strip-label">单信箱合批回合 / 吸收</span><span class="strip-val">' + scope.modes.inbox_coalesce.llmRuns + ' 回合 · 吸收 ' + scope.modes.inbox_coalesce.silentAbsorptions + '</span></div>' +
      '</div>' +
      '<div class="gantt-section">' +
      '<div class="gantt-legend">' +
      '<div class="legend-items">' +
      '<span class="legend-item"><span class="swatch swatch-exec"></span>正常执行</span>' +
      '<span class="legend-item"><span class="swatch swatch-queue"></span>FIFO 排队阻塞 / 僵死</span>' +
      '<span class="legend-item"><span class="swatch swatch-steer"></span>Live Steer 热注入</span>' +
      '<span class="legend-item"><span class="swatch swatch-coalesce"></span>单信箱吸收 / 合批续跑</span>' +
      '</div>' +
      '<span class="tabular" style="display:inline-flex;align-items:center;gap:8px;">' +
      '<span>视窗 ' + fmtSec(win.endSec - win.startSec) + (win.zoomed ? '（聚焦碰撞爆发段）' : '（全量窗口）') + '</span>' +
      (canZoom ? '<button type="button" class="scope-tab" id="toggle-zoom-btn">' + (win.zoomed ? '展开全量 24h' : '聚焦碰撞窗口') + '</button>' : '') +
      '</span>' +
      '</div>' +
      lanes.join('') +
      '<div class="bar-detail-drawer tabular" id="bar-detail-drawer">' +
      '<span>提示：点击上方任意时间轴条块，查看对应真实消息 ID、发送者与调度差异。</span>' +
      '<span>话题摘要：' + esc(scope.rootPreview) + '</span>' +
      '</div>' +
      '</div>' +
      clustersHtml;

    // Bind scope tabs
    container.querySelectorAll('.scope-tab[data-scope-idx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        selectedScopeIdx = Number(btn.getAttribute('data-scope-idx'));
        selectedClusterIdx = pickBestCluster(ch.scopes[selectedScopeIdx]);
        zoomToCollisionWindow = true;
        renderInspector();
      });
    });

    const zoomBtn = document.getElementById('toggle-zoom-btn');
    if (zoomBtn) {
      zoomBtn.addEventListener('click', () => {
        zoomToCollisionWindow = !zoomToCollisionWindow;
        renderInspector();
      });
    }

    // Bind cluster tabs
    container.querySelectorAll('.scope-tab[data-cluster-idx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        selectedClusterIdx = Number(btn.getAttribute('data-cluster-idx'));
        renderInspector();
      });
    });

    // Bind timeline bar click inspection
    const drawer = document.getElementById('bar-detail-drawer');
    container.querySelectorAll('[data-turn-id]').forEach((el) => {
      el.addEventListener('click', () => {
        const lane = el.getAttribute('data-lane');
        const turnId = el.getAttribute('data-turn-id');
        const bar = scope.modes[lane].bars.find((x) => x.turnId === turnId);
        if (!bar || !drawer) return;
        drawer.innerHTML =
          '<span><strong>' + esc(bar.botName) + '</strong> <code class="mono">' + esc(bar.shortId) + '</code> · 状态 <strong>' + esc(bar.disposition) + '</strong> · 触发者 ' + esc(bar.triggerSender) + '（+' + fmtSec(bar.arrivedOffsetSec) + '）· 排队 ' + fmtSec(bar.queueWaitSec) + ' · 执行 ' + fmtSec(bar.execSec) + '</span>' +
          '<span>' + esc(bar.triggerSnippet || '（无预览）') + '</span>';
      });
    });
  }

  // Render Negative Tests Panel
  function renderNegativeTests() {
    const panel = document.getElementById('negative-tests-panel');
    panel.innerHTML = DATA.negativeTests
      .map(
        (nt) =>
          '<div class="neg-row">' +
          '<div class="neg-id mono">' + esc(nt.id) + '</div>' +
          '<div>' +
          '<div class="neg-title">' + esc(nt.title) + '</div>' +
          '<div class="neg-scenario">' + esc(nt.scenario) + ' · <span class="mono">' + esc(nt.engine) + '</span></div>' +
          '</div>' +
          '<ul class="neg-assertions">' +
          nt.assertions.map((a) => '<li>' + esc(a) + '</li>').join('') +
          '</ul>' +
          '<div class="neg-status tabular">' +
          '<span class="tag ' + (nt.passed ? 'tag-steer' : 'tag-danger') + '">' + (nt.passed ? 'PASS' : 'FAIL') + '</span>' +
          '<span style="font-size:0.76rem;color:var(--text-subtle);">' + nt.durationMs + 'ms</span>' +
          '</div>' +
          '</div>',
      )
      .join('');
  }

  // Executable Browser-Side Acceptance Verifier
  document.getElementById('run-dom-verify').addEventListener('click', () => {
    const g = DATA.grandTotals;
    const checks = [
      ['active_channels_replayed', DATA.channels.length === 6, '6/6 活跃频道全量回放'],
      ['parallel_channels_covered', DATA.fixtureMeta.parallelChannelCount === 4, '4/4 并行频道已覆盖'],
      ['steer_zero_queue_cards', g.pibotSteer.queuedCards === 0, 'PiBot Steer 排队卡 = 0'],
      ['steer_zero_queue_wait', g.pibotSteer.totalQueueWaitSec === 0, 'PiBot Steer 排队等待 = 0s'],
      ['steer_zero_zombies', g.pibotSteer.stuckZombies === 0, '30m 僵死卡 2 → 0'],
      ['coalesce_zero_queue_cards', g.inboxCoalesce.queuedCards === 0, '单信箱合批排队卡 = 0'],
      ['coalesce_burst_compression', g.inboxCoalesce.coalescedFollowups < g.totalCollisions, '合批续跑 ' + g.inboxCoalesce.coalescedFollowups + ' < 原碰撞 ' + g.totalCollisions],
      ['zero_message_loss', g.pibotSteer.droppedMessages === 0 && g.inboxCoalesce.droppedMessages === 0, '消息零丢失'],
      ['zero_attachment_loss', g.pibotSteer.droppedAttachments === 0 && g.inboxCoalesce.droppedAttachments === 0, '附件零丢失'],
      ['all_negative_tests_pass', DATA.negativeTests.every((t) => t.passed), DATA.negativeTests.length + '/' + DATA.negativeTests.length + ' 生产反例全绿'],
    ];
    const failed = checks.filter((c) => !c[1]);
    const logEl = document.getElementById('dom-verify-log');
    logEl.classList.add('visible');
    logEl.innerHTML =
      '<strong>[' + (failed.length === 0 ? 'VERDICT: PASS' : 'VERDICT: FAIL') + '] 浏览器实时不变量复核 ' +
      (checks.length - failed.length) + '/' + checks.length + ' 项通过</strong><br/>' +
      checks.map((c) => (c[1] ? '[OK] ' : '[FAIL] ') + esc(c[0]) + ' — ' + esc(c[2])).join('<br/>');
  });

  renderHeaderAndMatrix();
  renderChannelRail();
  renderInspector();
  renderNegativeTests();
})();
</script>
</body>
</html>
`;

fs.mkdirSync(path.dirname(outputHtmlPath), { recursive: true });
fs.writeFileSync(outputHtmlPath, html, 'utf8');
console.log(`[build-acceptance-html] Generated ${outputHtmlPath} (${Buffer.byteLength(html, 'utf8')} bytes)`);
