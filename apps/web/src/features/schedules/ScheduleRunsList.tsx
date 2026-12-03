import * as React from 'react';
import type { AgentScheduleRun } from '@buzz-botmux/chat-client';
import styles from './Schedules.module.css';

export interface ScheduleRunsListProps {
  runs: AgentScheduleRun[];
  loading: boolean;
}

function formatRunTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function ScheduleRunsList({ runs, loading }: ScheduleRunsListProps) {
  if (loading) {
    return <div className={styles.runsList}><div className={styles.runRow}>加载运行记录…</div></div>;
  }
  if (!runs.length) {
    return <div className={styles.runsList}><div className={styles.runRow}>暂无执行记录</div></div>;
  }
  return (
    <div className={styles.runsList}>
      {runs.map((run) => (
        <div key={run.id} className={styles.runRow}>
          <span>{formatRunTime(run.startedAt)}</span>
          <span style={{ color: run.status === 'failed' ? '#dc2626' : undefined }}>
            {run.status === 'completed' ? '成功' : run.status === 'failed' ? `失败${run.error ? `: ${run.error}` : ''}` : run.status}
          </span>
        </div>
      ))}
    </div>
  );
}
