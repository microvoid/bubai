/**
 * Adapted from references/buzz-app/src/features/markdown/code-blocks.tsx
 * Includes lazy Shiki syntax highlighting (github-dark / github-light) via
 * `shiki/core` + JavaScript RegExp engine + on-demand language/theme chunks,
 * language badge, table overflow observer, and CopyIcon button.
 */
import { useEffect, useRef, useState, type ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import type { ExtraProps } from 'react-markdown';
import type {
  HighlighterCore,
  LanguageRegistration,
  ThemeRegistrationRaw,
} from 'shiki/core';
import { labelText } from '../messages/label-text';
import { CheckIcon, CopyIcon } from '../../design-system/icons/index';
import { IconButton } from '../../design-system/ui/IconButton';
import { useToastNotification } from '../../design-system/ui/Toast';
import { writeClipboardText } from '../../shared/clipboard';
import styles from './Markdown.module.css';

type ShikiThemeName = 'github-dark-high-contrast' | 'github-light-high-contrast';
type ShikiLangLoader = () => Promise<{ default: LanguageRegistration[] }>;

const SHIKI_THEME_LOADERS: Record<
  ShikiThemeName,
  () => Promise<{ default: ThemeRegistrationRaw }>
> = {
  'github-dark-high-contrast': () => import('shiki/themes/github-dark-high-contrast.mjs'),
  'github-light-high-contrast': () => import('shiki/themes/github-light-high-contrast.mjs'),
};

// Keep comments >= 5.5:1 on light code surfaces (#f0f2f5 / --affordance-subtle) for WCAG 2.1 AA.
const LIGHT_HIGH_CONTRAST_REPLACEMENTS: Record<string, string> = {
  '#66707b': '#57606a',
};

const SHIKI_LANG_LOADERS: Record<string, ShikiLangLoader> = {
  typescript: () => import('shiki/langs/typescript.mjs'),
  tsx: () => import('shiki/langs/tsx.mjs'),
  javascript: () => import('shiki/langs/javascript.mjs'),
  jsx: () => import('shiki/langs/jsx.mjs'),
  json: () => import('shiki/langs/json.mjs'),
  jsonc: () => import('shiki/langs/jsonc.mjs'),
  bash: () => import('shiki/langs/bash.mjs'),
  python: () => import('shiki/langs/python.mjs'),
  rust: () => import('shiki/langs/rust.mjs'),
  go: () => import('shiki/langs/go.mjs'),
  css: () => import('shiki/langs/css.mjs'),
  scss: () => import('shiki/langs/scss.mjs'),
  html: () => import('shiki/langs/html.mjs'),
  xml: () => import('shiki/langs/xml.mjs'),
  markdown: () => import('shiki/langs/markdown.mjs'),
  yaml: () => import('shiki/langs/yaml.mjs'),
  toml: () => import('shiki/langs/toml.mjs'),
  ini: () => import('shiki/langs/ini.mjs'),
  dotenv: () => import('shiki/langs/dotenv.mjs'),
  sql: () => import('shiki/langs/sql.mjs'),
  graphql: () => import('shiki/langs/graphql.mjs'),
  diff: () => import('shiki/langs/diff.mjs'),
  docker: () => import('shiki/langs/docker.mjs'),
  c: () => import('shiki/langs/c.mjs'),
  cpp: () => import('shiki/langs/cpp.mjs'),
  java: () => import('shiki/langs/java.mjs'),
  kotlin: () => import('shiki/langs/kotlin.mjs'),
  swift: () => import('shiki/langs/swift.mjs'),
  ruby: () => import('shiki/langs/ruby.mjs'),
  php: () => import('shiki/langs/php.mjs'),
  csharp: () => import('shiki/langs/csharp.mjs'),
};

const SHIKI_LANG_ALIASES: Record<string, string> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  sh: 'bash',
  shell: 'bash',
  shellscript: 'bash',
  zsh: 'bash',
  py: 'python',
  rs: 'rust',
  golang: 'go',
  md: 'markdown',
  mdx: 'markdown',
  yml: 'yaml',
  env: 'dotenv',
  svg: 'xml',
  dockerfile: 'docker',
  'c++': 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  h: 'c',
  kt: 'kotlin',
  rb: 'ruby',
  cs: 'csharp',
  'c#': 'csharp',
  gql: 'graphql',
  patch: 'diff',
};

