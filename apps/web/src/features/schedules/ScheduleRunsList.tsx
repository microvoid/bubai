import * as React from 'react';
import type { AgentScheduleRun } from '@buzz-botmux/chat-client';
import { formatRunDuration } from './schedule-expression';
import styles from './Schedules.module.css';

export interface ScheduleRunsListProps {
  runs: AgentScheduleRun[];
  loading: boolean;
  error?: string | null;
  onRetry?: () => void;
  onOpenMessage?: (messageId: string) => void;
}

function formatRunTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function formatStatusText(run: AgentScheduleRun): string {
  if (run.status === 'completed') return '成功';
  if (run.status === 'running') return '执行中…';
  if (run.status === 'failed') return `失败${run.error ? `: ${run.error}` : ''}`;
  if (run.status === 'skipped') return '已跳过';
  return run.status;
}

export function ScheduleRunsList({
  runs,
  loading,
  error,
  onRetry,
  onOpenMessage,
}: ScheduleRunsListProps) {
  if (loading && runs.length === 0) {
    return <div className={styles.runsList}><div className={styles.runRow}>加载运行记录…</div></div>;
  }
  if (error) {
    return (
      <div className={styles.runsList}>
        <div className={styles.runRow}>
          <span className={styles.errorText}>运行记录加载失败：{error}</span>
          {onRetry && (
            <button type="button" className={styles.runLink} onClick={onRetry}>
              重试
            </button>
          )}
        </div>
      </div>
    );
  }
  if (!runs.length) {
    return <div className={styles.runsList}><div className={styles.runRow}>暂无执行记录</div></div>;
  }
  return (
    <div className={styles.runsList}>
      {runs.map((run) => {
        const duration = formatRunDuration(run.startedAt, run.finishedAt);
        return (
          <div key={run.id} className={styles.runRow}>
            <span>{formatRunTime(run.startedAt)}</span>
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
                  查看消息
                </button>
              )}
            </span>
          </div>
        );
      })}
    </div>
  );
}
