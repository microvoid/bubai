import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowClockwiseIcon,
  CheckIcon,
  CloudUploadIcon,
  CopyIcon,
  ShieldIcon,
  WarningCircleIcon,
} from '../../design-system/icons';
import { Button } from '../../design-system/ui/Button';
import { writeClipboardText } from '../../shared/clipboard';
import { formatFullTimestamp, formatItemTimestamp } from '../../shared/datetime';
import {
  isTauriDesktop,
  uploadDiagnostics,
  type UploadDiagnosticsResult,
} from '../../shared/desktop-bridge';
import styles from './DesktopSettings.module.css';

type DiagnosticsPhase = 'idle' | 'uploading' | 'success' | 'error';

const COPY_FEEDBACK_MS = 2000;

function formatBytes(bytes: number): string {
  const safeBytes = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (safeBytes < 1024) {
    return `${Math.round(safeBytes)} B`;
  }
  if (safeBytes < 1024 * 1024) {
    return `${(safeBytes / 1024).toFixed(1)} KB`;
  }
  return `${(safeBytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatUploadedTime(uploadedAt: string): { display: string; full?: string } {
  const trimmed = uploadedAt.trim();
  if (!trimmed) return { display: '' };
  const parsedMs = Date.parse(trimmed);
  if (Number.isNaN(parsedMs)) {
    return { display: trimmed };
  }
  const unixSeconds = Math.floor(parsedMs / 1000);
  return {
    display: formatItemTimestamp(unixSeconds, { withTime: true }),
    full: formatFullTimestamp(unixSeconds),
  };
}

function extractErrorDetail(cause: unknown): string {
  if (cause instanceof Error && cause.message.trim()) {
    return cause.message.trim();
  }
  if (typeof cause === 'string') {
    return cause.trim().replace(/^Error:\s*/i, '');
  }
  return '';
}

async function copyTicketText(ticketId: string): Promise<boolean> {
  try {
    await writeClipboardText(ticketId);
    return true;
  } catch {
    if (typeof document === 'undefined') return false;
    try {
      const helper = document.createElement('textarea');
      helper.value = ticketId;
      helper.setAttribute('readonly', '');
      helper.style.position = 'fixed';
      helper.style.opacity = '0';
      document.body.appendChild(helper);
      helper.select();
      const copied = document.execCommand('copy');
      document.body.removeChild(helper);
      return copied;
    } catch {
      return false;
    }
  }
}

export function DesktopDiagnosticsSection() {
  const { t } = useTranslation();
  const [phase, setPhase] = useState<DiagnosticsPhase>('idle');
  const [result, setResult] = useState<UploadDiagnosticsResult | null>(null);
  const [errorDetail, setErrorDetail] = useState('');
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);

  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  if (!isTauriDesktop()) return null;

  function clearCopyTimer() {
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }

  async function handleUpload() {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    clearCopyTimer();
    setPhase('uploading');
    setResult(null);
    setErrorDetail('');
    setCopied(false);
    setCopyFailed(false);

    try {
      const uploaded = await uploadDiagnostics();
      if (!mountedRef.current) return;
      setResult(uploaded);
      setPhase('success');
    } catch (cause) {
      if (!mountedRef.current) return;
      setErrorDetail(extractErrorDetail(cause));
      setPhase('error');
    } finally {
      inFlightRef.current = false;
    }
  }

  async function handleCopy() {
    if (!result?.ticketId) return;
    clearCopyTimer();
    setCopyFailed(false);
    const ok = await copyTicketText(result.ticketId);
    if (!mountedRef.current) return;
    if (ok) {
      setCopied(true);
      copyTimerRef.current = window.setTimeout(() => {
        if (mountedRef.current) setCopied(false);
        copyTimerRef.current = null;
      }, COPY_FEEDBACK_MS);
    } else {
      setCopied(false);
      setCopyFailed(true);
    }
  }

  const isUploading = phase === 'uploading';
  const uploadButtonLabel =
    isUploading
      ? t('desktop:diagnostics.uploading', 'Uploading logs...')
      : phase === 'success'
        ? t('desktop:diagnostics.uploadAgain', 'Upload again')
        : phase === 'error'
          ? t('desktop:diagnostics.retryUpload', 'Retry upload')
          : t('desktop:diagnostics.uploadButton', 'Upload diagnostic logs');

  const uploadedTime = result ? formatUploadedTime(result.uploadedAt) : null;
  const uploadedSize = result ? formatBytes(result.uploadedBytes) : '';
  const uploadedMetaText =
    result && uploadedTime
      ? uploadedTime.display
        ? t('desktop:diagnostics.uploadedMeta', 'Uploaded {size} · {time}', {
            size: uploadedSize,
            time: uploadedTime.display,
          })
        : t('desktop:diagnostics.uploadedSizeOnly', 'Uploaded {size}', {
            size: uploadedSize,
          })
      : '';

  return (
    <div
      className={styles.diagnosticsSection}
      data-testid="diagnostics-upload-section"
      data-state={phase}
    >
      <div className={styles.diagnosticsPanel}>
        <div className={styles.diagnosticsHeaderRow}>
          <div className={styles.diagnosticsCopy}>
            <p className={styles.diagnosticsDescription}>
              {t(
                'desktop:diagnostics.description',
                'Share redacted local logs with support to help troubleshoot desktop or Bridge issues.',
              )}
            </p>
            <p className={styles.diagnosticsPrivacy}>
              <ShieldIcon
                size={14}
                className={styles.diagnosticsPrivacyIcon}
                aria-hidden="true"
              />
              <span>
                {t(
                  'desktop:diagnostics.privacyNote',
                  'Includes only the latest 2 MB of sanitized Desktop and Bridge logs — never chat messages or credentials.',
                )}
              </span>
            </p>
          </div>

          <div className={styles.diagnosticsTrigger}>
            <Button
              type="button"
              variant={phase === 'success' ? 'subtle' : 'outline'}
              size="sm"
              loading={isUploading}
              data-testid="diagnostics-upload-btn"
              onClick={() => void handleUpload()}
            >
              {phase === 'success' || phase === 'error' ? (
                <ArrowClockwiseIcon size={15} aria-hidden="true" />
              ) : (
                <CloudUploadIcon size={15} aria-hidden="true" />
              )}
              {uploadButtonLabel}
            </Button>
          </div>
        </div>

        {phase === 'success' && result && (
          <div className={styles.diagnosticsResult} role="status" aria-live="polite">
            <div className={styles.diagnosticsTicketInfo}>
              <div className={styles.diagnosticsTicketLabelRow}>
                <CheckIcon
                  size={14}
                  className={styles.diagnosticsSuccessIcon}
                  aria-hidden="true"
                />
                <span className={styles.diagnosticsTicketLabel}>
                  {t('desktop:diagnostics.ticketLabel', 'Diagnostic ticket ID')}
                </span>
              </div>
              <code
                className={styles.diagnosticsTicketId}
                data-testid="diagnostics-ticket-id"
              >
                {result.ticketId}
              </code>
              {uploadedMetaText && (
                <p
                  className={styles.diagnosticsResultMeta}
                  title={uploadedTime?.full}
                >
                  {uploadedMetaText}
                </p>
              )}
              {copyFailed && (
                <p className={styles.diagnosticsCopyHint}>
                  {t(
                    'desktop:diagnostics.copyFailed',
                    'Could not copy automatically. Select the ticket ID to copy it.',
                  )}
                </p>
              )}
            </div>

            <div className={styles.diagnosticsTicketActions}>
              <Button
                type="button"
                variant="primary"
                size="sm"
                data-testid="diagnostics-copy-btn"
                data-copied={copied ? '' : undefined}
                onClick={() => void handleCopy()}
              >
                {copied ? (
                  <CheckIcon size={15} aria-hidden="true" />
                ) : (
                  <CopyIcon size={15} aria-hidden="true" />
                )}
                {copied
                  ? t('desktop:diagnostics.copied', 'Copied')
                  : t('desktop:diagnostics.copyTicket', 'Copy ticket ID')}
              </Button>
            </div>
          </div>
        )}
      </div>

      {phase === 'error' && (
        <div
          role="alert"
          className={styles.diagnosticsError}
          data-testid="diagnostics-upload-error"
        >
          <WarningCircleIcon
            size={16}
            className={styles.diagnosticsErrorIcon}
            aria-hidden="true"
          />
          <div className={styles.diagnosticsErrorBody}>
            <p className={styles.diagnosticsErrorTitle}>
              {t('desktop:diagnostics.uploadFailed', 'Failed to upload diagnostic logs')}
            </p>
            <p className={styles.diagnosticsErrorDetail}>
              {errorDetail ||
                t(
                  'desktop:diagnostics.uploadFailedFallback',
                  'Please check your network connection and try again.',
                )}
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