function resolveShikiLang(rawLang: string | undefined): string | null {
  if (!rawLang) return null;
  const normalized = rawLang.trim().toLowerCase();
  if (!normalized) return null;
  const canonical = SHIKI_LANG_ALIASES[normalized] ?? normalized;
  return Object.prototype.hasOwnProperty.call(SHIKI_LANG_LOADERS, canonical)
    ? canonical
    : null;
}

let highlighterPromise: Promise<HighlighterCore> | null = null;
const loadedThemes = new Set<ShikiThemeName>();
const loadingThemes = new Map<ShikiThemeName, Promise<void>>();
const loadedLangs = new Set<string>();
const loadingLangs = new Map<string, Promise<void>>();

function getShikiHighlighter(): Promise<HighlighterCore> {
  if (!highlighterPromise) {
    highlighterPromise = Promise.all([
      import('shiki/core'),
      import('shiki/engine/javascript'),
    ])
      .then(([{ createHighlighterCore }, { createJavaScriptRegexEngine }]) =>
        createHighlighterCore({
          themes: [],
          langs: [],
          engine: createJavaScriptRegexEngine({ forgiving: true }),
        }),
      )
      .catch((error) => {
        highlighterPromise = null;
        throw error;
      });
  }
  return highlighterPromise;
}

async function ensureThemeLoaded(
  highlighter: HighlighterCore,
  theme: ShikiThemeName,
): Promise<void> {
  if (loadedThemes.has(theme)) return;
  let pending = loadingThemes.get(theme);
  if (!pending) {
    pending = SHIKI_THEME_LOADERS[theme]()
      .then((mod) => highlighter.loadTheme(mod.default))
      .then(() => {
        loadedThemes.add(theme);
      })
      .finally(() => {
        loadingThemes.delete(theme);
      });
    loadingThemes.set(theme, pending);
  }
  await pending;
}

async function ensureLangLoaded(
  highlighter: HighlighterCore,
  lang: string,
): Promise<void> {
  if (loadedLangs.has(lang)) return;
  const loader = SHIKI_LANG_LOADERS[lang];
  if (!loader) return;
  let pending = loadingLangs.get(lang);
  if (!pending) {
    pending = loader()
      .then((mod) => highlighter.loadLanguage(mod.default))
      .then(() => {
        loadedLangs.add(lang);
      })
      .finally(() => {
        loadingLangs.delete(lang);
      });
    loadingLangs.set(lang, pending);
  }
  await pending;
}

async function highlightCodeLazy(
  code: string,
  canonicalLang: string,
  theme: ShikiThemeName,
): Promise<string> {
  const highlighter = await getShikiHighlighter();
  await Promise.all([
    ensureThemeLoaded(highlighter, theme),
    ensureLangLoaded(highlighter, canonicalLang),
  ]);
  return highlighter.codeToHtml(code, {
    lang: canonicalLang,
    theme,
    ...(theme === 'github-light-high-contrast'
      ? { colorReplacements: LIGHT_HIGH_CONTRAST_REPLACEMENTS }
      : {}),
  });
}

export function observeTableOverflow(table: HTMLTableElement | null) {
  if (!table || typeof ResizeObserver === 'undefined') return;
  const update = () => {
    const overflow = String(table.scrollWidth > table.clientWidth);
    if (table.dataset.overflow !== overflow) table.dataset.overflow = overflow;
  };
  update();
  const observer = new ResizeObserver(update);
  observer.observe(table);
  const contentObserver = new MutationObserver(update);
  contentObserver.observe(table, {
    childList: true,
    characterData: true,
    subtree: true,
  });
  return () => {
    observer.disconnect();
    contentObserver.disconnect();
  };
}

