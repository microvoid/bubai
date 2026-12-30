import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { resolveAttachmentCapabilities } from '@bubai/chat-client';
import { Dialog } from '../../design-system/ui/Dialog';
import { Button } from '../../design-system/ui/Button';
import { IconButton } from '../../design-system/ui/IconButton';
import {
  ArrowsClockwiseIcon,
  ArrowUpRightIcon,
  CheckIcon,
  CloudOffIcon,
  CopyIcon,
  DownloadIcon,
  LockIcon,
  WarningCircleIcon,
} from '../../design-system/icons/index';
import { apiFetch } from '../auth/auth-client';
import { writeClipboardText } from '../../shared/clipboard';
import { CodeFence, observeTableOverflow } from '../markdown/CodeFence';
import { BuzzMessageMarkdown } from './BuzzMessageMarkdown';
import type { UploadedAttachment } from './ProseMirrorComposer';
import {
  appendQueryParam,
  exchangeStaticPreviewUrl,
  handleAttachmentDownloadClick,
  openStaticPreviewInNewTab,
  resolveAttachmentSource,
  resolveStaticOpenEndpoint,
  StaticPreviewHttpError,
} from './upload-image';
import styles from './FilePreviewDialog.module.css';

const MAX_TEXT_PREVIEW_BYTES = 2 * 1024 * 1024;
const MAX_CSV_PREVIEW_ROWS = 500;

export type FilePreviewCategory =
  | 'static-site'
  | 'html-svg'
  | 'pdf'
  | 'markdown'
  | 'csv'
  | 'json'
  | 'code'
  | 'text';

const NON_PREVIEWABLE_BINARY_EXTS = new Set([
  'zip',
  'dmg',
  'tar',
  'gz',
  'tgz',
  '7z',
  'rar',
  'bz2',
  'xz',
  'bin',
  'exe',
  'msi',
  'pkg',
  'iso',
  'deb',
  'rpm',
  'apk',
  'ipa',
  'wasm',
  'woff',
  'woff2',
  'ttf',
  'otf',
]);

const CODE_EXT_TO_LANG: Record<string, string> = {
  ts: 'ts',
  tsx: 'tsx',
  mts: 'ts',
  cts: 'ts',
  js: 'js',
  jsx: 'jsx',
  mjs: 'js',
  cjs: 'js',
  py: 'py',
  go: 'go',
  rs: 'rs',
  sql: 'sql',
  sh: 'sh',
  bash: 'bash',
  zsh: 'zsh',
  css: 'css',
  scss: 'scss',
  yaml: 'yaml',
  yml: 'yaml',
  xml: 'xml',
  toml: 'toml',
  diff: 'diff',
  patch: 'diff',
  c: 'c',
  cpp: 'cpp',
  java: 'java',
  kt: 'kotlin',
  swift: 'swift',
  rb: 'ruby',
  php: 'php',
};

function getExtension(name: string | undefined): string {
  if (!name) return '';
  const base = name.split('/').pop() ?? name;
  const idx = base.lastIndexOf('.');
  return idx > 0 ? base.slice(idx + 1).toLowerCase() : '';
}

function normalizeMime(mime: string | undefined): string {
  return (mime || '').toLowerCase().split(';')[0]?.trim() ?? '';
}

export function isMarkdownAttachment(
  att: Pick<UploadedAttachment, 'name' | 'mimeType'>,
): boolean {
  const mime = normalizeMime(att.mimeType);
  if (mime === 'text/markdown' || mime === 'text/x-markdown') return true;
  return /\.(md|markdown|mdx)$/i.test(att.name || '');
}

