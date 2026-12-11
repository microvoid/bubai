import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { CdpSession } from './browser-cdp';

export type AxeImpact = 'critical' | 'serious' | 'moderate' | 'minor';

export interface AxeViolationNode {
  target: string[];
  html: string;
  failureSummary: string;
}

export interface AxeViolation {
  id: string;
  impact: AxeImpact | null;
  description: string;
  help: string;
  helpUrl: string;
  tags: string[];
  nodes: AxeViolationNode[];
}

export interface AxeAuditResult {
  url: string;
  lang: string;
  title: string;
  colorMode: string;
  violations: AxeViolation[];
  counts: {
    critical: number;
    serious: number;
    moderate: number;
    minor: number;
    total: number;
  };
  passesCount: number;
  incompleteCount: number;
}

export interface RunAxeOptions {
  /** CSS selector or omit for full document */
  selector?: string;
  /** WCAG tag set. Defaults to WCAG 2.0/2.1 A & AA */
  tags?: string[];
  /** Rule IDs to disable when intentionally checking a focused subset */
  disabledRules?: string[];
}

export interface FocusStepInfo {
  tag: string;
  id: string;
  role: string;
  name: string;
  hasVisibleFocus: boolean;
  outline: string;
  boxShadow: string;
}

export interface LandmarkSummary {
  htmlLang: string;
  title: string;
  hasSkipLink: boolean;
  mainCount: number;
  headerCount: number;
  navCount: number;
  duplicateUnlabeledNavs: number;
  h1Count: number;
  headingOrderSkips: Array<{ from: number; to: number; text: string }>;
}

const AXE_MIN_PATH = resolve(import.meta.dir, '../../node_modules/axe-core/axe.min.js');
let cachedAxeSource: string | null = null;

function getAxeSource(): string {
  if (!cachedAxeSource) {
    cachedAxeSource = readFileSync(AXE_MIN_PATH, 'utf8');
  }
  return cachedAxeSource;
}

export async function injectAxe(page: CdpSession): Promise<void> {
  const alreadyLoaded = await page.eval<boolean>(`typeof window.axe?.run === 'function'`);
  if (alreadyLoaded) return;
  const source = getAxeSource();
  await page.eval<void>(`(() => { ${source}\n })()`);
  const loaded = await page.eval<boolean>(`typeof window.axe?.run === 'function'`);
  assert.ok(loaded, 'Failed to inject axe-core into browser page');
}

export async function runAxeAudit(
  page: CdpSession,
  options: RunAxeOptions = {},
): Promise<AxeAuditResult> {
  await injectAxe(page);
  const tags = options.tags ?? ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];
  const disabledRules = options.disabledRules ?? [];
  const contextExpr = options.selector
    ? `document.querySelector(${JSON.stringify(options.selector)}) || document`
    : 'document';

  const result = await page.eval<AxeAuditResult>(`(async () => {
    const rules = {};
    for (const id of ${JSON.stringify(disabledRules)}) {
      rules[id] = { enabled: false };
    }
    const raw = await window.axe.run(${contextExpr}, {
      runOnly: { type: 'tag', values: ${JSON.stringify(tags)} },
      rules,
    });
    const counts = { critical: 0, serious: 0, moderate: 0, minor: 0, total: 0 };
    const violations = raw.violations.map(v => {
      const impact = v.impact || 'minor';
      if (impact in counts) counts[impact] += v.nodes.length;
      counts.total += v.nodes.length;
      return {
        id: v.id,
        impact: v.impact || null,
        description: v.description,
        help: v.help,
        helpUrl: v.helpUrl,
        tags: v.tags,
        nodes: v.nodes.map(n => ({
          target: n.target.map(String),
          html: String(n.html || '').slice(0, 260),
          failureSummary: String(n.failureSummary || ''),
        })),
      };
    });
    return {
      url: location.href,
      lang: document.documentElement.lang || '',
      title: document.title || '',
      colorMode: document.documentElement.dataset.colorMode || '',
      violations,
      counts,
      passesCount: raw.passes.length,
      incompleteCount: raw.incomplete.length,
    };
  })()`);

  return result;
}

