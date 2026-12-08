/**
 * Adapted from references/buzz-app/src/features/markdown/code-blocks.tsx
 * Includes Shiki syntax highlighting (github-dark / github-light), language badge,
 * table overflow observer, and CopyIcon button.
 */
import { useEffect, useRef, useState, type ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import type { ExtraProps } from 'react-markdown';
import { codeToHtml } from 'shiki';
import { labelText } from '../messages/label-text';
import { CheckIcon, CopyIcon } from '../../design-system/icons/index';
import { IconButton } from '../../design-system/ui/IconButton';
import { useToastNotification } from '../../design-system/ui/Toast';
import { writeClipboardText } from '../../shared/clipboard';
import styles from './Markdown.module.css';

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

export function CodeFence({ node, children, ...props }: ComponentProps<'pre'> & ExtraProps) {
  const { t } = useTranslation(['chat', 'common']);
  const notify = useToastNotification();
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const code = labelText(children).replace(/\n$/, '');
  const lang = codeLanguage(node);
  const theme =
    typeof document !== 'undefined' && document.documentElement.getAttribute('data-color-mode') === 'light'
      ? 'github-light'
      : 'github-dark';
  const cacheKey = lang && code ? `${theme}\0${lang}\0${code}` : null;
  const [highlightedHtml, setHighlightedHtml] = useState<string | null>(() =>
    cacheKey ? (codeHtmlCache.get(cacheKey) ?? null) : null,
  );

  useEffect(() => {
    if (!lang || !code || !cacheKey) {
      setHighlightedHtml(null);
      return;
    }
    const cached = codeHtmlCache.get(cacheKey);
    if (cached !== undefined) {
      setHighlightedHtml(cached);
      return;
    }
    let cancelled = false;
    void codeToHtml(code, {
      lang,
      theme,
    })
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
  }, [cacheKey, code, lang, theme]);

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
