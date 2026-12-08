import * as React from 'react';
import { useTranslation } from 'react-i18next';
import type { AgentScheduleRun } from '@bubai/chat-client';
import { useLocale } from '../../shared/i18n';
import { formatRunDuration } from './schedule-expression';
import styles from './Schedules.module.css';

export interface ScheduleRunsListProps {
  runs: AgentScheduleRun[];
  loading: boolean;
  error?: string | null;
  onRetry?: () => void;
  onOpenMessage?: (messageId: string) => void;
}

function formatRunTime(iso: string, locale: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(locale, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function ScheduleRunsList({
  runs,
  loading,
  error,
  onRetry,
  onOpenMessage,
}: ScheduleRunsListProps) {
  const { t } = useTranslation(['agents', 'common']);
  const { locale } = useLocale();

  const formatStatusText = (run: AgentScheduleRun): string => {
    if (run.status === 'completed') return t('agents:schedule.runStatus.completed', 'Succeeded');
    if (run.status === 'running') return t('agents:schedule.runStatus.running', 'Running...');
    if (run.status === 'failed') {
      return run.error
        ? t('agents:schedule.runStatus.failedWithError', 'Failed: {error}', { error: run.error })
        : t('agents:schedule.runStatus.failed', 'Failed');
    }
    if (run.status === 'skipped') return t('agents:schedule.runStatus.skipped', 'Skipped');
    return run.status;
  };

  if (loading && runs.length === 0) {
    return (
      <div className={styles.runsList}>
        <div className={styles.runRow}>{t('agents:schedule.runs.loading', 'Loading run history...')}</div>
      </div>
    );
  }
  if (error) {
    return (
      <div className={styles.runsList}>
        <div className={styles.runRow}>
          <span className={styles.errorText}>
            {t('agents:schedule.runs.loadFailed', 'Failed to load run history: {error}', { error })}
          </span>
          {onRetry && (
            <button type="button" className={styles.runLink} onClick={onRetry}>
              {t('common:actions.retry', 'Retry')}
            </button>
          )}
        </div>
      </div>
    );
  }
  if (!runs.length) {
    return (
      <div className={styles.runsList}>
        <div className={styles.runRow}>{t('agents:schedule.runs.empty', 'No runs yet')}</div>
      </div>
    );
  }
  return (
    <div className={styles.runsList}>
      {runs.map((run) => {
        const duration = formatRunDuration(run.startedAt, run.finishedAt);
        return (
          <div key={run.id} className={styles.runRow}>
            <span>{formatRunTime(run.startedAt, locale)}</span>
            <span className={styles.runMeta}>
              <span style={{ color: run.status === 'failed' ? '#dc2626' : undefined }}>
                {formatStatusText(run)}
              </span>
              {duration && <span>({duration})</span>}
              {run.messageId && onOpenMessage && (
                <button
                  type="button"
                  className={styles.runLink}
                  onClick={() => onOpenMessage(run.messageId!)}
                >
                  {t('agents:schedule.runs.viewMessage', 'View message')}
                </button>
              )}
            </span>
          </div>
        );
      })}
    </div>
  );
}