export function formatAxeViolations(result: AxeAuditResult, label: string): string {
  if (result.violations.length === 0) {
    return `[a11y PASS] ${label} (${result.colorMode || 'default'}): 0 violations (${result.passesCount} rules passed)`;
  }
  const lines = [
    `[a11y FAIL] ${label} (${result.colorMode || 'default'}) — critical=${result.counts.critical} serious=${result.counts.serious} moderate=${result.counts.moderate} minor=${result.counts.minor}`,
  ];
  for (const v of result.violations) {
    lines.push(`  - [${v.impact ?? 'unknown'}] ${v.id}: ${v.help} (${v.nodes.length} node(s))`);
    for (const n of v.nodes.slice(0, 5)) {
      lines.push(`      target: ${n.target.join(' > ')}`);
      lines.push(`      html: ${n.html}`);
      if (n.failureSummary) {
        lines.push(`      fix: ${n.failureSummary.replace(/\s+/g, ' ').trim()}`);
      }
    }
    if (v.nodes.length > 5) {
      lines.push(`      ...and ${v.nodes.length - 5} more node(s)`);
    }
  }
  return lines.join('\n');
}

export function assertNoSeriousAxeViolations(
  result: AxeAuditResult,
  label: string,
  options: { failOnModerate?: boolean } = {},
): void {
  const blocking = result.violations.filter((v) => {
    if (v.impact === 'critical' || v.impact === 'serious') return true;
    if (options.failOnModerate && v.impact === 'moderate') return true;
    return false;
  });
  if (blocking.length > 0) {
    const filtered: AxeAuditResult = { ...result, violations: blocking };
    assert.fail(formatAxeViolations(filtered, label));
  }
}

export async function setColorMode(page: CdpSession, mode: 'light' | 'dark'): Promise<void> {
  await page.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-color-scheme', value: mode }],
  });
  await page.eval<void>(`(() => {
    try { localStorage.setItem('buzz-appearance.v1', ${JSON.stringify(mode)}); } catch {}
    const root = document.documentElement;
    root.dataset.paletteChanging = 'true';
    root.dataset.colorMode = ${JSON.stringify(mode)};
    root.classList.toggle('dark', ${mode === 'dark'});
    root.classList.toggle('light', ${mode === 'light'});
    root.style.colorScheme = ${JSON.stringify(mode)};
    void root.offsetHeight;
  })()`);
  await page.eval<void>(`new Promise(resolve => setTimeout(resolve, 180))`);
  await page.eval<void>(`delete document.documentElement.dataset.paletteChanging`);
}

export async function setReducedMotion(page: CdpSession, reduced: boolean): Promise<void> {
  await page.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: reduced ? 'reduce' : 'no-preference' }],
  });
  await page.eval<void>(`new Promise(resolve => setTimeout(resolve, 40))`);
}

export async function setViewport(
  page: CdpSession,
  width: number,
  height: number,
  mobile = false,
): Promise<void> {
  await page.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: mobile ? 2 : 1,
    mobile,
  });
  await page.eval<void>(`new Promise(resolve => setTimeout(resolve, 40))`);
}

const KEY_CODES: Record<string, { code: string; vk: number }> = {
  Tab: { code: 'Tab', vk: 9 },
  Enter: { code: 'Enter', vk: 13 },
  Escape: { code: 'Escape', vk: 27 },
  ' ': { code: 'Space', vk: 32 },
  Space: { code: 'Space', vk: 32 },
  ArrowUp: { code: 'ArrowUp', vk: 38 },
  ArrowDown: { code: 'ArrowDown', vk: 40 },
  ArrowLeft: { code: 'ArrowLeft', vk: 37 },
  ArrowRight: { code: 'ArrowRight', vk: 39 },
  Home: { code: 'Home', vk: 36 },
  End: { code: 'End', vk: 35 },
};