export function codeLanguage(pre: ExtraProps['node']): string | undefined {
  const code = pre?.children[0];
  if (code?.type !== 'element' || code.tagName !== 'code') return undefined;
  const classes = code.properties.className;
  return Array.isArray(classes)
    ? classes
        .map(String)
        .find((name) => name.startsWith('language-'))
        ?.slice('language-'.length)
    : undefined;
}

const MAX_CODE_HTML_CACHE = 300;
const codeHtmlCache = new Map<string, string>();

function rememberCodeHtml(key: string, html: string): void {
  if (codeHtmlCache.size >= MAX_CODE_HTML_CACHE && !codeHtmlCache.has(key)) {
    const oldest = codeHtmlCache.keys().next().value;
    if (oldest !== undefined) codeHtmlCache.delete(oldest);
  }
  codeHtmlCache.set(key, html);
}

function readColorModeTheme(): ShikiThemeName {
  return typeof document !== 'undefined' &&
    document.documentElement.getAttribute('data-color-mode') === 'light'
    ? 'github-light-high-contrast'
    : 'github-dark-high-contrast';
}

export function CodeFence({ node, children, ...props }: ComponentProps<'pre'> & ExtraProps) {
  const { t } = useTranslation(['chat', 'common']);
  const notify = useToastNotification();
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const code = labelText(children).replace(/\n$/, '');
  const lang = codeLanguage(node);
  const canonicalLang = resolveShikiLang(lang);
  const [theme, setTheme] = useState<ShikiThemeName>(readColorModeTheme);

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const syncTheme = () => setTheme(readColorModeTheme());
    syncTheme();
    const observer = new MutationObserver(syncTheme);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-color-mode'],
    });
    return () => observer.disconnect();
  }, []);
  const cacheKey = canonicalLang && code ? `${theme}\0${canonicalLang}\0${code}` : null;
  const [highlightedHtml, setHighlightedHtml] = useState<string | null>(() =>
    cacheKey ? (codeHtmlCache.get(cacheKey) ?? null) : null,
  );

  useEffect(() => {
    if (!canonicalLang || !code || !cacheKey) {
      setHighlightedHtml(null);
      return;
    }
    const cached = codeHtmlCache.get(cacheKey);
    if (cached !== undefined) {
      setHighlightedHtml(cached);
      return;
    }
    let cancelled = false;
    void highlightCodeLazy(code, canonicalLang, theme)
      .then((html) => {
        rememberCodeHtml(cacheKey, html);
        if (!cancelled) setHighlightedHtml(html);
      })
      .catch(() => {
        if (!cancelled) setHighlightedHtml(null);
      });
    return () => {
      cancelled = true;
    };
  }, [cacheKey, canonicalLang, code, theme]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleCopy = () => {
    void writeClipboardText(code)
      .then(() => {
        setCopied(true);
        notify(t('common:feedback.copySuccess', 'Copied to clipboard'), 'success');
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => {
          setCopied(false);
          copyTimerRef.current = null;
        }, 1600);
      })
      .catch(() => {
        setCopied(false);
        notify(t('common:feedback.copyFailed', 'Failed to copy'), 'error');
      });
  };

  return (
    <div className={styles.codeFrame} data-language={lang}>
      <div className={styles.codeActions}>
        {lang && (
          <span
            className="text-caption text-secondary"
            style={{ fontFamily: 'var(--buzz-mono-family)', marginRight: 6 }}
          >
            {lang}
          </span>
        )}
        <IconButton
          hint="familiar"
          size="xs"
          aria-label={copied ? t('common:actions.copied', 'Copied') : t('chat:message.copyCodeBlock', 'Copy code block')}
          title={copied ? t('common:actions.copied', 'Copied') : t('chat:message.copyCodeBlock', 'Copy code block')}
          icon={copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
          onClick={handleCopy}
        />
      </div>
      {highlightedHtml ? (
        <div
          className="shiki-wrapper"
          dangerouslySetInnerHTML={{ __html: highlightedHtml }}
        />
      ) : (
        <pre {...props}>{children}</pre>
      )}
    </div>
  );
}