export function classifyAttachmentPreview(
  att: Pick<UploadedAttachment, 'name' | 'mimeType' | 'previewKind' | 'previewUrl'>,
): FilePreviewCategory | null {
  if (att.previewKind === 'static-site') return 'static-site';
  const ext = getExtension(att.name);
  const mime = normalizeMime(att.mimeType);

  if (NON_PREVIEWABLE_BINARY_EXTS.has(ext)) return null;

  if (
    ext === 'html' ||
    ext === 'htm' ||
    ext === 'xhtml' ||
    ext === 'svg' ||
    mime === 'text/html' ||
    mime === 'application/xhtml+xml' ||
    mime === 'image/svg+xml'
  ) {
    return 'html-svg';
  }
  if (ext === 'pdf' || mime === 'application/pdf') return 'pdf';
  if (isMarkdownAttachment(att)) return 'markdown';
  if (
    ext === 'csv' ||
    ext === 'tsv' ||
    mime === 'text/csv' ||
    mime === 'text/tab-separated-values'
  ) {
    return 'csv';
  }
  if (ext === 'json' || mime === 'application/json') return 'json';
  if (ext in CODE_EXT_TO_LANG) return 'code';
  if (ext === 'txt' || ext === 'log' || mime === 'text/plain') return 'text';
  if (att.previewKind === 'inline-doc') return 'text';
  if (att.previewUrl) return 'html-svg';
  return null;
}

export function isPreviewableAttachment(
  att: Pick<UploadedAttachment, 'name' | 'mimeType' | 'previewKind' | 'previewUrl'>,
): boolean {
  return classifyAttachmentPreview(att) !== null;
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function parseDelimitedTable(
  raw: string,
  delimiter: ',' | '\t',
): { rows: string[][]; truncated: boolean } {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let truncated = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (raw[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && raw[i + 1] === '\n') i += 1;
      row.push(field);
      field = '';
      if (row.some((c) => c.length > 0)) {
        rows.push(row);
        if (rows.length > MAX_CSV_PREVIEW_ROWS) {
          truncated = true;
          break;
        }
      }
      row = [];
    } else {
      field += ch;
    }
  }
  if (!truncated && (field.length > 0 || row.length > 0)) {
    row.push(field);
    if (row.some((c) => c.length > 0)) rows.push(row);
  }
  return { rows, truncated };
}

function buildSyntheticCodeNode(lang: string) {
  return {
    type: 'element' as const,
    tagName: 'pre',
    properties: {},
    children: [
      {
        type: 'element' as const,
        tagName: 'code',
        properties: { className: [`language-${lang}`] },
        children: [],
      },
    ],
  };
}

function extractDisplayHost(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null;
  try {
    return new URL(rawUrl, typeof window !== 'undefined' ? window.location.origin : 'http://localhost').host;
  } catch {
    return null;
  }
}

interface PreviewErrorState {
  kind: 'offline' | 'forbidden' | 'not_found' | 'too_large' | 'generic';
  status?: number;
  message: string;
}