export async function pressKey(
  page: CdpSession,
  key: string,
  options: { shift?: boolean; meta?: boolean; ctrl?: boolean; alt?: boolean } = {},
): Promise<void> {
  const mapped = KEY_CODES[key] ?? { code: key, vk: 0 };
  const actualKey = key === 'Space' ? ' ' : key;
  const modifiers =
    (options.alt ? 1 : 0) |
    (options.ctrl ? 2 : 0) |
    (options.meta ? 4 : 0) |
    (options.shift ? 8 : 0);

  for (const type of ['keyDown', 'keyUp'] as const) {
    await page.send('Input.dispatchKeyEvent', {
      type,
      key: actualKey,
      code: mapped.code,
      windowsVirtualKeyCode: mapped.vk,
      nativeVirtualKeyCode: mapped.vk,
      modifiers,
    });
  }
  await page.eval<void>(`new Promise(resolve => setTimeout(resolve, 25))`);
}

export async function inspectFocusedElement(page: CdpSession): Promise<FocusStepInfo | null> {
  return page.eval<FocusStepInfo | null>(`(() => {
    const el = document.activeElement;
    if (!el || el === document.body || el === document.documentElement) return null;
    const cs = getComputedStyle(el);
    const hasOutline = cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0;
    const hasShadow = cs.boxShadow !== 'none' && cs.boxShadow !== '';
    const name = (
      el.getAttribute('aria-label') ||
      (el.getAttribute('aria-labelledby')
        ? el.getAttribute('aria-labelledby').split(/\\s+/).map(id => document.getElementById(id)?.textContent || '').join(' ')
        : '') ||
      el.textContent ||
      el.getAttribute('placeholder') ||
      el.getAttribute('title') ||
      ''
    ).replace(/\\s+/g, ' ').trim().slice(0, 80);
    return {
      tag: el.tagName.toLowerCase(),
      id: el.id || '',
      role: el.getAttribute('role') || '',
      name,
      hasVisibleFocus: hasOutline || hasShadow,
      outline: cs.outlineStyle + ' ' + cs.outlineWidth + ' ' + cs.outlineColor,
      boxShadow: cs.boxShadow,
    };
  })()`);
}

export async function auditTabSequence(page: CdpSession, steps: number): Promise<FocusStepInfo[]> {
  const trace: FocusStepInfo[] = [];
  for (let i = 0; i < steps; i += 1) {
    await pressKey(page, 'Tab');
    const info = await inspectFocusedElement(page);
    if (info) trace.push(info);
  }
  return trace;
}

export async function auditLandmarksAndHeadings(page: CdpSession): Promise<LandmarkSummary> {
  return page.eval<LandmarkSummary>(`(() => {
    const visible = (el) => {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
      if (el.closest('[aria-hidden="true"], [inert]')) return false;
      return true;
    };
    const navs = Array.from(document.querySelectorAll('nav, [role="navigation"]')).filter(visible);
    const unlabeledNavs = navs.filter(n => !n.getAttribute('aria-label') && !n.getAttribute('aria-labelledby'));
    const mains = Array.from(document.querySelectorAll('main, [role="main"]')).filter(visible);
    const headers = Array.from(document.querySelectorAll('header, [role="banner"]')).filter(visible);
    const skipLink = document.querySelector('a[href^="#"][data-skip-link], a.skip-link, a[href="#main-content"], a[href="#workspace-main"]');
    const headings = Array.from(document.querySelectorAll('h1, h2, h3, h4, h5, h6')).filter(visible);
    const h1Count = headings.filter(h => h.tagName === 'H1').length;
    const headingOrderSkips = [];
    let prev = 0;
    for (const h of headings) {
      const level = Number(h.tagName.slice(1));
      if (prev > 0 && level > prev + 1) {
        headingOrderSkips.push({ from: prev, to: level, text: (h.textContent || '').trim().slice(0, 60) });
      }
      prev = level;
    }
    return {
      htmlLang: document.documentElement.lang || '',
      title: document.title || '',
      hasSkipLink: Boolean(skipLink),
      mainCount: mains.length,
      headerCount: headers.length,
      navCount: navs.length,
      duplicateUnlabeledNavs: navs.length > 1 ? unlabeledNavs.length : 0,
      h1Count,
      headingOrderSkips,
    };
  })()`);
}

export async function captureScreenshot(page: CdpSession, filePath: string): Promise<void> {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(filePath, Buffer.from(data, 'base64'));
}
