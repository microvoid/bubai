import { useEffect, useState } from 'react';
import { Dialog } from '../../design-system/ui/Dialog';
import { Button } from '../../design-system/ui/Button';
import { IconButton } from '../../design-system/ui/IconButton';
import { CheckIcon, CopyIcon, DownloadIcon } from '../../design-system/icons/index';
import { apiFetch } from '../auth/auth-client';
import { writeClipboardText } from '../../shared/clipboard';
import { BuzzMessageMarkdown } from './BuzzMessageMarkdown';
import type { UploadedAttachment } from './ProseMirrorComposer';
import { handleAttachmentDownloadClick } from './upload-image';
import styles from './MarkdownAttachmentDialog.module.css';

const MAX_PREVIEW_BYTES = 2 * 1024 * 1024;

export function isMarkdownAttachment(att: Pick<UploadedAttachment, 'name' | 'mimeType'>): boolean {
  const mime = (att.mimeType || '').toLowerCase().split(';')[0]!.trim();
  if (mime === 'text/markdown' || mime === 'text/x-markdown') return true;
  return /\.(md|markdown|mdx)$/i.test(att.name || '');
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export function MarkdownAttachmentDialog({
  attachment,
  url,
  onClose,
}: {
  attachment: UploadedAttachment | null;
  url: string | null;
  onClose: () => void;
}) {
  const [content, setContent] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'rendered' | 'raw'>('rendered');
  const [copied, setCopied] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  useEffect(() => {
    if (!attachment || !url) {
      setContent(null);
      setError(null);
      setLoading(false);
      setViewMode('rendered');
      setCopied(false);
      return;
    }

    if (attachment.size > MAX_PREVIEW_BYTES) {
      setContent(null);
      setLoading(false);
      setError(`文件较大（${formatBytes(attachment.size)}），超过 2 MB 预览上限，请下载后查看。`);
      return;
    }

    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setContent(null);

    void apiFetch(url, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(`加载失败 (HTTP ${res.status})`);
        }
        return res.text();
      })
      .then((text) => {
        if (controller.signal.aborted) return;
        setContent(text);
        setLoading(false);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : '加载 Markdown 文件失败');
        setLoading(false);
      });

    return () => controller.abort();
  }, [attachment, url, retryNonce]);

  const headerActions = attachment && url ? (
    <div className={styles.headerActions}>
      {content !== null && (
        <Button
          variant="quiet"
          size="xs"
          onClick={() => setViewMode((m) => (m === 'rendered' ? 'raw' : 'rendered'))}
        >
          {viewMode === 'rendered' ? '原文' : '渲染'}
        </Button>
      )}
      {content !== null && (
        <IconButton
          size="xs"
          aria-label={copied ? 'Copied markdown' : 'Copy markdown'}
          title={copied ? '已复制' : '复制全文'}
          icon={copied ? <CheckIcon size={15} /> : <CopyIcon size={15} />}
          onClick={() => {
            void writeClipboardText(content)
              .then(() => {
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1400);
              })
              .catch(() => undefined);
          }}
        />
      )}
      <IconButton
        nativeButton={false}
        role="link"
        render={
          <a
            href={url}
            download={attachment.name}
            onClick={(e) => handleAttachmentDownloadClick(e, url, attachment.name)}
          />
        }
        size="xs"
        aria-label={`Download ${attachment.name}`}
        title={`下载 ${attachment.name}`}
        icon={<DownloadIcon size={15} />}
      />
    </div>
  ) : undefined;

  return (
    <Dialog
      open={Boolean(attachment && url)}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={attachment?.name || 'Markdown 预览'}
      description={attachment ? formatBytes(attachment.size) : undefined}
      headerActions={headerActions}
      size="wide"
      height="stable-tall"
      chromeSpacing="padded"
      footerGap="none"
    >
      <div className={styles.body} data-markdown-preview-body="">
        {loading && (
          <div className={styles.status} role="status">
            加载 Markdown 内容中…
          </div>
        )}
        {!loading && error && (
          <div className={styles.status} role="alert">
            <span>{error}</span>
            {attachment && attachment.size <= MAX_PREVIEW_BYTES && (
              <Button size="xs" variant="outline" onClick={() => setRetryNonce((n) => n + 1)}>
                重试
              </Button>
            )}
          </div>
        )}
        {!loading && !error && content !== null && (
          viewMode === 'raw' ? (
            <pre className={styles.raw}>{content}</pre>
          ) : (
            <div className={styles.rendered}>
              <BuzzMessageMarkdown content={content} />
            </div>
          )
        )}
      </div>
    </Dialog>
  );
}