export function FilePreviewDialog({
  attachment,
  url,
  serverHttp,
  botOffline = false,
  onClose,
}: {
  attachment: UploadedAttachment | null;
  url: string | null;
  serverHttp: string;
  botOffline?: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation(['chat', 'common']);
  const [textContent, setTextContent] = useState<string | null>(null);
  const [iframeState, setIframeState] = useState<{
    url: string;
    isolated: boolean;
    host: string | null;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<PreviewErrorState | null>(null);
  const [viewMode, setViewMode] = useState<'rendered' | 'raw'>('rendered');
  const [copied, setCopied] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [instantClose, setInstantClose] = useState(false);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const lastCategoryRef = useRef<FilePreviewCategory | null>(null);

  const category = useMemo(
    () => (attachment ? classifyAttachmentPreview(attachment) : null),
    [attachment],
  );
  if (category) {
    lastCategoryRef.current = category;
  }
  const effectiveCategory = category ?? lastCategoryRef.current;
  const isOpen = Boolean(attachment && category);
  const isIframeCategory =
    category === 'static-site' || category === 'html-svg' || category === 'pdf';
  const effectiveIsIframeCategory =
    effectiveCategory === 'static-site' ||
    effectiveCategory === 'html-svg' ||
    effectiveCategory === 'pdf';
  const hasRenderedToggle =
    category === 'markdown' || category === 'csv' || category === 'json';

  useEffect(() => {
    if (isOpen) {
      setInstantClose(false);
    }
  }, [isOpen]);

  const closeImmediately = useCallback(() => {
    // Match Dialog.tsx Escape behavior (instant close without waiting on CSS exit transitions).
    setInstantClose(true);
    onClose();
  }, [onClose]);

  const handleReload = useCallback(() => {
    // Synchronously clear stale one-time ticket iframe URL BEFORE incrementing reloadNonce
    // so React never remounts the consumed ?_bt= URL and triggers a spurious 403.
    setLoading(true);
    setError(null);
    setIframeState(null);
    setTextContent(null);
    setReloadNonce((n) => n + 1);
  }, []);

  // Capture-phase Escape handler so Tab focus into tables/code/scroll containers never blocks Escape.
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.isComposing ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey
      ) {
        return;
      }
      if (
        document.querySelector(
          '[role="menu"]:not([data-closed]), [role="listbox"]:not([data-closed])',
        )
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      closeImmediately();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isOpen, closeImmediately]);

  // Strict cross-origin iframe Escape bridge (only from our own mounted preview iframe).
  useEffect(() => {
    if (!isOpen) return;
    const onMessage = (event: MessageEvent) => {
      if (
        !iframeRef.current?.contentWindow ||
        event.source !== iframeRef.current.contentWindow ||
        !event.data ||
        typeof event.data !== 'object' ||
        (event.data as { type?: unknown }).type !== 'bubai:preview-escape'
      ) {
        return;
      }
      // Restore top-level window focus after destroying a focused cross-origin OOPIF iframe.
      window.focus();
      closeImmediately();
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [isOpen, closeImmediately]);

  const capabilities = useMemo(
    () => (attachment ? resolveAttachmentCapabilities(attachment) : null),
    [attachment],
  );
  const openEndpoint = useMemo(
    () => (attachment ? resolveStaticOpenEndpoint(attachment, serverHttp) : null),
    [attachment, serverHttp],
  );
  const isSiteEndpoint = Boolean(openEndpoint && /\/api\/static\/(?:open|bundle)\//.test(openEndpoint));
  const isHostedSnapshot = Boolean(capabilities?.isHostedBundle);
  const isLiveTunnel = Boolean(capabilities?.isLiveTunnel);
  const downloadHref = useMemo(() => {
    if (!attachment) return null;
    if (capabilities?.downloadUrl) {
      return resolveAttachmentSource(capabilities.downloadUrl, serverHttp) || null;
    }
    return capabilities?.kind === 'file' ? url : null;
  }, [attachment, capabilities, serverHttp, url]);
  const downloadFilename = useMemo(() => {
    if (!attachment) return undefined;
    if (capabilities?.kind === 'bundle' && !/\.zip$/i.test(attachment.name)) {
      return `${attachment.name}.zip`;
    }
    return attachment.name;
  }, [attachment, capabilities?.kind]);
  const hasDownloadableFile = Boolean(downloadHref);

  const classifyHttpError = useCallback(
    (status: number, code?: string, fallbackMsg?: string): PreviewErrorState => {
      if (status === 503 || code === 'BOT_OFFLINE') {
        return {
          kind: 'offline',
          status: 503,
          message: t(
            'chat:filePreview.botOfflineDescription',
            'The bot serving this live file is currently offline. Reconnect the bot and retry.',
          ),
        };
      }
      if (status === 403) {
        return {
          kind: 'forbidden',
          status: 403,
          message: t(
            'chat:filePreview.forbiddenDescription',
            'You do not have permission to view this file, or access to this path is restricted.',
          ),
        };
      }
      if (status === 404) {
        return {
          kind: 'not_found',
          status: 404,
          message: t(
            'chat:filePreview.notFoundDescription',
            'This file could not be found. It may have been moved or removed.',
          ),
        };
      }
      if (status === 413) {
        return {
          kind: 'too_large',
          status: 413,
          message: t(
            'chat:filePreview.tooLargeDescription',
            'This file ({size}) exceeds the inline preview limit. Open it in a new tab or download it instead.',
            { size: attachment ? formatBytes(attachment.size) : '50 MB+' },
          ),
        };
      }
      return {
        kind: 'generic',
        status,
        message:
          fallbackMsg ||
          t('chat:filePreview.loadFailedHttp', 'Unable to load preview (HTTP {status}).', {
            status,
          }),
      };
    },
    [attachment, t],
  );

  useEffect(() => {
    if (!attachment || !category) {
      setTextContent(null);
      setIframeState(null);
      setError(null);
      setLoading(false);
      setViewMode('rendered');
      setCopied(false);
      return;
    }

    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setTextContent(null);
    setIframeState(null);

    if (isIframeCategory) {
      if (!openEndpoint) {
        if (url) {
          setIframeState({
            url,
            isolated: false,
            host: extractDisplayHost(url),
          });
        } else {
          setError({
            kind: 'not_found',
            message: t(
              'chat:filePreview.notFoundDescription',
              'This file could not be found. It may have been moved or removed.',
            ),
          });
        }
        setLoading(false);
        return () => controller.abort();
      }

      void exchangeStaticPreviewUrl(openEndpoint, controller.signal, { embed: true })
        .then((res) => {
          if (controller.signal.aborted) return;
          setIframeState({
            url: res.url,
            isolated: res.isolated,
            host: extractDisplayHost(res.url),
          });
          setLoading(false);
        })
        .catch((err) => {
          if (controller.signal.aborted) return;
          if (err instanceof StaticPreviewHttpError) {
            setError(classifyHttpError(err.status, err.code));
          } else {
            setError({
              kind: 'generic',
              message: t(
                'chat:filePreview.loadFailed',
                'Could not load this file preview. Please try again.',
              ),
            });
          }
          setLoading(false);
        });
      return () => controller.abort();
    }

    // Text / Markdown / CSV / JSON / Code preview
    if (attachment.size > MAX_TEXT_PREVIEW_BYTES) {
      setLoading(false);
      setError({
        kind: 'too_large',
        status: 413,
        message: t(
          'chat:filePreview.textTooLargeDescription',
          'This file ({size}) exceeds the 2 MB inline text preview limit.',
          { size: formatBytes(attachment.size) },
        ),
      });
      return () => controller.abort();
    }

    const fetchTarget = isSiteEndpoint && openEndpoint
      ? appendQueryParam(openEndpoint, 'format', 'text')
      : url || (attachment.url ? resolveAttachmentSource(attachment.url, serverHttp) : '');

    if (!fetchTarget) {
      setLoading(false);
      setError({
        kind: 'not_found',
        message: t(
          'chat:filePreview.notFoundDescription',
          'This file could not be found. It may have been moved or removed.',
        ),
      });
      return () => controller.abort();
    }

    void apiFetch(fetchTarget, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) {
          let code: string | undefined;
          try {
            const payload = (await res.json()) as { code?: string };
            code = payload.code;
          } catch {
            // Non-JSON error body
          }
          throw new StaticPreviewHttpError(res.status, `HTTP ${res.status}`, code);
        }
        return res.text();
      })
      .then((text) => {
        if (controller.signal.aborted) return;
        setTextContent(text);
        setLoading(false);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        if (err instanceof StaticPreviewHttpError) {
          setError(classifyHttpError(err.status, err.code));
        } else {
          setError({
            kind: 'generic',
            message: t(
              'chat:filePreview.loadFailed',
              'Could not load this file preview. Please try again.',
            ),
          });
        }
        setLoading(false);
      });

    return () => controller.abort();
  }, [
    attachment,
    category,
    classifyHttpError,
    isIframeCategory,
    isSiteEndpoint,
    openEndpoint,
    reloadNonce,
    serverHttp,
    t,
    url,
  ]);

  const formattedJson = useMemo(() => {
    if (category !== 'json' || textContent === null) return null;
    try {
      return JSON.stringify(JSON.parse(textContent), null, 2);
    } catch {
      return null;
    }
  }, [category, textContent]);

  const parsedCsv = useMemo(() => {
    if (category !== 'csv' || textContent === null) return null;
    const ext = getExtension(attachment?.name);
    const delimiter =
      ext === 'tsv' || normalizeMime(attachment?.mimeType) === 'text/tab-separated-values'
        ? '\t'
        : ',';
    return parseDelimitedTable(textContent, delimiter);
  }, [attachment?.mimeType, attachment?.name, category, textContent]);

  const subtitle = useMemo(() => {
    if (!attachment) return undefined;
    const parts: string[] = [];
    if (attachment.size > 0) parts.push(formatBytes(attachment.size));
    const mime = normalizeMime(attachment.mimeType);
    if (mime && mime !== 'application/octet-stream') parts.push(mime);
    const host = iframeState?.host;
    if (host) parts.push(host);
    else if (attachment.previewKind === 'static-site') {
      parts.push(t('chat:filePreview.staticSite', 'Static site'));
    }
    return parts.join(' · ') || undefined;
  }, [attachment, iframeState?.host, t]);

  const handleOpenNewTab = useCallback(() => {
    if (!attachment) return;
    void openStaticPreviewInNewTab(attachment, serverHttp);
  }, [attachment, serverHttp]);

  const headerActions = attachment ? (
    <div className={styles.headerActions}>
      {!isIframeCategory && hasRenderedToggle && textContent !== null && (
        <Button
          variant="quiet"
          size="xs"
          data-testid="file-preview-toggle-mode"
          onClick={() => setViewMode((m) => (m === 'rendered' ? 'raw' : 'rendered'))}
        >
          {viewMode === 'rendered'
            ? t('chat:filePreview.raw', 'Raw')
            : t('chat:filePreview.rendered', 'Rendered')}
        </Button>
      )}
      {!isIframeCategory && textContent !== null && (
        <IconButton
          size="xs"
          aria-label={
            copied
              ? t('common:actions.copied', 'Copied')
              : t('chat:filePreview.copyContent', 'Copy content')
          }
          title={
            copied
              ? t('common:actions.copied', 'Copied')
              : t('chat:filePreview.copyContent', 'Copy content')
          }
          icon={copied ? <CheckIcon size={15} /> : <CopyIcon size={15} />}
          onClick={() => {
            void writeClipboardText(textContent)
              .then(() => {
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1400);
              })
              .catch(() => undefined);
          }}
        />
      )}
      {isIframeCategory && (isLiveTunnel || isHostedSnapshot) && (
        <IconButton
          size="xs"
          data-testid="file-preview-reload"
          aria-label={t('chat:filePreview.reload', 'Reload live preview')}
          title={t('chat:filePreview.reload', 'Reload live preview')}
          icon={<ArrowsClockwiseIcon size={15} />}
          onClick={handleReload}
        />
      )}
      {openEndpoint && (
        <IconButton
          size="xs"
          data-testid="file-preview-open-tab"
          aria-label={t('chat:filePreview.openInNewTab', 'Open in new tab')}
          title={t('chat:filePreview.openInNewTab', 'Open in new tab')}
          icon={<ArrowUpRightIcon size={15} />}
          onClick={handleOpenNewTab}
        />
      )}
      {hasDownloadableFile && downloadHref && (
        <IconButton
          nativeButton={false}
          role="link"
          render={
            <a
              href={downloadHref}
              download={downloadFilename}
              onClick={(e) => handleAttachmentDownloadClick(e, downloadHref, downloadFilename)}
            />
          }
          size="xs"
          data-testid="file-preview-download"
          aria-label={t('chat:filePreview.download', 'Download {name}', { name: downloadFilename ?? attachment.name })}
          title={t('chat:filePreview.download', 'Download {name}', { name: downloadFilename ?? attachment.name })}
          icon={<DownloadIcon size={15} />}
        />
      )}
    </div>
  ) : undefined;

  const errorHeading = error
    ? error.kind === 'offline'
      ? t('chat:filePreview.botOfflineTitle', 'Bot is offline')
      : error.kind === 'forbidden'
        ? t('chat:filePreview.forbiddenTitle', 'Access denied')
        : error.kind === 'not_found'
          ? t('chat:filePreview.notFoundTitle', 'File not found')
          : error.kind === 'too_large'
            ? t('chat:filePreview.tooLargeTitle', 'File too large for inline preview')
            : t('chat:filePreview.errorTitle', 'Preview unavailable')
    : null;

  const codeLang = attachment ? CODE_EXT_TO_LANG[getExtension(attachment.name)] : undefined;
  const shouldSandboxIframe =
    iframeState && !iframeState.isolated && (category === 'html-svg' || category === 'static-site');

  return (
    <Dialog
      open={isOpen}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={attachment?.name || t('chat:filePreview.title', 'File preview')}
      description={
        subtitle ? <span className={styles.metaDescription}>{subtitle}</span> : undefined
      }
      headerActions={headerActions}
      size={effectiveIsIframeCategory ? 'expanded' : 'wide'}
      height="stable-tall"
      bodyLayout={effectiveIsIframeCategory ? 'flex' : 'flow'}
      chromeSpacing="padded"
      footerGap="none"
      motion={instantClose ? 'none' : 'default'}
      closeLabel={t('common:actions.close', 'Close')}
    >
      <div
        className={isIframeCategory ? styles.bodyFlex : styles.body}
        data-file-preview-body=""
        data-preview-category={category ?? undefined}
      >
        {loading && (
          <div className={styles.skeletonStack} role="status" aria-label={t('chat:filePreview.loading', 'Loading preview…')}>
            <div className={`${styles.skeletonBar} ${styles.skeletonBarShort}`} />
            <div className={`${styles.skeletonBar} ${styles.skeletonBarWide}`} />
            <div className={`${styles.skeletonBar} ${styles.skeletonBarMid}`} />
            {isIframeCategory && <div className={styles.skeletonCanvas} />}
          </div>
        )}

        {!loading && error && (
          <div
            className={styles.emptyState}
            role="alert"
            data-testid="file-preview-error"
            data-error-kind={error.kind}
          >
            <span className={styles.emptyIcon} aria-hidden="true">
              {error.kind === 'offline' ? (
                <CloudOffIcon size={20} />
              ) : error.kind === 'forbidden' ? (
                <LockIcon size={20} />
              ) : (
                <WarningCircleIcon size={20} />
              )}
            </span>
            <h3 className={styles.emptyTitle}>{errorHeading}</h3>
            <p className={styles.emptyMessage}>{error.message}</p>
            <div className={styles.emptyActions}>
              {error.kind !== 'too_large' && error.kind !== 'forbidden' && (
                <Button
                  size="sm"
                  variant="primary"
                  onClick={handleReload}
                >
                  {t('common:actions.retry', 'Retry')}
                </Button>
              )}
              {error.kind === 'too_large' && openEndpoint && (
                <Button size="sm" variant="primary" onClick={handleOpenNewTab}>
                  <ArrowUpRightIcon size={14} aria-hidden="true" />
                  {t('chat:filePreview.openInNewTab', 'Open in new tab')}
                </Button>
              )}
              {hasDownloadableFile && downloadHref && attachment && (
                <Button
                  size="sm"
                  variant={error.kind === 'too_large' && !openEndpoint ? 'primary' : 'outline'}
                  nativeButton={false}
                  render={
                    <a
                      href={downloadHref}
                      download={downloadFilename}
                      onClick={(e) => handleAttachmentDownloadClick(e, downloadHref, downloadFilename)}
                    />
                  }
                >
                  <DownloadIcon size={14} aria-hidden="true" />
                  {t('chat:filePreview.downloadShort', 'Download')}
                </Button>
              )}
            </div>
          </div>
        )}

        {!loading && !error && isIframeCategory && iframeState && attachment && (
          <div className={styles.iframeStage}>
            <iframe
              ref={iframeRef}
              key={iframeState.url}
              title={attachment.name}
              src={iframeState.url}
              className={styles.iframe}
              data-testid="file-preview-iframe"
              data-isolated={iframeState.isolated ? 'true' : 'false'}
              sandbox={
                shouldSandboxIframe ? 'allow-scripts allow-forms allow-popups' : undefined
              }
              allow={
                iframeState.isolated
                  ? 'camera; microphone; accelerometer; gyroscope; fullscreen'
                  : undefined
              }
              referrerPolicy="no-referrer"
            />
          </div>
        )}

        {!loading && !error && !isIframeCategory && textContent !== null && (
          <>
            {category === 'markdown' &&
              (viewMode === 'raw' ? (
                <pre className={styles.raw}>{textContent}</pre>
              ) : (
                <div className={styles.rendered}>
                  <BuzzMessageMarkdown content={textContent} />
                </div>
              ))}

            {category === 'csv' &&
              (viewMode === 'raw' || !parsedCsv || parsedCsv.rows.length === 0 ? (
                <pre className={styles.raw}>{textContent}</pre>
              ) : (
                <div className={styles.tableWrap}>
                  <table className={styles.csvTable} ref={observeTableOverflow}>
                    <thead>
                      <tr>
                        {parsedCsv.rows[0]!.map((cell, idx) => (
                          <th key={idx} title={cell}>
                            {cell}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {parsedCsv.rows.slice(1).map((r, rIdx) => (
                        <tr key={rIdx}>
                          {parsedCsv.rows[0]!.map((_, cIdx) => {
                            const val = r[cIdx] ?? '';
                            return (
                              <td key={cIdx} title={val}>
                                {val}
                              </td>
                            );
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {parsedCsv.truncated && (
                    <div className={styles.csvFootnote}>
                      {t(
                        'chat:filePreview.csvTruncated',
                        'Showing first {count} rows. Switch to Raw or download to inspect all rows.',
                        { count: MAX_CSV_PREVIEW_ROWS },
                      )}
                    </div>
                  )}
                </div>
              ))}

            {category === 'json' &&
              (viewMode === 'raw' || !formattedJson ? (
                <pre className={styles.raw}>{textContent}</pre>
              ) : (
                <CodeFence node={buildSyntheticCodeNode('json')}>
                  <code className="language-json">{formattedJson}</code>
                </CodeFence>
              ))}

            {category === 'code' &&
              (codeLang ? (
                <CodeFence node={buildSyntheticCodeNode(codeLang)}>
                  <code className={`language-${codeLang}`}>{textContent}</code>
                </CodeFence>
              ) : (
                <pre className={styles.raw}>{textContent}</pre>
              ))}

            {category === 'text' && <pre className={styles.raw}>{textContent}</pre>}
          </>
        )}

        {!loading && !error && botOffline && isLiveTunnel && !iframeState && textContent === null && (
          <div className={styles.emptyState} role="status">
            <span className={styles.emptyIcon} aria-hidden="true">
              <CloudOffIcon size={20} />
            </span>
            <h3 className={styles.emptyTitle}>
              {t('chat:filePreview.botOfflineTitle', 'Bot is offline')}
            </h3>
          </div>
        )}
      </div>
    </Dialog>
  );
}
